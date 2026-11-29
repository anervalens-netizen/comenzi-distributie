import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const root=mkdtempSync(resolve('work/business-import-runtime-'));
const stage=join(root,'stage');mkdirSync(stage,{mode:0o700});mkdirSync(join(stage,'data'),{mode:0o700});
const previous=process.env.MOBIUP_PG_PROJECTION_DIR;process.env.MOBIUP_PG_PROJECTION_DIR=join(root,'projections');
const previousData=process.env.MOBIUP_DATA_DIR;process.env.MOBIUP_DATA_DIR=join(root,'input');
const checks=[];
try{
  await build({entryPoints:['lib/business-import-stage.ts'],outfile:join(root,'stage.mjs'),bundle:true,
    platform:'node',format:'esm',packages:'external',logLevel:'silent',plugins:[{name:'projection-admission-only',setup(plugin){
      plugin.onResolve({filter:/^\.\/business-projection-node$/},()=>({path:'projection-admission',namespace:'fixture'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export async function getBusinessProjection(){return globalThis.__businessAdmissionFixture();}',loader:'js'}));
    }}]});
  const api=await import(pathToFileURL(join(root,'stage.mjs')));
  const id=randomUUID();let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const held=new Promise(resolve=>{release=resolve;});
  const first=api.withImportStageLock(id,async()=>{entered();await held;});
  await started;
  await assert.rejects(api.withImportStageLock(id,async()=>assert.fail('Concurrent entry')),/already being processed/);
  release();await first;
  assert.equal(await api.withImportStageLock(id,async()=>7),7);
  checks.push('OS lock excludes a concurrent holder and releases on completion');

  const suspended=[],pending=[];
  globalThis.__businessAdmissionFixture=()=>new Promise((_,reject)=>suspended.push(reject));
  const makePreview=()=>{
    const id=randomUUID(),bytes=Buffer.from('synthetic frozen input'),folder=join(process.env.MOBIUP_DATA_DIR,'import-engine-spool',id);
    mkdirSync(folder,{recursive:true,mode:0o700});writeFileSync(join(folder,'source.xlsx'),bytes,{mode:0o600});
    return {mode:'execute',action:'preview',action_id:randomUUID(),job:{id,kind:'sales_location',actor:{id:'fixture'},
      source:{filename:'fixture.xlsx',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length}}};
  };
  for(let n=0;n<4;n++){
    const request=makePreview(),attempt=api.withImportStageLock(request.job.id,()=>api.prepareStage(request));
    pending.push(attempt);void attempt.catch(()=>{});
    for(let wait=0;suspended.length!==n+1&&wait<100;wait++)await delay(5);
    assert.equal(suspended.length,n+1);
  }
  const fifth=makePreview();
  await assert.rejects(api.withImportStageLock(fifth.job.id,()=>api.prepareStage(fifth)),/Resolve or expire/);
  for(const reject of suspended)reject(Error('fixture preparation interrupted'));
  for(const attempt of pending)await assert.rejects(attempt,/fixture preparation interrupted/);
  checks.push('Different job IDs reserve at most four stages and failed preparation releases each reservation');
  delete globalThis.__businessAdmissionFixture;

  writeFileSync(join(root,'env.py'),
    "import os,json\nprint(json.dumps({'engine':os.environ.get('MOBIUP_DATABASE_ENGINE'),'postgres':any('POSTGRES' in k for k in os.environ)}))\n");
  const environment=await api.runStageProcess(stage,'env.py',{},5,true);
  assert.deepEqual(environment,{engine:'sqlite',postgres:false});
  checks.push('Calculation child receives no PostgreSQL capability');

  const assertGone=async filename=>{
    const pid=Number(readFileSync(join(root,filename),'utf8'));assert.ok(Number.isSafeInteger(pid)&&pid>1);
    for(let attempt=0;attempt<50;attempt++){
      if(!existsSync('/proc/'+pid))return;
      const stat=readFileSync('/proc/'+pid+'/stat','utf8');
      // A dead zombie cannot hold files or consume CPU; its parent/system reaps it.
      if(stat.slice(stat.lastIndexOf(')')+2).startsWith('Z '))return;
      await delay(20);
    }
    assert.fail('Calculation descendant survived termination');
  };
  writeFileSync(join(root,'overflow.py'),
    "import subprocess,sys,pathlib,time\np=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'])\npathlib.Path('overflow.pid').write_text(str(p.pid))\nsys.stdout.write('x'*1100000);sys.stdout.flush();time.sleep(30)\n");
  await assert.rejects(api.runStageProcess(stage,'overflow.py',{},10,true),/failed|bound/);
  await assertGone('overflow.pid');checks.push('Output overflow drains the complete calculation process group');

  writeFileSync(join(root,'deadline.py'),
    "import subprocess,sys,pathlib,time\np=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'])\npathlib.Path('deadline.pid').write_text(str(p.pid));time.sleep(30)\n");
  const start=performance.now();await assert.rejects(api.runStageProcess(stage,'deadline.py',{},1,true),/failed/);
  assert.ok(performance.now()-start<10000);await assertGone('deadline.pid');
  checks.push('Deadline watchdog terminates the complete calculation process group');
  console.log(JSON.stringify({passed:true,checks,liveDatabase:false,productionEffects:false}));
}finally{
  if(previous===undefined)delete process.env.MOBIUP_PG_PROJECTION_DIR;else process.env.MOBIUP_PG_PROJECTION_DIR=previous;
  if(previousData===undefined)delete process.env.MOBIUP_DATA_DIR;else process.env.MOBIUP_DATA_DIR=previousData;
  delete globalThis.__businessAdmissionFixture;
  rmSync(root,{recursive:true,force:true});
}
