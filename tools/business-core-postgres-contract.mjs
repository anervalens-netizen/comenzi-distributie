import assert from 'node:assert/strict';
import {standFixtureOrders,nativeStandRows,checkNativeStandCases} from './partner-stand-contract.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import * as XLSX from 'xlsx';

const sha=value=>createHash('sha256').update(value).digest('hex');
const scalar=values=>values.map(row=>({...row}));
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const table=name=>'"application"."'+name+'"';
const denied=status=>error=>error?.status===status;
const read=(core,text)=>core.sqlQuery('read','SELECT 1',text);
const testStatus=(response,status)=>assert.equal(response.status,status);

/** Never creates a database, schema, role, READY marker, worker or HTTP server. */
export async function assertCoreFixture({owner,expectedDatabase,dataGeneration}){
 assert.ok(uuid.test(dataGeneration),'Explicit nonzero laboratory generation required');
 assert.notEqual(dataGeneration,'00000000-0000-0000-0000-000000000000');
 const {rows}=await owner.query(`SELECT current_database() AS database,
  shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()`);
 assert.equal(rows.length,1);assert.equal(rows[0].database,expectedDatabase);
 assert.equal(rows[0].marker,'comenzi-business-disposable-fixture-v1:'+dataGeneration,
  'The bootstrap must mark this disposable database before any fixture write');
 const state=await owner.query('SELECT data_generation::text,state FROM application.business_runtime_contract WHERE id=1');
 assert.equal(state.rows.length,1);assert.equal(state.rows[0].data_generation,dataGeneration);
 assert.equal(state.rows[0].state,'ready','Only the laboratory bootstrap admits its synthetic instance');
}
async function assertCoreDatabase({owner,core,fixture}){
 await assertCoreFixture({owner,...fixture});
 const actual=await core.getBusinessRuntime().database.read(tx=>tx.query(read(core,
  "SELECT current_database() AS database,data_generation::text AS generation FROM application.business_runtime_contract WHERE id=1 AND state='ready'")));
 assert.equal(actual.rows.length,1);assert.equal(actual.rows[0].database,fixture.expectedDatabase);assert.equal(actual.rows[0].generation,fixture.dataGeneration);
}

