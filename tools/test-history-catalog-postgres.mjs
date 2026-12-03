// SQLite oracle against the actual PostgreSQL function, in a disposable database.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { Client } from 'pg';

const database = process.env.COMENZI_PG_TEST_DATABASE;
const url = new URL(process.env.COMENZI_PG_TEST_URL ?? 'about:blank');
assert(database && /^comenzi_cui_fixture_[a-z0-9]{8,24}$/.test(database), 'Explicit disposable fixture required');
assert(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1' &&
  url.port && url.pathname === '/' + database && url.search === '', 'Use an isolated loopback fixture');

const compiled = await build({
  stdin: { contents: "export * from './lib/postgres-business-import-authority'; export * from './lib/postgres-customer-json';",
    loader: 'ts', resolveDir: process.cwd() },
  bundle: true, format: 'esm', platform: 'node', write: false,
});
const api = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'));
const pg = new Client({ connectionString: url.href, connectionTimeoutMillis: 3000, statement_timeout: 12000 });
const sqlite = new DatabaseSync(':memory:');
sqlite.exec('CREATE TABLE customers(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
const sqliteInsert = sqlite.prepare('INSERT INTO customers VALUES(?,?)');

function sqliteFingerprint() {
  const hash = createHash('sha256');
  for (const { id, cui } of sqlite.prepare(
    "SELECT id, json_extract(data, '$.cui') AS cui FROM customers ORDER BY id COLLATE BINARY",
  ).iterate()) {
    if (cui !== null && typeof cui !== 'string') return null;
    hash.update(Buffer.from(id).toString('hex') + ':' + (cui === null ? '-' : Buffer.from(cui).toString('hex')) + '\n');
  }
  return hash.digest('hex');
}

const schema = 'fixture_catalog';
const fingerprint = 'fixture_catalog.business_import_history_catalog_fingerprint()';
async function fixture(rows) {
  sqlite.exec('DELETE FROM customers');
  await pg.query('DELETE FROM fixture_catalog.customers');
  for (const row of rows) {
    sqliteInsert.run(...row);
    await pg.query('INSERT INTO fixture_catalog.customers VALUES ($1,$2)', row);
  }
  await pg.query('SET LOCAL ROLE fixture_cui_importer');
  const result = await pg.query('SELECT ' + fingerprint + ' AS value');
  await pg.query('RESET ROLE');
  const expected = sqliteFingerprint();
  assert.equal(result.rows[0].value, expected, JSON.stringify(rows));
  return expected;
}

try {
  await pg.connect();
  const identity = (await pg.query(`SELECT current_database() AS database,
    pg_is_in_recovery() AS recovery, shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`)).rows[0];
  assert.deepEqual(identity, { database, recovery: false, marker: 'comenzi history catalog parity disposable fixture v1' });
  assert.equal((await pg.query(`SELECT count(*)::int AS n FROM pg_namespace
    WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('public','information_schema')`)).rows[0].n, 0);
  await pg.query('BEGIN');
  await pg.query('CREATE ROLE fixture_cui_owner NOLOGIN; CREATE ROLE fixture_cui_importer NOLOGIN');
  await pg.query('CREATE SCHEMA fixture_catalog AUTHORIZATION fixture_cui_owner');
  await pg.query('SET LOCAL ROLE fixture_cui_owner');
  await pg.query('CREATE TABLE fixture_catalog.customers(id TEXT COLLATE "C" PRIMARY KEY, data TEXT NOT NULL)');
  const tokenizer = api.customerJsonStatements(schema).find(sql => sql.startsWith('CREATE FUNCTION "fixture_catalog"."_customer_json_tokens"('));
  assert(tokenizer);
  await pg.query(tokenizer);
  await pg.query(`CREATE FUNCTION ${fingerprint} RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path=pg_catalog AS $$ SELECT NULL::text $$`);
  await pg.query(`REVOKE ALL ON FUNCTION ${fingerprint} FROM PUBLIC;
    REVOKE ALL ON FUNCTION fixture_catalog._customer_json_tokens(text) FROM PUBLIC;
    GRANT USAGE ON SCHEMA fixture_catalog TO fixture_cui_importer;
    GRANT EXECUTE ON FUNCTION ${fingerprint} TO fixture_cui_importer`);
  const metadataSql = `SELECT oid::text,proowner::text,proacl::text,prosecdef,provolatile,proconfig
    FROM pg_proc WHERE oid='${fingerprint}'::regprocedure`;
  const prior = (await pg.query(metadataSql)).rows[0];
  const statement = api.postgresBusinessImportHistoryCatalogFingerprint(schema);
  const plan = api.postgresBusinessImportAuthority({ applicationSchema: schema,
    applicationOwnerRole: 'fixture_cui_owner', importerRole: 'fixture_cui_importer' });
  assert(plan.createStatements.includes(statement));
  await pg.query(statement);
  assert.deepEqual((await pg.query(metadataSql)).rows[0], prior);
  await pg.query('RESET ROLE');

  assert.deepEqual((await pg.query(`SELECT
    has_function_privilege('fixture_cui_importer', '${fingerprint}', 'EXECUTE') AS digest,
    has_function_privilege('fixture_cui_importer', 'fixture_catalog._customer_json_tokens(text)', 'EXECUTE') AS tokenizer,
    has_table_privilege('fixture_cui_importer', 'fixture_catalog.customers', 'SELECT') AS customers`)).rows[0],
  { digest: true, tokenizer: false, customers: false });

  await fixture([]);
  await fixture([['ă:', '{"cui":"RO\\u0219 😀"}'], ['😀', '{}'], ['b', '{"cui":null}'], ['A', '{"cui":""}']]);
  const original = await fixture([['a', '{"cui":"RO10"}']]);
  assert.equal(await fixture([['a', '{"cui":"RO10","cui":"RO11"}']]), original);
  assert.notEqual(await fixture([['a', '{"cui":"RO11","cui":"RO10"}']]), original);
  assert.equal(await fixture([['a', '{"cu\\u0069":"RO10","cui":"RO11"}']]), original);
  assert.equal(await fixture([['a', '{"cui":null,"cui":"RO10"}']]), await fixture([['a', '{}']]));
  assert.equal(await fixture([['a', '{"cui":{"z": 1.0, "q": "a  b\\\\c", "z":2}}']]),
    await fixture([['a', '{"cui":{"z":1.0,"q":"a  b\\\\c","z":2}}']]));
  await fixture([['a', '{"cui":[0.0, "a  b", {"z":"\\u0047","z":"G"}]}'], ['b', '[{"cui":"nested"}]']]);
  for (const payload of ['{"cui":true}', '{"cui":19.0}', '{"cui":false,"cui":"RO10"}']) {
    assert.equal(await fixture([['a', payload]]), null);
  }
  console.log('History catalog parity passed on native SQLite and PostgreSQL. Owner and ACL preserved.');
} finally {
  await pg.query('ROLLBACK').catch(() => undefined);
  await pg.end();
  sqlite.close();
}
