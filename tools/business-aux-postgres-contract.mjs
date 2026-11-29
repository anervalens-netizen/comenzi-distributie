import assert from 'node:assert/strict';
import {createHash,createECDH,randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {assertCoreFixture} from './business-core-postgres-contract.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const denied=status=>error=>error?.status===status;
const checked=(caseName,extra={})=>({case:caseName,passed:true,...extra});
const plain=rows=>rows.map(row=>({...row}));
const sortRows=rows=>rows.slice().sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const readQuery=(core,sql)=>core.sqlQuery('read','SELECT 1',sql);
const request=(user,path,method='GET',body)=>new Request('https://synthetic.invalid/api/'+path,{
 method,headers:{Cookie:'mobiup_session='+user.token,'Content-Type':'application/json'},
 ...(body===undefined?{}:{body:JSON.stringify(body)}),
});

async function admit({owner,core,fixture}){
 await assertCoreFixture({owner,...fixture});
 const runtime=core.getBusinessRuntime();assert.equal(runtime.engine,'postgresql');
 assert.ok(core.aux,'The combined core/Sales/AUX entry is required');
 const result=await runtime.database.read(tx=>tx.query(readQuery(core,
  "SELECT current_database() AS database,data_generation::text AS generation FROM application.business_runtime_contract WHERE id=1 AND state='ready'")));
 assert.equal(result.rows.length,1);assert.equal(result.rows[0].database,fixture.expectedDatabase);
 assert.equal(result.rows[0].generation,fixture.dataGeneration);
 return runtime;
}

/** The owner is the laboratory's already-open dedicated connection, not a new pool. */
async function ownerTransaction(owner,action){
 await owner.query('BEGIN');
 try{const value=await action();await owner.query('COMMIT');return value;}
 catch(error){await owner.query('ROLLBACK');throw error;}
}
async function withRevokedSession(owner,user,action){
 const hash=sha(user.token),before=await owner.query('SELECT token_hash,user_id,expires_at::text FROM application.sessions WHERE token_hash=$1',[hash]);
 assert.equal(before.rows.length,1,'Only the synthetic fixture session may be revoked');
 const row=before.rows[0];assert.equal(row.user_id,user.id);
 await owner.query('DELETE FROM application.sessions WHERE token_hash=$1 AND user_id=$2',[hash,user.id]);
 try{return await action();}
 finally{await owner.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[row.token_hash,row.user_id,row.expires_at]);}
}

