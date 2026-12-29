// Synthetic frozen SQLite projections and a receipt-only PostgreSQL boundary.
// No database connection, HTTP listener, production data or calculation worker.
import assert from 'node:assert/strict';
import {build} from './test-node-bundle.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,chmodSync,rmSync,renameSync,symlinkSync,statSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';

mkdirSync('work',{recursive:true});
const root=mkdtempSync(resolve('work/business-import-recovery-')),data=join(root,'input'),projection=join(root,'projection');
const previous={cwd:process.cwd(),data:process.env.MOBIUP_DATA_DIR,projection:process.env.MOBIUP_PG_PROJECTION_DIR,engine:process.env.MOBIUP_DATABASE_ENGINE};
process.env.MOBIUP_DATA_DIR=data;process.env.MOBIUP_PG_PROJECTION_DIR=join(root,'projections');process.env.MOBIUP_DATABASE_ENGINE='postgresql';
mkdirSync(join(data,'client-history'),{recursive:true,mode:0o700});mkdirSync(projection,{mode:0o700});
const checks=[],receipts=new Map(),selected=process.argv[2]||'all';
let writes=0;
try{
  const stateModule=JSON.stringify(resolve('lib/business-source-state.ts'));
  const fixtures={
    'reserve-files':'export * from "node:fs";import {renameSync as move} from "node:fs";export function renameSync(src,dst){globalThis.__reserveMove?.(src,dst);move(src,dst);}',
    './business-projection-node':'export async function getBusinessProjection(_,profile){const f=globalThis.__historyStageFixture;f.profile=profile;return f.projection;}',
    './business-source-state':'export {sourceDigest,sourceSchemaVersion} from '+stateModule+';export async function readBusinessSourceState(){return globalThis.__historyStageFixture.state;}',
    './business-import-runtime':'export const getBusinessImportRuntime=()=>globalThis.__historyStageFixture.runtime;export const businessImportAuthority=()=>async()=>{};export const withBusinessImport=(...args)=>globalThis.__historyStageFixture.write(...args);',
    './business-runtime-node':'export const postgresBusinessEnabled=()=>true;export const getBusinessRuntime=()=>globalThis.__historyStageFixture.runtime;',
    './business-import-authorization':'export const withBusinessImportAuthorization=(_request,_user,action)=>action();',
    './import-write-authorization':'export const importAuthorization=(_request,user)=>({userId:user.id,profileVersion:1,managerScope:"global",tokenHash:"fixture"});',
    './server':'export const fail=(status,message)=>{throw Object.assign(Error(message),{status});};export const requireManager=user=>{if(user.role!=="manager")throw Error("Manager required");};export const response=(body,status=200)=>Response.json(body,{status});export const jsonBody=request=>request.json();export const readLimited=async request=>Buffer.from(await request.arrayBuffer());',
    'history-worker':'import {EventEmitter} from "node:events";export const spawn=()=>{const child=new EventEmitter();child.pid=process.pid;child.unref=()=>{};return child;};',
  };
  await build({stdin:{contents:"export * from './lib/business-import-stage';export * from './lib/business-import-reserve';export * from './lib/business-import-publish';export * from './lib/business-projection-contract';export * from './lib/business-projection-verification';export * from './lib/business-runtime';export * from './lib/client-history-import-node';",loader:'ts',resolveDir:resolve('.')},
    outfile:join(root,'fixture.mjs'),bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent',plugins:[{name:'synthetic-business-boundaries',setup(plugin){
      plugin.onResolve({filter:/^\.\/business-|^\.\/import-write-authorization$|^\.\/server$/},args=>Object.hasOwn(fixtures,args.path)?{path:args.path,namespace:'fixture'}:undefined);
      plugin.onResolve({filter:/^node:fs$/},args=>args.importer.endsWith('/business-import-reserve.ts')?{path:'reserve-files',namespace:'fixture'}:undefined);
      plugin.onResolve({filter:/^node:child_process$/},args=>args.importer.endsWith('/client-history-import-node.ts')?{path:'history-worker',namespace:'fixture'}:undefined);
      plugin.onResolve({filter:/^\/.*business-source-state\.ts$/,namespace:'fixture'},args=>({path:args.path,namespace:'file'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:fixtures[args.path],loader:'js'}));
    }}]});
  const api=await import(pathToFileURL(join(root,'fixture.mjs')));
  const published=new Map();
  for(const key of api.REPORT_SCHEMA_KEYS){
    const path=join(projection,api.PROJECTION_PATHS[key]);mkdirSync(dirname(path),{recursive:true,mode:0o700});
    const db=new DatabaseSync(path);db.exec('CREATE TABLE fixture(id INTEGER PRIMARY KEY)');
    if(key==='history'){
      db.exec("CREATE TABLE history_revision(id INTEGER PRIMARY KEY,epoch TEXT,revision INTEGER);INSERT INTO history_revision VALUES(1,'0123456789abcdef0123456789abcdef',1)");
      for(const table of ['history_meta','history_references','history_imports','history_identities','history_allocations','history_rows']){
        db.exec('CREATE TABLE '+table+'(id INTEGER)');
        for(const op of ['INSERT','UPDATE','DELETE'])db.exec('CREATE TRIGGER history_revision_'+table+'_'+op.toLowerCase()+' AFTER '+op+' ON '+table+' BEGIN UPDATE history_revision SET revision=revision+1 WHERE id=1; END');
      }
    }
    if(key==='application')db.exec(`CREATE TABLE customers(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      INSERT INTO customers VALUES('a','{"cui":"RO10"}'),('ă:','{}'),('z','{"cui":""}')`);
    if(key==='application')db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES('distribution-rules-v1','{}')");
    if(key==='digi_ledger'||key==='vodafone_ledger')db.exec('CREATE TABLE activation_imports(sha256 TEXT PRIMARY KEY,source_kind TEXT)');
    if(key==='partner_activity')db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);INSERT INTO meta VALUES('snapshot','{}')");
    db.close();chmodSync(path,0o400);
    if(key==='application'||key==='history'){
      const component=join(root,'components',key,'data.sqlite'),version='c'.repeat(64);
      mkdirSync(dirname(component),{recursive:true,mode:0o700});
      renameSync(path,component);symlinkSync(component,path);
      const built=await api.prepareProjectionComponent(component,{key,version,path:component});
      built.publishVerification();published.set(key,{component,version});
    }
  }
  const state={generation:randomUUID(),manifestHash:'a'.repeat(64),manifest:{version:'comenzi-business-storage-v1',schemas:api.BUSINESS_DATABASE_KEYS.map(key=>({key,tables:[{name:'fixture',columns:[{name:'id',affinity:'integer',nullable:false}],primaryKey:['id']}],objects:[]}))},
    revisions:Object.fromEntries(api.BUSINESS_DATABASE_KEYS.map(key=>[key,'1'])),version:'fixture'};
  let catalogFingerprint=api.historyCatalogFingerprint(join(projection,api.PROJECTION_PATHS.application));
  const readCatalog=async query=>{
    assert.match(query.postgresql,/business_import_history_catalog_fingerprint/);
    return {rows:[{value:catalogFingerprint}],changes:0};
  };
  const transaction={dialect:'postgresql',query:readCatalog};
  const runtime={schemas:{application:'application'},database:{read:async action=>action({dialect:'postgresql',query:async(query,values)=>{
    if(query.postgresql.includes('business_import_history_catalog_fingerprint'))return readCatalog(query);
    assert.match(query.postgresql,/business_import_receipts/);
    const row=receipts.get(values[0]);return {rows:row?[row]:[],changes:0};
  }})}};
  globalThis.__historyStageFixture={projection:{directory:projection,state},state:structuredClone(state),runtime,write:()=>{writes++;throw Error('Unexpected publication');}};
  const bytes=Buffer.from('synthetic history input longer than one byte'),hash=createHash('sha256').update(bytes).digest('hex');
  const makeRequest=(directHistory=false)=>{
    const id=randomUUID(),folder=directHistory?join(data,'client-history','import-jobs',id):join(data,'import-engine-spool',id);
    mkdirSync(folder,{recursive:true,mode:0o700});writeFileSync(join(folder,directHistory?'input.xlsx':'source.xlsx'),bytes,{mode:0o600});
    return {mode:'execute',action:'preview',action_id:id,directHistory,job:{id,kind:'sales_location',actor:{id:'fixture-manager'},source:{filename:'fixture.xlsx',sha256:hash,size:bytes.length},payload:{commit_authorization:{userId:'fixture-manager'}}}};
  };
  const prepare=request=>api.withImportStageLock(request.job.id,()=>api.prepareStage(request));
  if(selected==='all'||selected==='sim'){
    const directory=join(root,'sim-delta');
    mkdirSync(directory,{mode:0o700});
    const context={kind:'sim_sales_vodafone',actionId:randomUUID(),manifest:state.manifest,sourceVersion:'synthetic',changedSchemas:['vodafone_ledger']};
    const row=(id,kind='upsert')=>({kind,cells:[['i',String(id)]]});
    const run=async({fail=false,malformed=false,truncate=false}={})=>{
      const records=[
        {kind:'begin',format:'comenzi-business-import-delta-v1',sourceVersion:context.sourceVersion,actionId:context.actionId},
        {kind:'table',schema:'vodafone_ledger',table:'fixture',mode:'keyed'},
        ...Array.from({length:200},(_,i)=>row(i)),
      ];
      if(!truncate)records.push(malformed?row(200,'unexpected'):row(0,'delete'),
        ...Array.from({length:201},(_,i)=>row(i+200)),{kind:'end_table'},{kind:'end',changes:402,tables:1});
      const raw=records.map(record=>JSON.stringify(record)+'\n').join('');
      writeFileSync(join(directory,'delta.ndjson'),raw);
      writeFileSync(join(directory,'delta-receipt.json'),JSON.stringify({
        bytes:Buffer.byteLength(raw),sha256:createHash('sha256').update(raw).digest('hex'),changes:402,tables:1}));
      const calls=[];let active=false;
      const writer={dialect:'postgresql',query:async(statement,values)=>{
        assert.equal(active,false,'No second SQL statement before the previous batch settles');
        active=true;
        try{
          calls.push([statement.postgresql.split(' ')[0],values.length,values[0]]);
          await new Promise(resolve=>setTimeout(resolve,5));
          if(fail)throw Error('Synthetic database failure');
          return {changes:values.length,rows:[]};
        }finally{active=false;}
      }};
      try{
        const applied=await api.applyBusinessDelta(writer,directory,context);
        assert.deepEqual(applied,{changes:402,tables:1});
        assert.deepEqual(calls,[['INSERT',200,'0'],['DELETE',1,'0'],['INSERT',200,'200'],['INSERT',1,'400']]);
      }finally{
        assert.equal(active,false,'The transaction must be idle before commit or rollback');
        if(fail||malformed||truncate)assert.equal(calls.length,1);
      }
    };
    await run();
    await assert.rejects(run({fail:true}),/Synthetic database failure/);
    await assert.rejects(run({malformed:true}),/Invalid typed import event/);
    await assert.rejects(run({truncate:true}),/changed or is incomplete/);
    checks.push('SIM delta publication serializes SQL and drains pending writes on stream and statement failures');
  }
  if(selected==='all'||selected==='sim'){
    const digi=join(projection,api.PROJECTION_PATHS.digi_ledger);
    for(const [kind,bootstrap] of [['sim_sales_vodafone',false],['sim_activations_vodafone',false],
      ['sim_activations_digi',false],['sim_sales_digi',true],['sim_sales_digi',false]]){
      const request=makeRequest();request.job.kind=kind;
      globalThis.__historyStageFixture.profile=null;
      const {directory,context}=await prepare(request);
      assert.equal(globalThis.__historyStageFixture.profile,'sim-stage');
      const provider=kind.endsWith('_digi')?'digi':'vodafone';
      const changed=provider==='digi'?['digi_ledger','digi_report']:['vodafone_ledger','vodafone_report','vodafone_focus'];
      assert.deepEqual(context.changedSchemas,changed);
      assert.deepEqual(Object.keys(context.revisions),provider==='digi'?[...changed,'vodafone_ledger']:changed);
      const pinned=new Set(['application',...changed,...(bootstrap?['vodafone_ledger']:[])]);
      for(const key of api.REPORT_SCHEMA_KEYS){
        const path=api.PROJECTION_PATHS[key],saved=join(directory,'baseline',path);
        const seed=key==='application'?join(directory,'data',path):join(directory,'data',dirname(path),'current',path.split('/').at(-1));
        assert.equal(existsSync(saved),pinned.has(key),kind+' baseline '+key);
        assert.equal(existsSync(seed),pinned.has(key),kind+' seed '+key);
        const original=statSync(join(projection,path));assert.equal(original.nlink,1);
        if(!pinned.has(key))continue;
        assert.notEqual(statSync(saved).ino,original.ino);
        assert.equal(statSync(seed).ino,statSync(saved).ino);
        assert.equal(statSync(seed).mode&0o777,0o400);
      }
      rmSync(directory,{recursive:true});
      if(bootstrap){
        chmodSync(digi,0o600);const ledger=new DatabaseSync(digi);
        try{ledger.exec("INSERT INTO activation_imports VALUES('earlier','internal')");}
        finally{ledger.close();chmodSync(digi,0o400);}
      }
    }
    checks.push('SIM seeds share private read-only baselines, with Vodafone reference data for the first Digi sales import');
    const source=globalThis.__historyStageFixture.projection,cache=process.env.MOBIUP_PG_PROJECTION_DIR;
    source.components=['vodafone_ledger','vodafone_report'].map(key=>{
      const path=join(projection,api.PROJECTION_PATHS[key]);
      return {key,path,version:'a'.repeat(64),bytes:statSync(path).size,sha256:createHash('sha256').update(readFileSync(path)).digest('hex')};
    });
    const reserve=join(cache,'sim-reserve-v1'),ledger=join(reserve,api.PROJECTION_PATHS.vodafone_ledger);
    const cancelled=new AbortController();cancelled.abort();
    await assert.rejects(api.warmImportReserve(source,cancelled.signal),{name:'AbortError'});
    const warm=await api.warmImportReserve(source);
    if(warm!=='skipped'){
      assert.equal(warm,'ready');
      assert.equal(await api.warmImportReserve(source),'current');
      const saved=statSync(ledger),request=makeRequest();request.job.kind='sim_sales_vodafone';
      assert.equal(saved.nlink,1);assert.notEqual(saved.ino,statSync(source.components[0].path).ino);
      const interrupted=join(cache,'import-stages','.preparing-'+request.job.id);
      mkdirSync(interrupted,{mode:0o700});
      writeFileSync(join(interrupted,'partial'),'abandoned before publication');
      const first=await prepare(request);
      assert.equal(existsSync(interrupted),false);
      assert.equal(existsSync(join(first.directory,'partial')),false);
      assert.equal(api.readStage(first.directory).phase,'preview');
      assert.equal(statSync(join(first.directory,'baseline',api.PROJECTION_PATHS.vodafone_ledger)).ino,saved.ino);
      assert.equal(existsSync(reserve),false);
      assert.equal(api.claimImportReserve(source,first.directory),undefined);
      assert.equal(await api.warmImportReserve(source),'ready');
      const [component]=source.components;
      component.version='b'.repeat(64);
      assert.equal(api.claimImportReserve(source,first.directory),undefined);
      // A stale slot must be renamed out of reach before deleting any member.
      const retired=join(cache,'.sim-reserve-building-v1','retired');
      let moved=false;
      globalThis.__reserveMove=(src,dst)=>{
        if(src===reserve){assert.equal(dst,retired);assert.ok(existsSync(ledger));moved=true;}
      };
      try{assert.equal(await api.warmImportReserve(source),'ready');}
      finally{delete globalThis.__reserveMove;}
      assert.ok(moved);
      assert.equal(existsSync(retired),false);
      // A replacement can also win between the initial proof and the claim.
      // The claimed files must never be used after that race.
      globalThis.__reserveMove=(src,dst)=>{
        assert.equal(src,reserve);assert.equal(dst,join(first.directory,'reserve'));
        rmSync(ledger);
      };
      try{assert.equal(api.claimImportReserve(source,first.directory),undefined);}
      finally{delete globalThis.__reserveMove;}
      assert.equal(existsSync(join(first.directory,'reserve')),false);
      component.version='a'.repeat(64);
      assert.equal(await api.warmImportReserve(source),'ready');
      chmodSync(ledger,0o600);writeFileSync(ledger,'modified');chmodSync(ledger,0o400);
      assert.equal(api.claimImportReserve(source,first.directory),undefined);
      const retry=makeRequest();retry.job.kind='sim_activations_vodafone';
      const second=await prepare(retry);
      assert.deepEqual(readFileSync(join(second.directory,'baseline',api.PROJECTION_PATHS.vodafone_ledger)),readFileSync(component.path));
      for(const path of [first.directory,second.directory])rmSync(path,{recursive:true});
      checks.push('A verified reserve can be used once. Modified and stale copies are never admitted');
    }
  }
  if(selected==='all'||selected==='source'){
    globalThis.__historyStageFixture.profile=null;
    const request=makeRequest(),{directory,context}=await prepare(request);
    assert.equal(globalThis.__historyStageFixture.profile,undefined);
    for(const [key,{component,version}] of published){
      const before=await api.readVerifiedProjectionComponent(component,key,version);
      assert.ok(before,'Published reporting must remain valid while a preview owns its baseline');
      const saved=join(directory,'baseline',api.PROJECTION_PATHS[key]),working=join(directory,'data',api.PROJECTION_PATHS[key]);
      assert.notEqual(statSync(saved).ino,statSync(component).ino);
      assert.equal(statSync(component).nlink,1);
      assert.equal(statSync(saved).mode&0o777,0o400);
      assert.equal(statSync(working).ino===statSync(saved).ino,!context.changedSchemas.includes(key));
    }
    checks.push('published report remains readable during an active import with independent private baseline files');
    assert.equal(await api.currentStageVersion(transaction,context),context.sourceVersion);
    globalThis.__historyStageFixture.state.revisions.application='2';
    assert.equal(await api.currentStageVersion(transaction,context),context.sourceVersion,'Unrelated application writes leave the catalog fingerprint unchanged');
    const originalFingerprint=catalogFingerprint;
    const modified=join(root,'new-catalog.sqlite'),catalog=new DatabaseSync(modified);
    catalog.exec(`CREATE TABLE customers(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      INSERT INTO customers VALUES('a','{"cui":"RO11"}'),('ă:','{}'),('z','{"cui":""}')`);
    catalog.close();catalogFingerprint=api.historyCatalogFingerprint(modified);
    assert.notEqual(await api.currentStageVersion(transaction,context),context.sourceVersion,'A CUI edit must invalidate a staged history/partner-activity calculation');
    await assert.rejects(api.executePostgresImport({...request,action:'commit',job:{...request.job,preview:{businessSourceVersion:context.sourceVersion}}}),/preview is stale/);
    assert.deepEqual(context.changedSchemas,['history','partner_activity']);
    assert.equal(api.readStage(directory).phase,'preview');assert.equal(writes,0);
    catalogFingerprint=originalFingerprint;
    globalThis.__historyStageFixture.state=structuredClone(state);
    const legacy={...context,catalogFingerprint:undefined,revisions:{history:'1',partner_activity:'1'},sourceVersion:api.stageSourceVersion(state,['history','partner_activity'],null)};
    api.saveStage(directory,legacy);
    await assert.rejects(api.executePostgresImport({...request,action:'commit',job:{...request.job,preview:{businessSourceVersion:legacy.sourceVersion}}}),/preview is stale/);
    assert.equal(api.readStage(directory).phase,'preview');assert.equal(writes,0);
    rmSync(directory,{recursive:true,force:true});
    checks.push('unrelated application writes remain valid and a catalog edit rejects publication before writes');
  }
  if(selected==='all'||selected==='recovery'){
    const jobs=[];
    for(let n=0;n<4;n++){
      const request=makeRequest(true),{directory,context}=await prepare(request),id=request.job.id,folder=join(data,'client-history','import-jobs',id),now=new Date().toISOString();
      context.phase='calculated';context.actionId=id;api.saveStage(directory,context);
      writeFileSync(join(directory,'delta.ndjson'),'disposable sealed delta');writeFileSync(join(directory,'delta-digests.sqlite'),'disposable digests');
      const job={id,userId:'fixture-manager',directory:data,source:join(folder,'input.xlsx'),filename:'fixture.xlsx',operation:'import',state:'failed',phase:'error',message:'worker stopped after commit',createdAt:now,updatedAt:now,businessSourceHash:hash,...(n===3?{}:{businessSourceSize:bytes.length})};
      writeFileSync(join(folder,'status.json'),JSON.stringify(job),{mode:0o600});
      if(n===2)rmSync(job.source); // A persisted size also permits receipt recovery after input cleanup.
      const result={state:'completed',result:{fileHash:hash,status:'imported'},receipt:{verified:true,action_id:id,source_sha256:hash}};
      receipts.set(id,{kind:'sales_location',actor_id:job.userId,input_sha256:hash,result_json:JSON.stringify(result)});jobs.push({job,directory});
    }
    const archive=join(data,'client-history','client-sales-originals');mkdirSync(archive,{mode:0o700});writeFileSync(join(archive,hash+'.xlsx'),bytes,{mode:0o600});
    for(const {job,directory} of jobs){
      const response=await api.historyImportStatus(new Request('http://fixture.invalid/status?job='+job.id),{id:job.userId,role:'manager'});
      assert.equal((await response.json()).job.state,'completed');
      assert.equal(api.readStage(directory).phase,'published','Read-back confirmed receipt must release the disposable stage');
      for(const name of ['baseline','data','delta.ndjson','delta-digests.sqlite'])assert.equal(existsSync(join(directory,name)),false,name);
      assert.equal(existsSync(job.source),false);assert.equal(writes,0);
    }
    const next=makeRequest(),prepared=await prepare(next);assert.equal(prepared.context.phase,'preview');
    checks.push('four failed history workers reconcile exact source size, clean heavy stages and admit another preview');
    writeFileSync(join(root,'client-history-import-worker.mjs'),'// fixture worker is intercepted');
    process.chdir(root);
    const uploaded=await api.historyImportPreview(new Request('http://fixture.invalid/preview',{method:'POST',headers:{'X-Client-Sales-Filename':'fixture.xlsx'},body:bytes}),{id:'new-fixture-manager',role:'manager'});
    const uploadedJob=(await uploaded.json()).job;
    const persisted=JSON.parse(readFileSync(join(data,'client-history','import-jobs',uploadedJob.id,'status.json'),'utf8'));
    assert.equal(persisted.businessSourceHash,hash);assert.equal(persisted.businessSourceSize,bytes.length);
    checks.push('history upload durably stores exact source size with its hash before launch');
  }
  console.log(JSON.stringify({passed:true,checks,liveDatabase:false,productionEffects:false}));
}finally{
  process.chdir(previous.cwd);
  for(const [key,value] of [['MOBIUP_DATA_DIR',previous.data],['MOBIUP_PG_PROJECTION_DIR',previous.projection],['MOBIUP_DATABASE_ENGINE',previous.engine]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  delete globalThis.__historyStageFixture;rmSync(root,{recursive:true,force:true});
}
