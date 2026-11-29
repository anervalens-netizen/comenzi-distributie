import {sqlIdentifier,sqlQuery,safeSqlInteger,type SqlReader,type SqlValue,type SqlRow} from './sql-database';
import type {BusinessSchemas} from './business-runtime';
import {readHistoryGeneration} from './business-history';
import type {User} from './types';
import {sqliteJsonValue as billingJsonValue,postgresFirstJsonMember as firstMember} from './business-json-read';
export {sqliteJsonValue as billingJsonValue} from './business-json-read';
import {customerWarehouseValues,customerWarehouseCountKeys} from './customer-membership-json';

export type BillingCard={id:string;cui:string|null;name:string|null;inScope:number;historyCode:string|null;crmCode:string|null;franchiseCodes:string|null};
export type BillingImport={id:number;sha256:string;from:string;to:string};
export type BillingRecord={date:string;erpSite:string;document:string;seller:string;sku:string;product:string;quantity:number;value:number|null;owner:string;cui:string;sourceFranchise:string;pointKey:string;sourcePartner:string};
export interface BillingSnapshot {
  generation():Promise<string>;
  reference():Promise<string>;
  imports(from:string,to:string):Promise<BillingImport[]>;
  records(reference:string,from:string,to:string,skus:readonly string[]|null):AsyncIterable<BillingRecord>;
}

export async function readBillingCards(tx:SqlReader,schema:string,user:User,warehouses:string[]|undefined):Promise<BillingCard[]>{
  if(tx.dialect!=='postgresql')throw new Error('PostgreSQL billing cards require the qualified customer schema');
  const s=sqlIdentifier(schema),data='c.data::json';
  const keys=[firstMember(data,'cui'),firstMember(data,'name'),firstMember(firstMember(data,'historyCatalog'),'franchiseCode'),firstMember(firstMember(data,'crm'),'franchiseCode'),firstMember(data,'historyFranchises')];
  const global=user.role==='manager'&&user.managerScope==='global';
  const assigned=!global&&user.role!=='agent'?new Set((await tx.query(sqlQuery('read',
    `SELECT a.warehouse_id FROM ${s}.users a JOIN ${s}.manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=? AND a.active=1`,
    `SELECT a.warehouse_id FROM ${s}.users a JOIN ${s}.manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=$1 AND a.active=1`),[user.id])).rows.map(row=>String(row.warehouse_id))):null;
  const consumer=`pg_catalog.regexp_replace(pg_catalog.translate(${s}._customer_consumer_key(c.data),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ'),'[^A-Z0-9]','','g')`;
  const rows=(await tx.query(sqlQuery('read','SELECT 0 WHERE 0',
    `SELECT c.id,c.data,c.warehouse_id,${keys.map((key,i)=>`(${key})::text AS j${i}`).join(',')},CASE WHEN
      COALESCE(${consumer} NOT IN ('CLIENTGEN','ROCLIENTGEN','GENERICPARTENER','ROGENERICPARTENER','GENERICPARTNER','ROGENERICPARTNER'),TRUE) THEN 1 ELSE 0 END AS commercial
      FROM ${s}.customers c WHERE c.active=1 ORDER BY c.id`))).rows;
  return rows.map(row=>{
    const raw=String(row.data),warehouse=String(row.warehouse_id);
    // Direct json_each comparison has no affinity; the users.warehouse_id JOIN
    // has TEXT affinity. Preserve that distinction, including embedded JSON.
    const members=(!global||warehouses)?customerWarehouseValues(raw,warehouse):[];
    const authorized=global||(user.role==='agent'?members.includes(user.warehouseId||''):
      customerWarehouseCountKeys(raw,warehouse).some(value=>value!==null&&assigned!.has(value)));
    const selected=warehouses===undefined||members.some(value=>typeof value==='string'&&warehouses.includes(value));
    return {id:String(row.id),inScope:safeSqlInteger(row.commercial)===1&&authorized&&selected?1:0,
      ...Object.fromEntries(['cui','name','historyCode','crmCode','franchiseCodes'].map((key,i)=>[key,billingJsonValue(row['j'+i] as string|null)]))} as BillingCard;
  });
}

