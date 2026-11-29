import {sqlQuery} from './sql-database';
import {postgresFirstJsonMember} from './business-json-read';

// Keep raw JSON and first duplicate members. PostgreSQL json preserves the raw
// child values; jsonb would change keys and numeric lexemes before filtering.
const first=postgresFirstJsonMember;
const clientId=first(first('o.payload::json','client'),'id');
const items=first('o.payload::json','items');
const quantity=first('line.source::json','quantity');
const name=first('line.source::json','name');
const code=first('line.source::json','code');

export const partnerStandSlipQuery=sqlQuery('read',`
 SELECT o.id orderId,o.number reference,o.finalized_at finalizedAt,CAST(line.key AS TEXT) lineId,
  json_extract(line.value,'$.code') code,json_extract(line.value,'$.name') type,
  json_extract(line.value,'$.quantity') quantity,COALESCE(json_extract(o.payload,'$.client.cui'),'') cui
 FROM orders o, json_each(o.payload,'$.items') line
 WHERE o.kind='stand_client' AND o.status='finalized' AND o.finalized_at IS NOT NULL
  AND json_extract(o.payload,'$.client.id') IN (SELECT value FROM json_each(?))
  AND json_type(line.value,'$.quantity')='integer' AND json_extract(line.value,'$.quantity')>0
  AND json_type(line.value,'$.name')='text' AND json_type(line.value,'$.code')='text'
 ORDER BY o.finalized_at DESC,o.number ASC,line.key
`, `
 SELECT o.id AS "orderId",o.number AS reference,o.finalized_at AS "finalizedAt",entry.key AS "lineId",
  application.business_json_value(line.source,ARRAY['code']) AS code,
  application.business_json_value(line.source,ARRAY['name']) AS type,
  application.business_json_value(line.source,ARRAY['quantity']) AS quantity,
  COALESCE(application.business_json_value(o.payload,ARRAY['client','cui']),'""'::json) AS cui
 FROM application.orders o
 CROSS JOIN LATERAL (SELECT ${items} AS value) item
 CROSS JOIN LATERAL (
  SELECT (a.position-1)::text AS key,a.value,(a.position-1) AS number_key
   FROM pg_catalog.json_array_elements(CASE WHEN pg_catalog.json_typeof(item.value)='array' THEN item.value ELSE '[]'::json END)
    WITH ORDINALITY AS a(value,position)
  UNION ALL
  SELECT member.key,member.value,NULL::bigint FROM pg_catalog.json_each(
   CASE WHEN pg_catalog.json_typeof(item.value)='object' THEN item.value ELSE '{}'::json END) AS member
  UNION ALL
  SELECT NULL::text,item.value,NULL::bigint WHERE pg_catalog.json_typeof(item.value) NOT IN ('array','object')
 ) entry
 CROSS JOIN LATERAL (SELECT CASE WHEN pg_catalog.json_typeof(entry.value)='string'
  THEN entry.value #>> ARRAY[]::text[] ELSE entry.value::text END AS source) line
 WHERE o.kind='stand_client' AND o.status='finalized' AND o.finalized_at IS NOT NULL
  AND pg_catalog.json_typeof(${clientId})='string'
  AND (${clientId} #>> ARRAY[]::text[]) COLLATE "C" IN (SELECT value COLLATE "C" FROM pg_catalog.json_array_elements_text($1::json))
  AND pg_catalog.json_typeof(${quantity})='number' AND (${quantity})::text ~ '^-?[0-9]+$'
  AND CASE WHEN pg_catalog.json_typeof(${quantity})='number' THEN (${quantity})::text::numeric>0 ELSE false END
  AND pg_catalog.json_typeof(${name})='string' AND pg_catalog.json_typeof(${code})='string'
 ORDER BY o.finalized_at COLLATE "C" DESC,o.number COLLATE "C" ASC,entry.number_key,entry.key COLLATE "C"
`);