export async function runAuxUsageContract(options){
 const {owner,core,fixture,directory}=options,runtime=await admit(options),a=core.aux,checks=[];
 const since=(await owner.query('SELECT since::text FROM usage.usage_meta WHERE id=1')).rows;
 assert.equal(since.length,1,'Migration/bootstrap must preserve the usage generation');
 const raw=new DatabaseSync(':memory:');
 const source=await readFile(resolve(directory,'lib/usage-store-node.ts'),'utf8');
 const ddl=source.match(/db\.exec\(`(CREATE TABLE IF NOT EXISTS usage_meta[\s\S]*?)`\);/);
 assert.ok(ddl,'The unchanged SQLite usage schema is the parity oracle');raw.exec(ddl[1]);
 raw.prepare('INSERT INTO usage_meta VALUES(1,?)').run(BigInt(since[0].since));
 const sqlite=new a.SqliteDatabase(raw),pg=new a.UsageRepository(runtime.database,runtime.schemas.usage),reference=new a.UsageRepository(sqlite,'main');
 // Core HTTP login can already have usage events for its actor. Isolate this
 // repository parity stream without changing or deleting those earlier events.
 const user=fixture.prefix+'_aux_usage',auth=fixture.prefix+'_usage',now=Date.now(),id=randomUUID();
 const pulse={owner:user,id,seq:1,screen:'orders',closed:false,spans:[{from:30000,to:0,active:true}]};
 try{
  for(const [at,delta,session] of [[now,{},auth],[now+1000,{},auth],[now+30000,{seq:2,spans:[{from:30000,to:0,active:false}]},auth],[now+60000,{seq:3},auth+'_foreign'],[now+60000,{seq:3},auth]]){
   assert.equal(await pg.recordPulse(user,session,{...pulse,...delta},'192.0.2.1','Synthetic',at),await reference.recordPulse(user,session,{...pulse,...delta},'192.0.2.1','Synthetic',at));
  }
  for(const repo of [pg,reference]){await repo.recordAuth(user,auth,'login','','',now);await repo.recordAuth(user,auth,'logout','','',now+60001);await repo.recordPulse(user,auth,{...pulse,seq:4},'','',now+90000);}
  const day=a.usageDayAsync(now),read=(db,repo)=>db.read(tx=>repo.readInTransaction(tx,day,day,[user],user,now-3600000,now+3600000));
  // Only random event identifiers are removed. Every business field is compared.
  const project=value=>({...value,days:sortRows(value.days),events:value.events.map(event=>{const row={...event};delete row.id;return row;}),visits:plain(value.visits)});
  assert.deepEqual(project(await read(runtime.database,pg)),project(await read(sqlite,reference)));
  checks.push(checked('actual-postgresql-versus-sqlite-pulse-auth-throttle-closed-parity'));
  const fresh={...pulse,id:randomUUID()};await Promise.all([pg.recordPulse(user,auth,fresh,'','',now+120000),pg.recordPulse(user,auth,fresh,'','',now+120000)]);
  assert.equal((await owner.query('SELECT count(*)::text AS n FROM usage.usage_visits WHERE user_id=$1 AND id=$2',[user,fresh.id])).rows[0].n,'1');
  await assert.rejects(runtime.database.read(tx=>pg.readInTransaction(tx,day,day,[user],fixture.users.other.id,0,now)),/authorized/);
  const count=async()=>Number((await owner.query('SELECT count(*)::text AS n FROM usage.usage_auth WHERE user_id=$1',[user])).rows[0].n),before=await count();
  await assert.rejects(runtime.database.write(async tx=>{await pg.recordAuthInTransaction(tx,user,auth,'login','','',now);throw Error('synthetic usage rollback');}),/synthetic usage rollback/);
  assert.equal(await count(),before);checks.push(checked('concurrent-pulse-idempotency-detail-isolation-and-transaction-rollback'));
  const ready=deferred(),release=deferred(),notices=[],writer=new a.BoundedUsageWriter(reason=>notices.push(reason));
  const held=runtime.database.write(async()=>{ready.resolve();await release.promise;});
  await ready.promise;let pending;
  try{pending=writer.run(()=>pg.recordAuth(user,auth,'login','','',now));assert.equal(await writer.run(()=>pg.recordAuth(user,auth,'login','','',now)),false);}
  finally{release.resolve();await held;}
  assert.equal(await pending,true);await writer.drain();
  const after=await count();assert.equal(after,before+1,'One admitted event; the busy event has no queue');
  assert.equal(await writer.run(()=>runtime.database.write(async tx=>{await pg.recordAuthInTransaction(tx,user,auth,'login','','',now);throw Error('synthetic usage failure');})),false);
  assert.equal(await count(),after);assert.deepEqual(notices,['busy','failed']);checks.push(checked('actual-writer-lock-one-in-flight-no-queue-observable-failure'));
  return {passed:true,checks};
 }finally{await sqlite.close();}
}

