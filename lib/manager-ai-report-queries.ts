import {sqlQuery} from './sql-database';
import {postgresFirstJsonMember as first,postgresJsonEach} from './business-json-read';

// Fixed native SQL pairs. Raw JSON retains first duplicate members and the
// qualified application reader preserves SQLite scalar/number semantics.
const member=(raw:string,...path:string[])=>path.reduce((value,key)=>first(value,key),raw+'::json');
const text=(value:string)=>`CASE WHEN pg_catalog.json_typeof(${value})='string' THEN ${value} #>> ARRAY[]::text[] END`;
const value=(raw:string,...path:string[])=>`application.business_json_value(${raw},ARRAY[${path.map(key=>"'"+key+"'").join(',')}])`;
const lines=(raw:string,key:string)=>`CROSS JOIN LATERAL (SELECT ${member(raw,key)} AS value) collection
  CROSS JOIN LATERAL ${postgresJsonEach('collection.value')} entry
  CROSS JOIN LATERAL (SELECT CASE WHEN pg_catalog.json_typeof(entry.value)='string'
    THEN entry.value #>> ARRAY[]::text[] ELSE entry.value::text END AS source) line`;
const contains=(expression:string,index:number)=>`${expression} IN
  (SELECT value FROM pg_catalog.json_array_elements_text($${index}::json) AS selected(value))`;
const limit=(index:number)=>`LIMIT CASE WHEN $${index}::bigint<0 THEN NULL ELSE $${index}::bigint END`;
const serials=member('o.payload','serials');
const serialCount=`CASE WHEN pg_catalog.json_typeof(${serials})='array' THEN pg_catalog.json_array_length(${serials}) ELSE 0 END`;
const finalized=text(member('s.value','finalizedAt'));
const number=value('s.value','number');
const numberOrder=`CASE WHEN document IS NULL THEN 0 WHEN pg_catalog.json_typeof(document)='number' THEN 1 ELSE 2 END,
  CASE WHEN pg_catalog.json_typeof(document)='number' THEN (document #>> ARRAY[]::text[])::double precision END,
  CASE WHEN pg_catalog.json_typeof(document)='string' THEN document #>> ARRAY[]::text[] END COLLATE "C"`;

export const managerWarehouseScopeQuery=sqlQuery('read',`
  SELECT warehouse_id id,MAX(warehouse_name) name,
    CASE WHEN COUNT(DISTINCT site_code)=1 THEN MAX(site_code) ELSE NULL END site
  FROM users WHERE role='agent' AND active=1 AND warehouse_id IS NOT NULL
    AND (? IS NULL OR warehouse_id IN (SELECT value FROM json_each(?))) GROUP BY warehouse_id ORDER BY warehouse_id`, `
  SELECT warehouse_id id,MAX(warehouse_name) name,
    CASE WHEN COUNT(DISTINCT site_code)=1 THEN MAX(site_code) ELSE NULL END site
  FROM application.users WHERE role='agent' AND active=1 AND warehouse_id IS NOT NULL
    AND ($1::text IS NULL OR ${contains('warehouse_id',2)}) GROUP BY warehouse_id ORDER BY warehouse_id COLLATE "C"`);

