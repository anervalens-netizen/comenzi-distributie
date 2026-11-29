/** Owner-side transfer primitives. Caller owns one client/transaction and credentials. */
import { canonicalJson, identifier, logicalRowLimit, parameter, pgCell, requireValue, ROW_BUDGET,
  validatePgFields, validateStorageColumn, parseAccuracyJson, ACCURACY_LABELS, ACCURACY_CODEC } from './business_pg_wire.mjs';

export const SCHEMAS = ['application', 'sales', 'usage', 'history', 'vodafone_ledger', 'vodafone_report',
  'digi_ledger', 'digi_report', 'partner_activity', 'vodafone_focus'];
const tableKey = (schema, table) => schema + '.' + table;
const relation = (schema, table) => identifier(schema) + '.' + identifier(table);
const same = (a, b) => canonicalJson(a) === canonicalJson(b);

export function profileTables(profile) {
  requireValue(profile.format === 'comenzi-business-typed-source-v1' && profile.type_eligible === true &&
    Array.isArray(profile.blockers) && profile.blockers.length === 0 &&
    profile.encoding === 'typed-length-sha256-sorted-v1', 'Source typed profile is not eligible');
  requireValue(same(profile.manifest.schemas.map(s => s.key), SCHEMAS), 'Source schema scope/order differs');
  requireValue(profile.row_budgets == null || same(profile.row_budgets, ROW_BUDGET), 'Unreviewed source row budget');
  const result = [], keys = new Set();
  for (const schema of profile.manifest.schemas) for (const table of schema.tables) {
    identifier(schema.key); identifier(table.name);
    requireValue(Array.isArray(table.columns) && table.columns.length > 0 && table.columns.length <= 2000,
      'Invalid source column scope');
    const names = new Set();
    for (const column of table.columns) {
      identifier(column.name);
      validateStorageColumn(column, schema.key, table.name);
      requireValue(!names.has(column.name) && ['integer', 'real', 'text', 'blob'].includes(column.affinity) &&
        typeof column.nullable === 'boolean', 'Invalid source column contract');
      names.add(column.name);
    }
    const key = tableKey(schema.key, table.name);
    requireValue(!keys.has(key), 'Duplicate source relation'); keys.add(key);
    const expected = profile.tables[schema.key][table.name];
    requireValue(same(expected.columns, table.columns.map(c => c.name)) && Number.isSafeInteger(expected.rows) && expected.rows >= 0 &&
      Number.isSafeInteger(expected.max_encoded_row_bytes) && expected.max_encoded_row_bytes >= 0 &&
      expected.max_encoded_row_bytes <= (profile.row_budgets ? logicalRowLimit(schema.key, table.name) : 32 * 1024 ** 2),
      'Source row/column bound differs');
    for (const column of table.columns) {
      const classes = expected.storage_classes[column.name];
      requireValue(classes && same(Object.keys(classes).sort(), ['blob', 'integer', 'null', 'real', 'text']) &&
        Object.values(classes).every(count => Number.isSafeInteger(count) && count >= 0) &&
        Object.values(classes).reduce((sum, count) => sum + count, 0) === expected.rows,
        'Source all-row storage class evidence differs');
    }
    const coded = table.columns.filter(c => Object.hasOwn(c, 'storageCodec'));
    requireValue(same(Object.keys(expected.codec_domains ?? {}), coded.map(c => c.name)), 'Source codec evidence scope differs');
    for (const column of coded) {
      const domain = expected.codec_domains[column.name], counts = expected.storage_classes[column.name];
      requireValue(domain && domain.storageCodec === ACCURACY_CODEC && domain.invalid === 0 && counts.integer === 0 && counts.blob === 0 &&
        same(Object.keys(domain.labels).sort(), [...ACCURACY_LABELS].sort()) &&
        Object.values(domain.labels).every(n => Number.isSafeInteger(n) && n >= 0) &&
        Object.values(domain.labels).reduce((sum, n) => sum + n, 0) === counts.text, 'Source codec domain evidence differs');
    }
    result.push({ schema: schema.key, table: table.name, columns: table.columns, expected });
  }
  requireValue(result.length === profile.table_count && result.length > 0, 'Source table count differs');
  return result;
}