/** Small synthetic rows, retained for the shared lab's final evidence and cleanup. */
export async function prepareCoreFixture(options){
 const {owner,core}=options;await assertCoreFixture(options);
 const prefix='cbcore_'+randomBytes(6).toString('hex'),password='Core-fixture-'+randomBytes(18).toString('base64url');
 const passwordHash=await core.hashPassword(password),now=new Date().toISOString();
 const users=[
  {key:'manager',id:prefix+'_m',username:prefix+'_m',name:'Core global manager',role:'manager',managerScope:'global',warehouseId:null},
  {key:'assigned',id:prefix+'_s',username:prefix+'_s',name:'Core assigned manager',role:'manager',managerScope:'assigned',warehouseId:null},
  {key:'agent',id:prefix+'_a',username:prefix+'_a',name:'Core agent A',role:'agent',managerScope:'assigned',warehouseId:prefix+'_wa'},
  {key:'other',id:prefix+'_b',username:prefix+'_b',name:'Core agent B',role:'agent',managerScope:'assigned',warehouseId:prefix+'_wb'},
 ].map(row=>({...row,warehouseName:row.warehouseId?'Core warehouse '+row.key:null,siteCode:row.key==='agent'?'COREA'+prefix.slice(-6):row.key==='other'?'COREB'+prefix.slice(-6):'',profileVersion:'1',mustChangePassword:false,active:1,token:randomBytes(32).toString('base64url')}));
 const byKey=Object.fromEntries(users.map(user=>[user.key,user]));
 const customers=[
  {id:prefix+'_c1',warehouse:byKey.agent.warehouseId,data:{name:'Core Alpha',cui:'RO100001',address:'Synthetic 1',city:'Test',county:'Alba',warehouseIds:[byKey.agent.warehouseId]}},
  {id:prefix+'_c2',warehouse:byKey.agent.warehouseId,data:{name:'Core Beta',cui:'RO100002',address:'Synthetic 2',city:'Test',county:'Alba',warehouseIds:[byKey.agent.warehouseId,byKey.other.warehouseId]}},
  {id:prefix+'_c3',warehouse:byKey.other.warehouseId,data:{name:'Core Gamma',cui:'RO100003',address:'Synthetic 3',city:'Elsewhere',county:'Cluj',warehouseIds:[byKey.other.warehouseId]}},
 ];
 const product={id:prefix+'_product',code:'CORE'+prefix.slice(-6).toUpperCase(),name:'Core synthetic accessory',kind:'accessories',category:'Core fixture',price:2.5,ean:''};
 await owner.query('BEGIN');
 try{
  for(const user of users){await owner.query(`INSERT INTO ${table('users')}
   (id,username,name,role,manager_scope,warehouse_id,warehouse_name,site_code,password_hash,must_change_password,active,profile_revision)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,1,1)`,[user.id,user.username,user.name,user.role,user.managerScope,user.warehouseId,user.warehouseName,user.siteCode,passwordHash]);
   await owner.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[sha(user.token),user.id,Date.now()+3600000]);}
  await owner.query('INSERT INTO application.manager_agents(manager_id,agent_id) VALUES($1,$2)',[byKey.assigned.id,byKey.agent.id]);
  for(const item of customers){item.raw=JSON.stringify({id:item.id,...item.data});await owner.query('INSERT INTO application.customers(id,warehouse_id,data,active) VALUES($1,$2,$3,1)',[item.id,item.warehouse,item.raw]);}
  const prior=await owner.query("SELECT value FROM application.settings WHERE key='catalog' FOR UPDATE");
  const catalog=prior.rows.length?JSON.parse(prior.rows[0].value):{overrides:{}};catalog.overrides[product.id]=product;
  await owner.query("INSERT INTO application.settings(key,value) VALUES('catalog',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify(catalog)]);
  await owner.query("INSERT INTO application.settings(key,value) VALUES('seed-v1','1') ON CONFLICT(key) DO NOTHING");
  await owner.query('COMMIT');
 }catch(error){await owner.query('ROLLBACK');throw error;}
 return {prefix,password,users:byKey,customers,product,createdAt:now,dataGeneration:options.dataGeneration,expectedDatabase:options.expectedDatabase};
}

