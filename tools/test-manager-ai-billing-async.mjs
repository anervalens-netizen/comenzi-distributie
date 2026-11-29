import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {DatabaseSync} from 'node:sqlite';
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`export * from './lib/manager-ai-billing-repository-async';export {SqliteDatabase} from './lib/sql-sqlite';`},bundle:true,platform:'node',format:'esm',write:false,banner:{js:"import {createRequire as fixtureRequire} from 'node:module'; const require=fixtureRequire(process.cwd()+'/package.json');"}});
const {billingJsonValue,postgresBillingSnapshot,readBillingCards,SqliteDatabase}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
const connection=new DatabaseSync(':memory:');
for(const raw of ['null','true','false','0','-0','-0.0','1.25','9223372036854775808','"escaped\\nvalue"','[1e2, {"x": 1,"x":2}]','{"x":1, "x":2, "escaped":"a b"}']){
  const expected=connection.prepare('SELECT json_extract(?,\'$\') AS value').get(raw).value;
  assert.deepEqual(billingJsonValue(raw),expected,'exact SQLite value: '+raw);
}
for(const raw of ['9007199254740992','9223372036854775807']){assert.throws(()=>connection.prepare("SELECT json_extract(?,'$') value").get(raw));assert.throws(()=>billingJsonValue(raw),RangeError);}
connection.exec(`CREATE TABLE history_meta(key TEXT,value TEXT);INSERT INTO history_meta VALUES('current_reference','ref');
CREATE TABLE history_imports(id INTEGER,sha256 TEXT,state TEXT,period_start TEXT,period_end TEXT);
INSERT INTO history_imports VALUES(1,'hash','active','2026-11-01','2026-11-30');
CREATE TABLE history_identities(id INTEGER,client_code TEXT,franchise_code TEXT);INSERT INTO history_identities VALUES(1,'123','F');
CREATE TABLE history_allocations(identity_id INTEGER,reference_id TEXT,status TEXT,partner_ids_json TEXT,point_key TEXT);INSERT INTO history_allocations VALUES(1,'ref','direct_code','["p"]','franchise:F');
CREATE TABLE history_rows(date TEXT,site_id TEXT,document_number TEXT,tr TEXT,item_code TEXT,item_name TEXT,customer_name TEXT,quantity_micros INTEGER,value_cents INTEGER,import_id INTEGER,sheet TEXT,source_row INTEGER,identity_id INTEGER);`);
const insert=connection.prepare("INSERT INTO history_rows VALUES('2026-11-01','ERP','D','seller',?,'name','company',1000000,?,1,'S',?,1)");
for(let i=0;i<600;i++)insert.run(i%2?'keep':'omit',i%3?i:null,i);
const database=new SqliteDatabase(connection),schemas={history:'main'};
try{
 await database.read(async tx=>{
  const snapshot=postgresBillingSnapshot(tx,schemas);assert.equal(await snapshot.reference(),'ref');assert.deepEqual(await snapshot.imports('2026-11-01','2026-11-30'),[{id:1,sha256:'hash',from:'2026-11-01',to:'2026-11-30'}]);
  const all=[];for await(const row of snapshot.records('ref','2026-11-01','2026-11-30',null))all.push(row);
  assert.equal(all.length,600);assert.equal(new Set(all.map(row=>row.source_row)).size,600);assert.equal(all[0].value,null);assert.equal(all[599].value,599);assert.equal(all[599].quantity,1000000);
  const selected=[];for await(const row of snapshot.records('ref','2026-11-01','2026-11-30',['keep']))selected.push(row);
  assert.equal(selected.length,300);assert(selected.every(row=>row.sku==='keep'));assert.equal(selected[299].source_row,599n);
 });
 // The PostgreSQL reader's typed values and first-key SQL are inspected without
 // pretending a mocked executor is a PostgreSQL qualification.
 const queries=[];
 const reader={dialect:'postgresql',query:async(query,values)=>{queries.push({query,values});return {changes:0,rows:query.postgresql.includes('FROM "application".users')?[{warehouse_id:'7'}]:[
  {id:'a',data:'{"warehouseIds":[7]}',warehouse_id:'fallback',commercial:1,j0:'"123"',j1:'"A"',j2:null,j3:null,j4:'["F"]'},
  {id:'b',data:'{"warehouseIds":["7"]}',warehouse_id:'fallback',commercial:1,j0:'"456"',j1:'"B"',j2:null,j3:null,j4:'["G"]'},
 ]};}};
 const assigned=await readBillingCards(reader,'application',{id:'m',role:'manager',managerScope:'assigned'},undefined);
 assert.deepEqual(assigned.map(r=>r.inScope),[1,1],'TEXT affinity in the assigned users join');
 const selected=await readBillingCards(reader,'application',{id:'m',role:'manager',managerScope:'assigned'},['7']);assert.deepEqual(selected.map(r=>r.inScope),[0,1],'JSON scope intersection has no TEXT affinity');
 const agent=await readBillingCards(reader,'application',{id:'a',role:'agent',warehouseId:'7'},undefined);assert.deepEqual(agent.map(r=>r.inScope),[0,1]);
 const customerQuery=queries.find(x=>x.query.postgresql.includes('FROM "application".customers')).query.postgresql;
 assert(customerQuery.includes('WITH ORDINALITY'));assert(customerQuery.includes('ORDER BY part.position LIMIT 1'));assert(!customerQuery.includes('::jsonb'));
 console.log(JSON.stringify({status:'PASS',checks:['native JSON scalar/compact lexical parity','600-row keyset traversal','filtered 300-row traversal','null and integer types','assigned TEXT affinity versus direct JSON equality','first duplicate keys retained']}));
}finally{await database.close();}
