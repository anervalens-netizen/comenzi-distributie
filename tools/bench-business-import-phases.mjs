// Phase profile of the staged Vodafone/Digi SIM import path.
//
// The four phases of a PostgreSQL-cutover import are measured separately on an
// isolated, wholly synthetic fixture:
//
//   1. immutable projection copying   (prepareStage: the private snapshot)
//   2. private calculation             (business_import_stage.py -> import_engine_sim)
//   3. typed delta generation          (business_import_delta.py)
//   4. PostgreSQL publication          (applyBusinessDelta against an isolated cluster)
//
// Nothing here touches a production database, a real projection or a real
// source file. The PostgreSQL cluster is created, used and removed by this
// harness inside its own scratch directory.
import {build} from './test-node-bundle.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import pg from 'pg';

const tools=resolve(import.meta.dirname);
const root=resolve(tools,'..');
const args=process.argv.slice(2);
const option=(name,fallback)=>{const index=args.indexOf('--'+name);return index>=0&&args[index+1]?args[index+1]:fallback;};
const flag=name=>args.includes('--'+name);
const rows=Number(option('rows','4000'));
const history=Number(option('history','3'));
const historyRows=Number(option('history-rows','4000'));
const kind=option('kind','sim_sales_vodafone');
const label=option('label','run');
const out=option('out','');
const parent=resolve(option('base',join(root,'work','business-import-phases')));
const reuse=flag('reuse-fixture');
mkdirSync(parent,{recursive:true,mode:0o700});
const base=mkdtempSync(join(parent,'run-'));
const fixtureDir=reuse?parent:base;
const bundleFile=join(tools,'.business-import-phases.'+randomUUID()+'.bundle.mjs');
let preserve=false;
const postgresBin=option('postgres-bin','');
const keep=flag('keep');

const AFFINITY={integer:'bigint',real:'double precision',text:'text',blob:'bytea'};

function processIo(){
  const counters={};
  try{
    for(const line of readFileSync('/proc/self/io','utf8').split('\n')){
      const [key,value='']=line.split(':',2);
      if(value!=='')counters[key.trim()]=Number(value.trim());
    }
  }catch{/* the platform does not expose process counters */ }
  return counters;
}

function deltaIo(before,after){
  const result={};
  for(const key of ['rchar','wchar','read_bytes','write_bytes','syscr','syscw'])result[key]=(after[key]||0)-(before[key]||0);
  return result;
}

function buildFixture(reuse){
  const script=join(tools,'business_import_phase_fixture.py');
  const state=join(fixtureDir,'state.json');
  if(reuse){
    // A built fixture is an input, not a measurement: the same projection and
    // the same source make the before and the after run comparable.
    const previous=JSON.parse(readFileSync(state,'utf8'));
    return {source:join(fixtureDir,'sources','measured.xlsx'),sourceSha256:previous.sourceSha256,
      sourceBytes:statSync(join(fixtureDir,'sources','measured.xlsx')).size};
  }
  const result=spawnSync('python3',[script,'--base',base,'--rows',String(rows),'--history',String(history),
    '--history-rows',String(historyRows)],{cwd:root,encoding:'utf8',maxBuffer:64*1024*1024});
  if(result.status!==0)throw Error('Fixture build failed: '+result.stderr);
  return JSON.parse(result.stdout);
}

async function bundle(){
  const outfile=bundleFile;
  const stateModule=JSON.stringify(join(tools,'..','lib','business-source-state.ts'));
  const fixtures={
    './business-projection-node':'export async function getBusinessProjection(){return globalThis.__phaseFixture.projection;}',
    './business-source-state':'export {sourceDigest,sourceSchemaVersion} from '+stateModule+';export async function readBusinessSourceState(){return globalThis.__phaseFixture.state;}',
    './business-import-runtime':'export const getBusinessImportRuntime=()=>globalThis.__phaseFixture.runtime;export const businessImportAuthority=()=>async()=>{};export const withBusinessImport=(...args)=>globalThis.__phaseFixture.write(...args);',
  };
  await build({stdin:{contents:"export * from './lib/business-import-stage';export * from './lib/business-import-publish';export * from './lib/business-projection-contract';",loader:'ts',resolveDir:root},
    outfile,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent',plugins:[{name:'phase-fixture',setup(plugin){
      plugin.onResolve({filter:/^\.\/business-(projection-node|source-state|import-runtime)$/},args=>({path:args.path,namespace:'fixture'}));
      plugin.onResolve({filter:/^\/.*business-source-state\.ts$/,namespace:'fixture'},args=>({path:args.path,namespace:'file'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:fixtures[args.path],loader:'js'}));
    }}]});
  return outfile;
}

