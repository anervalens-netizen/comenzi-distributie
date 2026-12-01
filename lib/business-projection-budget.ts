import {sqlQuery,type SqlReader} from './sql-database';

// Local SQLite indexing, integrity checks and hashing can exceed the ordinary
// transaction idle budget while all source rows still share one read snapshot.
// Bound the whole projection transaction as well as each idle interval.
export const PROJECTION_TRANSACTION_TIMEOUT_MS = 30 * 60_000;

/** Another transaction is publishing a disposable collection for this database. */
export class BusinessProjectionPreparing extends Error {}

export function remainingReportTime(deadline:number):number {
  const ms=Math.ceil(deadline-performance.now());
  if(!Number.isFinite(ms)||ms<=0)throw Error('Business report deadline exceeded');
  return ms;
}

/** Limit how long the caller waits, including shared reads that it cannot cancel. */
export async function withinReportDeadline<T>(deadline:number,read:()=>Promise<T>):Promise<T> {
  const ms=remainingReportTime(deadline);
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(Error('Business report deadline exceeded')),ms);
  });
  try{
    const result=await Promise.race([read(),timeout]);
    remainingReportTime(deadline);
    return result;
  }finally{clearTimeout(timer);}
}

export async function prepareProjectionTransaction(transaction: SqlReader, deadline?:number): Promise<void> {
  if (transaction.dialect !== 'postgresql') throw new Error('PostgreSQL projection transaction required');
  await transaction.query(sqlQuery('read', 'SELECT 1',
    "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout',$1,true), pg_catalog.set_config('transaction_timeout',$1,true)"),
  [String(deadline===undefined?PROJECTION_TRANSACTION_TIMEOUT_MS:Math.min(PROJECTION_TRANSACTION_TIMEOUT_MS,remainingReportTime(deadline)))]);
}