export async function runCoreJsonContract({core}){
 const database=core.getBusinessRuntime().database,sqlite=new DatabaseSync(':memory:'),checks=[];
 const cases=[
  ['missing','{}',['name']],['null','{"name":null}',['name']],
  ['string','{"name":"café \\u2603"}',['name']],['first-key','{"name":"first","name":"last"}',['name']],
  ['nested-first','{"meta":{"n":"one","n":"two"},"meta":{"n":"three"}}',['meta','n']],
  ['true','{"name":true}',['name']],['false','{"name":false}',['name']],
  ['integer','{"name":-17}',['name']],['real','{"name":1e2}',['name']],
  ['negative-zero','{"name":-0.0}',['name']],
  ['container-lexemes','{"name":[1e2,{"x":1,"x":2},"\\u0061"]}',['name']],
 ];
 try{
  for(const [name,raw,path] of cases){
   const jsonPath='$.'+path.join('.'),expected=sqlite.prepare('SELECT json_extract(?,?) AS value').get(raw,jsonPath).value;
   const result=await database.read(tx=>tx.query(read(core,'SELECT application.business_json_value($1,$2::text[]) AS value'),[raw,'{'+path.join(',')+'}']));
   if(path.length===1){
    const query=`SELECT ${core.customerFieldSql('name','value')} AS value FROM (VALUES ($1::text)) c(data)`;
    const fast=await database.read(tx=>tx.query(read(core,query),[raw]));
    assert.deepEqual(fast.rows,result.rows,'field '+name);
   }
   assert.deepEqual(result.rows[0].value,expected,name);checks.push({case:name,passed:true});
  }
  for(const raw of ['{"name":1.25}','{"name":9007199254740992}'])await assert.rejects(()=>database.read(tx=>tx.query(read(core,
   raw.includes('1.25')?"SELECT application.business_json_text($1,ARRAY['name']) AS value":"SELECT application.business_json_value($1,ARRAY['name']) AS value"),[raw])));
  checks.push({case:'real-text-and-unsafe-integer-refused',passed:true});
  for(const summary of ['{}','{"positionQuality":null}','{"positionQuality":"street_approximate"}',
     '{"positionQuality":"exact","positionQuality":"other"}','{"positionQuality":"\\u0061"}','{"positionQuality":7}']){
   const query=`SELECT ${core.customerFieldSql('positionQuality','value')} AS actual,
     application.business_json_value(m.summary,ARRAY['positionQuality']) AS expected FROM (VALUES ($1::text)) m(summary)`;
   const [row]=(await database.read(tx=>tx.query(read(core,query),[summary]))).rows;
   assert.deepEqual(row.actual,row.expected);
  }
  checks.push({case:'map-projected-position-quality',passed:true});
  const memberships=[
   '{"warehouseIds":["\\u0078"]}','{"warehouseIds":["foreign"],"comment":"x"}',
   '{"warehouseIds":["x-other"]}','{"warehouseIds":["other","x"]}',
   JSON.stringify({warehouseIds:['a"b','c\\d','é','']}),
   '{"warehouseIds":["x","x","y"]}','{"warehouseIds":["2"]}','{}','{"warehouseIds":null}','{"warehouseIds":[]}',
   '{"warehouseIds":["x",2,true,null,{"x":1,"x":2}]}','{"warehouseIds":{"first":"x","second":2}}',
   '{"warehouseIds":"[\\"x\\",2]"}','{"warehouseIds":["first"],"warehouseIds":["last"]}'];
  for(const raw of memberships){
   const expected=scalar(sqlite.prepare("SELECT typeof(value) AS kind,CAST(value AS TEXT) AS value FROM json_each(COALESCE(json_extract(?,'$.warehouseIds'),json_array(?)))").all(raw,'fallback'));
   const actual=await database.read(tx=>tx.query(read(core,'SELECT kind,value FROM application.business_customer_members($1,$2)'),[raw,'fallback']));
   const query=`SELECT ${core.customerScopeSql('agent',2)} AS visible,
    ${core.customerScopeSql('filter',3)} AS selected FROM (VALUES ($1::text,'fallback'::text)) c(data,warehouse_id)`;
   for(const key of ['x','2','first','last','fallback','a"b','c\\d','é','']){
    const fast=await database.read(tx=>tx.query(read(core,query),[raw,key,JSON.stringify([key])]));
    const hit=expected.some(row=>row.kind==='text'&&row.value===key);
    assert.deepEqual(fast.rows,[{visible:hit,selected:hit}]);
   }
   assert.deepEqual(actual.rows,expected);checks.push({case:'membership-'+sha(raw).slice(0,12),passed:true});
  }
  for(const raw of ['{"warehouseIds":["x"]}','{"warehouseIds":{"x":"y"}}','{"warehouseIds":null}','{}']){
   const expected=sqlite.prepare("SELECT json_insert(json_set(?,'$.warehouseIds',COALESCE(json_extract(?,'$.warehouseIds'),json_array(?))),'$.warehouseIds[#]',?) AS value").get(raw,raw,'fallback','new').value;
   const actual=await database.read(tx=>tx.query(read(core,'SELECT application.business_add_warehouse($1,$2,$3) AS value'),[raw,'fallback','new']));
   assert.equal(actual.rows[0].value,expected);checks.push({case:'append-'+sha(raw).slice(0,12),passed:true});
  }
  return {passed:true,checks};
 }finally{sqlite.close();}
}

function request(user,path='/api/partners'){
 return new Request('http://127.0.0.1'+path,{method:'POST',headers:{Cookie:'mobiup_session='+user.token,'Content-Type':'application/json'},body:'{}'});
}

