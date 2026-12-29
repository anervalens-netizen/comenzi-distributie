// Actual HTTP error boundary with synthetic authority failures; no runtime DB.
import assert from 'node:assert/strict';
import {build} from './test-node-bundle.mjs';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';

mkdirSync('work',{recursive:true});
const root=mkdtempSync(resolve('work/business-http-errors-')),checks=[],selected=process.argv[2]||'all';
globalThis.__businessErrorCaptures=[];
try{
  await build({stdin:{contents:"export {handleError} from './lib/server';export {managerImportAuthority} from './lib/import-write-authorization-async';export {AccountWriteError} from './lib/session-repository-async';export {BusinessProjectionPreparing,ReportProjectionWaitExpired} from './lib/business-projection-budget';",loader:'ts',resolveDir:resolve('.')},
    outfile:join(root,'errors.mjs'),bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent',plugins:[{name:'no-runtime-effects',setup(plugin){
      plugin.onResolve({filter:/^@\/lib\/runtime$|^\.\/business-runtime-node$|^\.\/error-reporting$/},args=>({path:args.path,namespace:'fixture'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},args=>({loader:'js',contents:args.path==='@/lib/runtime'?'export const env={};':
        args.path==='./business-runtime-node'?'export const postgresBusinessEnabled=()=>false;export function getBusinessRuntime(){throw Error("No fixture database");}':
          'export const captureError=error=>globalThis.__businessErrorCaptures.push(error);'}));
    }}]});
  const api=await import(pathToFileURL(join(root,'errors.mjs')));
  if(selected==='all'||selected==='import'){
    const authority=api.managerImportAuthority('application',{userId:'fixture-manager',profileVersion:1,managerScope:'global',tokenHash:'fixture-revoked-token'},()=>1000);
    let denied;
    try{await authority({dialect:'postgresql',query:async()=>({rows:[],changes:0})});assert.fail('Revoked authority accepted');}
    catch(error){denied=error;}
    const response=api.handleError(denied);
    assert.equal(response.status,401);
    assert.deepEqual(await response.json(),{error:'Sesiunea sau drepturile managerului s-au schimbat. Autentifică-te din nou.'});
    assert.equal(response.headers.get('Cache-Control'),'no-store');
    assert.deepEqual(globalThis.__businessErrorCaptures,[]);
    checks.push('revoked import authority remains HTTP 401 with actionable message and no server-error capture');
  }
  if(selected==='all'||selected==='account'){
    const cases=[
      ['site_code_in_use',409,'SiteCode-ul este deja alocat altui agent activ.'],
      ['own_global_account_required',403,'Poți modifica doar propriul cont global.'],
      ['own_password_route_required',400,'Schimbă parola ta din meniul contului.'],
      ['cannot_toggle_self',400,'Nu îți poți dezactiva propriul cont.'],
      ['agent_not_active',400,'Unul dintre agenții selectați nu este activ sau nu există.'],
      ['invalid_warehouse',400,'Completează numele, un utilizator valid, gestiunea și o parolă de minimum 10 caractere.'],
    ];
    for(const [code,status,message] of cases){
      const response=api.handleError(new api.AccountWriteError(status,code));
      assert.equal(response.status,status);assert.deepEqual(await response.json(),{error:message});
    }
    assert.deepEqual(globalThis.__businessErrorCaptures,[]);
    checks.push('six account denial codes preserve their specific existing user-facing reasons and status');
  }
  const original=console.error;console.error=()=>{};
  try{
    const unknown=Object.assign(Error('fixture internal SQL detail'),{status:401});
    const response=api.handleError(unknown);assert.equal(response.status,500);
    assert.doesNotMatch(JSON.stringify(await response.json()),/fixture internal SQL detail/);
    assert.deepEqual(globalThis.__businessErrorCaptures,[unknown]);
    const wait=new api.ReportProjectionWaitExpired('Business report deadline exceeded');
    const preparing=api.handleError(wait,'GET');
    assert.equal(preparing.status,503);
    assert.equal(preparing.headers.get('Cache-Control'),'no-store');
    assert.equal(preparing.headers.get('Retry-After'),'30');
    assert.deepEqual(await preparing.json(),{error:'Datele raportului se pregătesc. Încearcă din nou peste 30 de secunde.'});
    assert.deepEqual(globalThis.__businessErrorCaptures,[unknown,wait]);
    const busy=new api.BusinessProjectionPreparing('Reporting projection is being prepared');
    const publishing=api.handleError(busy,'GET');
    assert.equal(publishing.status,503);
    for(const result of [preparing,publishing]){
      assert.equal(result.headers.get('Cache-Control'),'no-store');
      assert.equal(result.headers.get('Retry-After'),'30');
      assert.equal(result.headers.get('X-Report-State'),'preparing');
    }
    assert.deepEqual(await publishing.json(),{error:'Datele raportului se pregătesc. Încearcă din nou peste 30 de secunde.'});
    assert.deepEqual(globalThis.__businessErrorCaptures,[unknown,wait,busy]);
    const calculation=new Error(wait.message);
    for(const [error,method] of [[calculation,'GET'],[wait,'POST'],[busy,'POST']]){
      const failed=api.handleError(error,method);
      assert.equal(failed.status,500);
      assert.equal(failed.headers.has('Retry-After'),false);
    }
    assert.deepEqual(globalThis.__businessErrorCaptures,[unknown,wait,busy,calculation,wait,busy]);
  }finally{console.error=original;}
  checks.push('unrecognized errors remain private HTTP 500 responses with error capture');
  checks.push('GET projection wait and publisher contention return uncached 503 with retry hints');
  console.log(JSON.stringify({passed:true,checks,liveDatabase:false,productionEffects:false}));
}finally{delete globalThis.__businessErrorCaptures;rmSync(root,{recursive:true,force:true});}