function startPostgres(directory){
  const preferred=resolve(process.env.HOME||'.','.local','share','mise','installs','postgres','17.12','bin');
  const binaries=(postgresBin?[resolve(postgresBin)]:[preferred,...(process.env.PATH||'').split(':').filter(Boolean)])
    .find(dir=>['initdb','pg_ctl','postgres'].every(cmd=>existsSync(join(dir,cmd))));
  if(!binaries){
    if(postgresBin)throw Error('Incomplete PostgreSQL bin directory');
    return null;
  }
  const initdb=join(binaries,'initdb');
  const data=join(directory,'data');
  mkdirSync(directory,{recursive:true,mode:0o700});

  const init=spawnSync(initdb,['-D',data,'-U','bench','--auth=trust','-E','UTF8'],{encoding:'utf8'});
  if(init.status!==0)throw Error('Isolated PostgreSQL initdb failed: '+init.stderr);
  // The socket directory must stay short; the cluster data stays in the scratch tree.
  const socket=mkdtempSync('/tmp/pg-phase-');
  const port=55432;
  preserve=true;
  const start=spawnSync(join(binaries,'pg_ctl'),['-D',data,'-l',join(directory,'postgres.log'),
    '-o',`-p ${port} -k ${socket} -c listen_addresses=''`,'start'],{encoding:'utf8'});
  if(start.status!==0)throw Error('Isolated PostgreSQL start failed: '+start.stdout+start.stderr);
  return {binaries,data,directory,port,socket,stop(){
    const stopped=spawnSync(join(binaries,'pg_ctl'),['-D',data,'-m','fast','stop'],{encoding:'utf8'});
    if(stopped.status!==0)throw Error('PostgreSQL stop unconfirmed, preserving '+base);
    preserve=false;
    rmSync(socket,{recursive:true});
  }};
}

async function prepareSchemas(client,state){
  for(const schema of state.manifest.schemas){
    await client.query('CREATE SCHEMA IF NOT EXISTS "'+schema.key+'"');
    for(const table of schema.tables){
      const columns=table.columns.map(column=>'"'+column.name+'" '+AFFINITY[column.affinity]
        +(column.nullable?'':' NOT NULL'));
      if(table.primaryKey.length)columns.push('PRIMARY KEY ('+table.primaryKey.map(name=>'"'+name+'"').join(', ')+')');
      await client.query('CREATE TABLE IF NOT EXISTS "'+schema.key+'"."'+table.name+'" ('+columns.join(', ')+')');
    }
  }
}

// The timed delta assumes historical rows already exist. Seed first, then
// compare every projected row after commit, including duplicates and nulls.
const projectedFiles={vodafone_ledger:'activations.sqlite',vodafone_report:'activation-report.sqlite',
  vodafone_focus:'vodafone-focus-evidence.sqlite'};