export async function runAuxChatContract(options){
 const {owner,core,fixture}=options;await admit(options);const a=core.aux.chat,user=fixture.users.manager,checks=[];
 const revision=Number((await owner.query('SELECT scope_revision::text FROM application.portfolio_revision WHERE id=1')).rows[0].scope_revision);
 const account={owner:user.id,auth:{userId:user.id,tokenHash:sha(user.token),profileVersion:1,managerScope:'global'},scopeRevision:revision};
 const write=fn=>a.withAiAccount(account,true,fn),read=fn=>a.withAiAccount(account,false,fn);
 const conversation=await write(db=>a.createAiConversation(db,account.owner,'low'));
 const input={id:randomUUID(),digest:'synthetic-'+randomUUID(),text:'Synthetic request',context:'',scopeKey:'synthetic-scope',files:[],model:'gpt-6.1-terra',effort:'low'};
 const concurrent=await Promise.all([write(db=>a.beginAiSubmission(db,account,conversation.id,'turn',input)),write(db=>a.beginAiSubmission(db,account,conversation.id,'turn',input))]);
 assert.deepEqual(concurrent.map(row=>row.created).sort((a,b)=>Number(a)-Number(b)),[false,true]);assert.equal(new Set(concurrent.map(row=>row.status.run_id)).size,1);
 await assert.rejects(write(db=>a.beginAiSubmission(db,account,conversation.id,'turn',{...input,digest:'different'})),denied(409));
 const runId=concurrent[0].status.run_id,order=concurrent[0].status.order_key;
 const state=async()=>({messages:(await owner.query('SELECT id,role,text,status,attachments FROM application.manager_ai_messages WHERE conversation_id=$1 ORDER BY id',[conversation.id])).rows,
  artifacts:(await owner.query('SELECT id,size_bytes::text FROM application.manager_ai_artifacts WHERE conversation_id=$1 ORDER BY id',[conversation.id])).rows,
  run:(await owner.query('SELECT * FROM application.manager_ai_runs WHERE id=$1',[runId])).rows,
  events:(await owner.query('SELECT * FROM application.manager_ai_events WHERE run_id=$1 ORDER BY sequence',[runId])).rows});
 const before=await state();
 await assert.rejects(write(async db=>{await a.endAiRun(db,account.owner,conversation.id,runId,order,{text:'Rollback terminal',files:[{filename:'synthetic.bin',mime_type:'application/octet-stream',kind:'output',bytes:new Uint8Array([0,255,1,2])}],failed:false});throw Error('synthetic terminal rollback');}),/synthetic terminal rollback/);
 assert.deepEqual(await state(),before);checks.push(checked('submission-concurrency-dedup-conflict-and-whole-terminal-rollback'));
 const rawEvents=['{"type":"delta","text":"discard"}','{"type":"reset","type":"delta"}','{"type":"delta","type":"reset","text":"first","text":"last"}','{"type":"delta","text":true}','{"type":"delta","text":[1e2, {"x":1,"x":2}]}'];
 await write(async db=>{for(const raw of rawEvents)await db.tx.query(db.queries.q7,[runId,raw,runId]);});
 const attempt=(await owner.query('SELECT attempt_id FROM application.manager_ai_runs WHERE id=$1',[runId])).rows[0].attempt_id,control=randomUUID();
 const stopped=await write(db=>a.stopAiRun(db,account,conversation.id,runId,attempt,control));assert.equal(stopped.message.text,'first1[1e2,{"x":1,"x":2}]');
 assert.equal((await write(db=>a.stopAiRun(db,account,conversation.id,runId,attempt,control))).message.id,stopped.message.id);
 await assert.rejects(read(db=>a.readAiConversation(db,fixture.users.other.id,conversation.id)),denied(404));
 const history=await read(db=>a.readAiEvents(db,conversation.id,input.id,0));assert.equal(history.terminal.id,stopped.message.id);assert.equal(new Set(history.events.map(row=>row.sequence)).size,history.events.length);
 checks.push(checked('native-first-json-member-typed-partial-text-stop-idempotency-owner-and-sequence'));
 const second=await write(db=>a.createAiConversation(db,account.owner,'low'));
 const next=await write(db=>a.beginAiSubmission(db,account,second.id,'turn',{...input,id:randomUUID(),digest:randomUUID()}));
 const bytes=new Uint8Array([0,255,1,2]);await write(db=>a.endAiRun(db,account.owner,second.id,next.status.run_id,next.status.order_key,{text:'Synthetic complete',files:[{filename:'synthetic.bin',mime_type:'application/octet-stream',kind:'output',bytes}],failed:false}));
 const messages=await read(db=>a.listAiMessages(db,second.id,24,Number.MAX_SAFE_INTEGER));
 const artifact=messages.items.find(row=>row.role==='assistant').attachments[0];
 assert.deepEqual(Buffer.from((await read(db=>a.getAiArtifact(db,account.owner,second.id,artifact.id))).bytes),Buffer.from(bytes));
 await assert.rejects(read(db=>a.getAiArtifact(db,fixture.users.other.id,second.id,artifact.id)),denied(404));
 assert.equal((await write(db=>a.removeAiArtifact(db,account.owner,second.id,artifact.id))).removed,true);
 assert.equal((await write(db=>a.removeAiArtifact(db,account.owner,second.id,artifact.id))).removed,true);
 await assert.rejects(read(db=>a.getAiArtifact(db,account.owner,second.id,artifact.id)),denied(410));checks.push(checked('native-bytea-artifact-read-isolation-and-idempotent-removal'));
 const count=async()=>Number((await owner.query('SELECT count(*)::text AS n FROM application.manager_ai_conversations WHERE owner=$1',[account.owner])).rows[0].n),prior=await count();
 let revoked;
 await assert.rejects(write(async db=>{
  await a.createAiConversation(db,account.owner,'low');
  // The dedicated owner injects a concurrent revocation; the app must check again before commit.
  const row=(await owner.query('SELECT token_hash,user_id,expires_at::text FROM application.sessions WHERE token_hash=$1',[sha(user.token)])).rows[0];assert.ok(row);revoked=row;
  await owner.query('DELETE FROM application.sessions WHERE token_hash=$1',[row.token_hash]);
 }),denied(401)).finally(async()=>{if(revoked)await owner.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[revoked.token_hash,revoked.user_id,revoked.expires_at]);});
 assert.equal(await count(),prior);checks.push(checked('real-session-revocation-at-post-write-authority-rolls-back-conversation'));
 return {passed:true,checks};
}

