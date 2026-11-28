// An external reviewed laboratory owns the process/image/socket/resource pins.
// This runner requires a new explicitly marked empty PostgreSQL 19 database.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { Pool } from 'pg';
import { authorityFixtureStatements } from './authority-session-contract.mjs';
import {
  customerSqliteObjects,
  createNativeCustomerStorageFixture,
} from './customer-sqlite-fixture.mjs';
import { runCustomerStorageContract } from './customer-storage-contract.mjs';
import { runCustomerWriteContract } from './customer-write-contract.mjs';
import { runCustomerPostgresContract } from './customer-postgres-contract.mjs';
import { buildCustomerOriginalOracle } from './customer-original-oracle.mjs';

const target = process.env.COMENZI_PG_TEST_DATABASE,
  urlText = process.env.COMENZI_PG_TEST_URL;
assert(
  target && /^comenzi_customer_fixture_[a-z0-9]{8,24}$/.test(target),
  'Explicit disposable customer database required',
);
assert(
  urlText,
  'Explicit fixture URL required; no ambient PostgreSQL fallback',
);
const url = new URL(urlText);
assert(
  ['postgres:', 'postgresql:'].includes(url.protocol) &&
    decodeURIComponent(url.pathname.slice(1)) === target,
);
assert(
  [...url.searchParams.keys()].every(
    (key) => key === 'sslmode' || key === 'host',
  ),
);
assert(
  url.hostname === 'localhost' &&
    url.searchParams.has('host') &&
    url.searchParams.get('host').startsWith('/'),
  'An explicitly isolated Unix socket is required',
);
const errors = [],
  cleanupErrors = [],
  createdRoles = [],
  sourceHashes = {},
  partial = { native: [], storage: [], target: [] };
const bootstrap = new Pool({
  connectionString: urlText,
  max: 1,
  connectionTimeoutMillis: 3000,
  statement_timeout: 5000,
  lock_timeout: 1000,
  application_name: 'comenzi-customer-fixture-bootstrap',
});
bootstrap.on('error', (error) => errors.push(error.message));
const suffix = randomBytes(6).toString('hex'),
  names = {
    schema: 'fixture_customer_' + suffix,
    ownerRole: 'fixture_customer_owner_' + suffix,
    readerRole: 'fixture_customer_reader_' + suffix,
    writerRole: 'fixture_customer_writer_' + suffix,
    foreignRole: 'fixture_customer_foreign_' + suffix,
  };
const q = (value) => '"' + value.replaceAll('"', '""') + '"',
  s = q(names.schema),
  password = randomBytes(24).toString('hex');
let client,
  folder,
  api,
  database,
  other,
  primaryError,
  receipt,
  attemptedSchema = false;
const normal = (value) =>
  typeof value === 'bigint'
    ? api.safeSqlInteger(value)
    : Array.isArray(value)
      ? value.map(normal)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, normal(item)]),
          )
        : value;
