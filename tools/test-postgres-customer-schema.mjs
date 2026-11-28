import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const root = process.cwd(),
  work = join(root, 'work');
mkdirSync(work, { recursive: true });
const scratch = mkdtempSync(join(work, 'customer-schema-pure-'));
const cases = [];
const test = (id, action) => {
  assert.ok(!cases.some((x) => x.id === id));
  action();
  cases.push({ id, passed: true });
};
try {
  const bundle = join(scratch, 'schema.mjs');
  buildSync({
    entryPoints: [join(root, 'lib/postgres-customer-schema.ts')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'silent',
  });
  const { postgresCustomerSchema } = await import(pathToFileURL(bundle).href);
  const good = {
    schema: 'customer_fixture',
    ownerRole: 'customer_owner',
    readerRole: 'customer_reader',
    writerRole: 'customer_writer',
    excludedRoles: ['sales_importer'],
  };
  test('customer.schema.identifiers.reject-injection-and-reserved', () => {
    for (const field of ['schema', 'ownerRole', 'readerRole', 'writerRole']) {
      for (const value of [
        'bad.name',
        'bad-name',
        'bad"quote',
        "bad'; SELECT 1;--",
        'bad space',
        'pg_internal',
        'public',
        'information_schema',
        '',
      ]) {
        assert.throws(() =>
          postgresCustomerSchema({ ...good, [field]: value }),
        );
      }
    }
  });
  test('customer.schema.roles.reject-overlap-and-malformed-exclusion', () => {
    assert.throws(() =>
      postgresCustomerSchema({ ...good, writerRole: good.readerRole }),
    );
    assert.throws(() =>
      postgresCustomerSchema({ ...good, excludedRoles: [good.ownerRole] }),
    );
    assert.throws(() =>
      postgresCustomerSchema({ ...good, excludedRoles: [good.writerRole] }),
    );
    assert.throws(() =>
      postgresCustomerSchema({
        ...good,
        excludedRoles: ['sales_importer', 'sales_importer'],
      }),
    );
    for (const value of [null, 'sales_importer', {}, 42])
      assert.throws(() =>
        postgresCustomerSchema({ ...good, excludedRoles: value }),
      );
    for (const name of ['public', 'pg_monitor', 'bad.role', 'bad"quote'])
      assert.throws(() =>
        postgresCustomerSchema({ ...good, excludedRoles: [name] }),
      );
  });
  test('customer.schema.options.capture-excluded-role-before-later-mutation', () => {
    const excluded = ['sales_importer'];
    const plan = postgresCustomerSchema({ ...good, excludedRoles: excluded });
    const before = JSON.stringify(plan);
    excluded[0] = 'different_importer';
    excluded.push('new_importer');
    assert.equal(JSON.stringify(plan), before);
    assert.deepEqual(plan.excludedRoles, ['sales_importer']);
  });
  test('customer.schema.quoted-identities-retain-shared-lowercase-boundary', () => {
    assert.throws(
      () => postgresCustomerSchema({ ...good, schema: 'CustomerCase' }),
      /Invalid SQL schema identifier/,
    );
    const plan = postgresCustomerSchema(good);
    assert.ok(
      plan.createStatements.some((x) =>
        x.startsWith('CREATE TABLE "customer_fixture"."customers"'),
      ),
    );
    assert.ok(
      plan.createStatements.some(
        (x) =>
          x ===
          'ALTER TABLE "customer_fixture"."_customer_trigger_guard" OWNER TO "customer_owner"',
      ),
    );
    const identityGuards = plan.activateStatements.filter((x) =>
      x.includes('to_regprocedure('),
    );
    assert.equal(identityGuards.length, 2);
    for (const sql of identityGuards)
      assert.ok(sql.includes('to_regprocedure(\'"customer_fixture".\''));
    assert.ok(plan.createStatements.every((x) => !/@[A-Za-z]+@/.test(x)));
    assert.ok(plan.activateStatements.every((x) => !/@[A-Za-z]+@/.test(x)));
  });
  const sources = Object.fromEntries(
    [
      'lib/postgres-customer-schema.ts',
      'lib/postgres-customer-json.ts',
      'lib/postgres-authority-schema.ts',
      'lib/sql-database.ts',
    ].map((path) => [
      path,
      createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex'),
    ]),
  );
  console.log(
    JSON.stringify({
      kind: 'customer-schema-pure-boundaries',
      passed: true,
      node: process.version,
      caseCount: cases.length,
      cases,
      sources,
      scope:
        'Identifier, role and source-plan boundaries only. PostgreSQL DDL and behavior are not executed.',
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      kind: 'customer-schema-pure-boundaries',
      passed: false,
      cases,
      error: { name: error.name, message: error.message },
    }),
  );
  throw error;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