export async function runAuxBillingContract(options){
 const {owner,core,fixture}=options,runtime=await admit(options),a=core.aux,checks=[];
 const reference=fixture.prefix+'_billing',month='2032-06',from=month+'-01',to=month+'-30',now=new Date().toISOString();
 const key=Date.now()*1000+Math.floor(Math.random()*100),franchise='AUX'+fixture.prefix.slice(-6).toUpperCase(),cui='RO830001';
 const customer=fixture.prefix+'_billing_customer',ambiguous=fixture.prefix+'_billing_ambiguous',foreign=fixture.prefix+'_billing_foreign';
 await ownerTransaction(owner,async()=>{
  for(const [id,warehouse,code,name] of [[customer,fixture.users.agent.warehouseId,franchise,'Synthetic billing'],[ambiguous,fixture.users.agent.warehouseId,franchise+'X','Ambiguous visible'],[foreign,fixture.users.other.warehouseId,franchise+'X','Ambiguous foreign']]){
   const raw=JSON.stringify({id,cui,name,warehouseIds:[warehouse],historyCatalog:{franchiseCode:code},historyFranchises:[]});
   await owner.query('INSERT INTO application.customers(id,warehouse_id,data,active) VALUES($1,$2,$3,1)',[id,warehouse,raw]);
  }
  await owner.query('INSERT INTO history.history_references(id,created_at,rule_version,partners_json,master_json) VALUES($1,$2,$3,$4,$5)',[reference,now,'synthetic-v1','[]','{}']);
  await owner.query('INSERT INTO history.history_identities(id,client_code,franchise_code) VALUES($1,$2,$3)',[key,cui,franchise]);
  await owner.query('INSERT INTO history.history_imports(id,sha256,filename,original_path,period_start,period_end,imported_at,state,row_count,value_cents,quantity_micros,reference_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,257,0,0,$9)',[key,sha(reference),'synthetic.xlsx','synthetic-only',from,to,now,'active',reference]);
  await owner.query('INSERT INTO history.history_allocations(identity_id,reference_id,status,point_key,partner_ids_json,reason,candidates_json) VALUES($1,$2,$3,$4,$5,$6,$7)',[key,reference,'direct_code','franchise:'+franchise,JSON.stringify([customer]),'synthetic','[]']);
  for(let index=1;index<=257;index++)await owner.query(`INSERT INTO history.history_rows(import_id,sheet,source_row,date,identity_id,site_id,tr,tr_old,regional,document_number,item_code,item_name,customer_name,brand,item_type,article_type,category,quantity_micros,price_cents,value_cents,quality_issue,row_hash,raw_json)
   VALUES($1,'Synthetic',$2,$3,$4,'ERPAUX','Synthetic','','','INV-AUX',$5,'Synthetic Vodafone','Synthetic billing','','','','',1000000,100,$6,'',$7,$8)`,[key,index,from,key,'AUXSKU'+index,index%2?100:null,sha(reference+':'+index),'{}']);
 });
 const cards=await runtime.database.read(tx=>a.readBillingCards(tx,runtime.schemas.application,fixture.users.agent,undefined));
 const points=a.selectManagerAiBillingPoints(cards);assert.ok(points.has(customer));assert.equal(points.has(ambiguous),false);assert.equal(points.has(foreign),false);
 checks.push(checked('billing-authorized-intersection-with-global-franchise-ambiguity'));
 const result=await runtime.database.read(async tx=>{
  const snapshot=a.postgresBillingSnapshot(tx,runtime.schemas),generation=await snapshot.generation(),records=[];
  for await(const row of snapshot.records(reference,from,to,null))records.push(row);
  assert.equal(records.length,257);assert.equal(new Set(records.map(row=>String(row.source_row))).size,257);
  for(let index=0;index<records.length;index++){const row=records[index];assert.equal(Number(row.source_row),index+1);assert.equal(row.owner,customer);assert.equal(row.quantity,1000000);assert.equal(row.value,(index+1)%2?100:null);}
  // The fixture selects its explicit reference. Production current_reference is not rewritten.
  const scoped={...snapshot,reference:async()=>reference,imports:async()=>[{id:key,sha256:sha(reference),from,to}]};
  const report=await a.readBillingSnapshot(month,'salesByPoint',points,null,scoped,{allProducts:true,maxRows:300});
  assert.equal(report.rows.length,257);assert.equal(report.rows.filter(row=>row.valueLei===null).length,128);
  await assert.rejects(a.readBillingSnapshot(month,'salesByPoint',points,null,scoped,{allProducts:true,maxRows:256}),denied(413));
  assert.equal(await snapshot.generation(),generation);return {rows:records.length,generation};
 });
 assert.ok(JSON.parse(result.generation).includes(fixture.dataGeneration));
 checks.push(checked('actual-history-keyset-two-pages-safe-int64-null-values-and-bounded-billing',{rows:result.rows}));
 return {passed:true,checks};
}