export const managerOrderLinesQuery=sqlQuery('read',`
  SELECT o.number document,COALESCE(o.finalized_at,o.created_at) at,o.status phase,o.kind,
    json_extract(o.payload,'$.warehouseName') warehouse,json_extract(line.value,'$.code') sku,
    json_extract(line.value,'$.name') product,json_extract(line.value,'$.quantity') units,NULL simZeroUnits
  FROM orders o JOIN json_each(o.payload,'$.items') line
  WHERE o.kind IN ('accessories','stands','combined') AND o.status IN ('draft','finalized')
    AND COALESCE(o.finalized_at,o.created_at)>=? AND COALESCE(o.finalized_at,o.created_at)<?
    AND (? IS NULL OR o.user_id IN (SELECT value FROM json_each(?)))
  UNION ALL
  SELECT o.number,COALESCE(o.finalized_at,o.created_at),o.status,o.kind,
    json_extract(o.payload,'$.warehouseName'),json_extract(line.value,'$.code'),
    json_extract(line.value,'$.name'),json_extract(line.value,'$.quantity'),NULL
  FROM orders o JOIN json_each(o.payload,'$.standItems') line
  WHERE o.kind='combined' AND o.status IN ('draft','finalized')
    AND COALESCE(o.finalized_at,o.created_at)>=? AND COALESCE(o.finalized_at,o.created_at)<?
    AND (? IS NULL OR o.user_id IN (SELECT value FROM json_each(?)))
  UNION ALL
  SELECT o.number,COALESCE(o.finalized_at,o.created_at),o.status,o.kind,
    json_extract(o.payload,'$.warehouseName'),NULL,'SIM 0 Vodafone',NULL,COALESCE(json_array_length(o.payload,'$.serials'),0)
  FROM orders o WHERE ? AND o.kind IN ('sim','combined') AND o.status IN ('draft','finalized')
    AND COALESCE(o.finalized_at,o.created_at)>=? AND COALESCE(o.finalized_at,o.created_at)<?
    AND (? IS NULL OR o.user_id IN (SELECT value FROM json_each(?)))
    AND (o.kind='sim' OR json_array_length(o.payload,'$.serials')>0) ORDER BY at,document LIMIT ?`, `
  SELECT o.number document,COALESCE(o.finalized_at,o.created_at) at,o.status phase,o.kind,
    ${value('o.payload','warehouseName')} warehouse,${value('line.source','code')} sku,
    ${value('line.source','name')} product,${value('line.source','quantity')} units,NULL::integer AS "simZeroUnits"
  FROM application.orders o ${lines('o.payload','items')}
  WHERE o.kind IN ('accessories','stands','combined') AND o.status IN ('draft','finalized')
    AND COALESCE(o.finalized_at,o.created_at)>=$1 AND COALESCE(o.finalized_at,o.created_at)<$2
    AND ($3::text IS NULL OR ${contains('o.user_id',4)})
  UNION ALL
  SELECT o.number,COALESCE(o.finalized_at,o.created_at),o.status,o.kind,
    ${value('o.payload','warehouseName')},${value('line.source','code')},
    ${value('line.source','name')},${value('line.source','quantity')},NULL::integer
  FROM application.orders o ${lines('o.payload','standItems')}
  WHERE o.kind='combined' AND o.status IN ('draft','finalized')
    AND COALESCE(o.finalized_at,o.created_at)>=$5 AND COALESCE(o.finalized_at,o.created_at)<$6
    AND ($7::text IS NULL OR ${contains('o.user_id',8)})
  UNION ALL
  SELECT o.number,COALESCE(o.finalized_at,o.created_at),o.status,o.kind,
    ${value('o.payload','warehouseName')},NULL::json,to_json('SIM 0 Vodafone'::text),NULL::json,${serialCount}
  FROM application.orders o WHERE $9::integer<>0 AND o.kind IN ('sim','combined') AND o.status IN ('draft','finalized')
    AND COALESCE(o.finalized_at,o.created_at)>=$10 AND COALESCE(o.finalized_at,o.created_at)<$11
    AND ($12::text IS NULL OR ${contains('o.user_id',13)})
    AND (o.kind='sim' OR ${serialCount}>0) ORDER BY at,document ${limit(14)}`);

