// Pure SQL-plan composition. No PostgreSQL connection, role, schema or selector.
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

mkdirSync('work', {recursive: true});
const directory = mkdtempSync(resolve('work/business-schema-plan-'));
try {
  const outfile = join(directory, 'plan.mjs');
  const modules = ['business-runtime', 'postgres-business-schema', 'postgres-authority-schema',
    'postgres-customer-schema', 'postgres-order-schema', 'postgres-finalization-dependencies',
    'postgres-application-schema', 'postgres-crm-schema', 'postgres-usage-chat-schema',
    'postgres-reporting-schema', 'postgres-business-projection-schema', 'postgres-business-import-authority'];
  await build({stdin: {contents: modules.map(name => `export * from './lib/${name}';`).join('\n'),
    resolveDir: process.cwd(), loader: 'ts'}, outfile, bundle: true, format: 'esm', platform: 'node',
    logLevel: 'silent', plugins: [{name: 'forbid-plan-network', setup(builder) {
      builder.onResolve({filter: /^pg$/}, () => ({path: 'pg', namespace: 'forbidden'}));
      builder.onLoad({filter: /.*/, namespace: 'forbidden'}, () => ({loader: 'js',
        contents: 'export class Pool { constructor() { throw new Error("Unexpected plan network"); } }'}));
    }}]});
  const api = await import(pathToFileURL(outfile));
  const application = {schema: 'application', ownerRole: 'fixture_app_owner',
    readerRole: 'fixture_app_reader', writerRole: 'fixture_app_writer'};
  const sales = {schema: 'sales', ownerRole: 'fixture_sales_owner', importerRole: 'fixture_importer'};
  const sourceImportSequence = 19;
  const native = {
    authority: api.postgresAuthoritySchema(application),
    customer: api.postgresCustomerSchema({...application, excludedRoles: [sales.ownerRole, sales.importerRole]}),
    order: api.postgresOrderSchema({...application, payloadArchive: 'absent'}),
    notification: api.postgresNotificationSchema(application),
    chat: api.postgresManagerChatSchema(application),
    additions: api.postgresApplicationSchema(application),
    crm: api.postgresCrmSchema(application),
    sales: api.postgresSalesSchema({...sales, application, sourceImportSequence}),
    usage: api.postgresUsageSchema({...application, schema: 'usage'}),
  };
  const reports = api.reportingDomains.map(domain => api.postgresReportingSchema({domain, schema: domain,
    ownerRole: application.ownerRole, readerRole: application.writerRole, writerRole: sales.importerRole,
    additionalReaderRoles: [application.readerRole]}));
  const tables = {application: ['authority', 'customer', 'order', 'notification', 'chat', 'additions', 'crm']
    .flatMap(key => native[key].tables), sales: native.sales.tables, usage: native.usage.tables,
    ...Object.fromEntries(reports.map(report => [report.domain, report.tables]))};
  // This fixture tests the inventory/phase composer, not production column data.
  const manifest = {version: 'comenzi-business-storage-v1', schemas: api.BUSINESS_DATABASE_KEYS.map(key => ({
    key, tables: tables[key].map(name => ({name, columns: [{name: 'id', affinity: 'text', nullable: false}],
      primaryKey: ['id']})), objects: [],
  }))};
  const options = {application, sales, sourceImportSequence, manifest};
  const original = JSON.stringify(options), plan = api.postgresBusinessSchemaPlan(options);
  assert.equal(JSON.stringify(options), original);
  assert.deepEqual(plan.tables, tables);
  assert.equal(plan.schemas.length, 10);
  assert.equal(plan.tables.application.length, 42);
  assert.equal(Object.values(plan.tables).flat().length, 106);
  assert.deepEqual(plan.auxiliaryTables.application, ['_customer_trigger_guard', 'business_runtime_contract',
    'business_source_revisions', 'business_storage_manifest', 'business_import_receipts']);
  assert.equal(Object.values(plan.auxiliaryTables).flat().length, 5);
  assert.equal(new Set(Object.values(plan.roles)).size, 5);
  assert(Object.isFrozen(plan) && Object.isFrozen(plan.tables) && Object.isFrozen(plan.tables.application));
  assert.throws(() => plan.postCopySteps[0].statements.push('SELECT 1'), TypeError);
  const projection = api.postgresBusinessProjectionSchema({...application, importerRole: sales.importerRole, manifest});
  const importer = api.postgresBusinessImportAuthority({applicationSchema: application.schema,
    applicationOwnerRole: application.ownerRole, importerRole: sales.importerRole});
  const byName = new Map([...plan.createSteps, ...plan.postCopySteps].map(value => [value.name, value.statements]));
  const names = {authority: 'application.authority', customer: 'application.customer', order: 'application.orders',
    notification: 'application.notifications', chat: 'application.chat', additions: 'application.extensions',
    crm: 'application.crm', sales: 'sales', usage: 'usage'};
  for (const [key, value] of Object.entries(native)) {
    assert.deepEqual(byName.get(names[key] + '.create'), value.createStatements);
    assert.deepEqual(byName.get(names[key] + (['additions', 'crm'].includes(key) ? '.foreign-keys' : '.activate')),
      value.activateStatements);
  }
  for (const report of reports) {
    assert.deepEqual(byName.get(report.domain + '.create'), report.createStatements);
    assert.deepEqual(byName.get(report.domain + '.activate'), report.activateStatements);
    if (report.triggerStatements.length) assert.deepEqual(byName.get(report.domain + '.triggers'), report.triggerStatements);
  }
  for (const key of ['additions', 'crm']) {
    assert.deepEqual(byName.get(names[key] + '.triggers'), native[key].triggerStatements);
    assert.deepEqual(byName.get(names[key] + '.grants'), native[key].grantStatements);
  }
  assert.deepEqual(byName.get('application.projection-control.create'), projection.createStatements);
  assert.deepEqual(byName.get('application.projection.triggers'), projection.triggerStatements);
  assert.deepEqual(byName.get('application.importer-extension'), importer.createStatements);
  const passed = ['complete_106_source_and_5_auxiliary_tables_with_unchanged_native_sql'];

  const postNames = plan.postCopySteps.map(value => value.name), position = name => postNames.indexOf(name);
  assert(position('application.authority.activate') < position('application.customer.activate'));
  for (const extra of ['application.projection.triggers', 'application.extensions.triggers',
    'application.crm.triggers', 'application.importer-extension']) {
    assert(position('application.customer.activate') < position(extra));
  }
  assert(position('history.triggers') < position('history.activate'));
  assert.equal(postNames.at(-1), 'application.importer-extension');
  const sql = [...plan.createSteps, ...plan.postCopySteps].flatMap(value => value.statements).join('\n');
  assert(!/\bSET\s+(?:LOCAL\s+)?ROLE\b/i.test(sql));
  assert(!/\bDISABLE\s+TRIGGER\b|session_replication_role/i.test(sql));
  assert(!/(?:INSERT\s+INTO|UPDATE)\s+"application"\."business_runtime_contract"/i.test(sql));
  assert(byName.get('application.customer.activate').some(value => value.includes('Customer trigger inventory differs')));
  assert(byName.get('sales.activate')[0].includes(',19,true)'));
  passed.push('native_acl_and_trigger_gates_precede_explicit_extensions_without_ready_or_role_bypass');

  const badManifest = change => {const copy = structuredClone(options); change(copy.manifest); return copy;};
  assert.throws(() => api.postgresBusinessSchemaPlan(badManifest(value => value.schemas[0].tables.pop())), /table inventory/);
  assert.throws(() => api.postgresBusinessSchemaPlan(badManifest(value => value.schemas[0].tables[0].name = 'unexpected_table')), /table inventory/);
  assert.throws(() => api.postgresBusinessSchemaPlan(badManifest(value => value.schemas[0].tables.push(value.schemas[0].tables[0]))), /Invalid storage table/);
  assert.throws(() => api.postgresBusinessSchemaPlan({...options, sales: {...sales, importerRole: application.writerRole}}), /Five distinct/);
  assert.throws(() => api.postgresBusinessSchemaPlan({...options, application: {...application, schema: 'foreign_app'}}), /schema names/);
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '19', true]) {
    assert.throws(() => api.postgresBusinessSchemaPlan({...options, sourceImportSequence: value}), /source sequence/);
  }
  passed.push('missing_foreign_duplicate_inventory_role_collision_and_untyped_sequences_refused');
  console.log(JSON.stringify({passed: true, count: passed.length, cases: passed,
    create_steps: plan.createSteps.length, post_copy_steps: plan.postCopySteps.length,
    source_tables: 106, auxiliary_tables: 5, database_execution: false, ready_published: false}));
} finally {rmSync(directory, {recursive: true, force: true});}
