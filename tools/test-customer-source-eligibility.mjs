// Pure source-snapshot checks. Every database is newly created in memory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildSync } from 'esbuild';
import { countyAffinityCases } from './customer-county-affinity-contract.mjs';

mkdirSync('work', { recursive: true });
const folder = mkdtempSync(resolve('work/customer-source-eligibility-'));
const cases = [];
const files = [
  'lib/customer-snapshot-eligibility.ts',
  'lib/customer-membership-json.ts',
  'tools/test-customer-source-eligibility.mjs',
  'tools/customer-county-affinity-contract.mjs',
];
const sources = Object.fromEntries(
  files.map((path) => [
    path,
    createHash('sha256').update(readFileSync(path)).digest('hex'),
  ]),
);
const sql = `SELECT c.id,c.warehouse_id,c.data,c.active,typeof(c.id) AS id_type,
  hex(c.id) AS id_hex,hex(c.warehouse_id) AS warehouse_id_hex,hex(c.data) AS data_hex,
  typeof(c.warehouse_id) AS warehouse_id_type,typeof(c.data) AS data_type,typeof(c.active) AS active_type,
  EXISTS(SELECT 1 FROM location_county_overrides o WHERE o.kind='customer' AND o.id=c.id) AS has_county_override
  FROM customers c ORDER BY c.id COLLATE BINARY`;
