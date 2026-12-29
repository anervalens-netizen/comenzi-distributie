// Replace only the transaction source. The projection files, hashes, integrity
// checks, publication, report worker and post-calculation version check are real.
import assert from 'node:assert/strict';
import {activationTables,testActivationProjection} from './activation-projection-fixture.mjs';
import {createHash} from 'node:crypto';
import {chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {build} from './test-node-bundle.mjs';

const keys=['application','sales','usage','history','vodafone_ledger','vodafone_report','digi_ledger','digi_report','partner_activity','vodafone_focus'];
const generation='11111111-2222-3333-4444-555555555555',epoch='a'.repeat(32),metadata=JSON.stringify({sourceLogicalRevision:JSON.stringify(['postgresql',generation,'history',epoch,'1','history-schema-v1'])});
const data=new Map();
 const schemas=[];
 for(const key of keys){
  const tables=[],objects=[];
  const table=(name,fields,rows=[])=>{
   const columns=fields.split(',').map(p=>{const [name,affinity='text']=p.split(' '); return {name,affinity,nullable:false}});
   const sql='CREATE TABLE '+name+'('+columns.map((c,i)=>c.name+' '+c.affinity+(i===0?' PRIMARY KEY':' NOT NULL')).join(',')+')';
   tables.push({name,columns,primaryKey:[columns[0].name]});objects.push({name,table:name,type:'table',sql});
   data.set(key+'.'+name,rows.map(row=>Object.fromEntries(columns.map((c,i)=>[c.name,row[i]]))));
  };
  if(key==='sales'){
   table('sales_meta','key,value',[['revision','1']]);
   table('sales_imports','id integer,imported_by',[[1,'fixture']]);
   table('sales_months','month,import_id integer,imported_at,filename,file_hash,revision integer',[['2026-01',1,'2026-01-03','example.xlsx','synthetic',1]]);
   table('sales_rows','id integer,import_id integer,site_code,location,item_code,date,order_number,quantity integer,price_cents integer,value_cents integer,month,item_name,brand,category,sub_category,agent',[[1,1,'SITE','WARE','X','2026-01-02','DOC1',3,50,150,'2026-01','Item','B','C','S','A']]);
  } else if(key==='partner_activity') table('meta','key,value',[['snapshot',metadata]]);
  else if(key==='history'){
   table('history_revision','id integer,epoch,revision integer',[[1,epoch,1]]);
   table('history_rows','id integer,import_id integer,identity_id integer,date,tr,document_number,item_code,quantity_micros integer,price_cents integer,value_cents integer,customer_name,raw_json',[[1,1,1,'2026-01-02','WARE','DOC1','X',3000000,50,150,'SYNTH','{}']]);
   table('history_imports','id integer,state',[[1,'active']]);table('history_identities','id integer,client_code',[[1,'SYNTH']]);
   for(const name of ['history_meta','history_references','history_allocations'])table(name,'id integer,payload');
   for(const t of tables.slice(1))for(const op of ['INSERT','UPDATE','DELETE']){
    const name='history_revision_'+t.name+'_'+op.toLowerCase();
    objects.push({name,type:'trigger',table:t.name,sql:'CREATE TRIGGER '+name+' AFTER '+op+' ON '+t.name+' BEGIN UPDATE history_revision SET revision=revision+1 WHERE id=1; END'});
   }
  } else if(!activationTables(key,table,objects))table('synthetic','id integer,payload');
  if(key==='history')objects.push({name:'payload_key',type:'index',table:'history_allocations',sql:'CREATE INDEX payload_key ON history_allocations(payload,id)'});
  schemas.push({key,tables,objects});
 }
 const manifest=JSON.stringify({version:'comenzi-business-storage-v1',schemas});
const control={state:'ready',contract_version:'comenzi-business-pg-v1',schema_names:keys.join(','),data_generation:generation,
  epoch,revision:'1',manifest_json:manifest,manifest_sha256:createHash('sha256').update(manifest).digest('hex')};
const revisions=keys.map(source_key=>({source_key,revision:'1'}));
const exported=new Set();
let forbidPublication=false,beforeRevisionRead;
let reading=false,active=false,snapshots=0,failExport=false;
function rows(sql){
  if(sql.includes('pg_catalog.set_config('))return [{}];
  if(sql.includes('business_storage_manifest')||sql.includes('history_revision')&&sql.includes('business_runtime_contract'))return [control];
  if(sql.includes('business_source_revisions')){beforeRevisionRead?.();return revisions;}
  if(sql.includes('pg_try_advisory_xact_lock')){
    assert(!forbidPublication,'Unexpected publisher lock');
    return [{admitted:true}];
  }
  const [,key,table]=sql.match(/FROM "([a-z_]+)"\."([a-z_]+)"/)??[];
  assert.ok(data.has(key+'.'+table));
  if(failExport && key==='history')throw Error('Synthetic export failure');
  if(sql.includes('maximum_row_bytes'))return [{maximum_row_bytes:'1024'}];
  exported.add(key);
  return data.get(key+'.'+table);
}
const runtime={schemas:Object.fromEntries(keys.map(key=>[key,key])),database:{async read(read){
  assert.equal(reading,false);reading=true;snapshots++;
  try {
    return await read({dialect:'postgresql',async query(query){
      assert.equal(reading,true);assert.equal(active,false);assert.equal(query.kind,'read');
      active=true;
      try{await yieldTurn();return {rows:rows(query.postgresql),changes:0};}
      finally{active=false;}
    }});
  }finally{assert.equal(active,false);reading=false;}
}}};

const cwd=process.cwd(),previousRoot=process.env.MOBIUP_PG_PROJECTION_DIR;
mkdirSync(resolve('work'),{recursive:true});
const dir=mkdtempSync(resolve('work/cold-report-'));
try{
  const bundle=join(dir,'report.mjs');
  const options={bundle:true,format:'esm',platform:'node',packages:'external'};
  await build({...options,entryPoints:['lib/business-report-worker.ts'],outfile:join(dir,'business-report-worker.mjs')});
  await build({...options,stdin:{contents:[
    "export {ActivationPartnerProjectionChanged} from './lib/activation-portfolio';",
    "export {ProjectionChecks} from './lib/business-projection-verification';",
    "export {getBusinessProjection} from './lib/business-projection-node';",
    "export {requestBusinessReport} from './lib/business-report-runtime';",
    "export {setRuntime} from './lib/business-runtime-node';",
  ].join('\n'),resolveDir:cwd},outfile:bundle,plugins:[{name:'fixture',setup(b){
    b.onResolve({filter:/^\.\/(?:lib\/)?business-runtime-node(?:\.ts)?$/},()=>({path:'runtime',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:
      'let runtime; export function setRuntime(value){runtime=value;} export function getBusinessRuntime(){return runtime;}'}));
  }}]});
  process.chdir(dir);
  const api=await import(pathToFileURL(bundle));
  api.setRuntime(runtime);
  const cache=join(dir,'cache');
  process.env.MOBIUP_PG_PROJECTION_DIR=cache;
  const report=()=>api.requestBusinessReport('commercial-focus',['2026-01',['X'],
    [{id:'u',siteCode:'SITE',warehouseName:'WARE'}],new Set(['u'])]);
  const expected={lastDate:'2026-01-02',importedAt:'2026-01-03',quantities:new Map([['u',new Map([['X',3]])]]),excludedRows:0,unmatchedRows:0};
  const scan=async changed=>{
    exported.clear();snapshots=0;
    assert.deepEqual(await report(),expected);
    assert.deepEqual([...exported],changed);assert.equal(snapshots,2);
  };
  const reportKeys=keys.filter(key=>key!=='usage');
  const components=join(cache,'components'),collections=join(cache,'collections');
  await scan(reportKeys);
  await scan([]);
  for(const name of readdirSync(components))rmSync(join(components,name,'verification.json'),{force:true});
  // The unpinned monthly read needs no new collection or unrelated scans,
  // even when an operator import has invalidated the previous full version.
  const salesView=(scope,source)=>api.requestBusinessReport('sales-view',['2026-01',scope],source);
  const operator=revisions.find(row=>row.source_key==='vodafone_report');
  operator.revision='2';forbidPublication=true;
  const direct=await api.getBusinessProjection(undefined,'sales','2026-01');
  assert.equal(direct.salesOnly,true);
  assert.deepEqual((await salesView('SITE')).summary,{rows:1,quantity:3,value:1.5});
  assert.equal((await salesView('OTHER')).summary.rows,0);
  snapshots=0;
  beforeRevisionRead=()=>{if(snapshots===2)operator.revision='3';};
  try {
    assert.equal((await salesView('SITE')).summary.rows,1);
    assert.equal(snapshots,4,'a changed publication requires a fresh calculation and version check');
  } finally {beforeRevisionRead=undefined;}
  assert.deepEqual(readdirSync(direct.directory).sort(),['data.sqlite','receipt.json','verification.json']);
  assert.equal(readdirSync(collections).length,1);
  const verified=readdirSync(components).filter(name=>readdirSync(join(components,name)).includes('verification.json'));
  assert.equal(verified.length,1);assert.match(verified[0],/^sales-/);
  await assert.rejects(salesView('SITE',direct),/complete business projection/);
  await assert.rejects(api.getBusinessProjection(undefined,'sales','2025-12'),/Unexpected publisher lock/);
  const salesRevision=revisions.find(row=>row.source_key==='sales');
  salesRevision.revision='2';
  await assert.rejects(salesView('SITE'),/Unexpected publisher lock/);
  salesRevision.revision='1';operator.revision='1';forbidPublication=false;
  const full=await api.getBusinessProjection();
  assert.equal((await api.getBusinessProjection(undefined,'sales','2025-12')).directory,full.directory);
  assert.deepEqual(await salesView('SITE'),await salesView('SITE',full));
  for(const name of readdirSync(components))rmSync(join(components,name,'verification.json'),{force:true});
  const changed=['history','partner_activity'];
  for(const row of revisions)if(changed.includes(row.source_key))row.revision='2';
  await scan(changed);
  for(const name of readdirSync(collections)){
    const ready=JSON.parse(readFileSync(join(collections,name,'ready.json'),'utf8'));
    assert.deepEqual(ready.components.map(item=>item.key),reportKeys);
  }
  await scan([]);
  // The SQL lane fails while the reusable lane has cold files in flight.
  // Neither lane may outlive this transaction or publish the collection.
  for(const name of readdirSync(components))rmSync(join(components,name,'verification.json'),{force:true});
  for(const row of revisions)if(changed.includes(row.source_key))row.revision='3';
  failExport=true;
  await assert.rejects(report(),/Synthetic export failure/);
  assert.equal(readdirSync(collections).length,2);
  assert.deepEqual(readdirSync(join(cache,'building')),[]);
  assert.equal(reading,false);assert.equal(active,false);
  failExport=false;
  // A corrupt reusable component must prevent publication, including when
  // another lane is exporting data for the exact same pinned snapshot.
  const sales=join(components,readdirSync(components).find(name=>name.startsWith('sales-')),'data.sqlite');
  const bytes=readFileSync(sales),offset=bytes.indexOf(Buffer.from('DOC1'));
  assert.ok(offset>0);bytes[offset]=75;
  chmodSync(sales,0o600);writeFileSync(sales,bytes);chmodSync(sales,0o400);
  await assert.rejects(salesView('SITE'),/checksum/);
  await assert.rejects(report(),/checksum/);
  assert.equal(readdirSync(collections).length,2);
  assert.deepEqual(readdirSync(join(cache,'building')),[]);
  // An immediate failure before the export lane resumes cancels the first
  // export deterministically, without relying on scan timings.
  const app=join(components,readdirSync(components).find(name=>name.startsWith('application-')),'data.sqlite');
  chmodSync(app,0o600);exported.clear();
  await assert.rejects(report(),/Invalid reporting component file/);
  assert.equal(exported.size,0,'cancelled lane queried export rows');
  assert.equal(readdirSync(collections).length,2);
  assert.deepEqual(readdirSync(join(cache,'building')),[]);
  assert.equal(reading,false);assert.equal(active,false);
  await testActivationProjection({api,rows,keys,exported,revisions,cache:join(dir,'activation-cache')});
  console.log(JSON.stringify({coldReport:'passed',syntheticOnly:true,components:reportKeys.length,changed:changed.length}));
}finally{
  process.chdir(cwd);
  if(previousRoot===undefined)delete process.env.MOBIUP_PG_PROJECTION_DIR;
  else process.env.MOBIUP_PG_PROJECTION_DIR=previousRoot;
  rmSync(dir,{recursive:true,force:true});
}
