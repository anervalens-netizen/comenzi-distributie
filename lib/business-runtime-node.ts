import { businessRuntimeConfig, createBusinessRuntime, BUSINESS_DATABASE_KEYS,
  type BusinessRuntime, type BusinessRuntimeDependencies } from './business-runtime';
import { sqlQuery, type AsyncSqlDatabase, type SqlAuthority, type SqlReader, type SqlWriter } from './sql-database';

import {BUSINESS_RUNTIME_CONTRACT_VERSION} from './business-runtime-contract';
export {BUSINESS_RUNTIME_CONTRACT_VERSION} from './business-runtime-contract';

/** Owner-controlled admission, written by the migration operator, never startup. */
export async function admitBusinessRuntime(runtime: BusinessRuntime): Promise<void> {
  if (runtime.engine !== 'postgresql') throw new Error('PostgreSQL runtime admission required');
  await runtime.database.read(async transaction => {
    const schemas = await transaction.query(sqlQuery('read',
      'SELECT name FROM sqlite_schema WHERE 0',
      'SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ANY($1::text[]) ORDER BY nspname COLLATE "C"'),
    // Explicit array binding is not part of SqlValue. The fixed identifier set is
    // supplied as PostgreSQL array text, with no user-controlled identifiers.
    ['{' + BUSINESS_DATABASE_KEYS.join(',') + '}']);
    const observed = schemas.rows.map(row => row.nspname);
    const expected = [...BUSINESS_DATABASE_KEYS].sort();
    if (JSON.stringify(observed) !== JSON.stringify(expected)) throw new Error('Business schemas are incomplete');
    const state = await transaction.query(sqlQuery('read',
      'SELECT contract_version,state,schema_names,data_generation FROM business_runtime_contract WHERE id=1',
      'SELECT contract_version,state,schema_names,data_generation FROM "application".business_runtime_contract WHERE id=1'));
    const row = state.rows[0];
    if (state.rows.length !== 1 || row.contract_version !== BUSINESS_RUNTIME_CONTRACT_VERSION
      || row.state !== 'ready' || row.schema_names !== BUSINESS_DATABASE_KEYS.join(',')
      || typeof row.data_generation !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.data_generation)
      || row.data_generation === '00000000-0000-0000-0000-000000000000') {
      throw new Error('Business migration is not admitted for application use');
    }
    const privilege = await transaction.query(sqlQuery('read', 'SELECT 0 AS unused',
      "SELECT has_table_privilege(current_user,'application.business_runtime_contract','SELECT') AS readable, "
      + "has_table_privilege(current_user,'application.business_runtime_contract','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS mutable, "
      + "has_schema_privilege(current_user,'application','CREATE') AS creates_objects"));
    if (privilege.rows.length !== 1 || privilege.rows[0].readable !== true
      || privilege.rows[0].mutable !== false || privilege.rows[0].creates_objects !== false) {
      throw new Error('Business runtime cannot own or mutate its migration admission');
    }
  });
}

export type BusinessRuntimeAccessorOptions = Readonly<{
  environment: Readonly<Record<string, string | undefined>>;
  dependencies: BusinessRuntimeDependencies;
  admit?: (runtime: BusinessRuntime) => Promise<void>;
}>;

/** One application capability per process; import workers use their own role. */
export function createBusinessRuntimeAccessor(options: BusinessRuntimeAccessorOptions) {
  const config = businessRuntimeConfig(options.environment);
  let owned: BusinessRuntime | undefined;
  let exposed: BusinessRuntime | undefined;
  let admission: Promise<void> | undefined;
  let closed = false;
  const ready = () => {
    // Cache failures too. A failed admission cannot silently change to a ready
    // process after an operator changes the migration state underneath it.
    admission ??= Promise.resolve().then(() => (options.admit ?? admitBusinessRuntime)(owned!));
    return admission;
  };
  const get = (): BusinessRuntime => {
    if (closed) throw new Error('Business runtime is closed');
    if (config.engine !== 'postgresql') throw new Error('This process uses the existing SQLite runtime');
    if (!exposed) {
      owned = createBusinessRuntime(config, options.dependencies);
      const raw = owned.database;
      const database: AsyncSqlDatabase = Object.freeze({
        read: async <T>(action: (transaction: SqlReader) => Promise<T>): Promise<T> => { await ready(); return raw.read(action); },
        write: async <T>(action: (transaction: SqlWriter) => Promise<T>, authority?: SqlAuthority): Promise<T> => {
          await ready(); return raw.write(action, authority);
        },
        close: () => close(),
      });
      exposed = Object.freeze({ engine: owned.engine, schemas: owned.schemas, database, close: () => close() });
    }
    return exposed;
  };
  const close = async () => {
    closed = true;
    if (admission) await admission.catch(() => {});
    await owned?.close();
  };
  return Object.freeze({ enabled: () => config.engine === 'postgresql', get, close });
}

let processRuntime: ReturnType<typeof createBusinessRuntimeAccessor> | undefined;
function accessor() {
  processRuntime ??= createBusinessRuntimeAccessor({ environment: process.env,
    dependencies: { onIdleConnectionError: error => {
      // Connection observers must not print a credential-bearing URL or SQL.
      console.error('Business database idle connection failed', { name: error.name });
    } } });
  return processRuntime;
}
export function postgresBusinessEnabled(): boolean { return accessor().enabled(); }
export function getBusinessRuntime(): BusinessRuntime { return accessor().get(); }
export async function closeBusinessRuntime(): Promise<void> { await processRuntime?.close(); }