// Preserve the native fixture bytes before invoking the pure source inspector.
// Node 22's SQLite text decoder otherwise truncates an invalid source at NUL.
function* sourceRows(statement) {
  for (const row of statement.iterate()) {
    for (const field of ['id', 'warehouse_id', 'data'])
      if (row[field + '_type'] === 'text')
        row[field] = Buffer.from(row[field + '_hex'], 'hex').toString('utf8');
    yield row;
  }
}
const open = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE customers(id TEXT NOT NULL PRIMARY KEY,warehouse_id TEXT NOT NULL,data TEXT NOT NULL,active INTEGER NOT NULL);
    CREATE TABLE location_county_overrides(kind TEXT,id TEXT,county TEXT,PRIMARY KEY(kind,id));`);
  return db;
};
let api;
const test = async (id, action) => {
  assert(!cases.some((value) => value.id === id));
  const observation = await action();
  cases.push({ id, passed: true, observation });
};
try {
  const out = join(folder, 'eligibility.mjs');
  buildSync({
    entryPoints: ['lib/customer-snapshot-eligibility.ts'],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'silent',
  });
  api = await import(pathToFileURL(out));
  const inputs = [
    ['raw-duplicates', ' {"n":1.0,"n":2,"warehouseIds":["b","a","b"]} ', null],
    ['int64-address', '{"address":9223372036854775807}', null],
    ['real-address', '{"address":1.0}', null],
    [
      'integer-membership',
      '{"warehouseIds":[9223372036854775807,true,false,null,{"n":1.0}]}',
      null,
    ],
    ['object-membership', '{"warehouseIds":{"x":"a","y":1}}', null],
    ['embedded-membership', '{"warehouseIds":"[\\"a\\",1]"}', null],
    ['root-array', '[1,2]', null],
    ['root-null', 'null', null],
    ['first-county-text', '{"county":"A","county":1.0}', null],
    [
      'first-county-real',
      '{"county":1.0,"county":"A"}',
      'county_real_text_affinity',
    ],
    [
      'real-membership',
      '{"warehouseIds":[1.0]}',
      'membership_sqlite_real_text_cast',
    ],
    [
      'negative-zero-membership',
      '{"warehouseIds":[-0.0]}',
      'membership_sqlite_real_text_cast',
    ],
    [
      'int64-overflow-membership',
      '{"warehouseIds":[9223372036854775808]}',
      'membership_sqlite_real_text_cast',
    ],
    [
      'first-membership-real',
      '{"warehouseIds":[1.0],"warehouseIds":["a"]}',
      'membership_sqlite_real_text_cast',
    ],
    [
      'first-membership-text',
      '{"warehouseIds":["a"],"warehouseIds":[1.0]}',
      null,
    ],
    [
      'bare-membership',
      '{"warehouseIds":"a"}',
      'membership_embedded_membership_not_strict',
    ],
    [
      'nul-membership',
      '{"warehouseIds":["a\\u0000b"]}',
      'decoded_json_unicode',
    ],
    [
      'nested-string-nul',
      JSON.stringify({ warehouseIds: JSON.stringify(['a\0b']) }),
      'decoded_json_unicode',
    ],
    [
      'embedded-object-value-nul',
      JSON.stringify({ warehouseIds: JSON.stringify([{ value: 'a\0b' }]) }),
      'decoded_json_unicode',
    ],
    [
      'embedded-object-value-unpaired-surrogate',
      JSON.stringify({ warehouseIds: JSON.stringify([{ value: '\ud800' }]) }),
      'decoded_json_unicode',
    ],
    [
      'embedded-object-key-nul',
      JSON.stringify({ warehouseIds: JSON.stringify({ ['a\0b']: 'safe' }) }),
      'decoded_json_unicode',
    ],
    [
      'embedded-object-escaped-literals',
      JSON.stringify({
        warehouseIds: JSON.stringify([{ ['a\\u0000b']: 'a\\u0000b\\ud800' }]),
      }),
      null,
    ],
    [
      'first-embedded-member-safe',
      '{"warehouseIds":' +
        JSON.stringify(JSON.stringify(['safe'])) +
        ',"warehouseIds":' +
        JSON.stringify(JSON.stringify([{ value: 'a\0b' }])) +
        '}',
      null,
    ],
    [
      'first-embedded-member-unsafe',
      '{"warehouseIds":' +
        JSON.stringify(JSON.stringify([{ value: 'a\0b' }])) +
        ',"warehouseIds":' +
        JSON.stringify(JSON.stringify(['safe'])) +
        '}',
      'decoded_json_unicode',
    ],
    ['unrelated-nul', '{"metadata":"\\u0000"}', 'decoded_json_unicode'],
    ['unpaired-surrogate', '{"metadata":"\\ud800"}', 'decoded_json_unicode'],
    ['paired-surrogate', '{"metadata":"\\ud83d\\ude80"}', null],
    ['json5', '{county:"A",}', 'source_json_not_strict'],
    ['malformed', 'not json', 'source_json_not_strict'],
    [
      'excess-depth',
      '['.repeat(1001) + '0' + ']'.repeat(1001),
      'nesting_limit',
    ],
    ['maximum-depth', '['.repeat(1000) + '0' + ']'.repeat(1000), null],
    ['address-overflow', '{"address":1e999}', 'json_numeric_range'],
    ['city-underflow', '{"city":1e-999}', 'json_numeric_range'],
    ['zero-tiny-exponent', '{"city":0e-999}', null],
    ['county-real-no-override', '{"county":1.0}', null, false],
  ];
  for (const [name, raw, reason, county = true] of inputs)
    await test('customer.source.' + name, async () => {
      const db = open();
      try {
        db.prepare('INSERT INTO customers VALUES(?,?,?,?)').run(
          'synthetic',
          'outside-scope',
          raw,
          0,
        );
        if (county)
          db.prepare('INSERT INTO location_county_overrides VALUES(?,?,?)').run(
            'customer',
            'synthetic',
            'A',
          );
        const statement = db.prepare(sql);
        statement.setReadBigInts(true);
        const before = db
          .prepare('SELECT hex(data) AS bytes FROM customers')
          .get().bytes;
        const result = await api.inspectCustomerSourceSnapshot(
          sourceRows(statement),
        );
        assert.equal(result.eligible, reason === null);
        assert.equal(result.rowCount, 1);
        assert.equal(result.inactiveRowCount, 1);
        assert.deepEqual(
          result.failures,
          reason === null ? [] : [{ ordinal: 1, reason }],
        );
        assert.equal(
          db.prepare('SELECT hex(data) AS bytes FROM customers').get().bytes,
          before,
        );
        return result;
      } finally {
        db.close();
      }
    });
  for (const input of countyAffinityCases)
    await test('customer.source.native-county.' + input.name, async () => {
      const row = {
        id: 'synthetic',
        warehouse_id: 'a',
        data: '{"county":' + input.literal + '}',
        active: 0,
        id_type: 'text',
        warehouse_id_type: 'text',
        data_type: 'text',
        active_type: 'integer',
      };
      const result = api.customerSourceEligibility(row, true);
      assert.equal(result.eligible, input.type !== 'real');
      assert.equal(
        result.reason,
        input.type === 'real' ? 'county_real_text_affinity' : null,
      );
      return {
        nativeType: input.type,
        nativeCastText: input.castText,
        ...result,
      };
    });
  for (const [name, field, value, reason] of [
    ['blob-data', 'data', new Uint8Array([123, 125]), 'source_column_type'],
    ['real-active', 'active', 1.5, 'source_column_type'],
    ['text-active', 'active', 'not integer', 'source_column_type'],
    ['unsafe-integer', 'active', 9007199254740992n, 'source_integer_range'],
    ['nul-id', 'id', 'a\0b', 'source_text_unicode'],
    ['nul-warehouse', 'warehouse_id', 'a\0b', 'source_text_unicode'],
  ])
    await test('customer.source.columns.' + name, async () => {
      const db = open();
      try {
        const row = {
          id: 'synthetic',
          warehouse_id: 'a',
          data: '{}',
          active: 0,
          [field]: value,
        };
        db.prepare('INSERT INTO customers VALUES(?,?,?,?)').run(
          row.id,
          row.warehouse_id,
          row.data,
          row.active,
        );
        const statement = db.prepare(sql);
        statement.setReadBigInts(true);
        const result = await api.inspectCustomerSourceSnapshot(
          sourceRows(statement),
        );
        assert.deepEqual(result.failures, [{ ordinal: 1, reason }]);
        return result;
      } finally {
        db.close();
      }
    });
  await test('customer.source.complete-single-pass-includes-late-inactive-failure', async () => {
    const db = open();
    try {
      const insert = db.prepare('INSERT INTO customers VALUES(?,?,?,?)');
      for (let i = 0; i < 1000; i++)
        insert.run(String(i).padStart(4, '0'), 'unrelated', '{}', i % 2);
      insert.run('zz-invalid', 'never-in-scope', '{"warehouseIds":[1.0]}', 0);
      let enumerations = 0,
        rows = 0;
      const native = db.prepare(sql);
      native.setReadBigInts(true);
      const iterator = {
        *[Symbol.iterator]() {
          enumerations++;
          for (const row of sourceRows(native)) {
            rows++;
            yield row;
          }
        },
      };
      const result = await api.inspectCustomerSourceSnapshot(iterator);
      assert.equal(enumerations, 1);
      assert.equal(rows, 1001);
      assert.equal(result.rowCount, 1001);
      assert.equal(result.inactiveRowCount, 501);
      assert.deepEqual(result.failures, [
        { ordinal: 1001, reason: 'membership_sqlite_real_text_cast' },
      ]);
      return { enumerations, ...result };
    } finally {
      db.close();
    }
  });
  await test('customer.source.missing-native-override-observation-refuses', async () => {
    await assert.rejects(
      api.inspectCustomerSourceSnapshot([
        {
          id: 'a',
          warehouse_id: 'a',
          data: '{}',
          active: 1,
          id_type: 'text',
          warehouse_id_type: 'text',
          data_type: 'text',
          active_type: 'integer',
        },
      ]),
      /Missing native/,
    );
  });
  console.log(
    JSON.stringify({
      kind: 'customer-source-eligibility',
      passed: true,
      node: process.version,
      sqlite: process.versions.sqlite,
      caseCount: cases.length,
      cases,
      sources,
      postgresExecuted: false,
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      kind: 'customer-source-eligibility',
      passed: false,
      cases,
      sources,
      error: { name: error.name, message: error.message },
      postgresExecuted: false,
    }),
  );
  process.exitCode = 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
