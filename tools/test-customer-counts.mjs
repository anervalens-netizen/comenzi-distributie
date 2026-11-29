// Synthetic, isolated membership parity and manager activity regression checks.
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'customer-counts-')),sqlite=new DatabaseSync(':memory:');
let customerReads=0,checks=0;
const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
const adapter={prepare(query){const sql=typeof query==='string'?query:query.sqlite;return {args:[],bind(...args){this.args=args;return this;},async all(){if(sql==='SELECT id,warehouse_id,data FROM customers WHERE active=1')customerReads++;return {results:sqlite.prepare(sql).all(...this.args)};},async first(){return sqlite.prepare(sql).get(...this.args)||null;}};}};
globalThis.__customerCountDb=adapter;
const stubs={'business-runtime-node':`export const postgresBusinessEnabled=()=>globalThis.__nativeCounts===true;export const getBusinessRuntime=()=>globalThis.__nativeCountRuntime;`,'business-application':`export const businessIdentity=()=>globalThis.__nativeCountIdentity;`,server:`export const db=()=>globalThis.__customerCountDb;export const isGlobalManager=u=>u.role==='manager'&&u.managerScope==='global';export const requireManager=u=>{if(u.role!=='manager')throw new Error('Forbidden');};export const fail=(status,message)=>{throw new Error(message);};export const textField=x=>typeof x==='string'?x:'';export const requireAgentAccess=async()=>{};`,'push-notifications':`export const sendPartnerRequestPush=()=>{throw new Error('Unexpected push');};`};
const plugin={name:'isolated-activity',setup(b){b.onResolve({filter:/^\.\/(server|push-notifications|business-runtime-node|business-application)$/},args=>({path:args.path.slice(2),namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},args=>({loader:'js',contents:stubs[args.path]}));}};
async function load(entry,plugins=[]){const outfile=join(dir,entry.replace(/\W/g,'_')+'.mjs');await build({entryPoints:[entry],outfile,bundle:true,platform:'node',format:'esm',plugins,logLevel:'silent'});return import(pathToFileURL(outfile));}
try{
 sqlite.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT,warehouse_id TEXT,warehouse_name TEXT,active INTEGER,site_code TEXT,manager_scope TEXT);
 CREATE TABLE customers(id TEXT PRIMARY KEY,warehouse_id TEXT,data TEXT,active INTEGER);
 CREATE TABLE manager_agents(manager_id TEXT,agent_id TEXT);
 CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
 CREATE TABLE orders(id TEXT,user_id TEXT,kind TEXT,status TEXT,finalized_at TEXT);
 CREATE TABLE partner_requests(id TEXT,agent_id TEXT,warehouse_id TEXT,cui_key TEXT,status TEXT,payload TEXT,created_at TEXT,updated_at TEXT,confirmed_at TEXT,confirmed_by TEXT,customer_id TEXT,revision INTEGER);`);
 const accounts=[['manager','manager',null,1,'global'],['regional','manager',null,1,'assigned'],['a','agent','w-a',1,'assigned'],['shared-agent','agent','w-a',1,'assigned'],['inactive-agent','agent','w-a',0,'assigned'],['b','agent','w-b',1,'assigned'],['empty-agent','agent','',1,'assigned'],['numeric-agent','agent','1',1,'assigned'],['null-agent','agent',null,1,'assigned']];
 for(const [id,role,w,active,scope] of accounts)sqlite.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?)').run(id,id,role,w,w,active,id,scope);
 sqlite.prepare('INSERT INTO manager_agents VALUES(?,?)').run('regional','a');
 const add=(id,w,data,active=1)=>sqlite.prepare('INSERT INTO customers VALUES(?,?,?,?)').run(id,w,JSON.stringify({id,name:'Synthetic '+id,cui:'RO123',city:'Synthetic city',county:'Synthetic county',address:'Synthetic address',...data}),active);
 add('legacy','w-a',{});add('shared','w-a',{warehouseIds:['w-a','w-b','w-a']});add('inactive','w-a',{warehouseIds:['w-a','w-b']},0);add('explicit-empty','w-a',{warehouseIds:[]});add('json-null','w-a',{warehouseIds:null});add('b-only','w-b',{warehouseIds:['w-b']});add('empty-membership','ignored',{warehouseIds:['','']});add('numeric-membership','ignored',{warehouseIds:[1,'1',1]});add('unassigned',null,{});
 const {selectUsersWithClientCounts}=await load('lib/customer-counts.ts');
 const baseline="SELECT u.id,(SELECT COUNT(*) FROM customers c WHERE c.active=1 AND EXISTS(SELECT 1 FROM json_each(COALESCE(json_extract(c.data,'$.warehouseIds'),json_array(c.warehouse_id))) WHERE value=u.warehouse_id)) client_count FROM users u";
 const expected=sqlite.prepare(baseline+' ORDER BY u.id').all();
 equal(sqlite.prepare(selectUsersWithClientCounts('u.id')+' ORDER BY u.id').all(),expected,'all users: shared/duplicate/inactive/missing/null/empty/numeric membership parity');
 const counts=Object.fromEntries(expected.map(r=>[r.id,r.client_count]));
 equal(counts.a,3,'legacy plus shared once plus null fallback');equal(counts.b,2,'shared and own customer');equal(counts['empty-agent'],1,'explicit empty string membership counts once');equal(counts['numeric-agent'],1,'SQLite TEXT warehouse equality also deduplicates numeric/text JSON aliases');equal(counts['null-agent'],0,'SQL null warehouse matches nothing');equal(counts['inactive-agent'],3,'inactive users keep counts; inactive customers do not');
 for(const filter of [" WHERE u.role='agent'"," WHERE u.id='manager' OR EXISTS(SELECT 1 FROM manager_agents ma WHERE ma.manager_id='regional' AND ma.agent_id=u.id)"]){equal(sqlite.prepare(selectUsersWithClientCounts('u.id')+filter+' ORDER BY u.id').all(),sqlite.prepare(baseline+filter+' ORDER BY u.id').all(),'filtered users preserve visibility and count parity');}
 const activity=await load('lib/partner-requests.ts',[plugin]);
 const user=(id,scope='global')=>({id,role:'manager',managerScope:scope});
 const request=(id,agent,status,created,confirmed,customer)=>sqlite.prepare('INSERT INTO partner_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,agent,agent==='b'?'w-b':'w-a','123',status,JSON.stringify({company:'Synthetic company',cui:'RO123',location:'Synthetic city'}),created,created,confirmed,'manager',customer,1);
 request('old-pending','a','requested','2026-08-05T10:00:00Z',null,null);
 request('a-confirmed','a','confirmed','2026-08-05T10:00:00Z','2026-09-05T10:00:00Z','shared');
 request('a-confirmed-duplicate','a','confirmed','2026-09-05T10:00:00Z','2026-09-06T10:00:00Z','shared');
 request('b-current-pending','b','requested','2026-09-05T10:00:00Z',null,null);
 request('b-later-confirmation','b','confirmed','2026-09-05T10:00:00Z','2026-10-05T10:00:00Z','b-only');
 const inventory={id:'synthetic-inventory',warehouseId:'w-a',createdBy:'a',createdByName:'Synthetic author',scopeLabel:'All',status:'finalized',createdAt:'2026-08-05T10:00:00Z',finalizedAt:'2026-09-10T10:00:00Z',lines:[{expected:5,counted:3}]};
 sqlite.prepare('INSERT INTO settings VALUES(?,?)').run('inventory-v1:'+inventory.id,JSON.stringify(inventory));
 sqlite.prepare('INSERT INTO orders VALUES(?,?,?,?,?)').run('order','a','combined','finalized','2026-09-10T10:00:00Z');
 sqlite.prepare('INSERT INTO orders VALUES(?,?,?,?,?)').run('notice','a','sim','finalized','2026-09-10T10:00:00Z');
 customerReads=0;const team=await activity.teamActivity(user('manager'),'2026-09');
 equal(team.partnerRequests.map(r=>r.id),['a-confirmed-duplicate','b-later-confirmation'],'team remains creation-month scoped for completed registrations');equal(customerReads,1,'team decorates nonempty list once');equal(team.agents.find(r=>r.agentId==='a').clientCount,3,'team shared membership count');equal(team.totals.finalizedInventories,1,'team inventory event date intact');
 customerReads=0;const manager=await activity.managerActivity(user('manager'),new URLSearchParams('month=2026-09&agentId=a'));
 equal(customerReads,1,'manager decorates requests once instead of creation-month then event-month');equal(manager.activity.agents.map(a=>a.agentId),['a'],'manager agent filter intact');equal(manager.activity.partnerRequests.map(r=>r.id),['a-confirmed-duplicate','a-confirmed'],'manager includes added clients by event month without incomplete legacy records');equal(manager.pending,0,'legacy total is inert');equal(manager.pendingByAgent.a,0,'already-open PWA agent counters stay safe');equal(manager.activity.agents.map(agent=>manager.pendingByAgent[agent.agentId]||0),[0],'old PWA consumer cannot crash or show an approval backlog');equal(manager.confirmed,1,'confirmed locations deduplicated');equal(manager.confirmedByAgent.a,1,'agent confirmation KPI deduplicated');equal(manager.activity.totals.finalizedInventories,1,'inventory KPI unchanged');equal(manager.activity.totals.inventoryShortage,2,'inventory differences preserved');equal(manager.finalizedOrders,1,'combined order counts once');equal(manager.finalizedNotices,1,'notices count preserved');equal(manager.activity.partnerRequests[0].existingLocations.length,8,'all active same-CUI points retained, including outside selected warehouse');
 customerReads=0;const empty=await activity.listPartnerRequests(user('manager'),'2026-07');equal(empty.requests,[],'empty list contract');equal(customerReads,0,'empty requests do not read all customers');
 customerReads=0;const emptyManager=await activity.managerActivity(user('manager'),new URLSearchParams('month=2026-07&agentId=empty-agent'));equal(emptyManager.activity.partnerRequests,[],'empty selected manager workspace');equal(customerReads,0,'empty manager scope does not decorate customers');
 const regional=await activity.teamActivity(user('regional','assigned'),'2026-09');equal(regional.agents.map(r=>r.agentId),['a'],'internal regional team ownership unaffected');

 // Execute the real native caller and existing raw-text membership helper over
 // the same synthetic records. Only runtime acquisition is replaced; every
 // session/scope/count statement must stay inside one read callback.
 sqlite.exec("ALTER TABLE users ADD COLUMN username TEXT NOT NULL DEFAULT 'synthetic';ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;ALTER TABLE users ADD COLUMN profile_revision INTEGER NOT NULL DEFAULT 1;CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,expires_at INTEGER);");
 sqlite.prepare('INSERT INTO sessions VALUES(?,?,?)').run('manager-session','manager',Date.now()+60_000);
 sqlite.prepare('INSERT INTO sessions VALUES(?,?,?)').run('regional-session','regional',Date.now()+60_000);
 let snapshots=0,inside=false,nativeQueries=[];
 const nativeReader={dialect:'postgresql',async query(query,values=[]){
   assert(inside,'native SQL escaped its read snapshot');assert.equal(query.kind,'read');
   assert(!query.postgresql.includes('business_customer_members'),'native activity must reuse the raw-text count helper');
   nativeQueries.push(query.postgresql);
   return {rows:sqlite.prepare(query.sqlite.replaceAll('"application".','')).all(...values),changes:0};
 }};
 globalThis.__nativeCountRuntime={schemas:{application:'application'},database:{async read(action){
   assert.equal(inside,false,'nested native read');snapshots++;inside=true;sqlite.exec('BEGIN');
   try{return await action(nativeReader);}finally{sqlite.exec('ROLLBACK');inside=false;}
 }}};
 globalThis.__nativeCounts=true;globalThis.__nativeCountIdentity={userId:'manager',tokenHash:'manager-session'};
 const nativeTeam=await activity.teamActivity(user('manager'),'2026-09');
 equal(nativeTeam,team,'native caller preserves all global activity fields, ordering, null/empty/numeric aliases, inactive and shared users');
 equal(snapshots,1,'agent visibility, live session and membership counts share one native snapshot');
 equal(nativeQueries.filter(q=>q.includes('.customers WHERE active=1')).length,1,'native activity reads the active customer set once');
 equal(nativeQueries.filter(q=>q.includes('.manager_agents ORDER BY')).length,1,'existing helper assignment semantics retained');
 equal(nativeQueries[0].includes('.sessions s JOIN'),true,'live authorization precedes data reads');
 nativeQueries=[];globalThis.__nativeCountIdentity={userId:'regional',tokenHash:'regional-session'};
 const nativeRegional=await activity.teamActivity(user('regional','assigned'),'2026-09');
 equal(nativeRegional,regional,'native assigned manager retains exact scope and metadata');
 equal(snapshots,2,'assigned manager also uses one snapshot');
 globalThis.__nativeCountIdentity={userId:'manager',tokenHash:'manager-session'};
 const nativeManager=await activity.managerActivity(user('manager'),new URLSearchParams('month=2026-09&agentId=a'));
 equal(nativeManager,manager,'selected manager activity keeps counts and inventory/request/order semantics');
 globalThis.__nativeCountIdentity={userId:'regional',tokenHash:'regional-session'};
 await assert.rejects(activity.teamActivity(user('manager'),'2026-09'),e=>e.status===401);checks++;
 globalThis.__nativeCountIdentity={userId:'manager',tokenHash:'revoked'};
 await assert.rejects(activity.teamActivity(user('manager'),'2026-09'),e=>e.status===401);checks++;
 globalThis.__nativeCountIdentity={userId:'manager',tokenHash:'manager-session'};
 sqlite.prepare("UPDATE users SET role='agent' WHERE id='manager'").run();
 await assert.rejects(activity.teamActivity(user('manager'),'2026-09'),e=>e.status===403);checks++;
 sqlite.prepare("UPDATE users SET role='manager',must_change_password=1 WHERE id='manager'").run();
 await assert.rejects(activity.teamActivity(user('manager'),'2026-09'),e=>e.status===428);checks++;

 sqlite.prepare("UPDATE users SET must_change_password=0 WHERE id='manager'").run();
 globalThis.__nativeCountIdentity={userId:'regional',tokenHash:'regional-session'};
 const nationalReadTeam=await activity.teamActivity(user('regional','global'),'2026-09');
 equal(nationalReadTeam,team,'the route intentionally gives every manager a national read view without changing the live account scope');
 console.log(`PASS: ${checks} customer count parity and activity contract checks (isolated synthetic SQLite/native caller).`);

}finally{sqlite.close();rmSync(dir,{recursive:true,force:true});delete globalThis.__customerCountDb;delete globalThis.__nativeCounts;delete globalThis.__nativeCountRuntime;delete globalThis.__nativeCountIdentity;}