export function orderFromForeignKeys(tables, foreignKeys) {
  const byKey = new Map(tables.map(t => [tableKey(t.schema, t.table), t]));
  const parents = new Map([...byKey.keys()].map(key => [key, new Set()]));
  for (const key of foreignKeys) {
    const child = tableKey(key.child_schema, key.child_table), parent = tableKey(key.parent_schema, key.parent_table);
    requireValue(byKey.has(child) && byKey.has(parent), 'Foreign key crosses the declared business table scope');
    requireValue(typeof key.deferrable === 'boolean', 'Foreign key deferrability differs');
    if (!key.deferrable) parents.get(child).add(parent);
  }
  const result = [];
  while (parents.size) {
    const ready = [...parents].filter(([, dependencies]) => dependencies.size === 0).map(([key]) => key).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    requireValue(ready.length > 0, 'Immediate FK cycle requires an explicit domain load contract');
    for (const key of ready) {
      result.push(byKey.get(key)); parents.delete(key);
      for (const dependencies of parents.values()) dependencies.delete(key);
    }
  }
  return result;
}

export async function inspectLoadOrder(client, profile) {
  const tables = profileTables(profile);
  const names = tables.map(t => tableKey(t.schema, t.table));
  const columns = await client.query(`SELECT n.nspname AS schema,c.relname AS table,a.attname AS name,
    a.attgenerated AS generated,a.attidentity AS identity,NOT a.attnotnull AS nullable
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
    WHERE a.attnum>0 AND NOT a.attisdropped AND (n.nspname||'.'||c.relname)=ANY($1::text[])
    ORDER BY n.nspname,c.relname,a.attnum`, [names]);
  for (const table of tables) {
    const actual = columns.rows.filter(c => c.schema === table.schema && c.table === table.table);
    requireValue(same(actual.map(c => c.name).sort(), table.columns.map(c => c.name).sort()) &&
      actual.every(c => c.generated === '' && ['', 'd'].includes(c.identity)),
      'Target columns contain missing, extra or generated fields');
    for (const column of actual) {
      requireValue(typeof column.nullable === 'boolean', 'Target nullability evidence is missing');
      requireValue(column.nullable || table.expected.storage_classes[column.name].null === 0,
        'Source NULL values conflict with the actual target NOT NULL constraint: ' + table.schema + '.' + table.table + '.' + column.name);
    }
  }
  const foreignKeys = await client.query(`SELECT cn.nspname AS child_schema,c.relname AS child_table,
    pn.nspname AS parent_schema,p.relname AS parent_table,k.condeferrable AS deferrable
    FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid=k.conrelid
    JOIN pg_catalog.pg_namespace cn ON cn.oid=c.relnamespace
    JOIN pg_catalog.pg_class p ON p.oid=k.confrelid JOIN pg_catalog.pg_namespace pn ON pn.oid=p.relnamespace
    WHERE k.contype='f' AND (cn.nspname||'.'||c.relname)=ANY($1::text[])
    ORDER BY cn.nspname,c.relname,k.conname`, [names]);
  const order = orderFromForeignKeys(tables, foreignKeys.rows);
  const nativeColumns = [];
  for (const table of order) {
    const sql = 'SELECT ' + table.columns.map(c => identifier(c.name)).join(',') + ' FROM ' + relation(table.schema, table.table);
    const existing = await client.query({ text: sql + ' LIMIT 1', rowMode: 'array' });
    validatePgFields(existing.fields, table.columns, table.schema, table.table);
    requireValue(existing.rows.length === 0, 'Target business table is not empty');
    nativeColumns.push({ schema: table.schema, table: table.table,
      fields: existing.fields.map(f => ({ name: f.name, oid: f.dataTypeID })) });
  }
  return { order, foreignKeys: foreignKeys.rows, nativeColumns, columnDefinitions: columns.rows };
}

