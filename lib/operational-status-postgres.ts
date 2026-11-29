import {getBusinessRuntime} from './business-runtime-node';
import type {BusinessRuntime} from './business-runtime';
import {safeSqlInteger,sqlIdentifier,sqlQuery} from './sql-database';

const dateOnly=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)?value:null;
const timestamp=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)?value:null;
const failed=()=>({state:'error' as const,errorCode:'READ_FAILED' as const});

/** Persisted PostgreSQL metadata only. No SQLite fallback, refresh or repair. */
export async function postgresOperationalStatus(runtime:BusinessRuntime=getBusinessRuntime()) {
  if(runtime.engine!=='postgresql')throw new Error('PostgreSQL operational status requires its admitted runtime');
  const app=sqlIdentifier(runtime.schemas.application),historySchema=sqlIdentifier(runtime.schemas.history);
  const observedAt=new Date().toISOString();
  const history=await runtime.database.read(async tx=>{
    const result=await tx.query(sqlQuery('read','SELECT 1',
      `SELECT COUNT(*) AS imports,MAX(imported_at) AS imported_at,MIN(period_start) AS period_start,MAX(period_end) AS period_end FROM ${historySchema}.history_imports WHERE state='active'`));
    if(result.rows.length!==1)throw new Error('Missing history metadata');
    const row=result.rows[0];
    return {state:'available' as const,activeImports:safeSqlInteger(row.imports),
      lastImportedAt:timestamp(row.imported_at),from:dateOnly(row.period_start),through:dateOnly(row.period_end)};
  }).catch(failed);
  const portfolio=await runtime.database.read(async tx=>{
    const result=await tx.query(sqlQuery('read','SELECT 1',
      `SELECT data_revision,scope_revision,(SELECT COUNT(*) FROM ${app}.portfolio_dirty) AS pending,(SELECT version FROM ${app}.portfolio_model_state WHERE id=1) AS version FROM ${app}.portfolio_revision WHERE id=1`));
    if(result.rows.length!==1)throw new Error('Missing portfolio metadata');
    const row=result.rows[0],version=row.version===null?0:safeSqlInteger(row.version),pending=safeSqlInteger(row.pending);
    return {state:!version?'uninitialized' as const:pending?'stale' as const:'current' as const,
      dataRevision:safeSqlInteger(row.data_revision),scopeRevision:safeSqlInteger(row.scope_revision),pendingRows:pending};
  }).catch(failed);
  return {observedAt,history,portfolio,backup:{state:'external' as const}};
}
