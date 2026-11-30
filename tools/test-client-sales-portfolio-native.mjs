// Synthetic caller/SQLite differential checks. No production connection or rows.
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const root=mkdtempSync(join(tmpdir(),'native-sales-portfolio-')),path=join(root,'fixture.sqlite');
const sql=new DatabaseSync(path);sql.exec('PRAGMA journal_mode=WAL');const writer=new DatabaseSync(path);
const queries=[];
let checks=0,inside=false,snapshots=0,rawPages=0,summaryPages=0,excludedReads=0,afterSession,afterCustomers,afterExcluded;
const equal=(a,b,why)=>{assert.deepEqual(a,b,why);checks++;};
const stubs={
 'business-runtime-node':`export const postgresBusinessEnabled=()=>true;export const getBusinessRuntime=()=>globalThis.__portfolioRuntime;`,
 'business-application':`export const businessIdentity=()=>globalThis.__portfolioIdentity;`,
 'business-projection-node':`export const businessReportingVersion=async()=>'synthetic-generation';`,
 'portfolio-read-model':`export const portfolioVersion=async()=>'synthetic-version';export const maintainReadModelBatch=async()=>true;export const selectedSql=()=>{throw new Error('Native caller used correlated membership SQL');};`,
 server:`export const db=()=>({portfolioReadVersion:async()=>'synthetic-version'});export const isGlobalManager=u=>u.role==='manager'&&u.managerScope==='global';export const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};export const sha256=x=>x;export const textField=x=>typeof x==='string'?x:'';`
};
const plugin={name:'native-portfolio-fixture',setup(b){
 b.onResolve({filter:/^\.\/(business-runtime-node|business-application|business-projection-node|portfolio-read-model|server)$/},args=>({path:args.path.slice(2),namespace:'fixture'}));
 b.onLoad({filter:/.*/,namespace:'fixture'},args=>({loader:'js',contents:stubs[args.path]}));
}};
const modulePath=join(root,'entry.mjs');
try{
 await build({stdin:{contents:"export {clientSalesPortfolio} from './lib/client-sales-portfolio';export {partnerScope,partnerScopeForWarehouses} from './lib/partner-portfolio';export {isConsumerAccountCode} from './lib/partner-company-identity';",resolveDir:process.cwd(),loader:'ts'},outfile:modulePath,bundle:true,platform:'node',format:'esm',plugins:[plugin],logLevel:'silent',banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}});
 const {clientSalesPortfolio,partnerScope,partnerScopeForWarehouses,isConsumerAccountCode}=await import(pathToFileURL(modulePath));
 sql.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT,name TEXT,role TEXT,manager_scope TEXT,warehouse_id TEXT,warehouse_name TEXT,site_code TEXT,active INTEGER,must_change_password INTEGER,profile_revision INTEGER);
 CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,expires_at INTEGER);
 CREATE TABLE manager_agents(manager_id TEXT,agent_id TEXT);
 CREATE TABLE customers(id TEXT PRIMARY KEY,warehouse_id TEXT NOT NULL,data TEXT,active INTEGER);
 CREATE TABLE portfolio_read_rows(id TEXT PRIMARY KEY,summary TEXT);`);
 const account=(id,role,scope,warehouse,active=1)=>{
  sql.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,id,'Synthetic '+id,role,scope,warehouse,warehouse,'synthetic',active,0,1);
  sql.prepare('INSERT INTO sessions VALUES(?,?,?)').run(id+'-session',id,Date.now()+600_000);
  return {id,username:id,name:'Synthetic '+id,role,managerScope:scope,warehouseId:warehouse,profileVersion:'1',active:1};
 };
 const manager=account('manager','manager','global',null),regional=account('regional','manager','assigned',null),agent=account('agent','agent','assigned','a'),foreign=account('foreign','agent','assigned','b');
 const numeric=account('numeric','agent','assigned','1'),empty=account('empty','agent','assigned',''),nullAgent=account('null-agent','agent','assigned',null),nested=account('nested','agent','assigned','{"x":1}');
 account('inactive-agent','agent','assigned','foreign',0);
 sql.prepare('INSERT INTO manager_agents VALUES(?,?)').run('regional','agent');
 sql.prepare('INSERT INTO manager_agents VALUES(?,?)').run('regional','numeric');
 sql.prepare('INSERT INTO manager_agents VALUES(?,?)').run('regional','null-agent');
 sql.prepare('INSERT INTO manager_agents VALUES(?,?)').run('regional','inactive-agent');
 const add=(id,warehouse,data,active=1)=>{
  const raw=typeof data==='string'?data:JSON.stringify({name:'Synthetic '+id,cui:'RO123',...data});
  sql.prepare('INSERT INTO customers VALUES(?,?,?,?)').run(id,warehouse,raw,active);
  const parsed=JSON.parse(raw);sql.prepare('INSERT INTO portfolio_read_rows VALUES(?,?)').run(id,JSON.stringify({id,name:parsed.name||'Synthetic '+id,cui:parsed.cui??'',city:'Synthetic',county:'Synthetic',address:'Synthetic'}));
 };
 add('legacy','a',{});add('shared','ignored',{warehouseIds:['a','b','a']});add('inactive','a',{warehouseIds:['a']},0);
 add('empty-array','a',{warehouseIds:[]});add('fallback-null','a',{warehouseIds:null});add('foreign-only','b',{warehouseIds:['b']});
 add('empty-string','ignored',{warehouseIds:['','']});add('numeric-only','ignored',{warehouseIds:[1,true]});add('numeric-text','ignored',{warehouseIds:['1',1]});
 add('object-values','ignored',{warehouseIds:{one:'a',two:'b'}});add('embedded','ignored',{warehouseIds:'["a","b"]'});
 add('nested-json','ignored','{"cui":"RO123","warehouseIds":[{"x":1},[1,2]],"name":"Synthetic nested"}');
 add('duplicate-property','ignored','{"cui":"RO123","warehouseIds":["a"],"warehouseIds":["b"],"name":"Synthetic duplicate"}');
 add('json-scalar','ignored',{warehouseIds:'"a"'});add('null-text','ignored',{warehouseIds:['null']});
 assert.throws(()=>add('invalid-null-fallback',null,{warehouseIds:['a']}),/NOT NULL/);checks++;
 add('consumer','a',{cui:'Ro Client-Gen',warehouseIds:['a']});add('commercial-g','a',{cui:'RO G-123',warehouseIds:['a']});
 // Raw fiscal identity and the independently maintained card both retain their
 // existing exclusions, including when one side contains older data.
 sql.prepare("UPDATE portfolio_read_rows SET summary=json_set(summary,'$.cui','RO123') WHERE id='consumer'").run();
 add('summary-consumer','a',{cui:'RO123',warehouseIds:['a']});
 sql.prepare("UPDATE portfolio_read_rows SET summary=json_set(summary,'$.cui','CLIENTGEN') WHERE id='summary-consumer'").run();
 add('inactive-warehouse','ignored',{warehouseIds:['foreign']});
 for(let i=0;i<1030;i++)add('scale-'+String(i).padStart(4,'0'),'ignored',{warehouseIds:[i%2?'a':'b']});
 const commercial=partnerScope(manager);
 const expected=(user,warehouses)=>{
  const scope=partnerScopeForWarehouses(user,warehouses);
  // Native business_customer_members exposes value as TEXT. The assigned-user
  // join therefore uses the qualified CountKeys contract, while direct agent
  // and explicit warehouse filters keep SQLite's no-affinity comparison.
  const where=scope.sql.replace('a.warehouse_id=w.value','a.warehouse_id=CAST(w.value AS TEXT)');
  return sql.prepare(`SELECT m.id,m.summary FROM portfolio_read_rows m JOIN customers c ON c.id=m.id WHERE c.active=1 AND ${where} AND m.id>'' ORDER BY m.id`).all(...scope.args).filter(r=>!isConsumerAccountCode(JSON.parse(r.summary).cui)).map(r=>r.id);
 };
 const reader={dialect:'postgresql',async query(query,values=[]){
  assert(inside,'SQL escaped its snapshot');assert.equal(query.kind,'read');
  assert(!query.postgresql.includes('business_customer_members'),'native caller must not invoke correlated membership parser');
  queries.push(query.postgresql);
  if(query.postgresql.includes('.sessions s JOIN')){
   const rows=sql.prepare(query.sqlite.replaceAll('"application".','')).all(...values);
   const callback=afterSession;afterSession=undefined;callback?.();return {rows,changes:0};
  }
  if(query.postgresql.startsWith('SELECT a.warehouse_id'))return {rows:sql.prepare('SELECT a.warehouse_id FROM users a JOIN manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=? AND a.active=1').all(...values),changes:0};
  if(query.postgresql.startsWith('SELECT reserved.id')){
   assert(query.postgresql.includes('_customer_consumer_key(reserved.data)'));excludedReads++;
   const rows=sql.prepare(`SELECT c.id FROM customers c WHERE NOT (${commercial.sql})`).all();
   const callback=afterExcluded;afterExcluded=undefined;callback?.();return {rows,changes:0};
  }
  if(query.postgresql.startsWith('SELECT m.id,c.data,c.warehouse_id')){
   assert(query.postgresql.includes('LIMIT 512'));assert(query.postgresql.includes('m.id>$1'));assert(!query.postgresql.includes('_customer_consumer_key'));
   rawPages++;const rows=sql.prepare('SELECT m.id,c.data,c.warehouse_id FROM portfolio_read_rows m JOIN customers c ON c.id=m.id WHERE c.active=1 AND m.id>? ORDER BY m.id LIMIT 512').all(...values);
   const callback=afterCustomers;afterCustomers=undefined;callback?.();return {rows,changes:0};
  }
  if(query.postgresql.startsWith('SELECT id,summary')){summaryPages++;const ids=JSON.parse(values[0]);assert(ids.length<=512);return {rows:sql.prepare('SELECT id,summary FROM portfolio_read_rows WHERE id IN (SELECT value FROM json_each(?))').all(values[0]),changes:0};}
  throw new Error('Unexpected native query');
 }};
 globalThis.__portfolioRuntime={schemas:{application:'application'},database:{async read(action){
  assert.equal(inside,false,'nested read acquired another snapshot');inside=true;snapshots++;sql.exec('BEGIN');
  try{return await action(reader);}finally{sql.exec('ROLLBACK');inside=false;}
 }}};
 async function read(user,warehouses){globalThis.__portfolioIdentity={userId:user.id,tokenHash:user.id+'-session'};return (await clientSalesPortfolio(user,warehouses)).map(r=>r.id);}
 for(const [user,warehouses,label] of [[manager,undefined,'global'],[manager,['a'],'global selected'],[manager,[],'empty selection'],[regional,undefined,'assigned TEXT affinity'],[regional,['1'],'assigned intersect strict strings'],[agent,undefined,'agent strict values'],[foreign,['a'],'foreign filter intersection'],[numeric,undefined,'agent numeric aliases excluded'],[empty,undefined,'empty warehouse'],[nullAgent,undefined,'null agent falls back to empty string'],[nested,undefined,'compact nested JSON'],[{...regional,managerScope:'global'},['b'],'national manager view']]){
  if(typeof label!=='string')throw new Error('Invalid synthetic case label');
  const before=snapshots,beforeExcluded=excludedReads;equal(await read(user,warehouses),expected(user,warehouses),label);equal(snapshots,before+1,'one coherent snapshot: '+label);
  equal(excludedReads-beforeExcluded,warehouses?.length===0?0:1,'reserved account IDs read once per nonempty request: '+label);
 }
 equal(queries[0].includes('.sessions s JOIN'),true,'authenticate before portfolio data');equal(rawPages>12,true,'bounded keysets cross multiple pages');equal(summaryPages>12,true,'summary batches remain bounded');
 const consumerBefore=expected(manager,['a']);afterExcluded=()=>writer.prepare("UPDATE customers SET data=json_set(data,'$.cui','RO123') WHERE id='consumer'").run();
 equal(await read(manager,['a']),consumerBefore,'consumer identity change after reserved-ID read cannot mix snapshots');
 equal(await read(manager,['a']),expected(manager,['a']),'next request recomputes reserved IDs without a cached exclusion');
 const assignedBefore=expected(regional,undefined);afterSession=()=>writer.prepare("UPDATE manager_agents SET agent_id='foreign' WHERE manager_id='regional' AND agent_id='agent'").run();
 equal(await read(regional),assignedBefore,'assignment change after session read cannot mix snapshots');equal(await read(regional),expected(regional,undefined),'next request sees reassignment, never cached membership');
 const selectedBefore=expected(manager,['a']);afterCustomers=()=>writer.prepare("UPDATE customers SET data=json_set(data,'$.warehouseIds',json('[\"b\"]')) WHERE id='legacy'").run();
 equal(await read(manager,['a']),selectedBefore,'membership change between raw and summary reads retains one snapshot');equal(await read(manager,['a']),expected(manager,['a']),'next request sees changed customer membership');
 const first=await clientSalesPortfolio(manager,['a']);first[0].name='Caller-local mutation';const second=await clientSalesPortfolio(manager,['a']);equal(second[0].name==='Caller-local mutation',false,'requests receive independent decoded summaries');
 writer.prepare("UPDATE users SET warehouse_id='b' WHERE id='agent'").run();equal(await read(agent),expected({...agent,warehouseId:'b'},undefined),'live agent warehouse wins over stale caller metadata');
 const refused=async(action,status,label)=>{const before=rawPages;await assert.rejects(action,e=>e.status===status,label);checks++;equal(rawPages,before,'refusal precedes customer scan');};
 globalThis.__portfolioIdentity={userId:'foreign',tokenHash:'foreign-session'};await refused(()=>clientSalesPortfolio(manager),401,'mismatched request identity');
 globalThis.__portfolioIdentity={userId:'manager',tokenHash:'revoked'};await refused(()=>clientSalesPortfolio(manager),401,'revoked session');
 globalThis.__portfolioIdentity={userId:'manager',tokenHash:'manager-session'};
 writer.prepare("UPDATE users SET role='agent' WHERE id='manager'").run();await refused(()=>clientSalesPortfolio(manager),403,'changed role');
 writer.prepare("UPDATE users SET role='manager',must_change_password=1 WHERE id='manager'").run();await refused(()=>clientSalesPortfolio(manager),428,'password change required');
 writer.prepare("UPDATE users SET must_change_password=0,active=0 WHERE id='manager'").run();await refused(()=>clientSalesPortfolio(manager),401,'inactive account');
 writer.prepare("UPDATE users SET active=1,manager_scope='assigned',profile_revision=2 WHERE id='manager'").run();
 await refused(()=>clientSalesPortfolio(manager),401,'stale global caller after profile downgrade');
 equal(await read({...manager,profileVersion:'2'}),expected(manager,undefined),'current regional profile retains an explicit national read view');
 writer.prepare("UPDATE users SET manager_scope='global',profile_revision=2 WHERE id='regional'").run();
 globalThis.__portfolioIdentity={userId:'regional',tokenHash:'regional-session'};
 await refused(()=>clientSalesPortfolio(regional),401,'stale assigned caller after profile upgrade');
 console.log(`PASS: ${checks} native portfolio caller, SQLite membership parity, bounded pages and concurrent-snapshot checks.`);
}finally{writer.close();sql.close();rmSync(root,{recursive:true,force:true});delete globalThis.__portfolioRuntime;delete globalThis.__portfolioIdentity;}