export async function runAuxLeaveNotificationContract(options){
 const {owner,core,fixture}=options;await admit(options);const a=core.aux,{manager,assigned,agent,other}=fixture.users,checks=[];
 // Leave sends post-commit alerts. The shared synthetic lab must have no endpoints.
 assert.equal((await owner.query('SELECT count(*)::text AS n FROM application.push_subscriptions')).rows[0].n,'0','No external push destination may exist in this fixture');
 const call=async(user,method,path='',body)=>{
  const req=request(user,'leave'+(path?'/'+path:''),method,body),parts=['leave',...path.split('?')[0].split('/').filter(Boolean)];
  const response=await core.withCoreRequest(req,user,()=>a.leaveApi(req,user,parts));return {status:response.status,body:await response.json()};
 };
 await call(manager,'PUT','config',{to:'hr@example.invalid'});
 const profile=(await owner.query('SELECT revision::text FROM application.employee_profiles WHERE user_id=$1',[agent.id])).rows;
 assert.equal(profile.length,1,'The native profile trigger must have run when the fixture agent was created');
 const configured=await call(assigned,'PUT','profiles/'+agent.id,{legalName:'Synthetic Agent',employer:'Synthetic Company',email:'agent@example.invalid',approvers:[{id:assigned.id,email:'manager@example.invalid'}],holidayCalendar:'orthodox',extraHolidays:[],verified:true,revision:Number(profile[0].revision)});
 assert.equal(configured.body.profile.verified,true);
 const id=randomUUID(),draft={id,startDate:'2030-02-04',endDate:'2030-02-08'};
 const duplicate=await Promise.all([call(agent,'POST','',draft),call(agent,'POST','',draft)]);assert.deepEqual(duplicate.map(row=>row.status).sort((a,b)=>a-b),[200,201]);
 const record=duplicate[0].body.request;assert.equal(record.days,5);assert.equal(record.revision,1);
 const domainState=async requestId=>({request:(await owner.query('SELECT * FROM application.leave_requests WHERE id=$1',[requestId])).rows,
  events:(await owner.query('SELECT * FROM application.leave_events WHERE request_id=$1 ORDER BY id',[requestId])).rows,
  documents:(await owner.query('SELECT * FROM application.leave_documents WHERE request_id=$1 ORDER BY version,kind',[requestId])).rows,
  notifications:(await owner.query('SELECT * FROM application.notifications WHERE target_id=$1 ORDER BY id',[requestId])).rows});
 await assert.rejects(call(other,'GET',id),denied(404));
 const signature=[[{x:0,y:0},{x:.1,y:.3},{x:.3,y:.4},{x:.5,y:.6},{x:.8,y:.8}]],submit=row=>call(agent,'POST',row.id+'/submit',{revision:row.revision,signature});
 const content=Buffer.from('synthetic-conflicting-document').toString('base64'),digest=sha(Buffer.from(content,'base64'));
 await owner.query("INSERT INTO application.leave_documents(request_id,version,kind,content,mime,digest,created_at) VALUES($1,2,'signed',$2,'application/pdf',$3,$4)",[id,content,digest,new Date().toISOString()]);
 const before=await domainState(id);await assert.rejects(submit(record),error=>error?.code==='23505');assert.deepEqual(await domainState(id),before);
 await owner.query("DELETE FROM application.leave_documents WHERE request_id=$1 AND version=2 AND kind='signed' AND digest=$2",[id,digest]);
 const submitted=await submit(record);assert.equal(submitted.body.request.revision,2);
 const state=await domainState(id);assert.equal(state.events.length,2);assert.equal(state.documents.length,1);assert.equal(state.notifications.length,1);
 const pdf=Buffer.from(state.documents[0].content,'base64');assert.ok(pdf.subarray(0,5).equals(Buffer.from('%PDF-')));assert.equal(sha(pdf),state.documents[0].digest);
 await assert.rejects(submit(record),denied(409));
 const approved=await call(assigned,'POST',id+'/decision',{revision:2,status:'approved',note:''});assert.equal(approved.body.request.revision,3);assert.equal(approved.body.request.status,'approved');
 await assert.rejects(call(assigned,'POST',id+'/decision',{revision:2,status:'approved',note:''}),denied(409));
 checks.push(checked('real-pdf-unique-failure-atomicity-create-idempotency-optimistic-decision-and-scope'));
 const make=async(startDate,endDate)=>(await call(agent,'POST','',{id:randomUUID(),startDate,endDate})).body.request;
 const first=await make('2030-04-01','2030-04-03'),second=await make('2030-04-02','2030-04-04');
 const racing=await Promise.allSettled([submit(first),submit(second)]);assert.equal(racing.filter(row=>row.status==='fulfilled').length,1);assert.equal(racing.filter(row=>row.status==='rejected'&&row.reason.status===409).length,1);
 assert.equal((await domainState(first.id)).documents.length+(await domainState(second.id)).documents.length,1);
 const listing=await call(assigned,'GET','?month=2030-04&agentId='+agent.id+'&managerId='+assigned.id+'&limit=1');assert.equal(listing.body.items.length,1);assert.equal(listing.body.hasMore,true);
 checks.push(checked('concurrent-overlap-single-submit-and-bounded-scoped-listing'));
 const feed=async(user,path='feed',body)=>{const req=request(user,'notifications/'+path,body===undefined?'GET':'POST',body);const response=await core.withCoreRequest(req,user,()=>a.notificationCenter(req,user,['notifications',path.split('?')[0]]));return response.json();};
 const event={recipientId:assigned.id,eventKey:fixture.prefix+'_aux_notification',category:'leave',title:'Synthetic event',body:'Original body',targetType:'leave',targetId:id,createdAt:new Date().toISOString()};
 await core.withCoreRequest(request(assigned,'notifications','POST',{}),assigned,async()=>{await a.applicationDatabase().batch([a.notificationInsert(event),a.notificationInsert({...event,body:'Must not replace'})]);});
 assert.throws(()=>a.notificationInsert(event,{sql:'1',args:[]}),/explicit PostgreSQL predicate/);
 const mine=await feed(assigned),notice=mine.items.find(row=>row.targetId===id&&row.body==='Original body');assert.ok(notice);
 await feed(other,'read',{ids:[notice.id]});assert.equal((await owner.query('SELECT read_at FROM application.notifications WHERE id=$1',[notice.id])).rows[0].read_at,null);
 await feed(assigned,'read',{ids:[notice.id]});const marked=(await owner.query('SELECT read_at FROM application.notifications WHERE id=$1',[notice.id])).rows[0].read_at;assert.ok(marked);
 await feed(assigned,'read',{ids:[notice.id]});assert.equal((await owner.query('SELECT read_at FROM application.notifications WHERE id=$1',[notice.id])).rows[0].read_at,marked);
 await assert.rejects(feed(agent,'feed?category=unknown'),denied(400));
 checks.push(checked('notification-insert-idempotency-explicit-predicate-recipient-and-first-read-time'));
 const legacy=randomUUID(),foreign=randomUUID(),created=new Date().toISOString();
 for(const [requestId,actor] of [[legacy,agent],[foreign,other]])await owner.query(`INSERT INTO application.partner_requests(id,agent_id,warehouse_id,cui_key,status,payload,created_at,updated_at,confirmed_by)
  VALUES($1,$2,$3,$4,'confirmed',$5,$6,$6,$2)`,[requestId,actor.id,actor.warehouseId,fixture.prefix+requestId,'{"company":"First","company":"Last","location":"Synthetic","county":"Alba"}',created]);
 const legacyFeed=await feed(assigned,'feed?category=partner');assert.equal(legacyFeed.items.find(row=>row.targetId===legacy)?.title,'First');assert.equal(legacyFeed.items.some(row=>row.targetId===foreign),false);
 const inbox=await core.withCoreRequest(request(assigned,'notifications'),assigned,()=>a.managerRequestInbox(assigned));assert.equal(inbox.items.find(row=>row.id===legacy)?.title,'Last','Native JS JSON.parse inbox preserves its existing last-member behavior');
 await core.withCoreRequest(request(assigned,'notifications','POST',{}),assigned,()=>a.readPartnerNotifications(assigned,{ids:[foreign,legacy]}));
 assert.equal((await owner.query('SELECT value FROM application.settings WHERE key=$1',['partner-read:'+assigned.id+':'+foreign])).rows.length,0);
 assert.equal((await owner.query('SELECT value FROM application.settings WHERE key=$1',['partner-read:'+assigned.id+':'+legacy])).rows.length,1);
 checks.push(checked('legacy-first-member-feed-last-member-inbox-and-private-manager-read-scope'));
 await withRevokedSession(owner,assigned,()=>assert.rejects(feed(assigned),error=>[401,409].includes(error?.status)));
 assert.equal((await owner.query('SELECT count(*)::text AS n FROM application.push_subscriptions')).rows[0].n,'0');
 return {passed:true,checks};
}

