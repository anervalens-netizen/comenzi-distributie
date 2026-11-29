import { businessTable } from './business-sql';
import { BUSINESS_DATABASE_KEYS, type BusinessSchemas } from './business-runtime';
import { sqlQuery, type SqlReader } from './sql-database';

/** A source generation belongs to the database, never to an inode or WAL file. */
export async function readHistoryGeneration(transaction: SqlReader, schemas: BusinessSchemas): Promise<string> {
  if (transaction.dialect !== 'postgresql') throw new Error('PostgreSQL history generation required');
  const result = await transaction.query(sqlQuery('read',
    'SELECT 0 WHERE 0',
    `SELECT c.data_generation,c.contract_version,c.state,c.schema_names,h.epoch,h.revision::text AS revision
      FROM ${businessTable(schemas.application, 'business_runtime_contract')} c
      CROSS JOIN ${businessTable(schemas.history, 'history_revision')} h WHERE c.id=1 AND h.id=1`));
  const row = result.rows[0];
  if (result.rows.length !== 1 || row.state !== 'ready' || row.contract_version !== 'comenzi-business-pg-v1'
    || row.schema_names !== BUSINESS_DATABASE_KEYS.join(',')
    || typeof row.data_generation !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.data_generation)
    || row.data_generation==='00000000-0000-0000-0000-000000000000'
    || typeof row.epoch !== 'string' || !/^[a-f0-9]{32}$/.test(row.epoch)
    || typeof row.revision !== 'string' || !/^(0|[1-9][0-9]*)$/.test(row.revision)) {
    throw new Error('History generation is missing or invalid');
  }
  return JSON.stringify(['postgresql', row.data_generation, schemas.history, row.epoch, row.revision, 'history-schema-v1']);
}
