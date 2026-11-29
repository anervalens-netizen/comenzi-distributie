/** Transport-free schema names shared by Node and the existing D1 build. */
export const BUSINESS_DATABASE_KEYS = Object.freeze([
  'application', 'sales', 'usage', 'history', 'vodafone_ledger', 'vodafone_report',
  'digi_ledger', 'digi_report', 'partner_activity', 'vodafone_focus',
] as const);
export type BusinessDatabaseKey = typeof BUSINESS_DATABASE_KEYS[number];
export type BusinessSchemas = Readonly<Record<BusinessDatabaseKey, string>>;
export const POSTGRES_BUSINESS_SCHEMAS: BusinessSchemas = Object.freeze(
  Object.fromEntries(BUSINESS_DATABASE_KEYS.map(key => [key, key])) as Record<BusinessDatabaseKey, string>,
);
export const BUSINESS_RUNTIME_CONTRACT_VERSION = 'comenzi-business-pg-v1';