async function projectionRows(client,state,directory,seed){
  let count=0;
  for(const [key,file] of Object.entries(projectedFiles)){
    const db=new DatabaseSync(join(directory,file),{readOnly:true});
    try{
      for(const table of state.manifest.schemas.find(s=>s.key===key).tables){
        const names=table.columns.map(c=>'"'+c.name+'"').join(',');
        const target='"'+key+'"."'+table.name+'"';
        const stmt=db.prepare('SELECT '+names+' FROM "'+table.name+'"');
        stmt.setReadBigInts(true);
        const digest=row=>createHash('sha256').update(JSON.stringify(table.columns.map(c=>{
          const v=row[c.name];
          if(v===null)return null;
          if(c.affinity==='blob')return Buffer.from(v).toString('hex');
          return c.affinity==='real'?Number(v):String(v);
        }))).digest('hex');
        const expected=[];
        const batch=[];
        async function flush(){
          if(!batch.length)return;
          const values=[];
          const sql=batch.map(row=>'('+table.columns.map(c=>{
            const value=row[c.name];
            values.push(value instanceof Uint8Array?Buffer.from(value):value);
            return '$'+values.length;
          }).join(',')+')');
          await client.query('INSERT INTO '+target+' ('+names+') VALUES '+sql.join(','),values);
          batch.length=0;
        }
        for(const row of stmt.iterate()){
          count++;
          if(seed){
            batch.push(row);
            if(batch.length>=300)await flush();
          }else expected.push(digest(row));
        }
        if(seed)await flush();
        else{
          const actual=(await client.query('SELECT '+names+' FROM '+target)).rows.map(digest).sort();
          expected.sort();
          if(actual.length!==expected.length||actual.some((v,i)=>v!==expected[i]))
            throw Error('Publication mismatch in '+target+': '+actual.length+' vs '+expected.length);
        }
      }
    }finally{db.close();}
  }
  return count;
}

// The semantic content of an import, without the values that belong to one
// run: the action, the generation, the timestamps and the auto identifiers.
const GOLDEN_TABLES={
  ledger:['activation_imports','activation_movements','activation_occurrences','activation_facts','activation_effective_movements'],
  report:['monthly','monthly_contributions','details','cohorts','dimension_monthly','sites'],
  focus:['activation_imports','activation_observations','activation_effective_movements','activation_movements','activation_meta'],
};
const GOLDEN_EXCLUDED=['id','import_id','source_row','imported_at','built_at'];

function tableDigest(path,tables){
  // A content digest of the derived tables, independent of the volatile columns.
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const digest=createHash('sha256');
    for(const name of tables){
      const present=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      if(!present)continue;
      const columns=db.prepare('PRAGMA table_xinfo("'+name+'")').all()
        .filter(column=>!GOLDEN_EXCLUDED.includes(column.name))
        .map(column=>column.name);
      if(!columns.length)continue;
      const rows=db.prepare('SELECT '+columns.map(column=>'"'+column+'"').join(', ')+' FROM "'+name+'"').all();
      const lines=rows.map(row=>columns.map(column=>JSON.stringify(row[column])??'null').join('|')).sort();
      digest.update(name+'\n');
      for(const line of lines)digest.update(line+'\n');
    }
    return digest.digest('hex');
  }finally{db.close();}
}

