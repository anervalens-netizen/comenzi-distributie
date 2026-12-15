// Requires an explicitly marked, empty, disposable PostgreSQL fixture database.
// No production fallback, real credentials or live data.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {Pool} from 'pg';
const url=process.env.COMENZI_LEAVE_PG_FIXTURE_URL;
assert(url,'Explicit isolated fixture URL required');
const endpoint=new URL(url), databaseName=decodeURIComponent(endpoint.pathname.slice(1));
assert(/^comenzi_leave_fixture_[a-z0-9_]+$/.test(databaseName));
assert(['127.0.0.1','localhost'].includes(endpoint.hostname),'Fixture must be loopback');
const raw=new Pool({connectionString:url,max:2,connectionTimeoutMillis:3000});
let database,folder;
try {
  const identity=(await raw.query("SELECT current_database() name,shobj_description(oid,'pg_database') marker FROM pg_database WHERE datname=current_database()")).rows[0];
  assert.deepEqual(identity,{name:databaseName,marker:'comenzi manager leave isolated fixture v1'});
  assert.equal((await raw.query("SELECT COUNT(*)::int n FROM pg_namespace WHERE nspname='application'")).rows[0].n,0,'Fixture must be empty');
  mkdirSync('work',{recursive:true});folder=mkdtempSync(resolve('work/manager-leave-pg-'));
  const moduleFile=join(folder,'leave.mjs');
  globalThis.syntheticLeave={raw,application:null,push:[],beforePdf:null};
  await build({stdin:{resolveDir:process.cwd(),contents:`
    export {leaveApi} from './lib/leave-server';
    export {notificationCenter} from './lib/notification-center';
    export {PostgresDatabase} from './lib/sql-postgres';
    export {postgresApplicationDatabase} from './lib/application-database-node';
    export {postgresApplicationSchema} from './lib/postgres-application-schema';
    export {postgresAuthoritySchema} from './lib/postgres-authority-schema';
    export {postgresOrderSchema} from './lib/postgres-order-schema';
    export {postgresNotificationSchema} from './lib/postgres-finalization-dependencies';
    export {applicationJsonStatements} from './lib/postgres-application-json';`},
    bundle:true,platform:'node',format:'esm',packages:'external',outfile:moduleFile,plugins:[{name:'synthetic-leave-boundaries',setup(plugin){
    plugin.onResolve({filter:/^\.\/(server|leave-pdf|push-notifications|business-runtime-node)$/},args=>({path:args.path.slice(2),namespace:'fixture'}));
    plugin.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:args.path==='server'?`
      import {createHash} from 'node:crypto';
      export const db=()=>globalThis.syntheticLeave.application;
      export const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
      export const response=(body,status=200)=>Response.json(body,{status});
      export const jsonBody=req=>req.json();
      export const readLimited=async(req,max)=>{const value=new Uint8Array(await req.arrayBuffer());if(value.length>max)fail(413,'too large');return value;};
      export const textField=(value,max)=>typeof value==='string'?value.trim().slice(0,max):'';
      export const isGlobalManager=user=>user.role==='manager'&&user.managerScope==='global';
      export const requireManager=user=>{if(user.role!=='manager')fail(403,'manager required');};
      export const requireGlobalManager=user=>{if(!isGlobalManager(user))fail(403,'global manager required');};
      export const requireAgentAccess=async(user,id)=>{if(user.id===id&&user.role==='agent'||isGlobalManager(user))return;
        if(user.role==='manager'&&(await globalThis.syntheticLeave.raw.query('SELECT 1 FROM application.manager_agents WHERE manager_id=$1 AND agent_id=$2',[user.id,id])).rowCount)return;fail(403,'outside scope');};
      export const sha256=value=>createHash('sha256').update(value).digest('hex');
      export const sessionToken=req=>req.headers.get('x-synthetic-session')||'';`:
      args.path==='leave-pdf'?`
      export const invalidLeavePdfText='invalid PDF text',invalidLeaveScan='invalid scan';
      export const leavePdfSupportsText=value=>typeof value==='string';
      export async function generateLeavePdf(){const s=globalThis.syntheticLeave,hook=s.beforePdf;s.beforePdf=null;if(hook)await hook();return new TextEncoder().encode('%PDF-1.4 synthetic document');}
      export const scanToPdf=async value=>value;`:
      args.path==='push-notifications'?`export const sendNotificationPush=async(...args)=>{globalThis.syntheticLeave.push.push(args);};`:
      `export const postgresBusinessEnabled=()=>true;`}));
  }}]});

  const api=await import(pathToFileURL(moduleFile));
  const options={schema:'application',ownerRole:'fixture_owner',readerRole:'fixture_reader',writerRole:'fixture_writer'};
  await raw.query('CREATE SCHEMA application');
  for(const plan of [api.postgresAuthoritySchema(options),api.postgresOrderSchema({...options,payloadArchive:'absent'}),api.postgresApplicationSchema(options),api.postgresNotificationSchema(options)]){
    for(const sql of plan.createStatements.filter(s=>s.startsWith('CREATE TABLE '))) await raw.query(sql);
  }
  for(const sql of api.applicationJsonStatements('application')) await raw.query(sql);
  await raw.query('CREATE UNIQUE INDEX notifications_recipient_event ON application.notifications(recipient_id,event_key)');
  const actors=Object.fromEntries([['requester','manager','assigned'],['approver','manager','assigned'],['global','manager','global'],['foreign','manager','assigned'],['agent','agent','assigned']].map(([id,role,managerScope])=>[id,{id,name:'Synthetic '+id,role,managerScope,profileVersion:'1'}]));
  for(const actor of Object.values(actors)){
    await raw.query('INSERT INTO application.users(id,username,name,role,manager_scope,password_hash,must_change_password) VALUES($1,$1,$2,$3,$4,$5,0)',[actor.id,actor.name,actor.role,actor.managerScope,'disabled']);
    await raw.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[createHash('sha256').update(actor.id).digest('hex'),actor.id,Date.now()+3600000]);
  }
  // Real production adapter, native transaction/parameter handling, synthetic data.
  database=new api.PostgresDatabase({connectionString:url,expectedDatabase:databaseName,onIdleConnectionError:e=>{throw e;}});
  globalThis.syntheticLeave.application=api.postgresApplicationDatabase(()=>({engine:'postgresql',schemas:{application:'application'},database}));
  const call=async(actor,method,path,body)=>{
    const req=new Request('https://synthetic.invalid/'+path,{method,headers:{'x-synthetic-session':actor.id,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const pieces=path.split('?')[0].split('/').filter(Boolean);
    const res=await (pieces[0]==='notifications'?api.notificationCenter(req,actor,pieces):api.leaveApi(req,actor,pieces));
    return {status:res.status,body:await res.json()};
  };
  const error=status=>e=>e.status===status;
  const {requester,approver,global,foreign,agent}=actors;
  process.env.MOBIUP_NOTIFICATION_MANAGER_ID=global.id;
  const profile={legalName:'Synthetic Manager',employer:'Synthetic Company',holidayCalendar:'orthodox',extraHolidays:[],verified:true,revision:0};
  const own=(await call(requester,'GET','leave/my-profile')).body.profile;
  assert.equal(own.verified,false);assert.equal(own.revision,0);
  await assert.rejects(call(agent,'GET','leave/my-profile'),error(403));
  const saved=(await call(requester,'PUT','leave/my-profile',profile)).body.profile;
  assert.equal(saved.verified,true);assert.equal(saved.revision,1);assert.equal(saved.approverId,null);
  await assert.rejects(call(requester,'PUT','leave/my-profile',profile),error(409));
  await assert.rejects(call(global,'PUT','leave/profiles/requester',profile),error(404));
  await assert.rejects(call(global,'GET','leave/calendar?agentId=requester&start=2027-05-10&end=2027-05-12'),error(404));
  assert.equal((await call(requester,'GET','leave/calendar?start=2027-05-10&end=2027-05-12')).status,200);
  const draft=(await call(requester,'POST','leave',{id:randomUUID(),startDate:'2027-05-10',endDate:'2027-05-12'})).body.request;
  assert.equal(draft.canDecide,false);assert.equal(draft.approverId,null);assert.equal(draft.snapshot.requesterRole,'manager');
  const edited=(await call(requester,'PUT','leave/'+draft.id,{startDate:'2027-05-11',endDate:'2027-05-12',revision:draft.revision})).body.request;
  const signature=[[{x:0,y:0},{x:.1,y:.3},{x:.3,y:.4},{x:.5,y:.6},{x:.8,y:.8}]];
  const signed=(await call(requester,'POST','leave/'+draft.id+'/submit',{revision:edited.revision,signature})).body.request;
  assert.equal(signed.status,'submitted');assert.ok(signed.signedAt);
  const decision={revision:signed.revision,status:'approved',note:''};
  await assert.rejects(call(requester,'POST','leave/'+draft.id+'/decision',decision),error(403));
  await assert.rejects(call(global,'POST','leave/'+draft.id+'/decision',decision),error(404));
  for (const other of [approver,foreign,agent]) await assert.rejects(call(other,'GET','leave/'+draft.id),error(404));
  const detail=(await call(requester,'GET','leave/'+draft.id)).body;
  assert.equal(detail.mail.to,'');assert.deepEqual(detail.mail.cc,[]);assert.match(detail.mail.mailto,/^mailto:\?/);
  assert.equal((await raw.query('SELECT count(*)::int n FROM application.leave_documents WHERE request_id=$1',[draft.id])).rows[0].n,1);
  assert.equal((await raw.query('SELECT count(*)::int n FROM application.notifications WHERE target_id=$1',[draft.id])).rows[0].n,0);
  const mine=(await call(requester,'GET','leave?personal=1')).body;
  assert.equal(mine.total,1);assert.equal(mine.items[0].id,draft.id);
  assert.equal((await call(global,'GET','leave')).body.total,0);
  assert.equal((await call(requester,'GET','leave')).body.total,0);
  const cancelled=(await call(requester,'POST','leave/'+draft.id+'/decision',{revision:signed.revision,status:'cancelled',note:'Synthetic'})).body.request;
  assert.equal(cancelled.status,'cancelled');
  assert.equal((await raw.query('SELECT count(*)::int n FROM application.notifications WHERE target_id=$1',[draft.id])).rows[0].n,0);
  // Global accounts can create their own documents too, without gaining access to anyone else's.
  const globalProfile=(await call(global,'PUT','leave/my-profile',{...profile,legalName:'Synthetic Global'})).body.profile;
  assert.equal(globalProfile.verified,true);
  const globalDraft=(await call(global,'POST','leave',{id:randomUUID(),startDate:'2027-06-07',endDate:'2027-06-08'})).body.request;
  assert.equal(globalDraft.approverId,null);assert.equal((await call(global,'GET','leave?personal=1')).body.total,1);
  await raw.query("INSERT INTO application.manager_agents(manager_id,agent_id) VALUES('approver','agent')");
  await raw.query("INSERT INTO application.employee_profiles(user_id,legal_name,updated_at) VALUES('agent','Synthetic Agent','2027-01-01')");
  await call(global,'PUT','leave/config',{to:'hr@example.invalid'});
  await call(approver,'PUT','leave/profiles/agent',{...profile,legalName:'Synthetic Agent',revision:1,
    email:'agent@example.invalid',approvers:[{id:approver.id,email:'manager@example.invalid'}]});
  const request=(await call(agent,'POST','leave',{id:randomUUID(),startDate:'2027-07-12',endDate:'2027-07-14'})).body.request;
  await call(agent,'POST','leave/'+request.id+'/submit',{revision:request.revision,signature});
  const inbox=async actor=>(await call(actor,'GET','notifications/feed?category=leave')).body;
  const copy=await inbox(global);
  assert.equal(copy.unread,1);
  assert.equal(copy.items[0].targetId,request.id);
  assert.equal((await inbox(foreign)).total,0);
  assert.equal((await call(global,'POST','notifications/read',{ids:[copy.items[0].id]})).body.unread,0);
  assert.equal((await inbox(approver)).unread,1);
  delete process.env.MOBIUP_NOTIFICATION_MANAGER_ID;
  assert.equal((await inbox(global)).total,0);
  console.log(JSON.stringify({status:'PASS',engine:'postgresql',checks:['self profile without HR or approver','manager create/edit/sign','no approval or notifications','personal isolation','own cancellation','global self-service','separate observer inbox, read state and revocation']}));

}finally{if(database)await database.close();await raw.end();delete globalThis.syntheticLeave;if(folder)rmSync(folder,{recursive:true,force:true});}