/** All reads, including generation, remain in the caller's one snapshot. */
export function postgresBillingSnapshot(tx:SqlReader,schemas:BusinessSchemas):BillingSnapshot{
  const s=sqlIdentifier(schemas.history);
  return {
    generation:()=>readHistoryGeneration(tx,schemas),
    reference:async()=>{
      const value=(await tx.query(sqlQuery('read',`SELECT value FROM ${s}.history_meta WHERE key='current_reference'`,
        `SELECT value FROM ${s}.history_meta WHERE key='current_reference'`))).rows[0]?.value;
      if(value===undefined||value===null)return '';
      if(typeof value!=='string')throw new Error('Billing reference must be stored as text');
      return value;
    },
    imports:async(from,to)=>(await tx.query(sqlQuery('read',`SELECT id,sha256,period_start "from",period_end "to" FROM ${s}.history_imports WHERE state='active' AND period_start<=? AND period_end>=? ORDER BY period_start,id`,
      `SELECT id,sha256,period_start "from",period_end "to" FROM ${s}.history_imports WHERE state='active' AND period_start<=$1 AND period_end>=$2 ORDER BY period_start,id`),[to,from])).rows.map(row=>({...row,id:safeSqlInteger(row.id)}) as BillingImport),
    async *records(reference,from,to,skus){
      let after:[string,number,string,number]|null=null;
      for(;;){
        const params:SqlValue[]=[reference,from,to,skus===null?0:1,JSON.stringify(skus??[]),after?1:0,after?.[0]??'',after?.[1]??0,after?.[2]??'',after?.[3]??0];
        const select=`SELECT r.date,r.site_id AS "erpSite",r.document_number AS document,r.tr AS seller,r.item_code AS sku,r.item_name AS product,r.customer_name AS "sourcePartner",r.quantity_micros AS quantity,r.value_cents AS value,`;
        const joins=`FROM ${s}.history_rows r JOIN ${s}.history_imports h ON h.id=r.import_id AND h.state='active' AND r.date BETWEEN h.period_start AND h.period_end
          JOIN ${s}.history_allocations a ON a.identity_id=r.identity_id AND a.reference_id=`;
        const tail=`JOIN ${s}.history_identities i ON i.id=r.identity_id`;
        const sqlite=select+`json_extract(a.partner_ids_json,'$[0]') AS owner,i.client_code AS cui,i.franchise_code AS "sourceFranchise",a.point_key AS "pointKey",r.import_id,r.sheet,r.source_row `+joins+`? ${tail}
          WHERE r.date BETWEEN ? AND ? AND (CASE WHEN ? THEN r.item_code IN (SELECT value FROM json_each(?)) ELSE 1 END)
          AND a.status='direct_code' AND json_array_length(a.partner_ids_json)=1
          AND (?=0 OR (r.date,r.import_id,r.sheet,r.source_row)>(?,?,?,?)) ORDER BY r.date,r.import_id,r.sheet,r.source_row LIMIT 256`;
        const pg=select+`(a.partner_ids_json::json->0)::text AS owner_json,i.client_code AS cui,i.franchise_code AS "sourceFranchise",a.point_key AS "pointKey",r.import_id,r.sheet,r.source_row `+joins+`$1 ${tail}
          WHERE r.date BETWEEN $2 AND $3 AND ($4::integer=0 OR r.item_code IN (SELECT value FROM pg_catalog.json_array_elements_text($5::json) AS p(value)))
          AND a.status='direct_code' AND pg_catalog.json_array_length(a.partner_ids_json::json)=1
          AND ($6::integer=0 OR (r.date,r.import_id,r.sheet,r.source_row)>($7,$8::bigint,$9,$10::bigint)) ORDER BY r.date,r.import_id,r.sheet,r.source_row LIMIT 256`;
        const batch:SqlRow[]=(await tx.query(sqlQuery('read',sqlite,pg),params)).rows;
        for(const row of batch){
          yield {...row,owner:tx.dialect==='postgresql'?billingJsonValue(row.owner_json as string|null):row.owner,
            quantity:safeSqlInteger(row.quantity),value:row.value===null?null:safeSqlInteger(row.value)} as BillingRecord;
        }
        if(batch.length<256)return;
        const last:SqlRow=batch[batch.length-1];after=[String(last.date),safeSqlInteger(last.import_id),String(last.sheet),safeSqlInteger(last.source_row)];
      }
    },
  };
}
