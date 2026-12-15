import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {build} from 'esbuild';

// Real awaited gateway + SQLite transactions and bigint transport. This is a
// synthetic business regression, not PostgreSQL execution or PDF qualification.
const raw=new DatabaseSync(':memory:');
raw.exec(`PRAGMA foreign_keys=ON;
  CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT,active INTEGER,manager_scope TEXT,profile_revision INTEGER,must_change_password INTEGER);
  CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,expires_at INTEGER);
  CREATE TABLE manager_agents(manager_id TEXT,agent_id TEXT,PRIMARY KEY(manager_id,agent_id));
  CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);`);
raw.exec(readFileSync('drizzle/0012_leave_notifications.sql','utf8'));
const actors=Object.fromEntries([
  ['agent','agent','assigned'],['other','agent','assigned'],
  ['manager','manager','assigned'],['foreign','manager','assigned'],['global','manager','global'],
].map(([id,role,managerScope])=>[id,{id,name:'Synthetic '+id,role,managerScope,profileVersion:'1'}]));
for(const actor of Object.values(actors)){
  raw.prepare('INSERT INTO users VALUES(?,?,?,1,?,1,0)').run(actor.id,actor.name,actor.role,actor.managerScope);
  raw.prepare('INSERT INTO sessions VALUES(?,?,?)').run(createHash('sha256').update(actor.id).digest('hex'),actor.id,Date.now()+3600000);
}
raw.exec("INSERT INTO manager_agents VALUES('manager','agent'),('foreign','other');");
const state=globalThis.syntheticLeave={raw,application:null,beforePdf:null,push:[],queries:[]};
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`
  export {leaveApi} from './lib/leave-server';
  export {SqliteDatabase} from './lib/sql-sqlite';
  export {postgresApplicationDatabase} from './lib/application-database-node';`},
  bundle:true,platform:'node',format:'esm',write:false,plugins:[{name:'synthetic-leave-boundaries',setup(plugin){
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
        if(user.role==='manager'&&globalThis.syntheticLeave.raw.prepare('SELECT 1 FROM manager_agents WHERE manager_id=? AND agent_id=?').get(user.id,id))return;fail(403,'outside scope');};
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
const api=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
const database=new api.SqliteDatabase(raw);
const checked=tx=>({query(query,values=[]){
  assert.equal(typeof query,'object');assert.ok(query.postgresql,'explicit PostgreSQL query required');
  assert.equal(query.postgresql.includes('?'),false,'no SQLite placeholder reaches PostgreSQL');
  const positions=[...new Set([...query.postgresql.matchAll(/\$(\d+)/g)].map(match=>Number(match[1])))].sort((a,b)=>a-b);
  assert.deepEqual(positions,Array.from({length:values.length},(_,index)=>index+1),'exact dense parameter binding');
  state.queries.push({kind:query.kind,postgresql:query.postgresql,parameters:values.length});
  return tx.query(query,values);
}});
const runtime={engine:'postgresql',schemas:{application:'application'},database:{
  read:action=>database.read(tx=>action(checked(tx))),
  write:(action,authority)=>database.write(tx=>action(checked(tx)),authority),
}};
state.application=api.postgresApplicationDatabase(()=>runtime);
assert.throws(()=>state.application.prepare('SELECT 1'),/explicit dialect pair/);
const call=async(actor,method,path,body)=>{
  const request=new Request('https://synthetic.invalid/leave'+(path?'/'+path:''),{
    method,headers:{'x-synthetic-session':actor.id,'content-type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
  });
  const response=await api.leaveApi(request,actor,['leave',...path.split('/').filter(Boolean).map(part=>part.split('?')[0])]);
  return {status:response.status,body:await response.json()};
};
const signature=[[{x:0,y:0},{x:.1,y:.3},{x:.3,y:.4},{x:.5,y:.6},{x:.8,y:.8}]];
const make=async(startDate='2027-02-01',endDate='2027-02-05')=>{
  const id=randomUUID();const created=await call(actors.agent,'POST','',{id,startDate,endDate});
  assert.equal(created.status,201);return created.body.request;
};
const submit=(record)=>call(actors.agent,'POST',record.id+'/submit',{revision:record.revision,signature});
const count=(table,id)=>raw.prepare('SELECT COUNT(*) n FROM '+table+' WHERE '+(table==='leave_requests'?'id':'request_id')+'=?').get(id).n;
const checkError=status=>error=>error.status===status;
try{
  await call(actors.global,'PUT','config',{to:'hr@example.invalid'});
  const profileResult=await call(actors.manager,'PUT','profiles/agent',{
    legalName:'Synthetic Agent',employer:'Synthetic Company',email:'agent@example.invalid',
    approvers:[{id:'manager',email:'manager@example.invalid'}],holidayCalendar:'orthodox',extraHolidays:[],verified:true,revision:1,
  });
  assert.equal(profileResult.body.profile.verified,true);
  assert.equal(profileResult.body.profile.revision,2,'bigint database revision becomes a safe JSON number');
  const id=randomUUID(),body={id,startDate:'2027-02-01',endDate:'2027-02-05'};
  const duplicate=await Promise.all([call(actors.agent,'POST','',body),call(actors.agent,'POST','',body)]);
  assert.deepEqual(duplicate.map(value=>value.status).sort((a,b)=>a-b),[200,201]);
  assert.equal(count('leave_requests',id),1);assert.equal(count('leave_events',id),1);
  const record=duplicate[0].body.request;assert.equal(record.days,5);assert.equal(record.revision,1);
  await assert.rejects(call(actors.foreign,'GET',id),checkError(404));

  raw.exec("CREATE TRIGGER synthetic_document_failure BEFORE INSERT ON leave_documents BEGIN SELECT RAISE(ABORT,'synthetic document failure');END;");
  await assert.rejects(submit(record),/synthetic document failure/);
  assert.equal(raw.prepare('SELECT status FROM leave_requests WHERE id=?').get(id).status,'draft');
  assert.equal(count('leave_events',id),1);assert.equal(count('leave_documents',id),0);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM notifications WHERE target_id=?').get(id).n,0);
  assert.equal(state.push.length,0,'no delivery before a successful transaction');
  raw.exec('DROP TRIGGER synthetic_document_failure');
  const submitted=await submit(record);assert.equal(submitted.body.request.revision,2);assert.equal(count('leave_documents',id),1);
  assert.equal(count('leave_events',id),2);assert.equal(raw.prepare('SELECT COUNT(*) n FROM notifications WHERE target_id=?').get(id).n,1);
  await assert.rejects(submit(record),checkError(409));assert.equal(count('leave_events',id),2);
  const approved=await call(actors.manager,'POST',id+'/decision',{revision:2,status:'approved',note:''});
  assert.equal(approved.body.request.status,'approved');assert.equal(approved.body.request.revision,3);
  assert.equal(count('leave_events',id),3);assert.equal(raw.prepare('SELECT COUNT(*) n FROM notifications WHERE target_id=?').get(id).n,2);
  await assert.rejects(call(actors.manager,'POST',id+'/decision',{revision:2,status:'approved',note:''}),checkError(409));

  const revoked=await make('2027-03-01','2027-03-03');
  state.beforePdf=()=>raw.prepare('DELETE FROM manager_agents WHERE manager_id=? AND agent_id=?').run('manager','agent');
  await assert.rejects(submit(revoked),checkError(409));
  assert.equal(count('leave_events',revoked.id),1);assert.equal(count('leave_documents',revoked.id),0);
  assert.equal(raw.prepare('SELECT status FROM leave_requests WHERE id=?').get(revoked.id).status,'draft');
  raw.exec("INSERT INTO manager_agents VALUES('manager','agent')");
  const expired=await make('2027-03-08','2027-03-10');
  state.beforePdf=()=>raw.prepare('UPDATE sessions SET expires_at=0 WHERE user_id=?').run('agent');
  await assert.rejects(submit(expired),checkError(409));assert.equal(count('leave_events',expired.id),1);
  raw.prepare('UPDATE sessions SET expires_at=? WHERE user_id=?').run(Date.now()+3600000,'agent');

  const first=await make('2027-04-05','2027-04-07'),second=await make('2027-04-06','2027-04-08');
  process.env.MOBIUP_NOTIFICATION_MANAGER_ID=actors.global.id;
  const racing=await Promise.allSettled([submit(first),submit(second)]);
  assert.equal(racing.filter(value=>value.status==='fulfilled').length,1);
  assert.equal(racing.filter(value=>value.status==='rejected'&&value.reason.status===409).length,1);
  assert.equal(count('leave_documents',first.id)+count('leave_documents',second.id),1);
  assert.equal(count('leave_events',first.id)+count('leave_events',second.id),3);
  const observerRows=raw.prepare("SELECT event_key FROM notifications WHERE recipient_id='global'").all();
  assert.equal(observerRows.length,1);
  assert.ok(state.push.some(([id,key])=>id==='global'&&key===observerRows[0].event_key));
  const listing=await call(actors.manager,'GET','?month=2027-04&agentId=agent&managerId=manager&limit=1');
  assert.equal(listing.body.total,2);assert.equal(listing.body.hasMore,true);assert.equal(listing.body.items.length,1);
  const details=await call(actors.agent,'GET',id);assert.equal(details.body.events.length,3);
  assert.ok(state.queries.some(query=>query.postgresql.includes('json_array_elements')));
  assert.ok(state.queries.some(query=>query.postgresql.includes('leave_documents')));
  // The self-service manager document has no approval or HR dependency.
  raw.exec("DELETE FROM settings WHERE key='leave-mail-to-v1'");
  const manager=actors.manager;
  const mine=(await call(manager,'GET','my-profile')).body.profile;
  assert.equal(mine.revision,0);assert.equal(mine.verified,false);assert.equal(mine.employer,'');
  await assert.rejects(call(actors.agent,'GET','my-profile'),checkError(403));
  const bodyManager={id:randomUUID(),startDate:'2027-05-10',endDate:'2027-05-12'};
  await assert.rejects(call(manager,'POST','',bodyManager),checkError(409));
  const ownProfile={legalName:'Synthetic Manager',employer:'Synthetic Company',holidayCalendar:'orthodox',extraHolidays:[],verified:true,revision:0,approvers:[{id:'foreign',email:'foreign@example.invalid'}]};
  const saved=(await call(manager,'PUT','my-profile',ownProfile)).body.profile;
  assert.equal(saved.revision,1);assert.equal(saved.verified,true);assert.equal(saved.approverId,null);assert.deepEqual(saved.approvers,[]);
  await assert.rejects(call(manager,'PUT','my-profile',ownProfile),checkError(409));
  await assert.rejects(call(actors.global,'PUT','profiles/manager',ownProfile),checkError(404));
  await assert.rejects(call(actors.global,'GET','calendar?agentId=manager&start=2027-05-10&end=2027-05-12'),checkError(404));
  const draft=(await call(manager,'POST','',bodyManager)).body.request;
  assert.equal(draft.approverId,null);assert.deepEqual(draft.snapshot.approvers,[]);assert.equal(draft.snapshot.to,'');assert.equal(draft.canDecide,false);
  const edited=(await call(manager,'PUT',draft.id,{startDate:'2027-05-11',endDate:'2027-05-12',revision:draft.revision})).body.request;
  const signedManager=(await call(manager,'POST',draft.id+'/submit',{revision:edited.revision,signature})).body.request;
  assert.equal(signedManager.status,'submitted');assert.ok(signedManager.signedAt);assert.equal(count('leave_documents',draft.id),1);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM notifications WHERE target_id=?').get(draft.id).n,0);
  const detail=(await call(manager,'GET',draft.id)).body;
  assert.equal(detail.mail.to,'');assert.deepEqual(detail.mail.cc,[]);assert.match(detail.mail.mailto,/^mailto:\?/);
  const decide={revision:signedManager.revision,status:'approved',note:''};
  await assert.rejects(call(manager,'POST',draft.id+'/decision',decide),checkError(403));
  await assert.rejects(call(actors.global,'POST',draft.id+'/decision',decide),checkError(404));
  await assert.rejects(call(actors.foreign,'GET',draft.id),checkError(404));
  assert.equal((await call(manager,'GET','?personal=1')).body.items[0].id,draft.id);
  assert.ok(!(await call(manager,'GET','')).body.items.some(r=>r.id===draft.id));
  assert.ok(!(await call(actors.global,'GET','')).body.items.some(r=>r.id===draft.id));
  const cancelled=(await call(manager,'POST',draft.id+'/decision',{revision:signedManager.revision,status:'cancelled',note:'Synthetic'})).body.request;
  assert.equal(cancelled.status,'cancelled');
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM notifications WHERE target_id=?').get(draft.id).n,0);
  console.log(JSON.stringify({status:'PASS',checks:[
    'awaited explicit gateway and safe bigint transport, idempotent concurrent creation',
    'document failure rolls back request/event/notifications and skips push',
    'scope and session revocation after asynchronous PDF preparation refuse all writes',
    'overlap races, optimistic decisions, recipient audit and dense PostgreSQL parameters',
    'manager self profile, document-only flow, no HR/approvers/notifications, isolation and cancellation',
  ],executed_engine:'sqlite',postgresql_execution_verified:false}));
}finally{await database.close();delete globalThis.syntheticLeave;}
