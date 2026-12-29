import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {constants,createReadStream,existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,readdirSync,
  renameSync,statfsSync,writeFileSync,chmodSync,copyFileSync,linkSync,symlinkSync,rmSync,openSync,closeSync,fsyncSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {claimImportReserve} from './business-import-reserve';
import {getBusinessProjection} from './business-projection-node';
import {sourceDigest,sourceSchemaVersion,type BusinessSourceState} from './business-source-state';
import {PROJECTION_PATHS,REPORT_SCHEMA_KEYS,type BusinessStorageManifest} from './business-projection-contract';
import type {BusinessDatabaseKey} from './business-runtime';
import {historyFileGeneration,historyLogicalRevision} from './history-source-generation';

export type StagedImportRequest={mode:'execute'|'reconcile';action:'preview'|'commit';action_id:string;
  directHistory?:boolean;job:{id:string;kind:string;channel?:string;actor:{id:string;[key:string]:unknown};
    source:{filename:string;sha256:string;size:number;date_start?:string;date_end?:string;source_at?:string};
    payload?:Record<string,unknown>;preview?:Record<string,unknown>;options?:Record<string,unknown>}};
export type StagedImportResult={state:string;preview?:Record<string,unknown>;result?:Record<string,unknown>;
  receipt?:Record<string,unknown>;error?:{code:string;message:string}};
export type ImportStage={format:'comenzi-business-import-stage-v1';jobId:string;actorId:string;kind:string;
  sourceHash:string;sourceSize:number;sourceVersion:string;generation:string;manifestHash:string;
  manifest:BusinessStorageManifest;revisions:Partial<Record<BusinessDatabaseKey,string>>;
  changedSchemas:BusinessDatabaseKey[];paths:typeof PROJECTION_PATHS;resultPaths:Partial<Record<BusinessDatabaseKey,string>>;
  rules:string|null;catalogFingerprint?:string;actionId?:string;phase:'preview'|'calculation'|'calculated'|'published';result?:StagedImportResult};
export const STAGE_FORMAT='comenzi-business-import-stage-v1';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const reserve=40*1024**3;

export async function fileDigest(path:string):Promise<string>{
  const digest=createHash('sha256');for await(const part of createReadStream(path))digest.update(part);return digest.digest('hex');
}
export function privateDirectory(path:string){
  const info=lstatSync(path);
  if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o077)!==0||info.uid!==process.getuid?.())throw Error('Private import directory required');
}
export function stageCapacity(root:string,extra=0){
  const disk=statfsSync(root,{bigint:true});
  if(disk.bavail*disk.bsize<BigInt(reserve+extra))throw Error('Import storage reserve would be exceeded');
}
export function stageDirectory(id:string){
  const base=process.env.MOBIUP_PG_PROJECTION_DIR;
  if(!uuid.test(id)||!base||!isAbsolute(base))throw Error('Explicit PostgreSQL import stage required');
  const root=join(resolve(base),'import-stages');mkdirSync(root,{recursive:true,mode:0o700});privateDirectory(root);
  return join(root,id);
}
export function saveStage(directory:string,context:ImportStage){
  privateDirectory(directory);const tmp=join(directory,'.context-'+randomUUID());
  writeFileSync(tmp,JSON.stringify(context),{mode:0o600,flag:'wx',flush:true});renameSync(tmp,join(directory,'context.json'));
  const fd=openSync(directory,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
}
/** OS locks have no stale PID takeover and remain exclusive across HTTP/engine processes. */
async function stageLock(id:string,admission=false):Promise<(()=>Promise<void>)|null>{
  const locks=join(dirname(stageDirectory(id)),'locks');mkdirSync(locks,{mode:0o700,recursive:true});privateDirectory(locks);
  const file=join(locks,(admission?'admission':id)+'.lock');
  const fd=openSync(file,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);closeSync(fd);
  const child=spawn('flock',['--exclusive','--nonblock','--conflict-exit-code','75','--no-fork',file,'python3','-c',
    "import sys;print('ready',flush=True);sys.stdin.buffer.read()"],
    {stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,NODE_ENV:process.env.NODE_ENV||'production',APP_NAME:'Mobiup'}});
  const finished=new Promise<number|null>((accept,reject)=>{child.once('error',reject);child.once('close',accept);});
  void finished.catch(()=>{});child.stdin.on('error',()=>{});
  const ready=await Promise.race([new Promise<boolean>(accept=>child.stdout.once('data',part=>accept(String(part).trim()==='ready'))),finished.then(()=>false)]);
  if(!ready){child.stdin.end();await finished;return null;}
  return async()=>{child.stdin.end();await finished;};
}
export async function withImportStageLock<T>(id:string,action:()=>Promise<T>):Promise<T>{
  const release=await stageLock(id);if(!release)throw Error('This business import is already being processed');
  try{return await action();}finally{await release();}
}
export async function withAvailableImportStageLock(id:string,action:()=>void):Promise<void>{
  const release=await stageLock(id);if(!release)return;
  try{action();}finally{await release();}
}
export function cleanupPublishedStage(directory:string){
  const context=readStage(directory);if(context.phase!=='published')throw Error('Unresolved import stage must be retained');
  for(const name of ['baseline','data','delta.ndjson','delta-digests.sqlite'])rmSync(join(directory,name),{recursive:true,force:true});
}
async function retainStages(currentId:string){
  const root=dirname(stageDirectory(currentId));let pending=0;
  for(const name of readdirSync(root)){
    const preparing=name.startsWith('.preparing-'),id=preparing?name.slice('.preparing-'.length):name;
    if(!uuid.test(id)||id===currentId)continue;
    const directory=join(root,name),release=await stageLock(id);
    if(!release){pending++;continue;}
    try{
      // This name is never visible to a calculation. Only a crashed
      // preparation can leave it behind after releasing its job lock.
      if(preparing){privateDirectory(directory);rmSync(directory,{recursive:true});continue;}
      if(!existsSync(join(directory,'context.json'))){pending++;continue;}
      const context=readStage(directory),age=Date.now()-lstatSync(join(directory,'context.json')).mtimeMs;
      if(context.phase==='published'){cleanupPublishedStage(directory);if(age>7*24*60*60_000)rmSync(directory,{recursive:true});}
      else if(context.phase==='preview'&&age>24*60*60_000)rmSync(directory,{recursive:true});
      else pending++;
    }finally{await release();}
  }
  if(pending>=4)throw Error('Resolve or expire existing import previews before preparing another snapshot');
}
export function readStage(directory:string):ImportStage{
  privateDirectory(directory);const file=join(directory,'context.json'),info=lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink()||(info.mode&0o077)!==0)throw Error('Invalid import stage record');
  const context=JSON.parse(readFileSync(file,'utf8')) as ImportStage;
  if(context.format!==STAGE_FORMAT||stageDirectory(context.jobId)!==directory)throw Error('Import stage identity differs');
  return context;
}
export function stageSourceVersion(state:BusinessSourceState,keys:readonly BusinessDatabaseKey[],rules:string|null,catalogFingerprint?:string){
  const legacy=[STAGE_FORMAT,state.generation,state.manifestHash,keys.map(key=>[key,sourceSchemaVersion(state,key)]),rules];
  return sourceDigest(JSON.stringify(catalogFingerprint===undefined?legacy:[...legacy,catalogFingerprint]));
}