try {
  client = await bootstrap.connect();
  const identity = (
    await client.query(`SELECT current_database() AS database,current_user AS role,
    current_setting('server_version_num')::integer AS version,pg_is_in_recovery() AS recovery,
    shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()`)
  ).rows[0];
  assert.equal(identity.database, target);
  assert.equal(identity.version, 190000);
  assert.equal(identity.recovery, false);
  assert.equal(identity.marker, 'comenzi customer isolated fixture v1');
  assert.equal(
    (
      await client.query(`SELECT count(*)::integer AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f')`)
    ).rows[0].n,
    0,
  );
  assert.deepEqual(
    (
      await client.query('SELECT nspname FROM pg_namespace WHERE nspname=$1', [
        names.schema,
      ])
    ).rows,
    [],
  );
  assert.deepEqual(
    (
      await client.query(
        'SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])',
        [Object.values(names).slice(1)],
      )
    ).rows,
    [],
  );
  mkdirSync('work', { recursive: true });
  folder = mkdtempSync(resolve('work/customer-postgres-'));
  const output = join(folder, 'customer.mjs');
  await build({
    stdin: {
      contents: [
        'sql-database',
        'sql-postgres',
        'session-repository-async',
        'authority-repository-async',
        'customer-write-repository-async',
        'postgres-authority-schema',
        'postgres-customer-schema',
        'customer-snapshot-eligibility',
      ]
        .map((name) => "export * from './lib/" + name + "';")
        .join('\n'),
      loader: 'ts',
      resolveDir: resolve('.'),
    },
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logLevel: 'silent',
  });
  api = await import(pathToFileURL(output));
  for (const file of [
    'lib/sql-database.ts',
    'lib/sql-postgres.ts',
    'lib/customer-write-repository-async.ts',
    'lib/customer-membership-json.ts',
    'lib/customer-snapshot-eligibility.ts',
    'lib/postgres-authority-schema.ts',
    'lib/postgres-customer-schema.ts',
    'lib/postgres-customer-json.ts',
    'tools/test-customer-postgres.mjs',
    'tools/customer-postgres-contract.mjs',
    'tools/customer-original-oracle.mjs',
    'tools/customer-storage-contract.mjs',
    'tools/customer-write-contract.mjs',
    'tools/customer-sqlite-fixture.mjs',
    'tools/customer-county-affinity-contract.mjs',
    'package-lock.json',
  ])
    sourceHashes[file] = createHash('sha256')
      .update(readFileSync(file))
      .digest('hex');
  for (const role of Object.values(names).slice(1)) {
    const login = [names.readerRole, names.writerRole].includes(role);
    await client.query(
      'CREATE ROLE ' +
        q(role) +
        (login ? " LOGIN PASSWORD '" + password + "'" : ' NOLOGIN') +
        ' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
    );
    createdRoles.push(role);
  }
  const options = {
    schema: names.schema,
    ownerRole: names.ownerRole,
    readerRole: names.readerRole,
    writerRole: names.writerRole,
    excludedRoles: [names.foreignRole],
  };
  const authority = api.postgresAuthoritySchema(options),
    plan = api.postgresCustomerSchema(options);
  attemptedSchema = true;
  await client.query('BEGIN');
  try {
    for (const sql of authority.createStatements) await client.query(sql);
    for (const sql of plan.createStatements) await client.query(sql);
    await client.query(`INSERT INTO ${s}.portfolio_revision VALUES(1,100,200)`);
    await client.query(`INSERT INTO ${s}.crm_directory_revision VALUES(1,300)`);
    await client.query(`INSERT INTO ${s}.users(id,username,name,role,password_hash,must_change_password)
      VALUES('operator','operator','Synthetic operator','manager','opaque-synthetic',0)`);
    for (const sql of authority.activateStatements) await client.query(sql);
    for (const sql of plan.activateStatements) await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }

  const native = await runCustomerStorageContract(
    createNativeCustomerStorageFixture,
    { onCase: (value) => partial.native.push(value) },
  );
  assert.equal(native.caseCount, 106);
  assert.deepEqual(native.notExecuted, []);
  const omitCases = new Map([
    [
      'customer.storage.native.consumer-index-json1-predicate',
      'Native SQLite SQL/index syntax; same fixture inputs and expected identities execute in the explicit PostgreSQL index probe.',
    ],
    [
      'customer.storage.native.replace-does-not-fire-delete-trigger',
      'INSERT OR REPLACE is a separate native statement edge; this customer writer uses explicit INSERT/ON CONFLICT. No target equivalence is claimed.',
    ],
    [
      'customer.storage.native.nul-membership-needs-text-eligibility',
      'PostgreSQL TEXT cannot store decoded NUL; source and target rejection are separately executed, never treated as storage parity.',
    ],
  ]);
  let transactionSerial = 0;
  const createStorageFixture = async () => {
    await client.query('BEGIN');
    assert.deepEqual(
      (await client.query(`SELECT * FROM ${s}.customers`)).rows,
      [],
    );
    assert.deepEqual(
      (await client.query(`SELECT * FROM ${s}."_customer_trigger_guard"`)).rows,
      [],
    );
    const fixture = {
      dialect: 'postgresql',
      tables: Object.fromEntries(
        customerSqliteObjects
          .filter((x) => x.type === 'table' || x.type === 'view')
          .map((x) => [x.name, s + '.' + q(x.name)]),
      ),
      async run(sql, values = []) {
        const r = await client.query(sql, values);
        return { changes: r.rowCount ?? 0 };
      },
      async rows(sql, values = []) {
        return (await client.query(sql, values)).rows;
      },
      async atomic(action) {
        const name = 'storage_' + ++transactionSerial;
        await client.query('SAVEPOINT ' + name);
        try {
          const value = await action(fixture);
          await client.query('RELEASE ' + name);
          return value;
        } catch (error) {
          await client.query('ROLLBACK TO ' + name);
          await client.query('RELEASE ' + name);
          throw error;
        }
      },
      async close() {
        await client.query('ROLLBACK');
      },
    };
    return fixture;
  };
  const storage = await runCustomerStorageContract(createStorageFixture, {
    omitCases,
    onCase: (value) => partial.storage.push(value),
  });
  assert.equal(storage.caseCount, 103);
  assert.equal(storage.notExecuted.length, 3);
  assert.deepEqual(
    storage.cases.map((x) => x.id),
    native.cases.filter((x) => !omitCases.has(x.id)).map((x) => x.id),
  );
  const targetCases = await runCustomerPostgresContract(api, {
    client,
    plan,
    names,
    onCase: (value) => partial.target.push(value),
  });

  for (const role of [names.readerRole, names.writerRole]) {
    const roleUrl = new URL(url);
    roleUrl.username = role;
    roleUrl.password = password;
    const positive = new Pool({
      connectionString: roleUrl.toString(),
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    try {
      assert.equal(
        (await positive.query('SELECT current_user AS role')).rows[0].role,
        role,
      );
    } finally {
      await positive.end();
    }
    roleUrl.password = 'incorrect-' + password;
    const negative = new Pool({
      connectionString: roleUrl.toString(),
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    try {
      await assert.rejects(
        negative.query('SELECT current_user'),
        (error) => error.code === '28P01',
      );
    } finally {
      await negative.end();
    }
  }
  const runtimeUrl = new URL(url);
  runtimeUrl.username = names.writerRole;
  runtimeUrl.password = password;
  const config = {
    connectionString: runtimeUrl.toString(),
    expectedDatabase: target,
    maxConnections: 2,
    lockTimeoutMs: 1000,
    statementTimeoutMs: 3000,
    onIdleConnectionError: (error) => errors.push(error.message),
  };
  database = new api.PostgresDatabase(config);
  other = new api.PostgresDatabase(config);
  let seedTransactions = 0;
  const seed = async (action) => {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE ' + q(names.ownerRole));
    try {
      const tx = {
        dialect: 'postgresql',
        async query(query, values = []) {
          const result = await client.query(query.postgresql, values);
          return { rows: result.rows, changes: result.rowCount ?? 0 };
        },
      };
      const result = await action(tx);
      await client.query('COMMIT');
      seedTransactions++;
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  };
  const { makeOracle } = await buildCustomerOriginalOracle(
    folder,
    sourceHashes,
  );
  let oracleCount = 0;
  const legacyOracle = async (kind, body, id, userId, tables) => {
    const snapshot = await database.read(async (tx) => {
      const values = {};
      for (const [table, order] of tables)
        values[table] = normal(
          (
            await tx.query(
              api.sqlQuery(
                'read',
                `SELECT * FROM ${s}.${q(table)} ORDER BY ${order}`,
                `SELECT * FROM ${s}.${q(table)} ORDER BY ${order}`,
              ),
            )
          ).rows,
        );
      return values;
    });
    const clone = new DatabaseSync(':memory:');
    try {
      clone.exec(
        "PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF; ATTACH DATABASE ':memory:' AS ledger",
      );
      for (const sql of authorityFixtureStatements(
        api,
        'main',
        'ledger',
        'sqlite',
      ))
        clone.exec(sql);
      clone.exec(
        'ALTER TABLE portfolio_revision ADD COLUMN data_revision INTEGER NOT NULL DEFAULT 1',
      );
      for (const object of customerSqliteObjects)
        if (object.name !== 'portfolio_revision') clone.exec(object.sql);
      const triggers = clone
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY rowid",
        )
        .all();
      for (const trigger of triggers)
        clone.exec('DROP TRIGGER ' + q(trigger.name));
      clone.exec('BEGIN');
      // Copy exact raw rows before installing their native trigger effects.
      for (const [table] of tables) {
        clone.exec('DELETE FROM ' + q(table));
        for (const row of snapshot[table]) {
          const columns = Object.keys(row);
          clone
            .prepare(
              'INSERT INTO ' +
                q(table) +
                '(' +
                columns.map(q).join(',') +
                ') VALUES(' +
                columns.map(() => '?').join(',') +
                ')',
            )
            .run(...columns.map((key) => row[key]));
        }
      }
      for (const trigger of triggers) clone.exec(trigger.sql);
      clone.exec('COMMIT');
      for (const [table, order] of tables)
        assert.deepEqual(
          clone
            .prepare('SELECT * FROM ' + q(table) + ' ORDER BY ' + order)
            .all()
            .map((row) => ({ ...row })),
          snapshot[table],
        );
      const actualTriggers = clone
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('customers','partner_profiles') ORDER BY rowid",
        )
        .all();
      assert.deepEqual(
        actualTriggers.map((row) => ({ ...row })),
        customerSqliteObjects
          .filter((x) => x.type === 'trigger')
          .map((x) => ({ name: x.name, sql: x.sql })),
      );
      const prepared = (sql, values = []) => {
        const run = () => ({
          meta: { changes: Number(clone.prepare(sql).run(...values).changes) },
        });
        return {
          bind: (...next) => prepared(sql, next),
          first: async () => {
            const row = clone.prepare(sql).get(...values);
            return row ? { ...row } : null;
          },
          all: async () => ({
            results: clone
              .prepare(sql)
              .all(...values)
              .map((row) => ({ ...row })),
          }),
          run: async () => run(),
          nativeRun: run,
        };
      };
      const db = () => ({
        prepare: (sql) => prepared(sql),
        batch: async (statements) => {
          clone.exec('BEGIN IMMEDIATE');
          try {
            const value = statements.map((statement) => statement.nativeRun());
            clone.exec('COMMIT');
            return value;
          } catch (error) {
            if (clone.isTransaction) clone.exec('ROLLBACK');
            throw error;
          }
        },
      });
      const original = makeOracle(
        db,
        ['a', 'b', 'c', 'd'].map((letter) => ({
          id: 'warehouse-' + letter,
          name: 'Synthetic ' + letter.toUpperCase(),
        })),
      );
      const user = api.accountRecord({
        ...clone.prepare('SELECT * FROM users WHERE id=?').get(userId),
      });
      const started = Date.now();
      let value, error;
      try {
        const result =
          kind === 'edit'
            ? await original.edit(user, id, structuredClone(body))
            : await original.applyImport(user, structuredClone(body));
        value = kind === 'edit' ? { client: result.client } : result;
      } catch (failure) {
        error = { status: failure.status ?? null, message: failure.message };
      }
      const ended = Date.now(),
        state = {};
      for (const [table, order] of tables)
        state[table] = clone
          .prepare('SELECT * FROM ' + q(table) + ' ORDER BY ' + order)
          .all()
          .map((row) => ({ ...row }));
      oracleCount++;
      return { value, error, state, bounds: { started, ended } };
    } finally {
      clone.close();
    }
  };
  const writes = await runCustomerWriteContract(api, {
    database,
    other,
    applicationSchema: names.schema,
    seed,
    legacyOracle,
  });
  assert.equal(writes.caseIds.length, 69);
  assert.equal(writes.oracleCount, 54);
  assert.equal(oracleCount, 54);
  assert(seedTransactions >= 69);
  for (const sql of [
    plan.activateStatements[0],
    plan.activateStatements[1],
    plan.activateStatements.at(-2),
    plan.activateStatements.at(-1),
  ])
    await client.query(sql);
  assert.deepEqual(
    (await client.query(`SELECT * FROM ${s}."_customer_trigger_guard"`)).rows,
    [],
  );
  assert.deepEqual(errors, []);
  receipt = {
    kind: 'customer-postgresql-contract',
    passed: true,
    node: process.version,
    sqlite: process.versions.sqlite,
    server_version_num: identity.version,
    fixture_names: names,
    sources: sourceHashes,
    native,
    storage,
    target: targetCases,
    writes,
    original_oracle_count: oracleCount,
    owner_fixture_seed_transactions: seedTransactions,
    runtime_superuser: false,
    real_authority_schema: true,
    real_customer_schema: true,
    synthetic_only: true,
    production_runtime_switched: false,
    scope:
      'Customer storage and closed edit/import component only. Native REPLACE remains unported; ineligible source values are rejected. No full-business parity or selector activation.',
  };
} catch (error) {
  primaryError = error;
} finally {
  for (const db of [database, other])
    try {
      await db?.close();
    } catch (error) {
      cleanupErrors.push(error.message);
    }
  if (client) {
    try {
      await client.query('ROLLBACK');
      await client.query('RESET ROLE');
    } catch (error) {
      cleanupErrors.push(error.message);
    }
    if (attemptedSchema && !cleanupErrors.length)
      try {
        await client.query('DROP SCHEMA IF EXISTS ' + s + ' CASCADE');
      } catch (error) {
        cleanupErrors.push(error.message);
      }
    if (!cleanupErrors.length)
      for (const role of createdRoles.reverse())
        try {
          await client.query('DROP ROLE ' + q(role));
        } catch (error) {
          cleanupErrors.push(error.message);
        }
    if (!cleanupErrors.length)
      try {
        assert.equal(
          (
            await client.query(
              'SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname=$1',
              [names.schema],
            )
          ).rows[0].n,
          0,
        );
        assert.equal(
          (
            await client.query(
              'SELECT count(*)::integer AS n FROM pg_roles WHERE rolname=ANY($1::text[])',
              [Object.values(names).slice(1)],
            )
          ).rows[0].n,
          0,
        );
      } catch (error) {
        cleanupErrors.push(error.message);
      }
    client.release();
  }
  try {
    await bootstrap.end();
  } catch (error) {
    cleanupErrors.push(error.message);
  }
  if (folder) rmSync(folder, { recursive: true, force: true });
}
if (primaryError || cleanupErrors.length || errors.length) {
  console.log(
    JSON.stringify({
      kind: 'customer-postgresql-contract',
      passed: false,
      sources: sourceHashes,
      partial,
      writerEvidence: primaryError?.customerWriterEvidence ?? null,
      targetEvidence: primaryError?.customerPostgresEvidence ?? null,
      error: primaryError
        ? {
            name: primaryError.name,
            code: primaryError.code,
            message: primaryError.message,
          }
        : null,
      cleanup_errors: cleanupErrors,
      pool_errors: errors,
      production_runtime_switched: false,
    }),
  );
  process.exitCode = 1;
} else
  console.log(
    JSON.stringify({
      ...receipt,
      cleanup_passed: true,
      database_objects_removed: true,
    }),
  );
