import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createCustomerSqliteOracle } from './customer-sqlite-fixture.mjs';

// Measured native TEXT-affinity outcomes. REAL formatting is not delegated to
// PostgreSQL or JSON.stringify by the target implementation.
export const countyAffinityCases=Object.freeze([
 ['integer-text','1','1',false,'integer','1','{"county":1}',1],
 ['integer-real-text','1','1.0',true,'integer','1','{"county":"1.0"}',2],
 ['real-integer-text','1.0','1',true,'real','1.0','{"county":"1"}',2],
 ['real-real-text','1.0','1.0',false,'real','1.0','{"county":1.0}',1],
 ['true-text','true','1',false,'integer','1','{"county":true}',1],
 ['false-text','false','0',false,'integer','0','{"county":false}',1],
 ['real-fraction-text','1.5','1.5',false,'real','1.5','{"county":1.5}',1],
 ['negative-zero-text','-0.0','0.0',false,'real','0.0','{"county":-0.0}',1],
 ['null-empty','null','',true,'null',null,'{"county":""}',2],
 ['object-text','{"x":1}','{"x":1}',false,'text','{"x":1}','{"county":{"x":1}}',1],
 ['int64-text','9223372036854775807','9223372036854775807',false,'integer','9223372036854775807','{"county":9223372036854775807}',1],
 ['real-exponent-text','1e20','1.0e+20',false,'real','1.0e+20','{"county":1e20}',1],
].map(([name,literal,county,distinct,type,castText,stored,delta])=>Object.freeze({name,literal,county,distinct,type,castText,stored,delta})));

export function runNativeCountyAffinityContract() {
 const cases=[];
 for(const input of countyAffinityCases) {
  const db=createCustomerSqliteOracle();
  const id='customer.native.county-affinity.'+input.name;
  try {
   const raw='{"county":'+input.literal+'}';
   db.prepare("INSERT INTO location_county_overrides VALUES('customer','customer',?)").run(input.county);
   const comparison={...db.prepare("SELECT json_extract(?,'$.county') IS NOT (SELECT county FROM location_county_overrides WHERE kind='customer' AND id='customer') AS distinct_value,typeof(json_extract(?,'$.county')) AS storage_type,CAST(json_extract(?,'$.county') AS TEXT) AS cast_text").get(raw,raw,raw)};
   assert.deepEqual(comparison,{distinct_value:Number(input.distinct),storage_type:input.type,cast_text:input.castText});
   db.prepare("INSERT INTO customers VALUES('customer','warehouse-a',?,1)").run(raw);
   const row={...db.prepare("SELECT * FROM customers").get()};
   const revisions={...db.prepare("SELECT data_revision,scope_revision,(SELECT revision FROM crm_directory_revision) AS crm_revision FROM portfolio_revision").get()};
   assert.deepEqual(row,{id:'customer',warehouse_id:'warehouse-a',data:input.stored,active:1});
   assert.deepEqual(revisions,{data_revision:100+input.delta,scope_revision:200,crm_revision:300+input.delta});
   cases.push({id,passed:true,input,comparison,row,revisions});
  } catch(error) {
   cases.push({id,passed:false,error:{name:error.name,message:error.message}});
   return {passed:false,cases};
  } finally {db.close();}
 }
 return {passed:true,cases};
}

if(import.meta.url===new URL(process.argv[1],'file:').href) {
 const result=runNativeCountyAffinityContract();
 console.log(JSON.stringify({kind:'customer-native-county-affinity',node:process.version,sqlite:process.versions.sqlite,
  fixtureSha256:createHash('sha256').update(readFileSync(new URL('./customer-sqlite-fixture.mjs',import.meta.url))).digest('hex'),
  caseCount:result.cases.length,...result}));
 if(!result.passed)process.exitCode=1;
}
