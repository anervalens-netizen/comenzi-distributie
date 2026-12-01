import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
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
    ['./business-projection-node','export const getBusinessProjection=()=>globalThis.warmFixture.get(); export const businessReportingVersion=()=>globalThis.warmFixture.current();'],
    ['./business-report-runtime','export const requestBusinessReport=(op,args,source)=>globalThis.warmFixture.calculate(op,args,source);export const vodafoneReportTimeoutMs=11000;'],
    ['./vodafone-bonus-node','export function warmVodafoneBonusLedger(){throw Error("Unexpected legacy calculation")}'],
    ['./vodafone-top-locations-file','export const readVodafoneTopLocationsFile=async()=>[];'],
    ['node:timers/promises','export const setTimeout=async(ms)=>globalThis.warmFixture.wait(ms);'],
  ]);
  const bundle=await build({stdin:{contents:"export * from './lib/vodafone-bonus-warmup-node';export {ActivationPartnerProjectionChanged} from './lib/activation-portfolio';export {BusinessProjectionPreparing} from './lib/business-projection-budget';",
      resolveDir:resolve('.'),loader:'ts'},bundle:true,format:'esm',platform:'node',write:false,
    plugins:[{name:'synthetic-warmup',setup(p){
      p.onResolve({filter:/.*/},arg=>boundaries.has(arg.path)?{path:arg.path,namespace:'simulation'}:undefined);
      p.onLoad({filter:/.*/,namespace:'simulation'},arg=>({contents:boundaries.get(arg.path)}));
    }}]});
  const api=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  for(const scenario of ['healthy','builder','version','calculation','continuous','invalid']){
    let calls=0,waits=0,now=0;
    const originalNow=Object.getOwnPropertyDescriptor(performance,'now');
    Object.defineProperty(performance,'now',{configurable:true,value:()=>now});
    let source;
    globalThis.warmFixture={
      get(){calls++;if(scenario==='continuous'||(scenario==='builder'&&calls===1))throw new api.BusinessProjectionPreparing();source={directory,version:scenario==='version'&&calls===1?'previous':'current'};return source;},
      current(){return 'current';},
      calculate(op,args,projection){
        assert.equal(op,'warm-vodafone-bonus');assert.equal(args.length,1);assert.equal(projection,source);
        if(scenario==='calculation'&&calls===1)throw new api.ActivationPartnerProjectionChanged();
        if(scenario==='invalid')throw Error('Unverified component');
        return 'current';
      },
      wait(ms){assert.equal(ms,5000);waits++;now+=ms;},
    };
    try {
      if(scenario==='continuous'){
        await assert.rejects(api.warmConfiguredVodafoneLedger(),api.BusinessProjectionPreparing);
        assert.equal(calls,3);assert.equal(waits,2);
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
  console.log('PASS: current, rebuilding, superseded and permanently invalid reporting sources.');
}finally{rmSync(directory,{recursive:true,force:true});}
