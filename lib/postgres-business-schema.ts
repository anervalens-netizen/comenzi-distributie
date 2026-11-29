import { BUSINESS_DATABASE_KEYS, type BusinessDatabaseKey } from './business-runtime';
import { validateStorageManifest, type BusinessStorageManifest } from './business-projection-contract';
import { postgresAuthoritySchema, type PostgresAuthoritySchemaOptions } from './postgres-authority-schema';
import { postgresCustomerSchema } from './postgres-customer-schema';
import { postgresOrderSchema } from './postgres-order-schema';
import { postgresNotificationSchema, postgresSalesSchema } from './postgres-finalization-dependencies';
import { postgresApplicationSchema } from './postgres-application-schema';
import { postgresCrmSchema } from './postgres-crm-schema';
import { postgresManagerChatSchema, postgresUsageSchema } from './postgres-usage-chat-schema';
import { postgresReportingSchema, reportingDomains } from './postgres-reporting-schema';
import { postgresBusinessProjectionSchema } from './postgres-business-projection-schema';
import { postgresBusinessImportAuthority } from './postgres-business-import-authority';

export type PostgresBusinessSchemaOptions = Readonly<{
  application: PostgresAuthoritySchemaOptions;
  sales: Readonly<{schema: string; ownerRole: string; importerRole: string}>;
  /** sqlite_sequence from the same captured Sales database as the copied rows. */
  sourceImportSequence: number;
  manifest: BusinessStorageManifest;
}>;
export type BusinessSchemaStep = Readonly<{name: string; statements: readonly string[]}>;
export type PostgresBusinessSchemaPlan = Readonly<{
  format: 'comenzi-business-schema-plan-v1';
  schemas: readonly BusinessDatabaseKey[];
  tables: Readonly<Record<BusinessDatabaseKey, readonly string[]>>;
  auxiliaryTables: Readonly<Record<BusinessDatabaseKey, readonly string[]>>;
  roles: Readonly<{
    applicationOwner: string; applicationReader: string; applicationWriter: string;
    salesOwner: string; importer: string;
  }>;
  sourceImportSequence: number;
  createSteps: readonly BusinessSchemaStep[];
  postCopySteps: readonly BusinessSchemaStep[];
}>;

function step(name: string, statements: readonly string[]): BusinessSchemaStep {
  if (!statements.length || statements.some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('Empty business schema step: ' + name);
  }
  return Object.freeze({name, statements: Object.freeze([...statements])});
}
function tableNames(groups: readonly (readonly string[])[]): readonly string[] {
  const names = groups.flatMap(group => [...group]);
  if (new Set(names).size !== names.length) throw new Error('Duplicate business table definition');
  return Object.freeze(names);
}

/**
 * Pure composition of the existing explicit PostgreSQL builders.
 *
 * The installer provisions the five isolated roles before this plan. It runs
 * createSteps, copies the captured rows with the native inline foreign keys
 * enforced, then runs postCopySteps, all within its owned transaction. Runtime
 * contract state stays loading until the separate qualification/activation gate.
 * This function opens no connection, creates no role, changes no role context,
 * seeds no business rows and never publishes READY.
 */
