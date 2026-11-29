// Factory contracts only. No database, server, schema, or production selector is changed.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

mkdirSync('work', { recursive: true });
const directory = mkdtempSync(resolve('work/business-runtime-'));
try {
  const output = join(directory, 'runtime.mjs');
  await build({ entryPoints: ['lib/business-runtime.ts'], outfile: output, bundle: true,
    platform: 'node', format: 'esm', logLevel: 'silent', plugins: [{ name: 'no-network-driver', setup(builder) {
      builder.onResolve({ filter: /^pg$/ }, () => ({ path: 'pg', namespace: 'forbidden' }));
      builder.onLoad({ filter: /.*/, namespace: 'forbidden' }, () => ({
        contents: 'export class Pool { constructor() { throw new Error("Unexpected real pool"); } }', loader: 'js',
      }));
    } }] });
  const api = await import(pathToFileURL(output));
  const passed = [];
  assert.deepEqual(api.businessRuntimeConfig({}), { engine: 'sqlite' });
  for (const engine of ['', 'postgres', 'SQLite', 'auto']) {
    assert.throws(() => api.businessRuntimeConfig({ MOBIUP_DATABASE_ENGINE: engine }));
  }
  for (const extra of [{}, { MOBIUP_POSTGRES_URL: 'https://secret.invalid/x', MOBIUP_POSTGRES_DATABASE: 'fixture' },
    { MOBIUP_POSTGRES_URL: 'postgresql://fixture.invalid/x', MOBIUP_POSTGRES_DATABASE: ' fixture' }]) {
    assert.throws(() => api.businessRuntimeConfig({ MOBIUP_DATABASE_ENGINE: 'postgresql', ...extra }));
  }
  passed.push('explicit_selector_rejects_invalid_or_incomplete_pg_without_opening_transport');

  const calls = [], transaction = { dialect: 'postgresql', query: async () => ({ rows: [], changes: 0 }) };
  let closes = 0;
  const database = {
    read: async action => { calls.push('read'); return action(transaction); },
    write: async (action, authority) => {
      calls.push('write');
      if (authority) await authority(transaction);
      const result = await action(transaction);
      if (authority) await authority(transaction);
      return result;
    },
    close: async () => { closes++; },
  };
  const config = api.businessRuntimeConfig({ MOBIUP_DATABASE_ENGINE: 'postgresql',
    MOBIUP_POSTGRES_URL: 'postgresql://fixture.invalid/business_fixture', MOBIUP_POSTGRES_DATABASE: 'business_fixture' });
  let constructed = 0, observedOptions;
  const observer = () => {};
  const runtime = api.createBusinessRuntime(config, { onIdleConnectionError: observer,
    postgres: options => { constructed++; observedOptions = options; return database; },
    get sqlite() { throw new Error('PostgreSQL must not inspect or open SQLite'); },
  });
  assert.equal(constructed, 1);
  assert.equal(observedOptions.expectedDatabase, 'business_fixture');
  assert.equal(observedOptions.onIdleConnectionError, observer);
  assert.equal(runtime.database, database);
  assert.deepEqual(Object.keys(runtime.schemas), api.BUSINESS_DATABASE_KEYS);
  assert.equal(new Set(Object.values(runtime.schemas)).size, 10);
  assert(Object.isFrozen(runtime) && Object.isFrozen(runtime.schemas));
  const result = await api.withBusinessWrite(runtime, async (tx, schemas) => {
    assert.equal(tx, transaction); assert.equal(schemas, runtime.schemas); calls.push('business'); return 17;
  }, async tx => { assert.equal(tx, transaction); calls.push('authority'); });
  assert.equal(result, 17);
  assert.deepEqual(calls, ['write', 'authority', 'business', 'authority']);
  assert.equal(await api.withBusinessRead(runtime, async tx => tx === transaction), true);
  await runtime.close(); assert.equal(closes, 1);
  passed.push('one_injected_pg_transport_and_exact_caller_transaction_authority_lifecycle');

  assert.throws(() => api.createBusinessRuntime({ engine: 'sqlite' }, { onIdleConnectionError: observer }));
  const schemas = { ...api.POSTGRES_BUSINESS_SCHEMAS, application: 'main' };
  const sqlite = api.createBusinessRuntime({ engine: 'sqlite' }, { onIdleConnectionError: observer,
    sqlite: { database, schemas }, postgres: () => { throw new Error('Unexpected PostgreSQL factory'); } });
  schemas.application = 'changed';
  assert.equal(sqlite.schemas.application, 'main');
  assert.throws(() => api.createBusinessRuntime({ engine: 'sqlite' }, { onIdleConnectionError: observer,
    sqlite: { database, schemas: { ...schemas, application: 'main;SELECT' } } }));
  assert.throws(() => api.createBusinessRuntime({ engine: 'sqlite' }, { onIdleConnectionError: observer,
    sqlite: { database, schemas: { application: 'main' } } }));
  passed.push('sqlite_injection_and_complete_immutable_schema_map_without_implicit_attach');
  console.log(JSON.stringify({ passed: true, count: passed.length, cases: passed,
    database_execution: false, production_selector_changed: false }));
} finally { rmSync(directory, { recursive: true, force: true }); }