/** Match the activity builders' exact customer IDs and CUI values. */
export function historyCatalogFingerprint(path:string):string{
  const catalog=new DatabaseSync(path,{readOnly:true}),hash=createHash('sha256');
  try{
    for(const row of catalog.prepare("SELECT id,json_extract(data,'$.cui') AS cui FROM customers ORDER BY id COLLATE BINARY").iterate()){
      if(typeof row.id!=='string'||row.cui!==null&&typeof row.cui!=='string')throw Error('Invalid activity catalog');
      hash.update(Buffer.from(row.id).toString('hex')+':'+(row.cui===null?'-':Buffer.from(row.cui).toString('hex'))+'\n');
    }
    return hash.digest('hex');
  }finally{catalog.close();}
}
function domains(kind:string):{changed:BusinessDatabaseKey[];dependencies:BusinessDatabaseKey[]}{
  if(kind==='sales_location')return {changed:['history','partner_activity'],dependencies:['history','partner_activity','application']};
  if(!['sim_sales_vodafone','sim_activations_vodafone','sim_sales_digi','sim_activations_digi'].includes(kind))throw Error('Unsupported staged business import');
  const digi=kind.endsWith('_digi');
  return digi?{changed:['digi_ledger','digi_report'],dependencies:['digi_ledger','digi_report','vodafone_ledger']}
    :{changed:['vodafone_ledger','vodafone_report','vodafone_focus'],dependencies:['vodafone_ledger','vodafone_report','vodafone_focus']};
}
export function stageDependencyKeys(kind:string,catalogFingerprint?:string){
  const dependencies=domains(kind).dependencies;
  return catalogFingerprint===undefined?dependencies:dependencies.filter(key=>key!=='application');
}
export function sourceExtension(filename:string){
  const ext=['.json.gz','.xlsx','.xls'].find(value=>filename.toLowerCase().endsWith(value));
  if(!ext)throw Error('Invalid frozen import extension');return ext;
}
function fixedSource(request:StagedImportRequest){
  const root=process.env.MOBIUP_DATA_DIR;
  if(!root||!isAbsolute(root))throw Error('Explicit data directory required');
  return request.directHistory?join(resolve(root),'client-history','import-jobs',request.job.id,'input.xlsx')
    :join(resolve(root),'import-engine-spool',request.job.id,'source'+sourceExtension(request.job.source.filename));
}
export async function verifySource(request:StagedImportRequest){
  const source=request.job.source;
  if(!uuid.test(request.job.id)||!uuid.test(request.action_id)||!request.job.actor?.id
    ||!/^[a-f0-9]{64}$/.test(source.sha256)||!Number.isSafeInteger(source.size)||source.size<1||source.size>256*1024**2)throw Error('Invalid business import identity');
  const path=fixedSource(request),entry=lstatSync(path),parent=lstatSync(dirname(path));
  if(!parent.isDirectory()||parent.isSymbolicLink()||!entry.isFile()||entry.isSymbolicLink()||entry.size!==source.size
    ||await fileDigest(path)!==source.sha256)throw Error('Frozen import source changed');
  return path;
}
export function assertStageIdentity(stage:ImportStage,request:StagedImportRequest){
  const {job}=request;
  if(stage.jobId!==job.id||stage.kind!==job.kind||stage.actorId!==job.actor.id||stage.sourceHash!==job.source.sha256
    ||stage.sourceSize!==job.source.size)throw Error('Import stage belongs to another operation');
}
export async function prepareStage(request:StagedImportRequest):Promise<{directory:string;context:ImportStage}>{
  const source=await verifySource(request),targetDirectory=stageDirectory(request.job.id);
  if(existsSync(targetDirectory)){
    const context=readStage(targetDirectory);assertStageIdentity(context,request);
    if(context.phase!=='preview')throw Error('Staged import requires receipt reconciliation');
    return {directory:targetDirectory,context};
  }
  // SIM seeds use relative links. Publish the entire preview atomically.
  // History generations include their absolute path and must stay in place.
  const sim=request.job.kind.startsWith('sim_');
  const directory=sim?join(dirname(targetDirectory),'.preparing-'+request.job.id):targetDirectory;
  if(sim&&existsSync(directory)){privateDirectory(directory);rmSync(directory,{recursive:true});}
  // Reservation must be atomic across different job IDs, not only retries of
  // one job. Hold this short global lock through retention and mkdir only.
  const admission=await stageLock(request.job.id,true);
  if(!admission)throw Error('Another import snapshot is being admitted; retry the preview');
  try{await retainStages(request.job.id);mkdirSync(directory,{mode:0o700});privateDirectory(directory);}
  finally{await admission();}
  // This block precedes all calculation and PostgreSQL mutations. A failed
  // preparation owns only disposable copies and must not exhaust the stage cap.
  try{
  const scope=domains(request.job.kind);
  // Only SIM seeds use the six checked activation components. The stage still
  // pins its own immutable files and fences every dependency at publication.
  const projection=sim?await getBusinessProjection(undefined,'sim-stage'):await getBusinessProjection();
  const baseline=join(directory,'baseline'),data=join(directory,'data');
  mkdirSync(baseline,{mode:0o700});mkdirSync(data,{mode:0o700});
  const prepared=sim&&request.job.kind.endsWith('_vodafone')?claimImportReserve(projection,directory):undefined;
  const pin=(key:BusinessDatabaseKey)=>{
    const original=realpathSync(join(projection.directory,PROJECTION_PATHS[key])),saved=join(baseline,PROJECTION_PATHS[key]),target=join(data,PROJECTION_PATHS[key]);
    const entry=lstatSync(original);if(!entry.isFile()||(entry.mode&0o222)!==0)throw Error('Projection source is not immutable');
    mkdirSync(dirname(saved),{recursive:true,mode:0o700});mkdirSync(dirname(target),{recursive:true,mode:0o700});
    // Published reporting components must keep one link throughout an import.
    // Pin an independent baseline, then share only stage-owned read-only data.
    if(prepared&&(key==='vodafone_ledger'||key==='vodafone_report')){
      stageCapacity(directory);
      renameSync(join(prepared,PROJECTION_PATHS[key]),saved);
    }else{
      stageCapacity(directory,entry.size);
      copyFileSync(original,saved,constants.COPYFILE_FICLONE|constants.COPYFILE_EXCL);
    }
    chmodSync(saved,0o400);
    // SIM previews share only an independent, stage-owned read-only seed.
    // Only the history worker edits its initial files in place.
    if(!sim&&scope.changed.includes(key)){
      stageCapacity(directory,entry.size);
      copyFileSync(saved,target,constants.COPYFILE_FICLONE|constants.COPYFILE_EXCL);
      chmodSync(target,0o600);
    }else linkSync(saved,target);
  };
  if(sim){
    pin('application');
    for(const key of scope.changed)pin(key);
    if(prepared)rmSync(prepared,{recursive:true});
  }else for(const key of REPORT_SCHEMA_KEYS)pin(key);
  let rules:string|null=null,catalogFingerprint:string|undefined;
  if(request.job.kind==='sales_location'){
    catalogFingerprint=historyCatalogFingerprint(join(baseline,PROJECTION_PATHS.application));
    const path=join(data,PROJECTION_PATHS.history),history=new DatabaseSync(path,{readOnly:true});
    const activity=new DatabaseSync(join(data,PROJECTION_PATHS.partner_activity));
    try{
      const logical=historyLogicalRevision(history),row=activity.prepare("SELECT value FROM meta WHERE key='snapshot'").get();
      if(!logical||typeof row?.value!=='string')throw Error('Private history source is not qualified');
      const previous=JSON.parse(row.value);
      activity.prepare("UPDATE meta SET value=? WHERE key='snapshot'").run(JSON.stringify({...previous,sourceLogicalRevision:logical,sourceGeneration:historyFileGeneration(path)}));
    }finally{history.close();activity.close();}
  }
  if(sim){
    const app=new DatabaseSync(join(data,PROJECTION_PATHS.application),{readOnly:true});
    try{const row=app.prepare("SELECT value FROM settings WHERE key='distribution-rules-v1'").get();if(typeof row?.value!=='string')throw Error('Distribution rules unavailable');rules=row.value;}
    finally{app.close();}
    // Before Digi has internal sales, import_engine_sim may bootstrap its
    // site aliases from Vodafone. Keep the revision fence in either case.
    let reference=false;
    if(request.job.kind==='sim_sales_digi'){
      const digi=new DatabaseSync(join(data,PROJECTION_PATHS.digi_ledger),{readOnly:true});
      try{reference=!digi.prepare("SELECT 1 FROM activation_imports WHERE source_kind='internal' LIMIT 1").get();}
      finally{digi.close();}
      if(reference)pin('vodafone_ledger');
    }
    for(const provider of ['vodafone','digi'] as const){
      const active=request.job.kind.endsWith('_'+provider);
      if(!active&&!(reference&&provider==='vodafone'))continue;
      const root=provider==='digi'?join(data,'digi'):data,seed=join(root,'generations','postgresql-snapshot');
      mkdirSync(seed,{recursive:true,mode:0o700});
      for(const name of active?['activations.sqlite','activation-report.sqlite']:['activations.sqlite']){
        const path=join(root,name);renameSync(path,join(seed,name));
      }
      if(active&&provider==='vodafone')renameSync(join(data,PROJECTION_PATHS.vodafone_focus),join(seed,'vodafone-focus-evidence.sqlite'));
      symlinkSync('generations/postgresql-snapshot',join(root,'current'));
      if(active){
        const ledger=new DatabaseSync(join(seed,'activations.sqlite'),{readOnly:true});
        let prior=false;try{prior=!!ledger.prepare('SELECT 1 FROM activation_imports WHERE sha256=?').get(request.job.source.sha256);}finally{ledger.close();}
        if(prior){
          const retainedRoot=resolve(process.env.MOBIUP_ACTIVATIONS_DIR||process.env.MOBIUP_DATA_DIR!);
          const legacyRoot=provider==='digi'?join(retainedRoot,'digi'):retainedRoot;
          const candidates=[join(resolve(process.env.MOBIUP_DATA_DIR!),'postgresql-originals',provider,request.job.source.sha256+'.xlsx'),
            join(legacyRoot,'current','activation-originals',request.job.source.sha256+'.xlsx'),join(legacyRoot,'activation-originals',request.job.source.sha256+'.xlsx')];
          let original:string|undefined;
          for(const path of candidates){if(!existsSync(path))continue;const info=lstatSync(path);
            if(!info.isFile()||info.isSymbolicLink()||info.size!==request.job.source.size||await fileDigest(path)!==request.job.source.sha256)throw Error('Retained SIM source checksum differs');
            original=path;
          }
          if(!original)throw Error('The retained SIM source archive is missing');
          const originals=join(seed,'activation-originals');mkdirSync(originals,{mode:0o700});
          copyFileSync(original,join(originals,request.job.source.sha256+'.xlsx'),constants.COPYFILE_FICLONE);
        }
      }
    }
  }
  const dependencies=stageDependencyKeys(request.job.kind,catalogFingerprint);
  const revisions=Object.fromEntries(dependencies.map(key=>[key,projection.state.revisions[key]]));
  const context:ImportStage={format:STAGE_FORMAT,jobId:request.job.id,actorId:request.job.actor.id,kind:request.job.kind,
    sourceHash:request.job.source.sha256,sourceSize:request.job.source.size,
    sourceVersion:stageSourceVersion(projection.state,dependencies,rules,catalogFingerprint),generation:projection.state.generation,
    manifestHash:projection.state.manifestHash,manifest:projection.state.manifest,revisions,
    changedSchemas:scope.changed,paths:PROJECTION_PATHS,resultPaths:{...PROJECTION_PATHS},rules,catalogFingerprint,phase:'preview'};
  const spool=join(data,'import-engine-spool',request.job.id);mkdirSync(spool,{recursive:true,mode:0o700});
  copyFileSync(source,join(spool,'source'+sourceExtension(request.job.source.filename)),constants.COPYFILE_FICLONE);
  chmodSync(join(spool,'source'+sourceExtension(request.job.source.filename)),0o400);
  if(await fileDigest(join(spool,'source'+sourceExtension(request.job.source.filename)))!==request.job.source.sha256)throw Error('Staged source copy differs');
  saveStage(directory,context);
  if(sim)renameSync(directory,targetDirectory);
  return {directory:targetDirectory,context};
  }catch(error){rmSync(directory,{recursive:true,force:true});throw error;}
}
export async function runStageProcess(directory:string,script:string,input:unknown,seconds:number,python=false):Promise<Record<string,unknown>>{
  privateDirectory(directory);const environment:NodeJS.ProcessEnv={NODE_ENV:process.env.NODE_ENV||'production',APP_NAME:'Mobiup'};
  for(const key of ['PATH','LANG','LC_ALL','TZ','NODE_ENV'])if(process.env[key])environment[key]=process.env[key]!;
  Object.assign(environment,{MOBIUP_DATABASE_ENGINE:'sqlite',MOBIUP_DATA_DIR:join(directory,'data'),MOBIUP_ACTIVATIONS_DIR:join(directory,'data'),
    MOBIUP_BUSINESS_IMPORT_STAGE:join(directory,'context.json')});
  // An opt-in diagnostic only: the phase trace of a private calculation. The
  // trace file stays inside the private stage and holds no source value.
  for(const key of ['MOBIUP_IMPORT_TRACE','MOBIUP_IMPORT_TRACE_FILE'])if(process.env[key])environment[key]=process.env[key]!;
  const executable=python?'python3':process.execPath;
  const file=resolve(import.meta.dirname,script);
  const command=python?['prlimit','--as='+String(3072*1024**2),'--',executable,file]:[executable,'--max-old-space-size=768',file];
  // An isolated process group lets both the surviving watchdog and the parent
  // terminate every calculation descendant. Never kill only the timeout PID.
  const child=spawn('timeout',['--preserve-status','--kill-after=15s',String(seconds),...command],
    {cwd:import.meta.dirname,env:environment,stdio:['pipe','pipe','pipe'],detached:true});
  let closed=false,overflow=false;
  const completion=new Promise<number|null>((accept,reject)=>{child.once('error',reject);child.once('close',code=>{closed=true;accept(code);});});
  void completion.catch(()=>{});
  const stop=()=>{if(!closed&&child.pid)try{process.kill(-child.pid,'SIGKILL');}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}};
  child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(input));
  let output='',errorBytes=0;child.stderr.on('data',(part:Buffer)=>{errorBytes+=part.length;if(errorBytes>1024*1024){overflow=true;stop();}});
  try{for await(const part of child.stdout){output+=part;if(Buffer.byteLength(output)>1024*1024){overflow=true;stop();break;}}}
  catch(error){stop();await completion.catch(()=>{});throw error;}
  if(await completion!==0)throw Error('Private import calculation failed');
  if(overflow)throw Error('Import stage output exceeded bound');
  return JSON.parse(output) as Record<string,unknown>;
}
export async function publishStageArchives(directory:string,context:ImportStage):Promise<void>{
  const dataRoot=resolve(process.env.MOBIUP_DATA_DIR!);
  const sources=context.kind==='sales_location'?[{from:join(directory,'data','client-history','client-sales-originals'),to:join(dataRoot,'client-history','client-sales-originals')}]
    :[{from:join(dirname(join(directory,'data',context.resultPaths[context.kind.endsWith('_digi')?'digi_ledger':'vodafone_ledger']!)),'activation-originals'),
      to:join(dataRoot,'postgresql-originals',context.kind.endsWith('_digi')?'digi':'vodafone')}];
  for(const {from,to} of sources){
    if(!existsSync(from))continue;
    privateDirectory(from);mkdirSync(to,{recursive:true,mode:0o700});privateDirectory(to);
    for(const name of readdirSync(from)){
      const match=/^(?:projection-)?([a-f0-9]{64})\.(xlsx|json|json\.gz)$/.exec(name);
      if(!match)throw Error('Unrecognized staged archive');
      const source=join(from,name),entry=lstatSync(source);
      if(!entry.isFile()||entry.isSymbolicLink()||await fileDigest(source)!==match[1])throw Error('Staged archive checksum differs');
      const target=join(to,name);
      if(existsSync(target)){
        const existing=lstatSync(target);
        if(!existing.isFile()||existing.isSymbolicLink()||existing.size!==entry.size||await fileDigest(target)!==match[1])throw Error('Retained archive differs');
        continue;
      }
      stageCapacity(to,entry.size);const tmp=join(to,'.pending-'+randomUUID());
      copyFileSync(source,tmp,constants.COPYFILE_FICLONE);chmodSync(tmp,0o600);
      const file=await open(tmp,'r');try{await file.sync();}finally{await file.close();}
      // The importer holds the database's global writer lock at publication.
      // Content-addressed files are retained on an uncertain commit outcome.
      renameSync(tmp,target);
    }
    const folder=await open(to,'r');try{await folder.sync();}finally{await folder.close();}
  }
  const required=context.kind==='sales_location'?join(dataRoot,'client-history','client-sales-originals',context.sourceHash+'.xlsx')
    :join(dataRoot,'postgresql-originals',context.kind.endsWith('_digi')?'digi':'vodafone',context.sourceHash+'.xlsx');
  const entry=lstatSync(required);
  if(!entry.isFile()||entry.isSymbolicLink()||entry.size!==context.sourceSize||await fileDigest(required)!==context.sourceHash)throw Error('Committed import requires a verified durable original');
}
