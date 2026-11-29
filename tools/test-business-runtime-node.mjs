// Admission and process lifecycle only: all transports are injected, with no DB.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

mkdirSync('work', { recursive: true });
const directory = mkdtempSync(resolve('work/business-runtime-node-'));
try {
  const output = join(directory, 'runtime.mjs');
  await build({ entryPoints: ['lib/business-runtime-node.ts'], outfile: output, bundle: true,
    platform: 'node', format: 'esm', logLevel: 'silent', plugins: [{ name: 'no-network-driver', setup(builder) {
      builder.onResolve({ filter: /^pg$/ }, () => ({ path: 'pg', namespace: 'forbidden' }));
      builder.onLoad({ filter: /.*/, namespace: 'forbidden' }, () => ({
        contents: 'export class Pool { constructor() { throw new Error("Unexpected real pool"); } }', loader: 'js',
      }));
    } }] });
  const { createBusinessRuntimeAccessor, admitBusinessRuntime } = await import(pathToFileURL(output));
  const environment = { MOBIUP_DATABASE_ENGINE: 'postgresql', MOBIUP_POSTGRES_URL: 'postgresql://fixture.invalid/fixture',
    MOBIUP_POSTGRES_DATABASE: 'fixture' };
  let opened = 0, admitted = 0, calls = 0, closed = 0;
  const transaction = { dialect: 'postgresql', query: async () => ({ rows: [], changes: 0 }) };
  const database = { read: async fn => { calls++; return fn(transaction); },
    write: async (fn, authority) => { calls++; if (authority) await authority(transaction); return fn(transaction); },
    close: async () => { closed++; } };
  const dependencies = { onIdleConnectionError: () => {}, postgres: () => { opened++; return database; } };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const accessor = createBusinessRuntimeAccessor({ environment, dependencies,
    admit: async () => { admitted++; await gate; } });
  assert.equal(opened, 0); assert.equal(accessor.enabled(), true);
  const a = accessor.get(), b = accessor.get(); assert.equal(a, b); assert.equal(opened, 1);
  const first = a.database.read(async tx => { assert.equal(tx, transaction); return 1; });
  const second = a.database.write(async tx => { assert.equal(tx, transaction); return 2; });
  await Promise.resolve(); assert.equal(admitted, 1); assert.equal(calls, 0);
  release(); assert.deepEqual(await Promise.all([first, second]), [1, 2]); assert.equal(calls, 2);
  await accessor.close(); assert.equal(closed, 1); assert.throws(() => accessor.get(), /closed/);

  let failures = 0;
  const rejected = createBusinessRuntimeAccessor({ environment, dependencies,
    admit: async () => { failures++; throw new Error('Synthetic admission refusal'); } });
  await assert.rejects(rejected.get().database.read(async () => 1), /admission refusal/);
  await assert.rejects(rejected.get().database.write(async () => 1), /admission refusal/);
  assert.equal(failures, 1); assert.equal(calls, 2); await rejected.close();
  const sqlite = createBusinessRuntimeAccessor({ environment: {}, dependencies });
  assert.equal(sqlite.enabled(), false); assert.throws(() => sqlite.get(), /existing SQLite/);

  const names = ['application','sales','usage','history','vodafone_ledger','vodafone_report',
    'digi_ledger','digi_report','partner_activity','vodafone_focus'];
  async function admission(override = {}) {
    let index = 0;
    const rows = [names.toSorted().map(nspname => ({ nspname })), [{ contract_version: 'comenzi-business-pg-v1',
      state: 'ready', schema_names: names.join(','), data_generation: '11111111-1111-4111-8111-111111111111' }],
      [{ readable: true, mutable: false, creates_objects: false }]];
    for (const [key, value] of Object.entries(override)) rows[Number(key)] = value;
    await admitBusinessRuntime({ engine: 'postgresql', database: {
      read: async fn => fn({ dialect: 'postgresql', query: async query => {
        assert.equal(query.kind, 'read'); return { rows: rows[index++], changes: 0 };
      } }), write: () => { throw new Error('Admission cannot write'); }, close: async () => {},
    } });
    assert.equal(index, 3);
  }
  await admission();
  await assert.rejects(admission({ 0: [] }), /schemas are incomplete/);
  await assert.rejects(admission({ 1: [{ contract_version: 'comenzi-business-pg-v1', state: 'loading', schema_names: names.join(',') }] }), /not admitted/);
  await assert.rejects(admission({ 2: [{ readable: true, mutable: true, creates_objects: false }] }), /cannot own or mutate/);
  console.log(JSON.stringify({ passed: true, cases: ['one_cached_readonly_admission_before_concurrent_operations',
    'failed_admission_is_sticky_and_sqlite_never_constructs_pg', 'exact_schema_version_and_immutable_control_acl'],
    database_execution: false }));
} finally { rmSync(directory, { recursive: true, force: true }); }