async function main(){
  const fixture=buildFixture(reuse);
  const projection=join(fixtureDir,'projection');
  const state=JSON.parse(readFileSync(join(fixtureDir,'state.json'),'utf8'));
  const input=join(base,'input');
  mkdirSync(input,{recursive:true,mode:0o700});
  const dataRoot=join(base,'data');
  mkdirSync(dataRoot,{recursive:true,mode:0o700});
  const jobId=randomUUID();
  const spool=join(dataRoot,'import-engine-spool',jobId);
  mkdirSync(spool,{recursive:true,mode:0o700});
  const source=readFileSync(fixture.source);
  writeFileSync(join(spool,'source.xlsx'),source,{mode:0o400});
  const request={mode:'execute',action:'preview',action_id:randomUUID(),job:{id:jobId,kind,actor:{id:'synthetic-manager',label:'Synthetic',type:'human'},
    source:{filename:'synthetic.xlsx',sha256:fixture.sourceSha256,size:fixture.sourceBytes,date_start:'2026-10-01',date_end:'2026-10-31',source_at:'2026-10-31'},
    payload:{company:'MobiUp',commit_authorization:{userId:'synthetic-manager',profileVersion:1,managerScope:'global',tokenHash:'synthetic-hash'}}},options:{}};
  const previous={data:process.env.MOBIUP_DATA_DIR,projection:process.env.MOBIUP_PG_PROJECTION_DIR,engine:process.env.MOBIUP_DATABASE_ENGINE};
  process.env.MOBIUP_DATA_DIR=dataRoot;
  // The stage directory belongs to this harness: an earlier run must not
  // occupy the stage admission budget of the next one.

  process.env.MOBIUP_PG_PROJECTION_DIR=join(base,'stages');
  process.env.MOBIUP_DATABASE_ENGINE='postgresql';
  globalThis.__phaseFixture={projection:{directory:projection,state},state};
  await bundle();
  const api=await import(pathToFileURL(bundleFile));
  const phases=[];
  // A failing stage process hides the child's reason; the harness repeats the
  // same child with the same private environment to report it.
  const diagnose=async(directory,script,input)=>{
    const environment={NODE_ENV:'production',APP_NAME:'Mobiup',PATH:process.env.PATH,
      MOBIUP_DATABASE_ENGINE:'sqlite',MOBIUP_DATA_DIR:join(directory,'data'),MOBIUP_ACTIVATIONS_DIR:join(directory,'data'),
      MOBIUP_BUSINESS_IMPORT_STAGE:join(directory,'context.json')};
    const result=spawnSync('python3',[join(tools,script)],{input:JSON.stringify(input),encoding:'utf8',env:environment,cwd:tools,maxBuffer:64*1024*1024});
    return 'exit='+result.status+' signal='+(result.signal||'none')+'\n'+(result.stderr||'')+(result.stdout||'');
  };
  let traceIndex=0;
  const measure=async(name,action)=>{
    const before=processIo(),started=performance.now();
    // The private children write their internal phase trace next to the stage.
    const traceFile=join(request.stage??base,`trace-${traceIndex++}.json`);
    const previousTrace=process.env.MOBIUP_IMPORT_TRACE,previousFile=process.env.MOBIUP_IMPORT_TRACE_FILE;
    process.env.MOBIUP_IMPORT_TRACE='1';
    process.env.MOBIUP_IMPORT_TRACE_FILE=traceFile;
    let value;
    try{value=await action();}
    finally{
      if(previousTrace===undefined)delete process.env.MOBIUP_IMPORT_TRACE;else process.env.MOBIUP_IMPORT_TRACE=previousTrace;
      if(previousFile===undefined)delete process.env.MOBIUP_IMPORT_TRACE_FILE;else process.env.MOBIUP_IMPORT_TRACE_FILE=previousFile;
    }
    const elapsed=Number(((performance.now()-started)/1000).toFixed(4));
    let trace=null;
    try{trace=JSON.parse(readFileSync(traceFile,'utf8'));}catch{/* the phase wrote no trace */}
    phases.push({phase:name,seconds:elapsed,io:deltaIo(before,processIo()),...value,...(trace?{trace}:{})});
    return value;
  };
  let postgres=null;let client=null;
  try{
    let stageBytes=0;
    await measure('immutable projection copying',async()=>{
      const {directory,context}=await api.withImportStageLock(request.job.id,()=>api.prepareStage(request));
      request.stage=directory;
      const bytes=readdirSync(join(directory,'data'),{recursive:true}).reduce((sum,name)=>{
        const path=join(directory,'data',String(name));
        try{return sum+(statSync(path).isFile()?statSync(path).size:0);}catch{return sum;}
      },0);
      stageBytes=bytes;
      return {stageBytes:bytes,changedSchemas:context.changedSchemas,stageDirectory:directory};
    });
    let previewResult=null;
    await measure('private calculation (preview)',async()=>{
      let result;
      try{result=await api.runStageProcess(request.stage,'business_import_stage.py',request,900,true);}
      catch(error){error.message+='\n'+await diagnose(request.stage,'business_import_stage.py',request);throw error;}
      previewResult=result;
      return {state:result.state,rows:result.preview?.rows};
    });
    request.job.preview=previewResult.preview;
    request.action='commit';
    let calculatedResult=null;
    await measure('private calculation (commit)',async()=>{
      const context=api.readStage(request.stage);
      context.phase='calculation';context.actionId=request.action_id;api.saveStage(request.stage,context);
      let result;
      try{result=await api.runStageProcess(request.stage,'business_import_stage.py',request,3600,true);}
      catch(error){error.message+='\n'+await diagnose(request.stage,'business_import_stage.py',request);throw error;}
      calculatedResult=result;
      return {state:result.state,generation:result.result?.generation};
    });
    await measure('typed delta generation',async()=>{
      const context=api.readStage(request.stage);
      api.locateResults(request.stage,context);
      context.result=calculatedResult;context.phase='calculated';api.saveStage(request.stage,context);
      const result=await api.runStageProcess(request.stage,'business_import_delta_entry.py',{},3600,true);
      return {changes:result.changes,tables:result.tables,bytes:result.bytes};
    });
    postgres=startPostgres(join(base,'postgres'));
    let publication=null;
    if(postgres){
      client=new pg.Client({host:postgres.socket,port:postgres.port,user:'bench',database:'postgres'});
      await client.connect();
      await prepareSchemas(client,state);
      publication={seeded:await projectionRows(client,state,projection,true)};
    }
    await measure('PostgreSQL publication',async()=>{
      if(!client)return {skipped:'no isolated PostgreSQL available on this host'};
      const context=api.readStage(request.stage);
      const transaction={dialect:'postgresql',query:async(query,values=[])=>{
        const result=await client.query(query.postgresql,values.map(value=>value instanceof Uint8Array?Buffer.from(value):value));
        return {rows:result.rows,changes:query.kind==='write'?result.rowCount??0:0};
      }};
      await client.query('BEGIN');
      const applied=await api.applyBusinessDelta(transaction,request.stage,context);
      await client.query('COMMIT');
      return {changes:applied.changes,tables:applied.tables};
    });
    const generation=realpathSync(join(request.stage,'data','current'));
    if(client)publication.verified=await projectionRows(client,state,generation,false);
    const golden=createHash('sha256');
    const ledgerDigest=tableDigest(join(generation,'activations.sqlite'),GOLDEN_TABLES.ledger);
    const reportDigest=tableDigest(join(generation,'activation-report.sqlite'),GOLDEN_TABLES.report);
    const focusPath=join(generation,'vodafone-focus-evidence.sqlite');
    const focusDigest=existsSync(focusPath)?tableDigest(focusPath,GOLDEN_TABLES.focus):'';
    golden.update(ledgerDigest);golden.update(reportDigest);golden.update(focusDigest);
    const document={label,kind,rows,history,historyRows,fixture:{sourceSha256:fixture.sourceSha256},
      phases,publication,golden:{digest:golden.digest('hex'),ledger:ledgerDigest,report:reportDigest,focus:focusDigest,
        deltaSha256:createHash('sha256').update(readFileSync(join(request.stage,'delta.ndjson'))).digest('hex')},
      stageBytes};
    if(out)writeFileSync(out,JSON.stringify(document,null,2)+'\n');
    console.log(JSON.stringify(document,null,2));
  }finally{
    if(client)await client.end().catch(()=>{});
    if(postgres)postgres.stop();

    if(previous.data===undefined)delete process.env.MOBIUP_DATA_DIR;else process.env.MOBIUP_DATA_DIR=previous.data;
    if(previous.projection===undefined)delete process.env.MOBIUP_PG_PROJECTION_DIR;else process.env.MOBIUP_PG_PROJECTION_DIR=previous.projection;
    if(previous.engine===undefined)delete process.env.MOBIUP_DATABASE_ENGINE;else process.env.MOBIUP_DATABASE_ENGINE=previous.engine;

  }
}

try {
  await main();
} finally {
  rmSync(bundleFile,{force:true});
  if(keep || preserve)console.error('Retained run directory: '+base);
  else rmSync(base,{recursive:true,force:true});
}