export const managerTransferLinesQuery=sqlQuery('read',`
  SELECT json_extract(s.value,'$.number') document,json_extract(s.value,'$.finalizedAt') at,
    json_extract(s.value,'$.source.warehouseName') warehouse,
    CASE WHEN (? IS NULL OR json_extract(s.value,'$.destination.warehouseId') IN (SELECT value FROM json_each(?)))
      THEN json_extract(s.value,'$.destination.warehouseName') ELSE NULL END target,
    json_extract(line.value,'$.code') sku,json_extract(line.value,'$.name') product,json_extract(line.value,'$.quantity') units
  FROM settings s JOIN json_each(s.value,'$.lines') line
  WHERE s.key LIKE 'transfer-v1:%' AND json_extract(s.value,'$.status')='finalized'
    AND json_extract(s.value,'$.finalizedAt')>=? AND json_extract(s.value,'$.finalizedAt')<?
    AND (? IS NULL OR json_extract(s.value,'$.source.agentId') IN (SELECT value FROM json_each(?))) ORDER BY at,document LIMIT ?`, `
  SELECT * FROM (SELECT ${number} document,${finalized} at,
    ${value('s.value','source','warehouseName')} warehouse,
    CASE WHEN ($1::text IS NULL OR ${contains(text(member('s.value','destination','warehouseId')),2)})
      THEN ${value('s.value','destination','warehouseName')} ELSE NULL::json END target,
    ${value('line.source','code')} sku,${value('line.source','name')} product,${value('line.source','quantity')} units
  FROM application.settings s ${lines('s.value','lines')}
  WHERE s.key LIKE 'transfer-v1:%' AND ${text(member('s.value','status'))}='finalized'
    AND ${finalized}>=$3 AND ${finalized}<$4
    AND ($5::text IS NULL OR ${contains(text(member('s.value','source','agentId')),6)})) report
  ORDER BY at COLLATE "C",${numberOrder} ${limit(7)}`);

export const managerInventoryLinesQuery=sqlQuery('read',`
  SELECT json_extract(s.value,'$.finalizedAt') at,json_extract(s.value,'$.warehouseId') warehouseId,
    json_extract(line.value,'$.code') sku,json_extract(line.value,'$.name') product,json_extract(line.value,'$.expected') expected,
    json_extract(line.value,'$.counted') counted
  FROM settings s JOIN json_each(s.value,'$.lines') line
  WHERE s.key LIKE 'inventory-v1:%' AND json_extract(s.value,'$.status')='finalized'
    AND json_extract(s.value,'$.finalizedAt')>=? AND json_extract(s.value,'$.finalizedAt')<?
    AND json_extract(s.value,'$.warehouseId') IN (SELECT value FROM json_each(?)) ORDER BY at,warehouseId LIMIT ?`, `
  SELECT ${finalized} at,${text(member('s.value','warehouseId'))} AS "warehouseId",
    ${value('line.source','code')} sku,${value('line.source','name')} product,${value('line.source','expected')} expected,
    ${value('line.source','counted')} counted
  FROM application.settings s ${lines('s.value','lines')}
  WHERE s.key LIKE 'inventory-v1:%' AND ${text(member('s.value','status'))}='finalized'
    AND ${finalized}>=$1 AND ${finalized}<$2
    AND ${contains(text(member('s.value','warehouseId')),3)} ORDER BY at,"warehouseId" ${limit(4)}`);

export const managerStandLinesQuery=sqlQuery('read',`
  SELECT o.number document,o.finalized_at at,json_extract(o.payload,'$.client.name') partner,
    json_extract(o.payload,'$.warehouseName') warehouse,json_extract(li.value,'$.code') sku,
    json_extract(li.value,'$.name') product,json_extract(li.value,'$.quantity') units
  FROM orders o JOIN json_each(o.payload,'$.items') li
  WHERE o.kind='stand_client' AND o.status='finalized' AND o.finalized_at>=? AND o.finalized_at<?
    AND (? IS NULL OR o.user_id IN (SELECT value FROM json_each(?))) ORDER BY o.finalized_at,o.number,li.key`, `
  SELECT o.number document,o.finalized_at at,${value('o.payload','client','name')} partner,
    ${value('o.payload','warehouseName')} warehouse,${value('line.source','code')} sku,
    ${value('line.source','name')} product,${value('line.source','quantity')} units
  FROM application.orders o ${lines('o.payload','items')}
  WHERE o.kind='stand_client' AND o.status='finalized' AND o.finalized_at>=$1 AND o.finalized_at<$2
    AND ($3::text IS NULL OR ${contains('o.user_id',4)})
  ORDER BY o.finalized_at COLLATE "C",o.number COLLATE "C",entry.number_key NULLS FIRST,entry.key COLLATE "C" NULLS FIRST,entry.position`);
