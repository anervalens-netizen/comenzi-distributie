import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
const root=await mkdtemp(join(tmpdir(),'import-api-test-'));
const requests=[];
let journal;
let journalSequence=[];
const server=createServer(async(req,res)=>{
 let body='';for await(const b of req)body+=b;
 requests.push({url:req.url,authorization:req.headers.authorization,body:body&&JSON.parse(body)});
 res.setHeader('Content-Type','application/json');
 if(req.method==='GET'&&journal){
  const result=req.url.startsWith('/v1/jobs?')?(journalSequence.length?journalSequence.shift():journal):{job:journal.jobs[0]};
  return res.end(JSON.stringify(result));
 }
 res.end(JSON.stringify({job:body?JSON.parse(body):{actor:{id:'synthetic-manager'}}}));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
try {
 process.env.MOBIUP_DATA_DIR=root;process.env.IMPORT_ENGINE_URL=`http://127.0.0.1:${server.address().port}`;process.env.IMPORT_ENGINE_KEY='synthetic-key';
 const stubs={runtime:`export const postgresBusinessEnabled=()=>true;export const getBusinessRuntime=()=>({database:{read:fn=>fn({dialect:'postgresql',query:async()=>({rows:[{rows:process.env.TEST_ZERO_ROWS||'0'}]})})}});`,server:`export const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};export const requireManager=u=>{if(u.role!=='manager')fail(403,'denied')};export const response=(v,status=200)=>Response.json(v,{status});export const jsonBody=req=>req.json();`,authorization:`export const importAuthorization=(_,u)=>({userId:u.id,profileVersion:1,managerScope:u.managerScope,tokenHash:'synthetic-hash'});export const withImportAuthorization=(_r,_u,fn)=>fn();export const withBusinessImportAuthorization=(_r,_u,fn)=>fn();`};
 await build({entryPoints:[resolve('lib/import-engine-node.ts')],outfile:join(root,'api.mjs'),bundle:true,platform:'node',format:'esm',plugins:[{name:'stubs',setup(b){b.onResolve({filter:/^node:fs\/promises$/},args=>args.namespace==='file'?{path:args.path,namespace:'fsstub'}:undefined);b.onLoad({filter:/.*/,namespace:'fsstub'},()=>({contents:`export * from 'node:fs/promises';export const statfs=async()=>({bavail:100000000000n,bsize:1n});`,loader:'js'}));b.onResolve({filter:/^\.\/(server|import-write-authorization|business-import-authorization|business-runtime-node)$/},args=>({path:args.path,namespace:'stub'}));b.onLoad({filter:/.*/,namespace:'stub'},args=>({contents:args.path.endsWith('server')?stubs.server:args.path.endsWith('business-runtime-node')?stubs.runtime:stubs.authorization,loader:'js'}));}}]});
 const api=await import(pathToFileURL(join(root,'api.mjs'))),user={id:'synthetic-manager',name:'Synthetic Manager',role:'manager',managerScope:'global'};
 const content=Buffer.from('synthetic input'),hash=createHash('sha256').update(content).digest('hex'),id=randomUUID();
 function submit(bytes=content,overrides={}){return new Request('http://local/api/imports/jobs',{method:'POST',headers:{'X-Import-Id':id,'X-Import-Kind':'sales_agent','X-Import-Filename':'example.xlsx','X-Import-Sha256':hash,'X-Import-Date-Start':'2026-01-01','X-Import-Date-End':'2026-01-31',...overrides},body:bytes});}
 const result=await api.importsJobs(submit(),user),job=(await result.json()).job;
 assert.equal(job.id,id);assert.equal(job.actor.id,user.id);assert.equal(requests[0].authorization,'Bearer synthetic-key');
 assert.equal(await readFile(join(root,'import-engine-spool',id,'source.xlsx'),'utf8'),'synthetic input');
 await api.importsJobs(submit(),user);assert.deepEqual(requests[1].body,requests[0].body,'retry reuses immutable request');
 await assert.rejects(()=>api.importsJobs(submit(Buffer.from('modified')),user),e=>e.status===400);
 await assert.rejects(()=>api.importsJobs(submit(content,{'X-Import-Date-End':'2026-02-31'}),user),e=>e.status===400);
 await assert.rejects(()=>api.importsJobs(submit(content,{'X-Import-Channel':'eva'}),user),e=>e.status===403);
 const mailUser={...user,managerScope:'assigned',id:'service-activation-mail-vodafone',username:'service.activation.mail.vodafone'};
 const digiUser={...user,managerScope:'assigned',id:'service-activation-mail-digi',username:'service.activation.mail.digi'};
 const mailId=randomUUID(),mailHeaders={'X-Import-Id':mailId,'X-Import-Channel':'mail','X-Import-Kind':'sim_activations_vodafone','X-Import-Source-At':'2026-02-01'};
 await assert.rejects(()=>api.importsJobs(submit(content,mailHeaders),mailUser),e=>e.status===403);
 process.env.MOBIUP_ACTIVATION_MAIL_ENABLED='1';
 process.env.MOBIUP_DATABASE_ENGINE='postgresql';
 await assert.rejects(()=>api.importsJobs(submit(content,mailHeaders),user),e=>e.status===403);
 await assert.rejects(()=>api.importsJobs(submit(content,mailHeaders),digiUser),e=>e.status===403);
 await assert.rejects(()=>api.importsJobs(submit(),mailUser),e=>e.status===403);
 const mailJob=(await (await api.importsJobs(submit(content,mailHeaders),mailUser)).json()).job;
 assert.equal(mailJob.channel,'mail');
 assert.equal(mailJob.actor.type,'service');
 assert.equal(mailJob.actor.id,mailUser.id);
 await assert.rejects(()=>api.importsJobs(new Request('http://local/api/imports/jobs'),mailUser),e=>e.status===403);
 await assert.rejects(()=>api.importsJob(new Request('http://local/api/imports/jobs/'+id),mailUser,id),e=>e.status===404);
 let controller;const stream=new ReadableStream({start(value){controller=value;value.enqueue(content.subarray(0,3));}});
 const firstId=randomUUID(),request=submit(content,{'X-Import-Id':firstId});
 const slow=new Request(request.url,{method:'POST',headers:request.headers,body:stream,duplex:'half'});
 const first=api.importsJobs(slow,user);await new Promise(r=>setTimeout(r,100));
 await assert.rejects(()=>api.importsJobs(submit(content,{'X-Import-Id':randomUUID()}),user),e=>e.status===423,'concurrent admission is rejected without blocking the first stream');
 controller.enqueue(content.subarray(3));controller.close();await first;
 // A publication by another account can prevent duplicate work but cannot be edited.
 const automation={...user,id:randomUUID()};
 process.env.MOBIUP_EVA_USER_ID=automation.id;
 const base='http://local/api/imports/jobs';
 const list=()=>api.importsJobs(new Request(base+'?kind=sales_agent&limit=1'),automation);
 const detail=(method='GET',part)=>api.importsJob(new Request(base+'/'+id,{method}),automation,id,part);
 const actor={id:user.id,label:'omitted',type:'human'},source={sha256:hash,filename:'omitted'};
 const receipt={verified:true,actor,source,options:{note:'omitted'}};
 const entry={id,kind:'sales_agent',state:'completed',actor,source,receipt,
  preview:{rows:12,details:['omitted']},events:['omitted']};
 journal={jobs:[entry],next_cursor:'page_2'};
 const page=await (await list()).json(),evidence=page.jobs[0];
 assert.equal(page.next_cursor,'page_2');
 assert.deepEqual(evidence.actor,{type:'human'});
 assert.deepEqual(evidence.preview,{rows:12});
 assert.deepEqual(evidence.receipt,{verified:true,actor:{type:'human'},source:{sha256:hash}});
 assert.equal(JSON.stringify(page).includes('omitted'),false);
 assert.deepEqual(await (await detail()).json(),{job:evidence});
 for(const part of ['preview','commit'])await assert.rejects(()=>detail('POST',part),e=>e.status===404);
 journal.jobs=[{...entry,state:'running'}];
 await assert.rejects(()=>detail(),e=>e.status===404);
 journal.jobs=[{...entry,receipt:{...receipt,actor:{...actor,id:automation.id}}}];
 const mismatch=(await (await list()).json()).jobs[0].receipt;
 assert.equal(mismatch.verified,false);assert.equal('actor' in mismatch,false);
 for(const invalid of [{jobs:[entry,entry]},{jobs:[{...entry,kind:'stock_tr'}]},
    {jobs:[entry],next_cursor:'bad cursor'},{jobs:[],next_cursor:'page_2'}]){
  journal=invalid;
  await assert.rejects(()=>list(),e=>e.status===502);
 }
 // The new route does not return journal or row details to any caller.
 const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Bucharest'}).format(new Date());
 const end=new Date(Date.parse(today+'T00:00:00Z')-86400000).toISOString().slice(0,10),start=end.slice(0,7)+'-01';
 const zeroReq=()=>new Request('http://local/api/imports/zero-activity?'+new URLSearchParams({kind:'sales_agent',start,end}));
 const service={...automation,active:1};
 await assert.rejects(()=>api.importsZeroActivity(zeroReq(),{...user,active:1}),e=>e.status===403);
 await assert.rejects(()=>api.importsZeroActivity(zeroReq(),{...service,active:0}),e=>e.status===403);
 await assert.rejects(()=>api.importsZeroActivity(zeroReq(),{...service,managerScope:'assigned'}),e=>e.status===403);
 const rejected={kind:'sales_agent',state:'failed',phase:'preview',receipt:null,error:{code:'validation_failed'},source:{date_start:start,date_end:end}};
 journal={jobs:[rejected],next_cursor:null};
 const zero=await(await api.importsZeroActivity(zeroReq(),service)).json();
 assert.deepEqual(zero,{version:1,kind:'sales_agent',period:{start,end},rows:0,source:'postgresql',verified:true});
 assert.equal(requests.at(-1).url.includes('limit=100'),true);
 journal.jobs=[{...rejected,state:'completed'}];
 assert.equal((await(await api.importsZeroActivity(zeroReq(),service)).json()).verified,false);
 journal.jobs=[rejected];process.env.TEST_ZERO_ROWS='1';
 assert.equal((await(await api.importsZeroActivity(zeroReq(),service)).json()).verified,false);
 delete process.env.TEST_ZERO_ROWS;
 // An overlapping job arriving after the initial page must invalidate the
 // zero observation even if no destination rows have been committed.
 const before={jobs:[rejected],next_cursor:null};
 const after={jobs:[{...rejected,state:'queued'},rejected],next_cursor:null};
 journalSequence=[before,after];
 const changed=await(await api.importsZeroActivity(zeroReq(),service)).json();
 assert.equal(changed.rows,0);assert.equal(changed.verified,false);
 assert.equal(journalSequence.length,0);

 console.log('Import API synthetic tests passed');
} finally {await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});}