export async function runAuxPushStorageContract(options){
 const {owner,core,fixture}=options;await admit(options);const a=core.aux,{other}=fixture.users,checks=[];
 assert.equal((await owner.query('SELECT count(*)::text AS n FROM application.push_subscriptions')).rows[0].n,'0');
 // A new recipient cannot match any previously queued post-commit leave alert.
 // The endpoint fixture never receives a notification or calls a delivery API.
 const manager={...fixture.users.manager,id:fixture.prefix+'_aux_push',username:fixture.prefix+'_aux_push',name:'Synthetic push storage',token:randomBytes(32).toString('base64url')};
 await ownerTransaction(owner,async()=>{
  const inserted=await owner.query(`INSERT INTO application.users(id,username,name,role,manager_scope,password_hash,must_change_password,active,profile_revision)
   SELECT $1,$2,$3,'manager','global',password_hash,0,1,1 FROM application.users WHERE id=$4 RETURNING id`,[manager.id,manager.username,manager.name,fixture.users.manager.id]);
  assert.equal(inserted.rows.length,1);
  await owner.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[sha(manager.token),manager.id,Date.now()+3600000]);
 });
 const endpoints=Array.from({length:11},(_,index)=>'https://fcm.googleapis.com/fcm/send/synthetic-'+fixture.prefix+'-'+index);
 const keys=()=>{const ecdh=createECDH('prime256v1');ecdh.generateKeys();return {p256dh:ecdh.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')};};
 const first=keys(),rotated=keys(),call=(user,input)=>{const req=request(user,'push/subscription','POST',input);return core.withCoreRequest(req,user,()=>a.upsertPushSubscription(user,input,req));};
 const remove=(user,endpoint)=>core.withCoreRequest(request(user,'push/subscription','DELETE',{endpoint}),user,()=>a.removePushSubscription(user,{endpoint}));
 const row=async endpoint=>(await owner.query('SELECT * FROM application.push_subscriptions WHERE endpoint=$1',[endpoint])).rows[0];
 try{
  assert.equal((await call(manager,{endpoint:endpoints[0],keys:first,existingOnly:true})).enabled,false);assert.equal(await row(endpoints[0]),undefined);
  await assert.rejects(call(manager,{endpoint:'http://127.0.0.1/private',keys:first}),denied(400));
  await call(manager,{endpoint:endpoints[0],keys:first});const original=await row(endpoints[0]);
  assert.equal((await call(other,{endpoint:endpoints[0],keys:rotated,existingOnly:true})).enabled,false);assert.deepEqual(await row(endpoints[0]),original);
  assert.equal((await call(manager,{endpoint:endpoints[0],keys:first,existingOnly:true})).enabled,true);assert.deepEqual(await row(endpoints[0]),original);
  assert.equal((await call(manager,{endpoint:endpoints[0],keys:rotated,existingOnly:true})).enabled,true);assert.equal((await row(endpoints[0])).p256dh,rotated.p256dh);
  await remove(other,endpoints[0]);assert.ok(await row(endpoints[0]));checks.push(checked('passive-refresh-no-create-no-reassignment-no-op-rotation-and-delete-ownership'));
  for(let index=1;index<9;index++)await call(manager,{endpoint:endpoints[index],keys:first});
  const race=await Promise.allSettled(endpoints.slice(9).map(endpoint=>call(manager,{endpoint,keys:first})));
  assert.equal(race.filter(value=>value.status==='fulfilled').length,1);assert.equal(race.filter(value=>value.status==='rejected'&&value.reason.status===429).length,1);
  assert.equal((await owner.query('SELECT count(*)::text AS n FROM application.push_subscriptions WHERE user_id=$1',[manager.id])).rows[0].n,'10');
  const before=await row(endpoints[0]);
  await withRevokedSession(owner,manager,()=>assert.rejects(call(manager,{endpoint:endpoints[0],keys:first,existingOnly:true}),error=>[401,409].includes(error?.status)));
  assert.deepEqual(await row(endpoints[0]),before);checks.push(checked('concurrent-cap-ten-and-revoked-session-storage-unchanged'));
 }finally{for(const endpoint of endpoints)await remove(manager,endpoint);}
 assert.equal((await owner.query('SELECT count(*)::text AS n FROM application.notifications WHERE recipient_id=$1',[manager.id])).rows[0].n,'0');
 assert.equal((await owner.query('SELECT count(*)::text AS n FROM application.push_subscriptions')).rows[0].n,'0');
 return {passed:true,checks,outbound_delivery_executed:false};
}

/** Execute only inside the single admitted disposable lab. Never creates DDL or a pool. */
export async function runAuxiliaryPostgresContract(options){
 assert.ok(options.directory,'The exact integrated source directory is required');
 const result={format:'comenzi-auxiliary-postgresql-contract-v1',passed:false,engine:'postgresql',domains:{}};
 for(const [name,run] of [['usage',runAuxUsageContract],['chat',runAuxChatContract],['billing',runAuxBillingContract],['leave_notifications',runAuxLeaveNotificationContract],['push_storage',runAuxPushStorageContract]]){
  result.domains[name]=await run(options);options.onProgress?.({domain:name,passed:true,checks:result.domains[name].checks.length});
 }
 result.passed=true;return result;
}