export async function runCorePortfolioContract({owner,core,fixture}){
 await assertCoreDatabase({owner,core,fixture});
 const {agent,assigned,manager,other}=fixture.users,[first,shared,foreign]=fixture.customers;
 const checks=[],database=core.getBusinessRuntime().database;
 for(const [user,wanted] of [[agent,[first.id,shared.id]],[assigned,[first.id,shared.id]],[other,[shared.id,foreign.id]],[manager,[first.id,shared.id,foreign.id]]]){
  const scope=core.partnerScope(user),result=await database.read(tx=>tx.query(read(core,`SELECT c.id FROM application.customers c WHERE c.id LIKE $${scope.args.length+1} AND ${scope.postgresql()} ORDER BY c.id`),[...scope.args,fixture.prefix+'_%']));
  assert.deepEqual(result.rows.map(row=>row.id),wanted.slice().sort());checks.push({case:'scope-'+user.key,passed:true});
 }
 for(const [user,selected,allowed] of [[agent,[other.warehouseId],[shared.id]],[assigned,[other.warehouseId],[shared.id]],
       [manager,[other.warehouseId],[shared.id,foreign.id]],[agent,[],[]]]){
  const scope=core.partnerScopeForWarehouses(user,selected);
  const filtered=await database.read(tx=>tx.query(read(core,`SELECT c.id FROM application.customers c WHERE starts_with(c.id,$1) AND ${scope.postgresql(1)} ORDER BY c.id`),[fixture.prefix+'_',...scope.args]));
  assert.deepEqual(filtered.rows.map(r=>r.id),allowed.slice().sort());
 }
 checks.push({case:'warehouse-filter-cannot-extend-access',passed:true});
 await core.readyReadModel();
 const selection=core.selectedSql(agent,new URLSearchParams({q:'Core',county:'Alba'}));
 const result=await database.read(tx=>tx.query(read(core,`SELECT m.id FROM ${selection.postgresql.from} WHERE ${selection.postgresql.where} AND m.id>$${selection.args.length+1} ORDER BY m.id LIMIT $${selection.args.length+2}`),[...selection.args,first.id,1]));
 assert.deepEqual(result.rows.map(row=>row.id),[shared.id]);checks.push({case:'scoped-seek-with-dynamic-parameters',passed:true});
 const detail=await core.partnerDetail(agent,first.id,null),before=detail.partner;
 const body={revision:before.revision,addressFingerprint:before.addressFingerprint,contact:'Synthetic contact',phone:'',email:'fixture@example.invalid',latitude:45,longitude:25,positionSource:'manual',positionAccuracy:null};
 const updated=await core.withCoreRequest(request(agent),agent,()=>core.updatePartner(agent,first.id,body));
 assert.equal(updated.partner.revision,before.revision+1);assert.equal(updated.partner.contact,'Synthetic contact');
 await assert.rejects(()=>core.withCoreRequest(request(agent),agent,()=>core.updatePartner(agent,first.id,body)),denied(409));
 await assert.rejects(()=>core.partnerDetail(agent,foreign.id,null),denied(404));checks.push({case:'profile-cas-and-scope-denial',passed:true});
 const date='2030-01-07',plan={date,revision:0,stops:[first.id,shared.id]};
 const saved=await core.withCoreRequest(request(agent),agent,()=>core.saveDayPlan(agent,plan));assert.equal(saved.revision,1);
 await assert.rejects(()=>core.withCoreRequest(request(agent),agent,()=>core.saveDayPlan(agent,plan)),denied(409));
 await assert.rejects(()=>core.withCoreRequest(request(agent),agent,()=>core.saveDayPlan(agent,{...plan,date:'2030-01-08',stops:[foreign.id]})),denied(409));
 checks.push({case:'day-plan-cas-and-foreign-member-refusal',passed:true});
 const visit={id:randomUUID(),notes:'Synthetic visit',nextStep:'Review',followUpDate:'2030-01-09'};
 await core.withCoreRequest(request(agent),agent,()=>core.recordVisit(agent,first.id,visit));
 await core.withCoreRequest(request(agent),agent,()=>core.saveDayPlan(agent,{date:visit.followUpDate,revision:1,stops:[shared.id]}));
 await core.withCoreRequest(request(agent),agent,()=>core.recordVisit(agent,first.id,visit));
 const after=await owner.query('SELECT stops,revision::text FROM application.partner_day_plans WHERE agent_id=$1 AND plan_date=$2',[agent.id,visit.followUpDate]);
 assert.deepEqual(JSON.parse(after.rows[0].stops),[shared.id]);assert.equal(after.rows[0].revision,'2');
 checks.push({case:'duplicate-visit-cannot-reapply-dependent-plan-write',passed:true});
 const authority=await core.businessApplication().accounts.captureRequestActor({userId:agent.id,tokenHash:sha(agent.token)});
 await owner.query('DELETE FROM application.sessions WHERE token_hash=$1',[sha(agent.token)]);
 await assert.rejects(()=>core.businessApplication().drafts.create(authority,{id:randomUUID(),kind:'accessories'}));
 await owner.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[sha(agent.token),agent.id,Date.now()+3600000]);
 checks.push({case:'revoked-session-refuses-captured-write',passed:true});
 const standOrders=standFixtureOrders(fixture.prefix,first.id);
 checkNativeStandCases(core.partnerStandSlipQuery);
 for(const row of standOrders)await owner.query('INSERT INTO application.orders(id,number,user_id,warehouse_id,kind,status,payload,created_at,finalized_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
  [row.id,row.number,agent.id,agent.warehouseId,row.kind,row.status,row.payload,row.created_at,row.finalized_at]);
 const expected=nativeStandRows(core.partnerStandSlipQuery,standOrders,[first.id,'42']);
 const actual=await database.read(tx=>tx.query(core.partnerStandSlipQuery,[JSON.stringify([first.id,'42'])]));
 assert.deepEqual(actual.rows,expected);checks.push({case:'stand-slips-native-json-types-first-members-and-key-order',passed:true,rows:actual.rows.length});
 return {passed:true,checks};
}

