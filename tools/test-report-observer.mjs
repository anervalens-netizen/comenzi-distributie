import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {build} from 'esbuild';

const root=await mkdtemp(join(tmpdir(),'observer-fixture-'));
try{
 const file=join(root,'policy.json'),script=join(root,'route.cjs');
 await build({entryPoints:['lib/report-observer.ts'],bundle:true,format:'cjs',platform:'node',outfile:script,
  plugins:[{name:'fixture',setup(b){
    b.onResolve({filter:/report-observer-data$/},()=>({path:'data',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
      export const readObserverActivations=(scope,provider)=>globalThis.fixtureRead(scope,provider);
      export const readObserverBonus=scope=>globalThis.fixtureRead(scope,'bonus');`}));
  }}]});
 const {observerRequest}=createRequire(import.meta.url)(script);
 const tokens=[randomBytes(32).toString('base64url'),randomBytes(32).toString('base64url')];
 const [manager,agent]=tokens.map(t=>createHash('sha256').update(t).digest('hex'));
 const months=Array.from({length:12},(_,i)=>'2025-'+String(i+1).padStart(2,'0'));
 const config={siteCode:'SITE',pointCode:'POINT',months,bonusMonth:months[9],manager,agent};
 const save=value=>writeFile(file,JSON.stringify(value),{mode:0o600});
 const target='https://example.invalid/api/',name='__Host-report-observer=',session='auth/session';
 const request=(path,token=tokens[0],method='GET',headers={})=>observerRequest(new Request(target+path,
     {method,headers:{cookie:name+token,...headers}}));
 const projects='&projects=non_exclusiv,vodafone_nord,vodafone_sud';
 const query='activations?month='+months[0]+'&months='+months.join(',');
 const digi=query+'&provider=digi',vodafone=query+'&provider=vodafone&overviewPhase=panels';
 const bonus='vodafone/bonuses?month='+config.bonusMonth+'&view=preview';
 let reads=0;
 globalThis.fixtureRead=(scope,provider)=>{
   assert.equal(scope.siteCode,config.siteCode);
   assert.equal(scope.pointCode,config.pointCode);
   assert.deepEqual(scope.months,months);
   reads++;return {provider,role:scope.role};
 };
 delete process.env.MOBIUP_REPORT_OBSERVER_FILE;
 assert.equal(await observerRequest(new Request(target+session)),undefined);
 assert.equal((await request(session)).status,403);
 assert.equal((await request(session,'','GET',{cookie:'','x-report-observer':'session'})).status,403);
 process.env.MOBIUP_REPORT_OBSERVER_FILE=file;
 for(const invalid of [{agent:manager},{siteCode:''},{pointCode:'*'},{months:months.slice(1)},{months:months.toReversed()},{bonusMonth:'2024-01'}]){
   await save({...config,...invalid});assert.equal((await request(session)).status,403);
 }
 await save(config);await chmod(file,0o644);assert.equal((await request(session)).status,403);await chmod(file,0o600);
 for(const token of ['bad',randomBytes(32).toString('base64url'),tokens[0]+'; '+name+tokens[1],tokens[1]+'; mobiup_session=fixture'])
   assert.equal((await request(session,token)).status,403);
 for(const headers of [{origin:'https://elsewhere.invalid'},{'sec-fetch-site':'cross-site'},{authorization:'fixture'},{'x-report-observer':'observer-agent'}])
   assert.equal((await request(session,tokens[0],'GET',headers)).status,403);
 for(const [index,role] of ['manager','agent'].entries()){
   const token=tokens[index],filters=index?'':projects;
   const response=await request(session,token,'GET',{'x-report-observer':'session'});
   assert.equal(response.status,200);assert.equal(response.headers.get('set-cookie'),null);
   assert.match(response.headers.get('cache-control'),/no-store/);
   assert.deepEqual(await response.json(),{user:{role,id:'observer-'+role,observer:true,siteCode:'P1',canViewActivations:true,mustChangePassword:false},months,...(index?{}:{bonusMonth:config.bonusMonth})});
   for(const path of [session+'?x=1','orders','bootstrap','clients','auth/login','users','usage','catalog','reports','imports','vodafone/bonuses',bonus,bonus+projects+'&extra=1',
        digi+filters+'&month='+months[0],digi+filters+'&siteCode=SITE',digi+filters+'&view=detail',digi+filters+'&projects=',digi+filters+'&agentId=a',
        digi+filters+'&overviewPhase=totals',vodafone.replace('panels','cards')+filters,digi.replace(months[0],months[1])+filters,
        digi+(index?projects:''),...(index?[bonus+projects]:[])])assert.equal((await request(path,token)).status,403);
   for(const method of ['POST','PATCH','DELETE','PUT','HEAD'])for(const path of [digi+filters,session,'orders','auth/login',bonus+projects])
     assert.equal((await request(path,token,method)).status,403);
   assert.equal(reads,index?4:0);
   for(const [path,provider] of [[digi,'digi'],[vodafone,'vodafone'],[vodafone.replace('panels','totals'),'vodafone'],...(index?[]:[[bonus,'bonus']])]){
     const result=await request(path+filters,token,'GET',{'x-report-observer':'observer-'+role});
     assert.equal(result.status,200);
     assert.deepEqual(await result.json(),{observerId:'observer-'+role,data:{provider,role}});
   }
 }
 assert.equal(reads,7);
 globalThis.fixtureRead=async()=>{await save({...config,pointCode:'OTHER'});return {total:1};};
 assert.equal((await request(digi+projects)).status,403);
 globalThis.fixtureRead=()=>{throw new Error('confidential');};
 const failure=await request(digi+projects);
 assert.equal(failure.status,503);assert.doesNotMatch(await failure.text(),/confidential/);
 console.log('PASS: isolated report profiles, role and point binding, revocation, strict read surface and redaction.');
}finally{await rm(root,{recursive:true,force:true});}
