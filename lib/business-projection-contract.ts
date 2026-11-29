import { BUSINESS_DATABASE_KEYS, type BusinessDatabaseKey } from './business-runtime';

export const BUSINESS_PROJECTION_VERSION = 'comenzi-pg-report-projection-v1';
export type StorageAffinity = 'integer' | 'real' | 'text' | 'blob';
export type StorageColumn = Readonly<{
  name: string; affinity: StorageAffinity; nullable: boolean;
  storageCodec?: 'sqlite-real-text-json-v1';
}>;
export type StorageObject = Readonly<{type: 'table' | 'index' | 'view' | 'trigger'; name: string; table: string; sql: string}>;
export type StorageTable = Readonly<{name: string; columns: readonly StorageColumn[]; primaryKey: readonly string[]}>;
export type StorageSchema = Readonly<{key: BusinessDatabaseKey; tables: readonly StorageTable[]; objects: readonly StorageObject[]}>;
export type BusinessStorageManifest = Readonly<{version: 'comenzi-business-storage-v1'; schemas: readonly StorageSchema[]}>;

export const REPORT_APPLICATION_TABLES = Object.freeze([
  'customers', 'users', 'orders', 'order_list_revision', 'crm_directory_revision',
  'crm_companies', 'crm_locations', 'crm_customer_links', 'customer_identity_aliases',
  'warehouses', 'manager_agents', 'settings', 'activation_portfolio_memberships',
]);
export const REPORT_USER_COLUMNS = Object.freeze(['id', 'name', 'role', 'active', 'warehouse_id',
  'warehouse_name', 'site_code', 'manager_scope', 'profile_revision']);
export const REPORT_SETTING_KEYS=Object.freeze(['app','catalog','inventory-ean-v1','agent-stock-v1',
  'distribution-rules-v1','vodafone-bonus-evidence-v1','sales-agent-aliases-v1','order-limit-policy-v1']);
export const REPORT_SETTING_PREFIXES=Object.freeze(['inventory-v1:','transfer-v1:']);
export const REPORT_SCHEMA_KEYS = Object.freeze(BUSINESS_DATABASE_KEYS.filter(key => key !== 'usage'));
export const PROJECTION_PATHS: Readonly<Record<BusinessDatabaseKey, string>> = Object.freeze({
  application: 'mobiup.sqlite', sales: 'sales.sqlite', usage: 'usage.sqlite',
  history: 'client-history/client-sales-history.sqlite', partner_activity: 'client-history/partner-activity.sqlite',
  vodafone_ledger: 'activations.sqlite', vodafone_report: 'activation-report.sqlite',
  digi_ledger: 'digi/activations.sqlite', digi_report: 'digi/activation-report.sqlite',
  vodafone_focus: 'vodafone-focus-evidence.sqlite',
});
export function storageIdentifier(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid storage identifier');
  return '"' + value + '"';
}
export function validateStorageManifest(value: unknown): BusinessStorageManifest {
  if (!value || typeof value !== 'object') throw new Error('Missing storage manifest');
  const manifest = value as BusinessStorageManifest;
  if (manifest.version !== 'comenzi-business-storage-v1' || !Array.isArray(manifest.schemas)
    || manifest.schemas.length !== BUSINESS_DATABASE_KEYS.length) throw new Error('Incomplete storage manifest');
  const keys = new Set<string>();
  for (const schema of manifest.schemas) {
    if (!BUSINESS_DATABASE_KEYS.includes(schema.key) || keys.has(schema.key)) throw new Error('Invalid storage schema');
    keys.add(schema.key);
    if (!Array.isArray(schema.tables) || !schema.tables.length || !Array.isArray(schema.objects)) throw new Error('Empty storage schema');
    const tables = new Set<string>();
    for (const table of schema.tables) {
      storageIdentifier(table.name);
      if (tables.has(table.name) || table.name.startsWith('sqlite_') || !table.columns.length) throw new Error('Invalid storage table');
      tables.add(table.name);
      const columns = new Set<string>();
      for (const column of table.columns) {
        storageIdentifier(column.name);
        if (columns.has(column.name) || !['integer', 'real', 'text', 'blob'].includes(column.affinity)
          || typeof column.nullable !== 'boolean') throw new Error('Invalid storage column');
        const mixedPosition = schema.key === 'application' && table.name === 'partner_profiles'
          && column.name === 'position_accuracy';
        if (mixedPosition) {
          if (!Object.hasOwn(column, 'storageCodec') || column.storageCodec !== 'sqlite-real-text-json-v1'
            || column.affinity !== 'real' || column.nullable !== true) throw new Error('Invalid position accuracy storage codec');
        } else if ('storageCodec' in column) throw new Error('Storage codec outside its declared scope');
        columns.add(column.name);
      }
      if (!Array.isArray(table.primaryKey) || table.primaryKey.some((key: string) => !columns.has(key))
        || new Set(table.primaryKey).size !== table.primaryKey.length) throw new Error('Invalid storage key');
    }
    const objects = new Set<string>();
    for (const object of schema.objects) {
      storageIdentifier(object.name); storageIdentifier(object.table);
      if (objects.has(object.name) || !['table', 'index', 'view', 'trigger'].includes(object.type)
        || typeof object.sql !== 'string' || !/^CREATE\s/i.test(object.sql)
        || !tables.has(object.table) && object.type !== 'view') throw new Error('Invalid storage definition');
      objects.add(object.name);
    }
  }
  return manifest;
}

/** Projection data contains no account credentials or persisted session material. */
export function projectedTable(schema: StorageSchema, table: StorageTable): StorageTable | undefined {
  if (schema.key === 'usage') return undefined;
  if (schema.key !== 'application') return table;
  if (!REPORT_APPLICATION_TABLES.includes(table.name)) return undefined;
  if (table.name !== 'users') return table;
  const columns = table.columns.filter(column => REPORT_USER_COLUMNS.includes(column.name));
  if (!columns.some(column => column.name === 'id')) throw new Error('Reporting user identity is missing');
  return {...table, columns};
}
