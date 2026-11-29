import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from './test-node-bundle.mjs';

const codec='sqlite-real-text-json-v1';
const keys=['application','sales','usage','history','vodafone_ledger','vodafone_report',
  'digi_ledger','digi_report','partner_activity','vodafone_focus'];
function fixture() {
  const schemas=keys.map(key=>({key,tables:[{name:'fixture',primaryKey:['id'],
    columns:[{name:'id',affinity:'integer',nullable:false}]}],
    objects:[{type:'table',name:'fixture',table:'fixture',sql:'CREATE TABLE fixture(id INTEGER PRIMARY KEY)'}]}));
  schemas[0].tables.push({name:'partner_profiles',primaryKey:['customer_id'],columns:[
    {name:'customer_id',affinity:'text',nullable:false},
    {name:'position_accuracy',affinity:'real',nullable:true,storageCodec:codec},
  ]});
  schemas[0].objects.push({type:'table',name:'partner_profiles',table:'partner_profiles',
    sql:'CREATE TABLE partner_profiles(customer_id TEXT PRIMARY KEY,position_accuracy REAL)'});
  return {version:'comenzi-business-storage-v1',schemas};
}
const profile=manifest=>manifest.schemas[0].tables[1];
const accuracy=manifest=>profile(manifest).columns[1];

mkdirSync(resolve('work'),{recursive:true});
const directory=mkdtempSync(resolve('work/business-storage-codec-test-'));
let checks=0;
try {
  const output=join(directory,'contract.mjs');
  await build({stdin:{contents:"export * from './lib/business-projection-contract.ts';",resolveDir:process.cwd(),loader:'ts'},
    outfile:output,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent'});
  const api=await import(pathToFileURL(output));

  // Valid metadata is retained exactly; this parser never converts row values.
  const valid=fixture(),before=JSON.stringify(valid);
  assert.equal(api.validateStorageManifest(valid),valid);
  assert.equal(JSON.stringify(valid),before);
  assert.equal(accuracy(valid).affinity,'real');
  assert.equal(accuracy(valid).nullable,true);
  const ordinary=fixture();ordinary.schemas[0].tables.pop();ordinary.schemas[0].objects.pop();
  assert.equal(api.validateStorageManifest(ordinary),ordinary);
  checks++;

  // The mixed-affinity field must declare the one owned codec. Missing tags,
  // aliases and values inherited from a prototype cannot authorize a decoder.
  const missing=fixture();delete accuracy(missing).storageCodec;
  assert.throws(()=>api.validateStorageManifest(missing),/storage codec/);
  for(const tag of [undefined,null,'','unknown-v1','sqlite-real-text-json-v2',false,{},[codec]]) {
    const value=fixture();accuracy(value).storageCodec=tag;
    assert.throws(()=>api.validateStorageManifest(value),/storage codec/);
  }
  const inherited=fixture();delete accuracy(inherited).storageCodec;
  Object.setPrototypeOf(accuracy(inherited),{storageCodec:codec});
  assert.throws(()=>api.validateStorageManifest(inherited),/storage codec/);
  for(const affinity of ['integer','text','blob']) {
    const value=fixture();accuracy(value).affinity=affinity;
    assert.throws(()=>api.validateStorageManifest(value),/storage codec/);
  }
  const required=fixture();accuracy(required).nullable=false;
  assert.throws(()=>api.validateStorageManifest(required),/storage codec/);
  checks++;

  // The same spelling on another schema, table or column is not this contract.
  for(const key of keys.filter(key=>key!=='application')) {
    const value=fixture(),target=value.schemas.find(schema=>schema.key===key);
    target.tables.push(structuredClone(profile(value)));
    assert.throws(()=>api.validateStorageManifest(value),/codec outside/);
  }
  for(const rename of ['table','column']) {
    const value=fixture();
    if(rename==='table')profile(value).name='other_profiles';
    else accuracy(value).name='latitude';
    assert.throws(()=>api.validateStorageManifest(value),/codec outside/);
  }
  for(const tag of [codec,undefined,null,'unknown-v1']) {
    const value=fixture();value.schemas[1].tables[0].columns[0].storageCodec=tag;
    assert.throws(()=>api.validateStorageManifest(value),/codec outside/);
  }
  checks++;

  // Declaring storage compatibility must not widen the reporting projection.
  assert.equal(api.REPORT_APPLICATION_TABLES.includes('partner_profiles'),false);
  assert.equal(api.projectedTable(valid.schemas[0],profile(valid)),undefined);
  assert.equal(api.projectedTable({key:'usage'},profile(valid)),undefined);
  const users=api.projectedTable({key:'application'},{name:'users',primaryKey:['id'],columns:[
    {name:'id'},{name:'role'},{name:'password_hash'},{name:'token_hash'},
  ]});
  assert.deepEqual(users.columns.map(column=>column.name),['id','role']);
  checks++;
  console.log(JSON.stringify({businessStorageCodec:'passed',checks,liveDatabase:false,productionEffects:false}));
}finally{rmSync(directory,{recursive:true,force:true});}
