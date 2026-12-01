import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from './test-node-bundle.mjs';

const directory=mkdtempSync(join(tmpdir(),'vodafone-projection-'));
try {
  const db=new DatabaseSync(join(directory,'mobiup.sqlite'));
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
  db.close();
  const boundaries=new Map([
    ['./distribution-rules','export const rulesSetting="rules",projectIds=[];export const parseDistributionRules=()=>({});'],
    ['./vodafone-bonus-evidence','export const vodafoneBonusEvidenceSetting="evidence";export const parseVodafoneBonusEvidence=()=>({});'],
    ['./business-runtime-node','export const postgresBusinessEnabled=()=>true'],
    ['./business-projection-node','export const getBusinessProjection=(deadline)=>globalThis.warmFixture.get(deadline); export const businessReportingVersion=()=>globalThis.warmFixture.current();'],
    ['./business-report-runtime','export const requestBusinessReport=(op,args,source,deadline)=>globalThis.warmFixture.calculate(op,args,source,deadline);export let vodafoneReportTimeoutMs=11000;export function setBudget(ms){vodafoneReportTimeoutMs=ms;}'],
    ['./vodafone-bonus-node','export function warmVodafoneBonusLedger(){throw Error("Unexpected legacy calculation")}'],
    ['./vodafone-top-locations-file','export const readVodafoneTopLocationsFile=async()=>[];'],
    ['node:timers/promises','export const setTimeout=async(ms)=>globalThis.warmFixture.wait(ms);'],
  ]);
  const bundle=await build({stdin:{contents:"export * from './lib/vodafone-bonus-warmup-node';export {ActivationPartnerProjectionChanged} from './lib/activation-portfolio';export {BusinessProjectionPreparing,prepareProjectionTransaction} from './lib/business-projection-budget';export {VodafoneBonusPreparing} from './lib/vodafone-bonus-preparing';export {setBudget} from './business-report-runtime';",
      resolveDir:resolve('.'),loader:'ts'},bundle:true,format:'esm',platform:'node',write:false,
    plugins:[{name:'synthetic-warmup',setup(p){
      p.onResolve({filter:/.*/},arg=>boundaries.has(arg.path)?{path:arg.path,namespace:'simulation'}:undefined);
      p.onLoad({filter:/.*/,namespace:'simulation'},arg=>({contents:boundaries.get(arg.path)}));
    }}]});
  const api=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  for(const scenario of ['healthy','builder','version','calculation','ledger-preparing','continuous','budget','late-source','late-result','late-validation','invalid']){
    let calls=0,waits=0,now=0;
    const originalNow=Object.getOwnPropertyDescriptor(performance,'now');
    Object.defineProperty(performance,'now',{configurable:true,value:()=>now});
    let source;
    globalThis.warmFixture={
      get(deadline){assert.equal(deadline,11000);calls++;if(scenario==='late-source')now=12000;if(scenario==='continuous'||(scenario==='builder'&&calls===1))throw new api.BusinessProjectionPreparing();source={directory,version:scenario==='version'&&calls===1?'previous':'current'};return source;},
      current(){if(scenario==='late-validation')now=12000;return 'current';},
      calculate(op,args,projection,deadline){
        assert.equal(deadline,11000);
        if(scenario==='ledger-preparing'&&calls===1)throw new api.VodafoneBonusPreparing();
        if(scenario==='budget'){
          if(calls===1){now=5900;throw new api.BusinessProjectionPreparing();}
          assert.equal(deadline-now,100);
          now=deadline;
        }else if(scenario==='late-result')now=15000;
        if(scenario==='late-source')throw Error('An expired projection must never reach the worker');
        assert.equal(op,'warm-vodafone-bonus');assert.equal(args.length,1);assert.equal(projection,source);
        if(scenario==='calculation'&&calls===1)throw new api.ActivationPartnerProjectionChanged();
        if(scenario==='invalid')throw Error('Unverified component');
        return 'current';
      },
      wait(ms){assert.equal(ms,5000);waits++;now+=ms;},
    };
    try {
      if(scenario==='continuous'){
        await assert.rejects(api.warmConfiguredVodafoneLedger(),/deadline exceeded/);
        assert.equal(calls,3);assert.equal(waits,2);
      }else if(['budget','late-source','late-result','late-validation'].includes(scenario)){
        await assert.rejects(api.warmConfiguredVodafoneLedger(),/deadline exceeded/);
        assert.equal(waits,scenario==='budget'?1:0);
      }else if(scenario==='invalid'){
        await assert.rejects(api.warmConfiguredVodafoneLedger(),/Unverified component/);
        assert.equal(calls,1);assert.equal(waits,0);
      }else{
        assert.equal(await api.warmConfiguredVodafoneLedger(),'current');
        assert.equal(calls,scenario==='healthy'?1:2);
      }
    }finally{
      if(originalNow)Object.defineProperty(performance,'now',originalNow);
      else Reflect.deleteProperty(performance,'now');
      delete globalThis.warmFixture;
    }
  }
  api.setBudget(25);
  globalThis.warmFixture={get(){return new Promise(()=>{});}};
  try{await assert.rejects(api.warmConfiguredVodafoneLedger(),/deadline exceeded/);}
  finally{delete globalThis.warmFixture;}
  let pgBudget=0;
  await api.prepareProjectionTransaction({dialect:'postgresql',query:(_q,args)=>{pgBudget=Number(args[0]);}},performance.now()+2000);
  assert(pgBudget>0 && pgBudget<=2000);

  // The actual report queue/worker must stop on the caller's remaining budget.
  const real=await build({stdin:{contents:"export {requestBusinessReport} from './lib/business-report-runtime';",resolveDir:resolve('.'),loader:'ts'},
    bundle:true,format:'esm',platform:'node',write:false,plugins:[{name:'fixture-native-source',setup(p){
      p.onResolve({filter:/^\.\/business-projection-node$/},()=>({path:'projection',namespace:'fixture'}));
      p.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:"export const getBusinessProjection=()=>{throw Error('Unexpected shared read')};export const businessReportingVersion=async()=>'current';"}));
    }}]});
  const realApi=await import('data:text/javascript;base64,'+Buffer.from(real.outputFiles[0].text).toString('base64'));
  const previous=process.cwd();
  try{
    process.chdir(directory);
    writeFileSync('business-report-worker.mjs',"import {parentPort} from 'node:worker_threads';setTimeout(()=>parentPort.postMessage({ok:true,result:'current'}),300);");
    await assert.rejects(realApi.requestBusinessReport('warm-vodafone-bonus',[],{directory,version:'current'},performance.now()+80),/deadline exceeded/);
    assert.equal(await realApi.requestBusinessReport('warm-vodafone-bonus',[],{directory,version:'current'},performance.now()+5000),'current');
  }finally{process.chdir(previous);}
  console.log('PASS: stable and changing projections, retryable ledger contention, deadlines across PostgreSQL, reads and actual report workers.');
}finally{rmSync(directory,{recursive:true,force:true});}
