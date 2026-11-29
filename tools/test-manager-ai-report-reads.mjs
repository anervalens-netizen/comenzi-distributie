import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const sha256=value=>createHash('sha256').update(value).digest('hex');
const rules={version:1,revision:'synthetic',history:'all',products:{'SIM-A':'vodafone_0'},assignments:[]};
const stubs={
  './server':`export const db=()=>globalThis.reportReadFixture.database;export const fail=(...args)=>globalThis.reportReadFixture.fail(...args);
    export class AppError extends Error{constructor(status,message){super(message);this.status=status;}}
    export const isGlobalManager=u=>u.role==='manager'&&u.managerScope==='global';
    export const sha256=v=>globalThis.reportReadFixture.sha256(v);export const textField=()=>{throw Error('Unexpected write');};`,
  './stock-server':`export async function stockForWarehouses(ids){return new Map(ids.map(id=>[id,{importedAt:'2026-08-12T00:00:00Z',rows:[{code:'SIM-A',name:'Synthetic stock',quantity:3}]}]));}`,
  './distribution-config':`export async function readDistributionRules(){return globalThis.reportReadFixture.rules;}`,
  './manager-scope':`export async function managerFilter(user,params){return user.managerScope==='global'&&!params.has('agentId')?null:{agentIds:['a'],warehouseIds:['wa']};}`,
  './vodafone-top-locations':`export async function readVodafoneTopLocations(){return ['p-a','p-b','p-c'].map(id=>({pointCode:'F-'+id.toUpperCase(),month:'2026-08',target:10}));}`,
};
const unused={
  './activation-api':['activationReport'], './manager-ai-import-journal':['digiImportReport','fetchDigiImportJournal'],
  './commercial-focus-api':['commercialFocus'], './manager-ai-sim0':['readManagerAiSim0'],
  './manager-ai-sales':['managerAiSales','managerAiSalesSiteMode'], './client-sales-portfolio':['clientSalesPortfolio','clientPortfolioVersion'],
  './manager-ai-billing':['managerAiBillingPoints','readManagerAiBilling'], './sales-server':['salesView'],
  './vodafone-bonus-api':['readVodafoneBonusForManager'],
};
for(const [path,names] of Object.entries(unused))stubs[path]=names.map(name=>`export function ${name}(){throw Error('Unrequested report dependency');}`).join('\n');
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`
  export {managerAiOperations} from './lib/manager-ai-operations';
  export {managerAiReader} from './lib/manager-ai-data';
  export {vodafoneFocusQuery} from './lib/vodafone-focus-api';
  export {applyVodafoneActivationTargets} from './lib/vodafone-activation-targets';
  export {postgresApplicationDatabase} from './lib/application-database-node';
  export {customerJsonStatements} from './lib/postgres-customer-json';
  export {applicationJsonStatements} from './lib/postgres-application-json';
  export {postgresReportingSchema,reportingDomains} from './lib/postgres-reporting-schema';
  export {partnerScope} from './lib/partner-portfolio';
  export {consumerAccountCodes} from './lib/partner-company-identity';
  export {sqlQuery} from './lib/sql-database';
`},bundle:true,platform:'node',format:'esm',write:false,plugins:[{name:'report-boundaries',setup(plugin){
  plugin.onResolve({filter:/^\.\//},args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:'fixture'}:undefined);
  plugin.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path]}));
}}]});
const api=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text+'\n//# sourceURL=report-read-fixture.mjs').toString('base64'));
const sqlite=new DatabaseSync(':memory:');
const schema=[
  'CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER,warehouse_id TEXT,warehouse_name TEXT,site_code TEXT)',
  'CREATE TABLE manager_agents(manager_id TEXT,agent_id TEXT)',
  'CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)',
  'CREATE TABLE orders(id TEXT PRIMARY KEY,number TEXT,user_id TEXT,kind TEXT,status TEXT,payload TEXT,created_at TEXT,finalized_at TEXT)',
  'CREATE TABLE customers(id TEXT PRIMARY KEY,warehouse_id TEXT,data TEXT,active INTEGER)',
  'CREATE TABLE partner_profiles(customer_id TEXT,latitude DOUBLE PRECISION,longitude DOUBLE PRECISION,position_source TEXT,position_accuracy DOUBLE PRECISION,position_provider TEXT,position_metadata TEXT,address_fingerprint TEXT,revision INTEGER,updated_at TEXT)',
  'CREATE TABLE partner_visits(customer_id TEXT,visited_at TEXT)',
];
for(const sql of schema)sqlite.exec(sql);
const inserts=[];
function insert(table,rows){for(const row of rows){sqlite.prepare(`INSERT INTO ${table} VALUES(${row.map(()=>'?').join(',')})`).run(...row);inserts.push({table,row});}}
insert('users',[['a','agent',1,'wa','Warehouse A','SITE-A'],['b','agent',1,'wb','Warehouse B','SITE-B'],['inactive','agent',0,'wc','Inactive','SITE-C']]);
insert('manager_agents',[['regional','a']]);
const at='2026-08-12T10:00:00Z';
insert('orders',[
  ['one','ORDER-A','a','accessories','finalized','{"warehouseName":"Warehouse A","items":[{"code":"SIM-A","name":"First","quantity":1,"quantity":99}],"items":[{"code":"HIDDEN","quantity":88}]}',at,at],
  ['two','ORDER-B','a','combined','draft',JSON.stringify({warehouseName:'Warehouse A',items:[{code:'SIM-A',name:'Decimal',quantity:1.25}],standItems:[{code:'SIM-A',name:'Nullable',quantity:null}],serials:['one','two']}),at,null],
  ['three','ORDER-C','b','accessories','finalized',JSON.stringify({warehouseName:'Warehouse B',items:[{code:'SIM-A',name:'Outside',quantity:200}]}),at,at],
  ['four','STAND-A','a','stand_client','finalized','{"client":{"name":"Synthetic partner"},"warehouseName":"Warehouse A","items":{"z":{"code":"SIM-A","name":"Last","quantity":2},"a":{"code":"SIM-A","name":"First","quantity":true}}}',at,at],
  ['five','STAND-B','b','stand_client','finalized',JSON.stringify({client:{name:'Outside'},items:[{code:'SIM-A',quantity:999}]}),at,at],
  ['six','STAND-C','a','stand_client','finalized',JSON.stringify({items:JSON.stringify({code:'SIM-A',name:'Embedded',quantity:3}),client:{name:'Embedded partner'}}),at,at],
  ['seven','OLD','a','accessories','finalized',JSON.stringify({items:[{code:'SIM-A',quantity:55}]}),'2026-07-01T00:00:00Z','2026-07-01T00:00:00Z'],
]);
insert('settings',[
  ['vodafone-focus-historical-sites:sud',' site-old, SITE-OLD, site-b '],
  ['transfer-v1:one',JSON.stringify({number:'TRANSFER-A',status:'finalized',finalizedAt:at,source:{agentId:'a',warehouseName:'Warehouse A'},destination:{warehouseId:'wb',warehouseName:'Outside destination'},lines:[{code:'SIM-A',name:'Transfer',quantity:2}]})],
  ['transfer-v1:two',JSON.stringify({number:'TRANSFER-B',status:'finalized',finalizedAt:at,source:{agentId:'b',warehouseName:'Warehouse B'},destination:{warehouseId:'wa',warehouseName:'Warehouse A'},lines:[{code:'SIM-A',quantity:500}]})],
  ['inventory-v1:one',JSON.stringify({status:'finalized',finalizedAt:at,warehouseId:'wa',lines:[{code:'SIM-A',name:'Inventory',expected:5,counted:null},{code:'SIM-A',name:'Difference',expected:2,counted:3}]})],
  ['inventory-v1:two',JSON.stringify({status:'finalized',finalizedAt:at,warehouseId:'wb',lines:[{code:'SIM-A',expected:90,counted:100}]})],
]);
for(const [id,warehouse,longitude] of [['p-a','wa',26],['p-b','wb',179],['p-c','wa',-179]]){
  const card={name:'Synthetic '+id,cui:'1234',warehouseIds:[warehouse],address:'Example street',city:'Example city',county:'Example county',route:'Example',contact:'PRIVATE-CONTACT',phone:'PRIVATE-PHONE',email:'PRIVATE-EMAIL',crm:{secret:'PRIVATE-CRM'},historyCatalog:{kind:'verified',franchiseCode:'F-'+id,countySource:'reference'}};
  insert('customers',[[id,warehouse,JSON.stringify(card),1]]);
  insert('partner_profiles',[[id,45,longitude,'manual',0,null,'{}',sha256(JSON.stringify([card.address,card.city,card.county])),1,at]]);
  insert('partner_visits',[[id,at]]);
}
const reservedCode=api.consumerAccountCodes[0];
const consumerRows=[
  ['consumer-exact',JSON.stringify({cui:reservedCode}),false],
  ['consumer-spaced',JSON.stringify({cui:' '+reservedCode.toLowerCase().split('').join('.')+' '}),false],
  ['consumer-prefixed',JSON.stringify({cui:'ro'+reservedCode.toLowerCase()}),false],
  ['consumer-array',JSON.stringify({cui:[reservedCode]}),false],
  ['consumer-first',`{"cui":${JSON.stringify(reservedCode)},"cui":"1234"}`,false],
  ['consumer-last',`{"cui":"1234","cui":${JSON.stringify(reservedCode)}}`,true],
  ['consumer-null',JSON.stringify({cui:null}),true],
  ['consumer-empty',JSON.stringify({cui:''}),true],
  ['consumer-number',JSON.stringify({cui:1234}),true],
  ['consumer-object',JSON.stringify({cui:{extra:reservedCode}}),true],
  ['consumer-missing','{}',true],
];
for(const [id,raw] of consumerRows)insert('customers',[[id,'wa',raw,1]]);
insert('customers',[['consumer-inactive','wa','{"cui":"1234"}',0]]);
const selected={params:new URLSearchParams(),filter:{agentIds:['a'],warehouseIds:['wa']},signature:'synthetic'};
const manager={id:'regional',role:'manager',managerScope:'assigned'};
const globalManager={id:'global',role:'manager',managerScope:'global'};
const fixture={fail,sha256,rules,database:null};globalThis.reportReadFixture=fixture;
let calls=0;
const plainRows=rows=>rows.map(row=>({...row}));
function sqliteAdapter(){return {prepare(query){const sql=typeof query==='string'?query:query.sqlite;const bound=(args=[])=>({bind:(...values)=>bound(values),
  all:async()=>({results:plainRows(sqlite.prepare(sql).all(...args))}),first:async()=>sqlite.prepare(sql).get(...args)??null});return bound();}};}