export async function runCoreStockContract({owner,core,fixture}){
 await assertCoreDatabase({owner,core,fixture});
 const manager=fixture.users.manager,agent=fixture.users.agent,checks=[];
 const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([
  ['Gestiune','ItemCode','ItemName','Stoc','SiteId','StocDepozit'],
  [agent.warehouseName,fixture.product.code,fixture.product.name,7,agent.siteCode,50],
 ]),'Stoc_TR');
 const bytes=XLSX.write(workbook,{bookType:'xlsx',type:'buffer'});
 const make=headers=>new Request('http://127.0.0.1/api/stock',{method:'POST',headers:{Cookie:'mobiup_session='+manager.token,'X-Stock-Filename':'synthetic.xlsx',...headers},body:bytes});
 const previewResponse=await core.stockUpload(make({}),manager,false);testStatus(previewResponse,200);const preview=await previewResponse.json();
 assert.equal(preview.groups.length,1);assert.equal(preview.groups[0].warehouseId,agent.warehouseId);
 const headers={'X-Stock-Version':preview.version,'X-Stock-Hash':preview.fileHash,'X-Stock-Mappings':JSON.stringify(Object.fromEntries(preview.groups.map(g=>[g.key,g.warehouseId]))),'X-Stock-Coverage':JSON.stringify(preview.decision),'X-Stock-Confirmation':preview.confirmation};
 const action={id:randomUUID(),actor:{id:manager.id,type:'human',label:'Synthetic manager'},period:{start:null,end:null}};
 const internal={authorization:{userId:manager.id,profileVersion:1,managerScope:'global',tokenHash:sha(manager.token)},action};
 const response=await core.withCoreRequest(request(manager),manager,()=>core.stockUpload(make(headers),manager,true,internal));
 testStatus(response,200);const body=await response.json();assert.equal(body.receipt.verified,true);assert.equal(body.receipt.action_id,action.id);
 const stored=await owner.query('SELECT value FROM application.settings WHERE key=$1',['import_action_receipt:'+action.id]);
 assert.equal(stored.rows.length,1);assert.deepEqual(JSON.parse(stored.rows[0].value),body.receipt);
 assert.equal((await core.stockForWarehouse(agent.warehouseId)).rows[0].quantity,7);
 checks.push({case:'real-workbook-parser-stock-and-action-receipt-atomic',passed:true});
 const failedId=randomUUID(),oldState=(await owner.query("SELECT value FROM application.settings WHERE key='agent-stock-v1'")).rows[0].value;
 await assert.rejects(()=>core.withCoreRequest(request(manager),manager,()=>core.stockUpload(make(headers),manager,true,{...internal,action:{...action,id:failedId}})),denied(409));
 assert.equal((await owner.query('SELECT count(*)::integer AS n FROM application.settings WHERE key=$1',['import_action_receipt:'+failedId])).rows[0].n,0);
 assert.equal((await owner.query("SELECT value FROM application.settings WHERE key='agent-stock-v1'")).rows[0].value,oldState);
 checks.push({case:'stale-preview-neither-writes-stock-nor-creates-receipt',passed:true});
 return {passed:true,checks};
}