export function postgresBusinessSchemaPlan(options: PostgresBusinessSchemaOptions): PostgresBusinessSchemaPlan {
  const {application, sales, sourceImportSequence} = options;
  if (application.schema !== 'application' || sales.schema !== 'sales') {
    throw new Error('Business schema names must match the fixed runtime contract');
  }
  const roles = Object.freeze({
    applicationOwner: application.ownerRole,
    applicationReader: application.readerRole,
    applicationWriter: application.writerRole,
    salesOwner: sales.ownerRole,
    importer: sales.importerRole,
  });
  if (new Set(Object.values(roles)).size !== 5) throw new Error('Five distinct business roles required');
  if (!Number.isSafeInteger(sourceImportSequence) || sourceImportSequence < 0) {
    throw new Error('Exact nonnegative Sales source sequence required');
  }
  const manifest = validateStorageManifest(options.manifest);
  const authority = postgresAuthoritySchema(application);
  const customer = postgresCustomerSchema({...application, excludedRoles: [sales.ownerRole, sales.importerRole]});
  const order = postgresOrderSchema({...application, payloadArchive: 'absent'});
  const notification = postgresNotificationSchema(application);
  const chat = postgresManagerChatSchema(application);
  const additions = postgresApplicationSchema(application);
  const crm = postgresCrmSchema(application);
  const salesPlan = postgresSalesSchema({...sales, application, sourceImportSequence});
  const usage = postgresUsageSchema({...application, schema: 'usage'});
  const reports = reportingDomains.map(domain => postgresReportingSchema({
    domain, schema: domain, ownerRole: application.ownerRole,
    readerRole: application.writerRole, writerRole: sales.importerRole,
    additionalReaderRoles: [application.readerRole],
  }));
  const projection = postgresBusinessProjectionSchema({...application, importerRole: sales.importerRole, manifest});
  const importAuthority = postgresBusinessImportAuthority({applicationSchema: application.schema,
    applicationOwnerRole: application.ownerRole, importerRole: sales.importerRole});

  const tables = Object.fromEntries(BUSINESS_DATABASE_KEYS.map(key => [key, Object.freeze([] as string[])])) as
    Record<BusinessDatabaseKey, readonly string[]>;
  tables.application = tableNames([authority.tables, customer.tables, order.tables, notification.tables,
    chat.tables, additions.tables, crm.tables]);
  tables.sales = tableNames([salesPlan.tables]);
  tables.usage = tableNames([usage.tables]);
  for (const report of reports) tables[report.domain] = tableNames([report.tables]);
  const expectedCount = Object.values(tables).reduce((count, names) => count + names.length, 0);
  if (expectedCount !== 106) throw new Error('Business builder inventory changed; review the complete source map');
  for (const schema of manifest.schemas) {
    const actual = schema.tables.map(table => table.name).sort();
    const expected = [...tables[schema.key]].sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error('Captured business table inventory differs: ' + schema.key);
    }
  }
  const auxiliaryTables = Object.fromEntries(BUSINESS_DATABASE_KEYS.map(key => [key, Object.freeze([] as string[])])) as
    Record<BusinessDatabaseKey, readonly string[]>;
  auxiliaryTables.application = tableNames([customer.internalTables, additions.controlTables,
    ['business_source_revisions', 'business_storage_manifest', 'business_import_receipts']]);

  const createSteps = [
    step('application.authority.create', authority.createStatements),
    step('application.customer.create', customer.createStatements),
    step('application.orders.create', order.createStatements),
    step('application.notifications.create', notification.createStatements),
    step('application.chat.create', chat.createStatements),
    step('application.extensions.create', additions.createStatements),
    step('application.crm.create', crm.createStatements),
    step('sales.create', salesPlan.createStatements),
    step('usage.create', usage.createStatements),
    ...reports.map(report => step(report.domain + '.create', report.createStatements)),
    step('application.projection-control.create', projection.createStatements),
  ];
  const postCopySteps = [
    // Customer's existing qualifier rechecks the exact authority ACL and its
    // sixteen native row triggers. Keep importer schema grants and the extra
    // statement triggers strictly after these unchanged native gates.
    step('application.authority.activate', authority.activateStatements),
    step('application.customer.activate', customer.activateStatements),
    step('application.orders.activate', order.activateStatements),
    step('application.notifications.activate', notification.activateStatements),
    step('application.chat.activate', chat.activateStatements),
    step('application.extensions.foreign-keys', additions.activateStatements),
    step('application.crm.foreign-keys', crm.activateStatements),
    step('sales.activate', salesPlan.activateStatements),
    step('usage.activate', usage.activateStatements),
    // The history qualifier observes its exact native revision triggers.
    ...reports.flatMap(report => [
      ...(report.triggerStatements.length ? [step(report.domain + '.triggers', report.triggerStatements)] : []),
      step(report.domain + '.activate', report.activateStatements),
    ]),
    step('application.extensions.triggers', additions.triggerStatements),
    step('application.crm.triggers', crm.triggerStatements),
    step('application.extensions.grants', additions.grantStatements),
    step('application.crm.grants', crm.grantStatements),
    step('application.projection.triggers', projection.triggerStatements),
    step('application.importer-extension', importAuthority.createStatements),
  ];
  return Object.freeze({format: 'comenzi-business-schema-plan-v1', schemas: BUSINESS_DATABASE_KEYS,
    tables: Object.freeze(tables), auxiliaryTables: Object.freeze(auxiliaryTables), roles, sourceImportSequence,
    createSteps: Object.freeze(createSteps), postCopySteps: Object.freeze(postCopySteps)});
}