function checkedAdapter(query){return api.postgresApplicationDatabase(()=>({database:{
  read:action=>action({dialect:'postgresql',query:async(statement,values=[])=>{calls++;assert.equal(statement.kind,'read');assert(statement.postgresql);return {rows:await query(statement,values),changes:0};}}),
  write:()=>{throw Error('Read report attempted a write');},
}}));}
async function readCases(database){
  fixture.database=database;
  const results={};
  for(const kind of ['orders','stock','inventories','transfers']){
    results[kind]=await api.managerAiOperations(kind,'2026-08',selected,{allProducts:true,maxRows:30});
    results[kind+'Catalog']=await api.managerAiOperations(kind,'2026-08',selected);
  }
  results.allOrders=await api.managerAiOperations('orders','2026-08',{...selected,filter:null},{allProducts:true,maxRows:30});
  await assert.rejects(api.managerAiOperations('orders','2026-08',selected,{allProducts:true,maxRows:1}),e=>e.status===413);
  results.stands=await api.managerAiReader(new Request('http://fixture.invalid/'),selected,async()=>manager)({dataset:'stands',fromMonth:'2026-08',toMonth:'2026-08'});
  results.focus=await api.vodafoneFocusQuery(rules,'sud',new URLSearchParams(),['SITE-A'],true);
  await assert.rejects(api.vodafoneFocusQuery(rules,'sud',new URLSearchParams({focusKind:'regional'}),['SITE-A'],true),e=>e.status===403);
  const report={provider:'both',partners:{rows:['p-a','p-b','p-c'].map(id=>({kind:'point',pointCode:'F-'+id,clientCode:'1234',portfolioId:id}))}};
  results.targets=await api.applyVodafoneActivationTargets(manager,new URLSearchParams({month:'2026-08'}),report);
  results.globalTargets=await api.applyVodafoneActivationTargets(globalManager,new URLSearchParams({month:'2026-08'}),report);
  results.selectedTargets=await api.applyVodafoneActivationTargets(globalManager,new URLSearchParams({month:'2026-08',agentId:'a'}),report);
  results.siteTargets=await api.applyVodafoneActivationTargets(globalManager,new URLSearchParams({month:'2026-08',siteCode:'SITE-B'}),report);
  results.foreignTargets=await api.applyVodafoneActivationTargets(manager,new URLSearchParams({month:'2026-08',siteCode:'SITE-B'}),report);
  results.agentTargets=await api.applyVodafoneActivationTargets({id:'a',role:'agent',warehouseId:'wa'},new URLSearchParams({month:'2026-08'}),report);
  results.consumerScopes={};
  for(const [label,viewer] of [['global',globalManager],['assigned',manager],['agent',{id:'a',role:'agent',warehouseId:'wa'}]]){
    const scope=api.partnerScope(viewer);
    const rows=await database.prepare(api.sqlQuery('read',
      `SELECT c.id FROM customers c WHERE c.active=1 AND ${scope.sql} ORDER BY c.id`,
      `SELECT c.id FROM application.customers c WHERE c.active=1 AND ${scope.postgresql()} ORDER BY c.id`)).bind(...scope.args).all();
    results.consumerScopes[label]=rows.results.map(row=>row.id);
    assert.deepEqual(results.consumerScopes[label].filter(id=>id.startsWith('consumer-')),
      consumerRows.filter(([, ,visible])=>visible).map(([id])=>id).sort((a,b)=>a<b?-1:a>b?1:0));
  }
  assert.equal(results.orders.rows[0].units,1);
  assert(!results.orders.rows.some(row=>row.document==='ORDER-C'||row.document==='OLD'));
  assert.equal(results.transfers.rows[0].destination,null);
  assert.equal(results.inventories.rows[0].difference,null);
  assert.deepEqual(results.stands.rows.map(row=>row.product),['First','Last','Embedded']);
  assert.deepEqual(results.focus.historicalSites,['SITE-B','SITE-OLD']);
  const targeted=value=>value.partners.rows.filter(row=>row.vodafoneTargets).map(row=>row.portfolioId);
  assert.deepEqual(targeted(results.targets),['p-a','p-c']);
  assert.deepEqual(targeted(results.siteTargets),['p-b']);
  assert.deepEqual(targeted(results.foreignTargets),[]);
  assert(!JSON.stringify(results).includes('PRIVATE-'));
  return results;
}
let native;
try{
  const expected=await readCases(sqliteAdapter());
  const checked=checkedAdapter((query,values)=>plainRows(sqlite.prepare(query.sqlite).all(...values)));
  assert.throws(()=>checked.prepare('SELECT 1'),/explicit dialect pair/);
  assert.deepEqual(await readCases(checked),expected);
  const configPath=process.env.COMENZI_REPORT_READS_NATIVE_CONFIG;
  let nativeRelations=0;
  if(configPath){
    const config=JSON.parse(readFileSync(configPath,'utf8'));
    assert.equal(config.scope,'synthetic-report-reads-v1');assert.equal(config.database,'report_reads_fixture');
    assert(config.host.startsWith('/'));assert.equal(config.user,'report_fixture_admin');
    const {Client}=await import('pg');native=new Client(config);await native.connect();
    assert.equal((await native.query('SHOW server_version_num')).rows[0].server_version_num,'190000');
    assert.equal((await native.query("SELECT count(*)::integer AS n FROM pg_namespace WHERE nspname='application'")).rows[0].n,0);
    for(const [role,login] of [['fixture_app_owner',false],['fixture_app_reader',true],['fixture_app_writer',true],['fixture_importer',true]])await native.query(`CREATE ROLE ${role} ${login?'LOGIN':'NOLOGIN'} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await native.query('CREATE SCHEMA application');
    for(const sql of schema)await native.query(sql.replace('CREATE TABLE ','CREATE TABLE application.'));
    for(const {table,row} of inserts)await native.query(`INSERT INTO application.${table} VALUES(${row.map((_,i)=>'$'+(i+1)).join(',')})`,row);
    for(const sql of [...api.customerJsonStatements('application'),...api.applicationJsonStatements('application')])await native.query(sql);
    const actual=await readCases(checkedAdapter(async(query,values)=>plainRows((await native.query(query.postgresql,values)).rows)));
    assert.deepEqual(actual,expected);
    for(const domain of api.reportingDomains){
      const plan=api.postgresReportingSchema({domain,schema:domain,ownerRole:'fixture_app_owner',readerRole:'fixture_app_writer',writerRole:'fixture_importer',additionalReaderRoles:['fixture_app_reader']});
      for(const sql of plan.createStatements)await native.query(sql);
      if(domain==='history')await native.query("INSERT INTO history.history_revision VALUES(1,'synthetic-epoch',0)");
      for(const sql of [...plan.triggerStatements,...plan.activateStatements])await native.query(sql);
      await native.query('SET ROLE fixture_app_reader');
      try{
        assert.equal((await native.query('SELECT current_user AS role')).rows[0].role,'fixture_app_reader');
        for(const relation of [...plan.tables,...plan.views]){
          await native.query(`SELECT count(*) FROM "${domain}"."${relation}"`);nativeRelations++;
          const privileges=(await native.query("SELECT has_table_privilege(current_user,$1,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS writes,has_schema_privilege(current_user,$2,'CREATE') AS creates",[domain+'.'+relation,domain])).rows[0];
          assert.equal(privileges.writes,false);assert.equal(privileges.creates,false);
        }
        await assert.rejects(native.query(`DELETE FROM "${domain}"."${plan.tables[0]}" WHERE FALSE`),e=>e.code==='42501');
      }finally{await native.query('RESET ROLE');}
      await native.query(`GRANT INSERT ON "${domain}"."${plan.tables[0]}" TO fixture_app_reader`);
      await assert.rejects(native.query(plan.activateStatements.at(-1)),e=>e.code==='42501');
      await native.query(`REVOKE INSERT ON "${domain}"."${plan.tables[0]}" FROM fixture_app_reader`);
      await native.query(plan.activateStatements.at(-1));
    }
    assert.equal(nativeRelations,57);
  }
  console.log(JSON.stringify({passed:true,checks:['explicit_application_adapter_rejects_raw_sql','four_operation_reports_and_scopes','stand_rows_and_focus_configuration','activation_targets_agent_site_and_portfolio_scope','native_first_json_member_and_scalar_parity'],checkedQueries:calls,postgresqlExecuted:Boolean(native),nativeReaderRelations:nativeRelations}));
}finally{await native?.end();sqlite.close();delete globalThis.reportReadFixture;}
