import { type BusinessRuntime,
  type BusinessRuntimeDependencies } from './business-runtime';
import { createBusinessRuntimeAccessor } from './business-runtime-node';
import { sqlIdentifier, sqlQuery, type SqlAuthority, type SqlReader, type SqlWriter } from './sql-database';
import { ImportAuthorizationChangedError } from './import-write-authorization-async';
import type { ImportAuthorization } from './import-write-authorization';

/** A separate, bounded import capability. The ordinary app role stays read-only on ledgers. */
export function createBusinessImportRuntime(environment: Readonly<Record<string, string | undefined>>,
  dependencies: BusinessRuntimeDependencies): BusinessRuntime {
  if (environment.MOBIUP_DATABASE_ENGINE !== 'postgresql'
    || !environment.MOBIUP_POSTGRES_IMPORT_URL) {
    throw new Error('Explicit PostgreSQL import capability is required');
  }
  return createBusinessRuntimeAccessor({ environment: { ...environment,
    MOBIUP_POSTGRES_URL: environment.MOBIUP_POSTGRES_IMPORT_URL }, dependencies }).get();
}

let runtime: BusinessRuntime | undefined;
export function getBusinessImportRuntime(): BusinessRuntime {
  return runtime ??= createBusinessImportRuntime(process.env, {
    onIdleConnectionError: () => { console.error('PostgreSQL import connection is unavailable'); },
  });
}
export async function closeBusinessImportRuntime(): Promise<void> {
  const current = runtime;
  runtime = undefined;
  await current?.close();
}

/** This fixed predicate exposes no account rows, password verifiers or session material. */
export function businessImportAuthority(schema: string, authorization: ImportAuthorization): SqlAuthority {
  const captured = Object.freeze({ ...authorization });
  if (!captured.userId || !captured.tokenHash || !Number.isSafeInteger(captured.profileVersion)
    || captured.profileVersion < 1 || !['global', 'assigned'].includes(captured.managerScope)) {
    throw new ImportAuthorizationChangedError();
  }
  const qualified = sqlIdentifier(schema);
  const statement = sqlQuery('read',
    'SELECT 1 AS valid FROM ' + qualified + '.users u JOIN ' + qualified + '.sessions s ON s.user_id=u.id '
      + "WHERE u.id=? AND u.profile_revision=? AND u.manager_scope=? AND s.token_hash=? AND u.active=1 "
      + "AND u.role='manager' AND u.must_change_password=0 AND s.expires_at>?",
    'SELECT ' + qualified + '.authorize_business_import($1,$2::bigint,$3,$4) AS valid');
  return async (reader: SqlReader) => {
    const common = [captured.userId, captured.profileVersion, captured.managerScope, captured.tokenHash];
    const result = await reader.query(statement, reader.dialect === 'sqlite' ? [...common, Date.now()] : common);
    if (result.rows.length !== 1 || ![true, 1].includes(result.rows[0].valid as boolean | number)) {
      throw new ImportAuthorizationChangedError();
    }
  };
}

/** The authority checks and writes share one client and the qualified global writer lock. */
export function withBusinessImport<T>(runtime: BusinessRuntime, authorization: ImportAuthorization,
  action: (transaction: SqlWriter, check: () => Promise<void>) => Promise<T>): Promise<T> {
  const authority = businessImportAuthority(runtime.schemas.application, authorization);
  return runtime.database.write(transaction => action(transaction, () => authority(transaction)), authority);
}
