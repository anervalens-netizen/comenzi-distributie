import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { customerSnapshotRows, customerSnapshotInt8Columns } from './customer-write-contract.mjs';
const sqlSource = readFileSync(new URL('../lib/sql-database.ts', import.meta.url), 'utf8');
const api = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(sqlSource, { mode: 'transform' })).toString('base64'));
const passed = [];

{
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE users (id TEXT PRIMARY KEY,profile_revision INTEGER NOT NULL,active INTEGER NOT NULL,name TEXT NOT NULL)');
    const raw = { id: '001', profile_revision: '1', active: 1, name: '9007199254740993' };
    const before = structuredClone(raw);
    db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(raw.id, raw.profile_revision, raw.active, raw.name);
    const native = db.prepare('SELECT * FROM users').all().map(row => ({ ...row }));
    assert.throws(() => assert.deepEqual(native, [raw]));
    assert.deepEqual(customerSnapshotRows(api, 'users', [raw]), native);
    assert.deepEqual(raw, before);
    for (const [table, columns] of Object.entries(customerSnapshotInt8Columns)) {
      const row = { text: '001', json: '{"n":9007199254740993}', real: 0.25 };
      for (const column of columns) row[column] = '9007199254740991';
      const actual = customerSnapshotRows(api, table, [row])[0];
      for (const column of columns) assert.equal(actual[column], Number.MAX_SAFE_INTEGER);
      assert.equal(actual.text, row.text);
      assert.equal(actual.json, row.json);
      assert.equal(actual.real, row.real);
    }
    passed.push('actual-sqlite-affinity-reproduction-and-seven-explicit-fields');
    const typed = db.prepare('SELECT * FROM users');
    typed.setReadBigInts(true);
    const bigintRows = typed.all().map(row => ({ ...row }));
    assert.equal(typeof bigintRows[0].active, 'bigint');
    assert.deepEqual(customerSnapshotRows(api, 'users', bigintRows), native);
    assert.equal(typeof bigintRows[0].active, 'bigint');
    assert.throws(() => customerSnapshotRows(api, 'users', [{ ...bigintRows[0], active: 9007199254740992n }]));
    passed.push('native-sqlite-bigint-carrier-safe-and-original-rows-unchanged');
  } finally { db.close(); }
}
{
  for (const invalid of ['9007199254740992', '-9007199254740992', '01', '1.0', '1e0', '', null, true, 0.5]) {
    assert.throws(() => customerSnapshotRows(api, 'users', [{ profile_revision: invalid }]));
  }
  assert.throws(() => customerSnapshotRows(api, 'users', [{}]));
  assert.throws(() => customerSnapshotRows(api, 'unknown', []));
  const raw = { profile_revision: '2', active: '1', name: '42', nested: { revision: '7' } };
  const result = customerSnapshotRows(api, 'users', [raw])[0];
  assert.equal(result.profile_revision, 2);
  assert.equal(result.active, '1');
  assert.equal(result.name, '42');
  assert.equal(result.nested, raw.nested);
  assert.throws(() => assert.deepEqual(result, { ...result, active: 1 }));
  passed.push('range-type-and-unrelated-value-mismatches-remain-visible');
}
{
  const actual = Object.fromEntries(Object.keys(customerSnapshotInt8Columns).map(name => [name, []]));
  for (const file of ['postgres-authority-schema.ts', 'postgres-customer-schema.ts']) {
    let table;
    for (const line of readFileSync(new URL('../lib/' + file, import.meta.url), 'utf8').split('\n')) {
      const start = line.match(/CREATE TABLE (?:\$\{table\('([^']+)'\)\}|@schema@\."([^"]+)") \(/);
      if (start) table = start[1] ?? start[2];
      const field = line.match(/^\s*([a-z_]+)\s+(?:bigint|pg_catalog\.int8)\b/);
      if (field && Object.hasOwn(actual, table)) actual[table].push(field[1]);
    }
  }
  assert.deepEqual(actual, customerSnapshotInt8Columns);
  assert.equal(Object.values(actual).flat().length, 7);
  passed.push('field-map-exactly-matches-captured-postgresql-ddl');
}
console.log(JSON.stringify({ kind: 'customer-snapshot-integer-regression', passed: true, cases: passed }));
