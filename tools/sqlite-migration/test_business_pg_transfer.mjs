import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMAS, profileTables, orderFromForeignKeys, inspectLoadOrder, loadRows, targetEvents } from './business_pg_transfer.mjs';

function fixture() {
  const columns = [{ name: 'id', affinity: 'integer', nullable: false }, { name: 'label', affinity: 'text', nullable: true }];
  const tables = Object.fromEntries(SCHEMAS.map(schema => [schema, { sample: {
    columns: ['id', 'label'], rows: 2, max_encoded_row_bytes: 64,
    sorted_row_sha256: '0'.repeat(64), storage_classes: {
      id: { null: 0, integer: 2, real: 0, text: 0, blob: 0 },
      label: { null: 1, integer: 0, real: 0, text: 1, blob: 0 },
    } } }]));
  return { format: 'comenzi-business-typed-source-v1', type_eligible: true, blockers: [],
    encoding: 'typed-length-sha256-sorted-v1', table_count: 10, tables,
    manifest: { version: 'comenzi-business-storage-v1', schemas: SCHEMAS.map(key => ({ key, tables: [{ name: 'sample', columns, primaryKey: ['id'] }], objects: [] })) } };
}
async function* source(profile, order, { wrongCount = false } = {}) {
  yield { kind: 'begin', format: 'comenzi-business-typed-pipe-v1', profile_sha256: 'a'.repeat(64), tables: order.length };
  for (const table of order) {
    yield { kind: 'table', schema: table.schema, table: table.table, columns: table.columns };
    yield { kind: 'row', cells: [['i', '9223372036854775807'], ['t', Buffer.from('0001é').toString('base64')]] };
    yield { kind: 'row', cells: [['i', '-9223372036854775808'], ['n']] };
    yield { kind: 'end_table', schema: table.schema, table: table.table, rows: wrongCount ? 3 : 2 };
  }
  yield { kind: 'end', tables: order.length, profile_sha256: 'a'.repeat(64) };
}

await test('foreign-key order preserves immediate parents and rejects unqualified cycles/scope', () => {
  const tables = profileTables(fixture());
  const fk = { child_schema: 'application', child_table: 'sample', parent_schema: 'sales', parent_table: 'sample', deferrable: false };
  const ordered = orderFromForeignKeys(tables, [fk]);
  assert(ordered.findIndex(t => t.schema === 'sales') < ordered.findIndex(t => t.schema === 'application'));
  assert.throws(() => orderFromForeignKeys(tables, [fk, { ...fk, child_schema: 'sales', parent_schema: 'application' }]));
  assert.throws(() => orderFromForeignKeys(tables, [{ ...fk, parent_schema: 'foreign' }]));
  assert.equal(orderFromForeignKeys(tables, [{ ...fk, child_schema: 'sales', deferrable: true }]).length, 10);
});

await test('load uses parameters, retains int64 strings/NULL and refuses false completion', async () => {
  const profile = fixture(), order = profileTables(profile).reverse(), calls = [], progress = [];
  const client = { async query(sql, parameters) {
    assert(sql.startsWith('INSERT INTO ')); assert(!sql.includes('ON CONFLICT'));
    assert(!sql.includes('0001é')); calls.push({ sql, parameters }); return { rowCount: parameters.length / 2 };
  } };
  const result = await loadRows(client, source(profile, order), profile, 'a'.repeat(64), order,
    { onProgress: event => progress.push(event) });
  assert.equal(result.length, 10); assert.equal(progress.length, 10); assert.equal(calls.length, 10);
  assert.deepEqual(calls[0].parameters, ['9223372036854775807', '0001é', '-9223372036854775808', null]);
  await assert.rejects(loadRows(client, source(profile, order, { wrongCount: true }), profile, 'a'.repeat(64), order));
});

await test('target cursor requires one RR/RO snapshot and emits only explicitly typed rows', async () => {
  const profile = fixture(); let fetched = false, closed = 0;
  const fields = [{ name: 'id', dataTypeID: 20 }, { name: 'label', dataTypeID: 25 }];
  const client = { async query(value) {
    const sql = typeof value === 'string' ? value : value.text;
    if (sql.startsWith('SELECT current_setting')) return { rows: [{ isolation: 'repeatable read', readonly: 'on' }] };
    if (sql.startsWith('DECLARE')) { fetched = false; return {}; }
    if (sql.startsWith('FETCH')) { const rows = fetched ? [] : [['9223372036854775807', '0001é'], ['-9223372036854775808', null]]; fetched = true; return { fields, rows }; }
    if (sql.startsWith('CLOSE')) { closed += 1; return {}; }
    throw new Error('Unexpected SQL');
  } };
  const output = []; for await (const event of targetEvents(client, profile, 'a'.repeat(64))) output.push(event);
  assert.equal(closed, 10); assert.equal(output.filter(x => x.kind === 'row').length, 20);
  assert.deepEqual(output.find(x => x.kind === 'row').cells, [['i', '9223372036854775807'], ['t', Buffer.from('0001é').toString('base64')]]);
  const unsafe = { async query() { return { rows: [{ isolation: 'read committed', readonly: 'off' }] }; } };
  await assert.rejects(async () => { for await (const event of targetEvents(unsafe, profile, 'a'.repeat(64))) void event; });
});

await test('actual empty-target NOT NULL is checked against all source rows before any insert', async () => {
  const profile = fixture(); let reads = 0;
  function client(nullable) { return { async query(input) {
    const sql = typeof input === 'string' ? input : input.text;
    assert(!sql.includes('INSERT'));
    if (sql.includes('a.attgenerated')) return { rows: SCHEMAS.flatMap(schema => [
      { schema, table: 'sample', name: 'id', generated: '', identity: '', nullable: false },
      { schema, table: 'sample', name: 'label', generated: '', identity: '', nullable },
    ]) };
    if (sql.includes("k.contype='f'")) return { rows: [] };
    reads += 1;
    return { rows: [], fields: [{ name: 'id', dataTypeID: 20 }, { name: 'label', dataTypeID: 25 }] };
  } }; }
  await assert.rejects(inspectLoadOrder(client(false), profile), /Source NULL values conflict/);
  assert.equal(reads, 0);
  assert.equal((await inspectLoadOrder(client(true), profile)).order.length, 10);
  for (const schema of SCHEMAS) profile.tables[schema].sample.storage_classes.label =
    { null: 0, integer: 0, real: 0, text: 2, blob: 0 };
  assert.equal((await inspectLoadOrder(client(false), profile)).order.length, 10);
  profile.tables.sales.sample.storage_classes.label.null = 1;
  assert.throws(() => profileTables(profile), /all-row storage class evidence differs/);
});
