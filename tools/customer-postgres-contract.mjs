// Target-only behavior, ACL and activation checks against an already isolated
// PostgreSQL fixture. No connection, role creation, external path or selector.
import assert from 'node:assert/strict';
import { countyAffinityCases } from './customer-county-affinity-contract.mjs';
import {
  consumerCandidateInputs,
  consumerCandidateIds,
} from './customer-storage-contract.mjs';

export async function runCustomerPostgresContract(
  api,
  { client, plan, names, onCase = () => {} },
) {
  const q = (value) => '"' + value.replaceAll('"', '""') + '"';
  const s = q(names.schema),
    table = (name) => s + '.' + q(name);
  const results = [];
  const acl = plan.activateStatements.at(-2),
    triggerGuard = plan.activateStatements.at(-1);
  const copyGuard = plan.activateStatements.find((sql) =>
    sql.startsWith('DO $customer_copy$'),
  );
  assert(
    acl.startsWith('DO $customer_acl$') &&
      triggerGuard.startsWith('DO $customer_triggers$') &&
      copyGuard,
  );
  const rows = async (sql, values = []) =>
    (await client.query(sql, values)).rows;
  const number = api.safeSqlInteger;
  let savepoint = 0;
  const refused = async (action, code = '42501') => {
    const name = 'refused_' + ++savepoint;
    await client.query('SAVEPOINT ' + name);
    let actual;
    try {
      await assert.rejects(action, (error) => {
        actual = { code: error.code, message: error.message };
        return Array.isArray(code)
          ? code.includes(error.code)
          : error.code === code;
      });
    } finally {
      await client.query('ROLLBACK TO ' + name);
      await client.query('RELEASE ' + name);
    }
    return actual;
  };
  const guards = async () => {
    for (const sql of [
      plan.activateStatements[0],
      plan.activateStatements[1],
      acl,
      triggerGuard,
    ])
      await client.query(sql);
  };
  const test = async (id, action) => {
    assert(!results.some((value) => value.id === id));
    await client.query('BEGIN');
    try {
      const observations = await action();
      const record = { id, passed: true, observations };
      results.push(record);
      await Promise.resolve(onCase(record));
    } catch (error) {
      const record = {
        id,
        passed: false,
        error: { name: error.name, code: error.code, message: error.message },
      };
      results.push(record);
      await Promise.resolve(onCase(record));
      error.customerPostgresEvidence = results;
      throw error;
    } finally {
      await client.query('ROLLBACK');
    }
  };
  const role = async (value) => client.query('SET LOCAL ROLE ' + q(value));
  const generations = async () =>
    (
      await rows(`SELECT data_revision,scope_revision,
    (SELECT revision FROM ${table('crm_directory_revision')}) AS crm_revision FROM ${table('portfolio_revision')}`)
    )[0];
  const insert = (raw = '{}', active = 1) =>
    client.query(
      `INSERT INTO ${table('customers')} VALUES('customer','warehouse-a',$1,$2)`,
      [raw, active],
    );
  const override = (county = 'Override') =>
    client.query(
      `INSERT INTO ${table('location_county_overrides')} VALUES('customer','customer',$1)`,
      [county],
    );

  await test('customer.pg.roles.real-object-and-function-inventory', async () => {
    await guards();
    const triggers = await rows(
      `SELECT c.relname,t.tgname,t.tgtype,t.tgenabled FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname IN ('customers','partner_profiles') AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`,
      [names.schema],
    );
    assert.equal(triggers.filter((x) => x.relname === 'customers').length, 13);
    assert.equal(
      triggers.filter((x) => x.relname === 'partner_profiles').length,
      3,
    );
    const guard = await rows(
      `SELECT a.attname,t.typname FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
      WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [table('_customer_trigger_guard')],
    );
    assert.deepEqual(guard, [
      { attname: 'backend_pid', typname: 'int4' },
      { attname: 'transaction_id', typname: 'xid8' },
      { attname: 'trigger_name', typname: 'text' },
    ]);
    return { triggers, guard };
  });
  for (const [label, who, sql] of [
    [
      'reader-customer-write',
      names.readerRole,
      `INSERT INTO ${table('customers')} VALUES('bad','a','{}',1)`,
    ],
    [
      'writer-delete-customer',
      names.writerRole,
      `DELETE FROM ${table('customers')}`,
    ],
    [
      'writer-delete-profile',
      names.writerRole,
      `DELETE FROM ${table('partner_profiles')}`,
    ],
    [
      'writer-override',
      names.writerRole,
      `INSERT INTO ${table('location_county_overrides')} VALUES('customer','bad','A')`,
    ],
    [
      'writer-alias',
      names.writerRole,
      `INSERT INTO ${table('customer_identity_aliases')} VALUES(NULL,'bad','{}')`,
    ],
    [
      'writer-crm-generation',
      names.writerRole,
      `UPDATE ${table('crm_directory_revision')} SET revision=1`,
    ],
    [
      'writer-guard-read',
      names.writerRole,
      `SELECT * FROM ${table('_customer_trigger_guard')}`,
    ],
    [
      'writer-guard-insert',
      names.writerRole,
      `INSERT INTO ${table('_customer_trigger_guard')} VALUES(pg_backend_pid(),pg_current_xact_id(),'repair_customer_update')`,
    ],
    [
      'writer-guard-truncate',
      names.writerRole,
      `TRUNCATE ${table('_customer_trigger_guard')}`,
    ],
    [
      'reader-guard',
      names.readerRole,
      `SELECT * FROM ${table('_customer_trigger_guard')}`,
    ],
    [
      'foreign-guard',
      names.foreignRole,
      `SELECT * FROM ${table('_customer_trigger_guard')}`,
    ],
    [
      'writer-private-function',
      names.writerRole,
      `SELECT ${table('_customer_set_county')}('{}','A')`,
    ],
    [
      'reader-private-function',
      names.readerRole,
      `SELECT ${table('_customer_county_distinct')}('{}','A')`,
    ],
    [
      'writer-private-membership-check',
      names.writerRole,
      `SELECT ${table('_customer_check_membership')}(ARRAY['{','}'])`,
    ],
    [
      'writer-disable-trigger',
      names.writerRole,
      `ALTER TABLE ${table('customers')} DISABLE TRIGGER customer_60_county_update`,
    ],
  ])
    await test('customer.pg.acl.denies.' + label, async () =>
      refused(async () => {
        await role(who);
        await client.query(sql);
      }),
    );

  for (const [label, mutation] of [
    [
      'public-guard-select',
      `GRANT SELECT ON ${table('_customer_trigger_guard')} TO PUBLIC`,
    ],
    [
      'writer-guard-column',
      `GRANT SELECT(backend_pid) ON ${table('_customer_trigger_guard')} TO ${q(names.writerRole)}`,
    ],
    [
      'foreign-private-function',
      `GRANT EXECUTE ON FUNCTION ${table('_customer_set_county')}(text,text) TO ${q(names.foreignRole)}`,
    ],
    [
      'writer-extra-delete',
      `GRANT DELETE ON ${table('customers')} TO ${q(names.writerRole)}`,
    ],
    [
      'reader-inherited-writer',
      `GRANT ${q(names.writerRole)} TO ${q(names.readerRole)}`,
    ],
    [
      'foreign-owner-membership',
      `GRANT ${q(names.ownerRole)} TO ${q(names.foreignRole)}`,
    ],
    [
      'private-function-search-path',
      `ALTER FUNCTION ${table('_customer_set_county')}(text,text) SET search_path=public`,
    ],
    [
      'private-function-invoker',
      `ALTER FUNCTION ${table('_customer_set_county')}(text,text) SECURITY INVOKER`,
    ],
    [
      'guard-owner',
      `ALTER TABLE ${table('_customer_trigger_guard')} OWNER TO ${q(names.foreignRole)}`,
    ],
    [
      'disabled-trigger',
      `ALTER TABLE ${table('customers')} DISABLE TRIGGER customer_60_county_update`,
    ],
    [
      'changed-trigger-column-event',
      `CREATE OR REPLACE TRIGGER customer_50_alias_update AFTER UPDATE OF data ON ${table('customers')}
       FOR EACH ROW EXECUTE FUNCTION ${table('_customer_repair_alias')}()`,
    ],
  ])
    await test('customer.pg.acl.activation-refuses.' + label, async () => {
      await client.query(mutation);
      return refused(guards);
    });

  for (const input of countyAffinityCases)
    await test('customer.pg.county-affinity.' + input.name, async () => {
      const raw = '{"county":' + input.literal + '}';
      await override(input.county);
      const before = await generations();
      if (input.type === 'real') {
        const comparison = await refused(
          () =>
            client.query(
              `SELECT ${table('_customer_county_distinct')}($1,$2)`,
              [raw, input.county],
            ),
          '22023',
        );
        const write = await refused(() => insert(raw), '22023');
        assert.deepEqual(await rows(`SELECT * FROM ${table('customers')}`), []);
        assert.deepEqual(await generations(), before);
        assert.deepEqual(
          await rows(`SELECT * FROM ${table('_customer_trigger_guard')}`),
          [],
        );
        return {
          native: input,
          targetDisposition: 'explicitly-ineligible-real-to-text',
          comparison,
          write,
        };
      }
      const comparison = (
        await rows(
          `SELECT ${table('_customer_county_distinct')}($1,$2) AS distinct_value`,
          [raw, input.county],
        )
      )[0];
      assert.equal(comparison.distinct_value, input.distinct);
      await insert(raw);
      const stored = (await rows(`SELECT data FROM ${table('customers')}`))[0]
          .data,
        after = await generations();
      assert.equal(stored, input.stored);
      assert.equal(
        number(after.data_revision) - number(before.data_revision),
        input.delta,
      );
      assert.equal(
        number(after.crm_revision) - number(before.crm_revision),
        input.delta,
      );
      return {
        native: input,
        targetDisposition: 'exact-native-comparison',
        comparison,
        stored,
        before,
        after,
      };
    });

  for (const [label, raw, county] of [
    ['inactive-malformed', 'not json', false],
    ['inactive-json5', '{county:"A",}', false],
    ['inactive-real-membership', '{"warehouseIds":[1.0]}', false],
    ['inactive-embedded-real-membership', '{"warehouseIds":"[1.0]"}', false],
    [
      'inactive-malformed-embedded-membership',
      '{"warehouseIds":"bare"}',
      false,
    ],
    ['inactive-real-county', '{"county":1.0}', true],
    ['inactive-excess-depth', '['.repeat(1001) + '0' + ']'.repeat(1001), false],
  ])
    await test('customer.pg.copy-every-row.' + label, async () => {
      await insert(raw, 0);
      if (county) await override();
      return refused(
        () => client.query(copyGuard),
        ['23514', '22023', '22003'],
      );
    });
  await test('customer.pg.text.nul-membership-is-explicitly-ineligible', async () => {
    const before = await generations();
    const failure = await refused(
      () => insert('{"warehouseIds":["a\\u0000b"]}'),
      ['22P05', '22021'],
    );
    assert.deepEqual(await generations(), before);
    assert.deepEqual(await rows(`SELECT * FROM ${table('customers')}`), []);
    return failure;
  });
  await test('customer.pg.recursion.pid-and-xid8-do-not-suppress-unrelated-guard', async () => {
    await insert('[1,2]');
    await override();
    const own = (
      await rows(
        `SELECT pg_backend_pid() AS pid,pg_current_xact_id()::text AS xid`,
      )
    )[0];
    const unrelated = [
      [own.pid + 1, own.xid],
      [own.pid, (BigInt(own.xid) + 1n).toString()],
    ];
    for (const [pid, xid] of unrelated)
      await client.query(
        `INSERT INTO ${table('_customer_trigger_guard')} VALUES($1,$2::xid8,'repair_customer_update')`,
        [pid, xid],
      );
    const before = await generations();
    await role(names.writerRole);
    await client.query(
      `UPDATE ${table('customers')} SET data=data WHERE id='customer'`,
    );
    await client.query('RESET ROLE');
    const after = await generations();
    assert.equal(number(after.data_revision) - number(before.data_revision), 2);
    assert.equal(number(after.crm_revision) - number(before.crm_revision), 2);
    const remaining = await rows(
      `SELECT backend_pid,transaction_id::text AS transaction_id FROM ${table('_customer_trigger_guard')} ORDER BY backend_pid,transaction_id`,
    );
    assert.deepEqual(
      remaining.map((x) => [x.backend_pid, x.transaction_id]),
      unrelated.toSorted((a, b) => a[0] - b[0]),
    );
    return { own, unrelated, before, after, remaining };
  });
  await test('customer.pg.recursion.nested-failure-rolls-back-guard-and-profile', async () => {
    await insert('{"county":"Override"}');
    await override();
    await client.query(`INSERT INTO ${table('partner_profiles')}(customer_id,revision,updated_at)
      VALUES('customer',9007199254740989,'2000-01-01T00:00:00.000Z')`);
    const before = await generations(),
      profile = await rows(`SELECT * FROM ${table('partner_profiles')}`);
    const failure = await refused(async () => {
      await role(names.writerRole);
      await client.query(
        `UPDATE ${table('customers')} SET data='{"county":"Other"}' WHERE id='customer'`,
      );
    }, '23514');
    assert.deepEqual(await generations(), before);
    assert.deepEqual(
      await rows(`SELECT * FROM ${table('partner_profiles')}`),
      profile,
    );
    assert.deepEqual(
      await rows(`SELECT * FROM ${table('_customer_trigger_guard')}`),
      [],
    );
    assert.equal(
      (await rows(`SELECT data FROM ${table('customers')}`))[0].data,
      '{"county":"Override"}',
    );
    await client.query(`UPDATE ${table('partner_profiles')} SET revision=7`);
    await role(names.writerRole);
    await client.query(
      `UPDATE ${table('customers')} SET data='{"county":"Other"}' WHERE id='customer'`,
    );
    await client.query('RESET ROLE');
    assert.equal(
      number(
        (await rows(`SELECT revision FROM ${table('partner_profiles')}`))[0]
          .revision,
      ),
      9,
    );
    assert.deepEqual(
      await rows(`SELECT * FROM ${table('_customer_trigger_guard')}`),
      [],
    );
    return { failure, before, profile };
  });
  await test('customer.pg.consumer-index.native-json1-lexemes-and-inactive-rows', async () => {
    for (const [id, raw, active] of consumerCandidateInputs)
      await client.query(
        `INSERT INTO ${table('customers')} VALUES($1,'warehouse-a',$2,$3)`,
        [id, raw, active],
      );
    const query = `SELECT id FROM ${table('customers')} WHERE ${table('_customer_consumer_key')}(data) IS NOT NULL`;
    const automatic = (await rows(query)).map((x) => x.id).sort();
    assert.deepEqual(automatic, consumerCandidateIds);
    await client.query('SET LOCAL enable_seqscan=off');
    const indexed = (await rows(query)).map((x) => x.id).sort();
    assert.deepEqual(indexed, automatic);
    const explain = await rows('EXPLAIN(FORMAT JSON) ' + query);
    assert(
      JSON.stringify(explain).includes('idx_customers_consumer_candidates'),
    );
    await client.query(
      `UPDATE ${table('customers')} SET data='{"cui":"G1"}' WHERE id='a-string'`,
    );
    const after = (await rows(query)).map((x) => x.id).sort();
    assert.deepEqual(after, consumerCandidateIds.slice(1));
    return { automatic, indexed, explain, after };
  });
  await test('customer.pg.recursion.guard-clean-and-owner-only-after-all-probes', async () => {
    await guards();
    assert.deepEqual(
      await rows(`SELECT * FROM ${table('_customer_trigger_guard')}`),
      [],
    );
  });
  return {
    passed: results.every((x) => x.passed),
    caseCount: results.length,
    cases: results,
  };
}
