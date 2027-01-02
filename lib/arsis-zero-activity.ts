import {sqlQuery,safeSqlInteger,type SqlReader} from './sql-database';

const validDate=(v:string)=>/^20\d{2}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;
export function zeroActivityPeriod(params:URLSearchParams,now=new Date()){
  if(params.size!==3||!['kind','start','end'].every(k=>params.getAll(k).length===1))return null;
  const kind=params.get('kind')!,start=params.get('start')!,end=params.get('end')!;
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Bucharest'}).format(now);
  // Only the most recently closed business date and its month-to-date window.
  const yesterday=new Date(new Date(today+'T00:00:00Z').getTime()-86400000).toISOString().slice(0,10);
  if(!['sales_agent','sales_location','sim_sales_digi','sim_sales_vodafone'].includes(kind)||!validDate(start)||!validDate(end)||end!==yesterday||start!==end.slice(0,7)+'-01')return null;
  return {kind,start,end};
}
type Period=NonNullable<ReturnType<typeof zeroActivityPeriod>>;

export async function inspectZeroActivity(transaction:SqlReader,period:Period){
  if(transaction.dialect!=='postgresql')throw Error('Authoritative PostgreSQL snapshot required');
  // Count actual rows (not signed/net quantities); a return must not appear
  // as zero activity. Active client history is the displayed source.
  const statements:Record<string,string>={
    sales_agent:'SELECT COUNT(*)::text AS rows FROM sales.sales_rows WHERE date BETWEEN $1 AND $2',
    sales_location:"SELECT COUNT(*)::text AS rows FROM history.history_rows r JOIN history.history_imports i ON i.id=r.import_id AND i.state='active' WHERE r.date BETWEEN $1 AND $2",
    sim_sales_digi:'SELECT COUNT(*)::text AS rows FROM digi_ledger.activation_movements WHERE movement_date BETWEEN $1 AND $2',
    sim_sales_vodafone:'SELECT COUNT(*)::text AS rows FROM vodafone_ledger.activation_movements WHERE movement_date BETWEEN $1 AND $2',
  };
  if(!Object.hasOwn(statements,period.kind))throw Error('Unknown Arsis destination');
  const result=await transaction.query(sqlQuery('read','SELECT 0 WHERE 0',statements[period.kind]),[period.start,period.end]);
  if(result.rows.length!==1)throw Error('Unable to verify distinct destination');
  const rows=safeSqlInteger(result.rows[0].rows);
  if(rows<0)throw Error('Invalid row count');
  return {version:1,kind:period.kind,period:{start:period.start,end:period.end},rows,source:'postgresql',verified:rows===0};
}
