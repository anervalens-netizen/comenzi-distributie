import { sqlIdentifier, type AsyncSqlDatabase, type SqlAuthority, type SqlDialect,
  type SqlReader, type SqlWriter } from './sql-database';
import { PostgresDatabase, type PostgresOptions } from './sql-postgres';

/** One PostgreSQL database; separate schemas retain each business publication. */
export const BUSINESS_DATABASE_KEYS = Object.freeze([
  'application', 'sales', 'usage', 'history', 'vodafone_ledger', 'vodafone_report',
  'digi_ledger', 'digi_report', 'partner_activity', 'vodafone_focus',
] as const);
export type BusinessDatabaseKey = typeof BUSINESS_DATABASE_KEYS[number];
export type BusinessSchemas = Readonly<Record<BusinessDatabaseKey, string>>;
export const POSTGRES_BUSINESS_SCHEMAS: BusinessSchemas = Object.freeze(
  Object.fromEntries(BUSINESS_DATABASE_KEYS.map(key => [key, key])) as Record<BusinessDatabaseKey, string>,
);

export type BusinessRuntimeConfig =
  | Readonly<{ engine: 'sqlite' }>
  | Readonly<{ engine: 'postgresql'; connectionString: string; expectedDatabase: string }>;
export interface BusinessRuntime {
  readonly engine: SqlDialect;
  readonly database: AsyncSqlDatabase;
  readonly schemas: BusinessSchemas;
  close(): Promise<void>;
}
export type BusinessRuntimeDependencies = Readonly<{
  /** The SQLite caller owns opening, initialization, and any explicit ATTACH. */
  sqlite?: Readonly<{ database: AsyncSqlDatabase; schemas: BusinessSchemas }>;
  onIdleConnectionError: (error: Error) => void;
  /** Injection for tests; production uses the qualified PostgreSQL transport. */
  postgres?: (options: PostgresOptions) => AsyncSqlDatabase;
}>;

/** Pure configuration read. No pool, SQLite file, schema, seed, or worker opens. */
export function businessRuntimeConfig(environment: Readonly<Record<string, string | undefined>>): BusinessRuntimeConfig {
  const engine = environment.MOBIUP_DATABASE_ENGINE ?? 'sqlite';
  if (engine === 'sqlite') return Object.freeze({ engine });
  if (engine !== 'postgresql') throw new Error('Unsupported MOBIUP_DATABASE_ENGINE');
  const connectionString = environment.MOBIUP_POSTGRES_URL;
  const expectedDatabase = environment.MOBIUP_POSTGRES_DATABASE;
  if (!connectionString || !expectedDatabase || expectedDatabase !== expectedDatabase.trim()) {
    throw new Error('Explicit PostgreSQL connection and database identity are required');
  }
  // Validate without reflecting the credential-bearing URL into an error.
  let endpoint: URL;
  try { endpoint = new URL(connectionString); }
  catch { throw new Error('Invalid PostgreSQL connection configuration'); }
  if (!['postgres:', 'postgresql:'].includes(endpoint.protocol)) {
    throw new Error('Invalid PostgreSQL connection configuration');
  }
  return Object.freeze({ engine, connectionString, expectedDatabase });
}

function schemaMap(value: BusinessSchemas): BusinessSchemas {
  if (!value || Object.keys(value).length !== BUSINESS_DATABASE_KEYS.length
    || Object.keys(value).some(key => !BUSINESS_DATABASE_KEYS.includes(key as BusinessDatabaseKey))) {
    throw new Error('Complete explicit business schema map is required');
  }
  const result = {} as Record<BusinessDatabaseKey, string>;
  for (const key of BUSINESS_DATABASE_KEYS) {
    if (typeof value[key] !== 'string') throw new Error('Invalid business schema map');
    sqlIdentifier(value[key]);
    result[key] = value[key];
  }
  return Object.freeze(result);
}

/**
 * Creates one owner of the selected transport. PostgreSQL does not initialize or
 * migrate schema here. All writers use the transport's existing database-local
 * advisory lock; related work receives its caller's transaction, never a pool.
 */
export function createBusinessRuntime(config: BusinessRuntimeConfig,
  dependencies: BusinessRuntimeDependencies): BusinessRuntime {
  if (typeof dependencies.onIdleConnectionError !== 'function') {
    throw new Error('A database connection error observer is required');
  }
  let database: AsyncSqlDatabase;
  let schemas: BusinessSchemas;
  if (config.engine === 'sqlite') {
    if (!dependencies.sqlite) throw new Error('Explicit initialized SQLite adapter and schemas are required');
    database = dependencies.sqlite.database;
    schemas = schemaMap(dependencies.sqlite.schemas);
  } else if (config.engine === 'postgresql') {
    // Revalidate direct callers as well as environment-derived configuration.
    const checked = businessRuntimeConfig({ MOBIUP_DATABASE_ENGINE: 'postgresql',
      MOBIUP_POSTGRES_URL: config.connectionString, MOBIUP_POSTGRES_DATABASE: config.expectedDatabase });
    if (checked.engine !== 'postgresql') throw new Error('PostgreSQL configuration required');
    schemas = POSTGRES_BUSINESS_SCHEMAS;
    database = (dependencies.postgres ?? (options => new PostgresDatabase(options)))({
      connectionString: checked.connectionString, expectedDatabase: checked.expectedDatabase,
      onIdleConnectionError: dependencies.onIdleConnectionError,
    });
  } else throw new Error('Unsupported business database engine');
  if (!database || typeof database.read !== 'function' || typeof database.write !== 'function'
    || typeof database.close !== 'function') throw new Error('Invalid asynchronous business database');
  return Object.freeze({ engine: config.engine, database, schemas, close: () => database.close() });
}

/** Callbacks must pass this transaction to composed operations, not nest calls. */
export function withBusinessRead<T>(runtime: BusinessRuntime,
  action: (transaction: SqlReader, schemas: BusinessSchemas) => Promise<T>): Promise<T> {
  return runtime.database.read(transaction => action(transaction, runtime.schemas));
}
export function withBusinessWrite<T>(runtime: BusinessRuntime,
  action: (transaction: SqlWriter, schemas: BusinessSchemas) => Promise<T>,
  authority?: SqlAuthority): Promise<T> {
  return runtime.database.write(transaction => action(transaction, runtime.schemas), authority);
}
