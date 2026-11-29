import assert from 'node:assert/strict';
import {applySyntheticBusinessSchema} from './business-synthetic-schema.mjs';

const schemas=['application','sales','usage','history','vodafone_ledger','vodafone_report',
  'digi_ledger','digi_report','partner_activity','vodafone_focus'];
const generation='11111111-2222-4333-8444-555555555555';
const tables=Object.fromEntries(schemas.map((key,index)=>[key,Array.from({length:index===0?97:1},(_,n)=>`table_${n}`)]));
const schemaPlan={format:'comenzi-business-schema-plan-v1',schemas,tables,sourceImportSequence:0,
  roles:{applicationOwner:'owner_a',applicationReader:'reader',applicationWriter:'writer',salesOwner:'owner_s',importer:'importer'},
  createSteps:[{name:'create-native',statements:['SELECT 1 /* exact native statement fixture */','SELECT 2 /* exact native statement fixture */']}],
  postCopySteps:[{name:'activate-native',statements:['SELECT 3 /* exact native statement fixture */']}]};
const manifest={version:'comenzi-business-storage-v1',schemas:schemas.map(key=>({key,tables:tables[key].map(name=>({name}))}))};
function connection({marker='comenzi-business-disposable-fixture-v1:'+generation,database='fixture',existing=[]}={}){
 const calls=[];
 return {processID:91,calls,async query(sql,values){
   calls.push({sql,values});
   if(sql.includes('shobj_description'))return {rows:[{database,backend_pid:91,marker}]};
   if(sql.startsWith('SELECT nspname'))return {rows:existing};
   if(sql.startsWith('SELECT state,'))return {rows:[{state:'loading',data_generation:generation}]};
   return {rows:[]};
 }};
}
const owner=connection();
const options={owner,schemaPlan,manifest,dataGeneration:generation,expectedDatabase:'fixture'};
const result=await applySyntheticBusinessSchema(options);
assert.equal(result.readyPublished,false);assert.equal(result.admissionState,'loading');assert.equal(result.seedRows,8);
const calls=owner.calls;
assert.deepEqual(calls.slice(2,4).map(x=>x.sql),schemaPlan.createSteps[0].statements);
assert.deepEqual(calls.slice(-3,-2).map(x=>x.sql),schemaPlan.postCopySteps[0].statements);
assert.equal(calls.filter(x=>x.sql.startsWith('INSERT INTO')).length,8);
assert.equal(calls.filter(x=>x.sql.includes('business_source_revisions')).length,0,'Composer owns its source counter seeds');
assert.equal(calls.some(x=>/\b(?:BEGIN|COMMIT|SET ROLE|CREATE ROLE|DROP SCHEMA)\b/.test(x.sql)),false);
const epoch=calls.find(x=>x.sql.startsWith('INSERT INTO history.history_revision')).values[0];
assert.match(epoch,/^[a-f0-9]{32}$/);
assert.equal(calls.some(x=>x.sql.includes("'ready'")),false);
console.log(JSON.stringify({case:'native-phase-order-with-eight-minimal-seeds-and-loading-only',passed:true,databaseExecution:false}));
for(const change of [{marker:null},{database:'production'},{existing:[{nspname:'application'}]}]){
 const rejected=connection(change);
 await assert.rejects(()=>applySyntheticBusinessSchema({...options,owner:rejected}));
 assert.ok(rejected.calls.every(x=>x.sql.startsWith('SELECT ')),'No schema change before exact admission');
}
await assert.rejects(()=>applySyntheticBusinessSchema({...options,owner:{query(){throw Error('Pool must be rejected before any query');}}}));
console.log(JSON.stringify({case:'unmarked-wrong-database-existing-schema-and-pool-refused-before-ddl',passed:true,databaseExecution:false}));
