import {sqlQuery,type SqlReader} from './sql-database';

// Local SQLite indexing, integrity checks and hashing can exceed the ordinary
// transaction idle budget while all source rows still share one read snapshot.
// Bound the whole projection transaction as well as each idle interval.
export const PROJECTION_TRANSACTION_TIMEOUT_MS = 30 * 60_000;

/** Another transaction is publishing a disposable collection for this database. */
export class BusinessProjectionPreparing extends Error {}

export async function prepareProjectionTransaction(transaction: SqlReader): Promise<void> {
  if (transaction.dialect !== 'postgresql') throw new Error('PostgreSQL projection transaction required');
  await transaction.query(sqlQuery('read', 'SELECT 1',
    "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout',$1,true), pg_catalog.set_config('transaction_timeout',$1,true)"),
  [String(PROJECTION_TRANSACTION_TIMEOUT_MS)]);
}
