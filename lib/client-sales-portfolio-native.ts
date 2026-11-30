import {customerWarehouseCountKeys,customerWarehouseValues} from './customer-membership-json';
import {consumerAccountCodes,isConsumerAccountCode} from './partner-company-identity';
import {salesYield} from './client-sales-cooperative';
import {sqlIdentifier,sqlQuery,type SqlReader} from './sql-database';
import type {PartnerSummary} from './partner-map-types';
import type {User} from './types';

type CustomerRow={id:string;data:string;warehouse_id:string};
const consumerCodes=consumerAccountCodes.flatMap(code=>[code,'RO'+code]).map(code=>"'"+code+"'").join(',');
const text=(value:unknown):string=>{if(typeof value!=='string')throw new Error('Invalid portfolio text');return value;};

/** The caller authenticates in this same snapshot. Membership is never cached. */
export async function readClientSalesPortfolio(tx:SqlReader,applicationSchema:string,user:User,
  warehouseIds:readonly string[]|undefined):Promise<PartnerSummary[]>{
  if(tx.dialect!=='postgresql')throw new Error('Native portfolio requires PostgreSQL');
  const schema=sqlIdentifier(applicationSchema),actor=Object.freeze({...user});
  const selected=warehouseIds===undefined?null:new Set(warehouseIds);
  const global=actor.role==='manager'&&actor.managerScope==='global';
  const assigned=!global&&actor.role==='manager'?new Set((await tx.query(sqlQuery('read','SELECT 0 WHERE 0',
    `SELECT a.warehouse_id FROM ${schema}.users a JOIN ${schema}.manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=$1 AND a.active=1`),[actor.id])).rows
    .filter(row=>row.warehouse_id!==null).map(row=>text(row.warehouse_id))):null;
  if(selected?.size===0)return [];
  // Read the exact reserved-account predicate once in this snapshot. Keeping it
  // separate lets its existing partial index narrow the raw JSON inputs; inside
  // an ordered anti-join PostgreSQL can instead parse every primary-key row.
  const excluded=new Set((await tx.query<{id:string}>(sqlQuery('read','SELECT 0 WHERE 0',
    `SELECT reserved.id FROM ${schema}.customers reserved WHERE ${schema}._customer_consumer_key(reserved.data) IS NOT NULL AND ${schema}._customer_consumer_key(reserved.data) COLLATE "C" > '' COLLATE "C" AND regexp_replace(translate(${schema}._customer_consumer_key(reserved.data),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ'),'[^A-Z0-9]','','g') IN (${consumerCodes})`))).rows.map(row=>text(row.id)));
  const partners:PartnerSummary[]=[];
  let cursor='';
  for(;;){
    const rows=(await tx.query<CustomerRow>(sqlQuery('read','SELECT 0 WHERE 0',
      `SELECT m.id,c.data,c.warehouse_id FROM ${schema}.portfolio_read_rows m JOIN ${schema}.customers c ON c.id=m.id WHERE c.active=1 AND m.id>$1 ORDER BY m.id LIMIT 512`),[cursor])).rows;
    const ids:string[]=[];
    for(const row of rows){
      if(excluded.has(text(row.id)))continue;
      // The qualified customer schema requires warehouse_id NOT NULL. Refuse
      // a malformed adapter row instead of changing the STRICT SQL contract.
      const raw=text(row.data),fallback=text(row.warehouse_id);
      const members=!global||selected?customerWarehouseValues(raw,fallback):[];
      // Direct json_each comparison has no affinity. The assigned-manager
      // users.warehouse_id join has TEXT affinity, as in readBillingCards.
      const authorized=global||(actor.role==='agent'?members.includes(actor.warehouseId||''):
        customerWarehouseCountKeys(raw,fallback).some(value=>value!==null&&assigned!.has(value)));
      if(authorized&&(!selected||members.some(value=>typeof value==='string'&&selected.has(value))))ids.push(text(row.id));
    }
    if(ids.length){
      const summaries=(await tx.query<{id:string;summary:string}>(sqlQuery('read','SELECT 0 WHERE 0',
        `SELECT id,summary FROM ${schema}.portfolio_read_rows WHERE id IN (SELECT value FROM json_array_elements_text($1::json) AS members(value))`),[JSON.stringify(ids)])).rows;
      const values=new Map(summaries.map(row=>[text(row.id),JSON.parse(text(row.summary)) as PartnerSummary]));
      for(const id of ids){const partner=values.get(id);if(partner&&!isConsumerAccountCode(partner.cui))partners.push(partner);}
    }
    if(rows.length<512)return partners;
    cursor=text(rows.at(-1)!.id);await salesYield();
  }
}
