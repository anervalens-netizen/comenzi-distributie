import { createHash } from 'node:crypto';
import { sqlQuery, type SqlReader } from './sql-database';
import { BUSINESS_DATABASE_KEYS, type BusinessDatabaseKey } from './business-runtime';
import { BUSINESS_PROJECTION_VERSION, validateStorageManifest, type BusinessStorageManifest } from './business-projection-contract';

export type BusinessSourceState = Readonly<{generation: string; manifestHash: string;
  manifest: BusinessStorageManifest; revisions: Readonly<Record<BusinessDatabaseKey, string>>; version: string}>;
export const sourceDigest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Call inside the SAME snapshot used to export or validate the publication. */
export async function readBusinessSourceState(transaction: SqlReader): Promise<BusinessSourceState> {
  if (transaction.dialect !== 'postgresql') throw new Error('PostgreSQL source state required');
  const control = await transaction.query(sqlQuery('read', 'SELECT 0 WHERE 0',
    'SELECT c.data_generation,c.state,c.contract_version,c.schema_names,m.manifest_json,m.manifest_sha256 FROM application.business_runtime_contract c CROSS JOIN application.business_storage_manifest m WHERE c.id=1 AND m.id=1'));
  const row = control.rows[0];
  if (control.rows.length !== 1 || row.state !== 'ready' || row.contract_version !== 'comenzi-business-pg-v1'
    || row.schema_names !== BUSINESS_DATABASE_KEYS.join(',') || typeof row.data_generation !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.data_generation)
    || row.data_generation === '00000000-0000-0000-0000-000000000000'
    || typeof row.manifest_json !== 'string' || sourceDigest(row.manifest_json) !== row.manifest_sha256) {
    throw new Error('Business source state is not admitted');
  }
  const manifest = validateStorageManifest(JSON.parse(row.manifest_json));
  const values = await transaction.query(sqlQuery('read', 'SELECT 0 WHERE 0',
    'SELECT source_key,revision::text AS revision FROM application.business_source_revisions ORDER BY source_key COLLATE "C"'));
  const revisions = {} as Record<BusinessDatabaseKey, string>;
  for (const value of values.rows) {
    if (!BUSINESS_DATABASE_KEYS.includes(value.source_key as BusinessDatabaseKey)
      || Object.hasOwn(revisions, String(value.source_key)) || typeof value.revision !== 'string'
      || !/^(0|[1-9][0-9]*)$/.test(value.revision)) throw new Error('Invalid business source revision');
    revisions[value.source_key as BusinessDatabaseKey] = value.revision;
  }
  if (values.rows.length !== BUSINESS_DATABASE_KEYS.length) throw new Error('Incomplete business source revisions');
  const version = JSON.stringify([BUSINESS_PROJECTION_VERSION, row.data_generation, row.manifest_sha256,
    BUSINESS_DATABASE_KEYS.map(key => [key, revisions[key]])]);
  return {generation: row.data_generation, manifestHash: String(row.manifest_sha256), manifest,
    revisions: Object.freeze(revisions), version};
}

export function sourceSchemaVersion(state: BusinessSourceState, key: BusinessDatabaseKey): string {
  return sourceDigest(JSON.stringify([BUSINESS_PROJECTION_VERSION, state.generation, state.manifestHash, key, state.revisions[key]]));
}