export async function loadRows(client, iterable, profile, profileSha256, orderedTables, { onProgress = async () => {} } = {}) {
  const all = profileTables(profile);
  const expectedKeys = new Set(all.map(t => tableKey(t.schema, t.table)));
  requireValue(orderedTables.length === all.length && new Set(orderedTables.map(t => tableKey(t.schema, t.table))).size === all.length &&
    orderedTables.every(t => expectedKeys.has(tableKey(t.schema, t.table))), 'Invalid load order');
  const iterator = iterable[Symbol.asyncIterator]();
  async function next() { const value = await iterator.next(); requireValue(!value.done, 'Source pipe ended early'); return value.value; }
  requireValue(same(await next(), { kind: 'begin', format: 'comenzi-business-typed-pipe-v1', profile_sha256: profileSha256,
    tables: all.length }), 'Source pipe header differs');
  const counts = [];
  for (const table of orderedTables) {
    requireValue(same(await next(), { kind: 'table', schema: table.schema, table: table.table, columns: table.columns }),
      'Source table order or column contract differs');
    const columnSql = table.columns.map(c => identifier(c.name)).join(',');
    let pending = [], bytes = 0, count = 0;
    const maxRows = Math.min(256, Math.floor(60000 / table.columns.length));
    async function flush() {
      if (!pending.length) return;
      const parameters = pending.flat();
      const tuples = pending.map((row, r) => '(' + row.map((_, c) => '$' + (r * table.columns.length + c + 1) + (table.columns[c].storageCodec ? '::json' : '')).join(',') + ')').join(',');
      const query = 'INSERT INTO ' + relation(table.schema, table.table) + '(' + columnSql + ') VALUES ' + tuples;
      const result = await client.query(query, parameters);
      requireValue(result.rowCount === pending.length, 'Inserted row count differs');
      pending = []; bytes = 0;
    }
    for (;;) {
      const event = await next();
      if (event.kind !== 'row') {
        requireValue(same(event, { kind: 'end_table', schema: table.schema, table: table.table, rows: count }) &&
          count === table.expected.rows, 'Source table completion/count differs');
        await flush(); break;
      }
      requireValue(same(Object.keys(event).sort(), ['cells', 'kind']) && Array.isArray(event.cells) &&
        event.cells.length === table.columns.length, 'Source row shape differs');
      const row = event.cells.map((cell, index) => parameter(cell, table.columns[index], table.schema, table.table));
      const logicalBytes = event.cells.reduce((sum, [kind, value]) => sum + 9 + (kind === 'n' ? 0 :
        kind === 'r' ? 8 : kind === 'i' ? value.length : value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0)), 0);
      requireValue(logicalBytes <= (profile.row_budgets ? logicalRowLimit(table.schema, table.table) : 32 * 1024 ** 2),
        'Typed source row exceeds its table budget');
      const rowBytes = Buffer.byteLength(JSON.stringify(event));
      if (pending.length && (pending.length >= maxRows || bytes + rowBytes > 2 * 1024 ** 2)) await flush();
      pending.push(row); bytes += rowBytes; count += 1;
      if (bytes >= 2 * 1024 ** 2) await flush(); // Release an oversized row before reading the next one.
      requireValue(count <= table.expected.rows, 'Source row count exceeds the sealed profile');
    }
    counts.push({ schema: table.schema, table: table.table, rows: count });
    await onProgress({ phase: 'copied_in_transaction', schema: table.schema, table: table.table, rows: count });
  }
  requireValue(same(await next(), { kind: 'end', tables: all.length, profile_sha256: profileSha256 }), 'Source completion differs');
  requireValue((await iterator.next()).done === true, 'Unexpected source output after completion');
  return counts;
}

/** Caller must hold one REPEATABLE READ READ ONLY transaction on this client. */
export async function* targetEvents(client, profile, profileSha256, { onProgress = async () => {} } = {}) {
  const settings = await client.query("SELECT current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS readonly");
  requireValue(settings.rows.length === 1 && settings.rows[0].isolation === 'repeatable read' && settings.rows[0].readonly === 'on',
    'Target verification requires one repeatable-read read-only transaction');
  const tables = profileTables(profile);
  yield { kind: 'begin', format: 'comenzi-business-typed-pipe-v1', profile_sha256: profileSha256, tables: tables.length };
  for (const table of tables) {
    const select = 'SELECT ' + table.columns.map(c => identifier(c.name)).join(',') + ' FROM ' + relation(table.schema, table.table);
    await client.query('DECLARE comenzi_migration_rows NO SCROLL CURSOR FOR ' + select);
    let count = 0;
    let queryTypes;
    if (table.columns.some(column => Object.hasOwn(column, 'storageCodec'))) {
      const { default: pg } = await import('pg');
      queryTypes = { getTypeParser: (oid, format) => oid === 114 ? parseAccuracyJson : pg.types.getTypeParser(oid, format) };
    }
    try {
      yield { kind: 'table', schema: table.schema, table: table.table, columns: table.columns };
      const perFetch = Math.max(1, Math.min(1000, Math.floor(4 * 1024 ** 2 / Math.max(1, table.expected.max_encoded_row_bytes))));
      for (;;) {
        const result = await client.query({ text: 'FETCH FORWARD ' + perFetch + ' FROM comenzi_migration_rows', rowMode: 'array', ...(queryTypes ? { types: queryTypes } : {}) });
        validatePgFields(result.fields, table.columns, table.schema, table.table);
        if (!result.rows.length) break;
        for (const row of result.rows) {
          requireValue(row.length === table.columns.length, 'Target row width differs');
          yield { kind: 'row', cells: row.map((value, index) => pgCell(value, table.columns[index], result.fields[index].dataTypeID, table.schema, table.table)) };
          count += 1;
        }
      }
    } finally { await client.query('CLOSE comenzi_migration_rows'); }
    yield { kind: 'end_table', schema: table.schema, table: table.table, rows: count };
    await onProgress({ phase: 'target_rows_read', schema: table.schema, table: table.table, rows: count });
  }
  yield { kind: 'end', tables: tables.length, profile_sha256: profileSha256 };
}