/** Real HTTP server is supplied by the common lab. No production endpoint is accepted. */
export async function runCoreHttpContract({owner,core,origin,fixture,exportRoot,serverBinding}){
 await assertCoreDatabase({owner,core,fixture});
 const parsed=new URL(origin);assert.equal(parsed.protocol,'http:');assert.equal(parsed.hostname,'127.0.0.1');
 assert.equal(parsed.pathname,'/');assert.equal(parsed.username,'');assert.equal(parsed.password,'');
 assert.equal(serverBinding?.format,'comenzi-business-disposable-http-v1');assert.equal(serverBinding.origin,origin);
 assert.equal(serverBinding.database,fixture.expectedDatabase);assert.equal(serverBinding.dataGeneration,fixture.dataGeneration);
 assert.equal(serverBinding.engine,'postgresql');assert.ok(Number.isSafeInteger(serverBinding.pid)&&serverBinding.pid>0);
 assert.equal(serverBinding.exportRoot,exportRoot);assert.ok(/^[a-f0-9]{64}$/.test(serverBinding.buildSha256));
 const checks=[],cookies=new Map();
 async function call(key,path,method='GET',body,extra={}){
  const options={method,headers:{Origin:origin,...(cookies.has(key)?{Cookie:cookies.get(key)}:{}),...(body===undefined?{}:{'Content-Type':'application/json'}),...extra},redirect:'error',signal:AbortSignal.timeout(30000)};
  if(body!==undefined){assert.notEqual(method,'GET');assert.notEqual(method,'HEAD');options.body=JSON.stringify(body);}
  const response=await fetch(new URL('/api/'+path,origin),options);
  const bytes=Buffer.from(await response.arrayBuffer()),value=response.headers.get('content-type')?.includes('application/json')?JSON.parse(bytes.toString()):null;
  return {status:response.status,headers:response.headers,bytes,value};
 }
 const anonymous=await call('none','orders');assert.equal(anonymous.status,401);
 for(const key of ['agent','other','manager','assigned']){const user=fixture.users[key],login=await call(key,'auth/login','POST',{username:user.username,password:fixture.password});assert.equal(login.status,200,JSON.stringify(login.value));const cookie=login.headers.get('set-cookie');assert.ok(cookie?.startsWith('mobiup_session='));cookies.set(key,cookie.split(';')[0]);assert.equal(login.value.user.id,user.id);}
 checks.push({case:'real-http-login-cookie-and-anonymous-denial',passed:true});
 const clients=await call('agent','clients');assert.equal(clients.status,200);assert.ok(clients.value.clients.some(c=>c.id===fixture.customers[0].id));assert.ok(!clients.value.clients.some(c=>c.id===fixture.customers[2].id));
 const catalog=await call('agent','catalog');assert.equal(catalog.status,200);assert.ok(catalog.value.products.some(p=>p.id===fixture.product.id));
 const id=randomUUID(),created=await call('agent','orders','POST',{id,kind:'accessories'});assert.equal(created.status,201,JSON.stringify(created.value));
 const retry=await call('agent','orders','POST',{id,kind:'accessories'});assert.equal(retry.status,200);assert.equal(retry.value.order.revision,1);
 const deniedRead=await call('other','orders/'+id);assert.equal(deniedRead.status,404);
 const draft={revision:1,items:[{id:fixture.product.id,quantity:2}],notes:'Synthetic HTTP order'};
 const saved=await call('agent','orders/'+id,'PUT',draft);assert.equal(saved.status,200,JSON.stringify(saved.value));assert.equal(saved.value.order.revision,2);
 const stale=await call('agent','orders/'+id,'PUT',draft);assert.equal(stale.status,409);
 checks.push({case:'http-draft-idempotence-revision-cas-and-cross-agent-denial',passed:true});
 const list=await call('agent','orders?page=1&limit=1');assert.equal(list.status,200,JSON.stringify(list.value));assert.ok(list.value.orders.some(order=>order.id===id));
 const final=await call('agent','orders/'+id+'/finalize','POST',{revision:2});assert.equal(final.status,200,JSON.stringify(final.value));assert.equal(final.value.order.status,'finalized');
 const again=await call('agent','orders/'+id+'/finalize','POST',{revision:2});assert.equal(again.status,200,JSON.stringify(again.value));assert.equal(again.value.order.revision,final.value.order.revision);
 const excel=await call('agent','orders/'+id+'/excel');assert.equal(excel.status,200);assert.ok(excel.bytes.length>100);assert.equal(excel.bytes.subarray(0,2).toString(),'PK');
 const order=(await owner.query('SELECT * FROM application.orders WHERE id=$1',[id])).rows[0];assert.equal(order.status,'finalized');
 const payload=JSON.parse(order.payload);assert.ok(typeof payload.exportKey==='string');
 const operation=payload.exportKey.match(new RegExp('^exports/'+id+'/([a-f0-9-]{36})\\.xlsx$'));assert.ok(operation);
 const path=resolve(exportRoot,'operations',operation[1],'object.xlsx');assert.ok(path.startsWith(resolve(exportRoot)+'/'));
 const object=await readFile(path),stage=JSON.parse(await readFile(resolve(exportRoot,'operations',operation[1],'stage-intent.json'),'utf8'));
 assert.equal(stage.objectSha256,sha(object));assert.equal(stage.objectBytes,object.length);
 assert.equal(sha(core.repairOrderExport(object,core.orderFromRow(order))),sha(excel.bytes));
 const eml=await call('agent','orders/'+id+'/eml');assert.equal(eml.status,200);assert.ok(eml.bytes.includes(Buffer.from('Content-Type:')));
 checks.push({case:'http-finalize-durable-export-byte-hash-and-idempotence',passed:true,exportSha256:sha(excel.bytes),exportBytes:excel.bytes.length});
 const managerClients=await call('assigned','clients?warehouseId='+encodeURIComponent(fixture.users.agent.warehouseId));assert.equal(managerClients.status,200);
 const customer=managerClients.value.clients.find(c=>c.id===fixture.customers[0].id);assert.ok(customer&&typeof customer.version==='string');
 const edit={...customer,name:'Core edited customer',route:customer.route??'',agentId:fixture.users.agent.id,version:customer.version};
 const edited=await call('assigned','admin/clients/'+customer.id,'PUT',edit);assert.equal(edited.status,200,JSON.stringify(edited.value));
 const staleCustomer=await call('assigned','admin/clients/'+customer.id,'PUT',edit);assert.equal(staleCustomer.status,409);
 const forbidden=await call('assigned','admin/clients/'+fixture.customers[2].id,'PUT',{...edit,id:fixture.customers[2].id});assert.ok([403,404].includes(forbidden.status));
 checks.push({case:'http-customer-write-version-and-assigned-scope',passed:true});
 const approvals=await call('manager','order-limit-approvals?limit=2');assert.equal(approvals.status,200,JSON.stringify(approvals.value));assert.ok(Array.isArray(approvals.value.items));
 const status=await call('manager','admin/status');assert.equal(status.status,200,JSON.stringify(status.value));
 checks.push({case:'http-approval-list-and-pg-operational-status',passed:true});
 const logout=await call('agent','auth/logout','POST',{});assert.equal(logout.status,200);assert.equal((await call('agent','orders')).status,401);
 checks.push({case:'http-logout-revokes-actual-session',passed:true});
 return {passed:true,checks};
}
