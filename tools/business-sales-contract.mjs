import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,existsSync,unlinkSync} from 'node:fs';
import {resolve} from 'node:path';
import {assertCoreFixture} from './business-core-postgres-contract.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const fields=['row_number','date','month','site_code','item_code','item_name','quantity','brand','price_cents',
 'value_cents','location','company','asm','regional','order_number','category','sub_category','agent'];
const integerFields=['row_number','price_cents','value_cents'];
const importIntegers=['id','row_count','revision'];
const months=['2031-03','2031-04','2031-05'];
// Only independent observation timestamps vary. Assert their exact native ISO shape.
function observed(value,key=''){
 if(['importedAt','imported_at'].includes(key)){
  assert.equal(typeof value,'string');assert.equal(new Date(value).toISOString(),value);return '<observed-ISO-time>';
 }
 if(Array.isArray(value))return value.map(item=>observed(item));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,observed(v,k)]));
 return value;
}
export function salesFixtureRows(month='2031-04'){
 const one={rowNumber:2,date:month+'-08',month,siteCode:' a001 ',itemCode:'P1',itemName:'Fixture product',quantity:2,
  brand:'Fixture',priceCents:1050,valueCents:2100,location:'TR Fixture A',company:'Fixture A',asm:'',regional:'',
  orderNumber:'DOC1',category:'Accessory',subCategory:'Fixture',agent:'Fixture agent'};
 return [one,{...one,rowNumber:3}, {...one,rowNumber:4,quantity:-1,valueCents:-1050,orderNumber:'RETURN'},
  {...one,rowNumber:5,date:month+'-09',siteCode:'A002',location:'TR Fixture B',orderNumber:'DOC2',quantity:1,valueCents:1050}];
}

/** Shared cases: the same native oracle drives SQLite and PostgreSQL qualification. */
export async function runSalesRepositoryCases({api,repository,read,write,oracle,schema}){
 assert.match(schema,/^[a-z_][a-z0-9_]*$/);const checks=[];
 const query=api.sqlQuery('read',`SELECT ${fields.join(',')} FROM "${schema}".sales_rows ORDER BY month,row_number`,
  `SELECT ${fields.join(',')} FROM "${schema}".sales_rows ORDER BY month,row_number`);
 const statement=sql=>api.sqlQuery('read',sql,sql);
 const typed=(row,integers)=>Object.fromEntries(Object.entries(row).map(([key,value])=>[key,integers.includes(key)?api.safeSqlInteger(value):value]));
 const metadata=rows=>rows.map(row=>({...row,value:row.key.startsWith('import_action_receipt:')?JSON.parse(row.value):row.value}));
 const state=()=>read(async tx=>({revision:await repository.revision(tx),
  current:await Promise.all(months.map(month=>repository.current(tx,month))),latest:await repository.latest(tx),
  latestMonth:await repository.latestMonth(tx),coverage:await Promise.all(months.map(month=>repository.coverage(tx,month))),
  imports:(await tx.query(statement(`SELECT * FROM "${schema}".sales_imports ORDER BY id`))).rows.map(row=>typed(row,importIntegers)),
  metadata:metadata((await tx.query(statement(`SELECT key,value FROM "${schema}".sales_meta ORDER BY key`))).rows),
  rows:(await tx.query(query)).rows.map(row=>Object.fromEntries(fields.map(key=>[key,
   integerFields.includes(key)?api.safeSqlInteger(row[key]):row[key]])))}));
 const nativeState=()=>({revision:oracle.salesRevision(),current:months.map(month=>oracle.currentSalesImport(month)),
  latest:oracle.latestSalesImport(),latestMonth:oracle.latestSalesMonth(),coverage:months.map(month=>oracle.salesCoverage(month)),
  imports:oracle.query('SELECT * FROM sales_imports ORDER BY id'),metadata:metadata(oracle.query('SELECT key,value FROM sales_meta ORDER BY key')),
  rows:oracle.query(`SELECT ${fields.join(',')} FROM sales_rows ORDER BY month,row_number`)});
 async function parity(){assert.deepEqual(observed(await state()),observed(nativeState()));}
 await parity();assert.equal(await read(tx=>repository.revision(tx)),0,'Use an empty synthetic sales fixture');
 let revision=0;
 const argsFor=(rows,tag,extra={})=>{
  const sourceBytes=Buffer.from(JSON.stringify({tag,rows})),fileHash=sha(sourceBytes);
  return {rows,month:rows[0].month,fileHash,filename:tag+'.xlsx',importedBy:'Synthetic manager',sourceBytes,
   originalPath:oracle.salesOriginalPath(fileHash,tag+'.xlsx'),expectedRevision:revision,
   expectedMappingHash:'fixture-map',currentMappingHash:'fixture-map',historicalAcknowledged:false,...extra};
 };
 async function success(name,args){
  const expected=oracle.importSalesRows(args),actual=await write(args);
  assert.deepEqual(observed(actual),observed(expected));revision=Number(actual.revision);await parity();
  checks.push({case:name,passed:true});return args;
 }
 async function refused(name,args,message){
  const before=await state();assert.throws(()=>oracle.importSalesRows(args),error=>error.message===message);
  await assert.rejects(()=>write(args),error=>error.message===message);
  assert.deepEqual(await state(),before);await parity();checks.push({case:name,passed:true});
 }
 const original=await success('signed-returns-duplicates-and-current-metadata',argsFor(salesFixtureRows(),'first',{
  action:{id:randomUUID(),actor:{id:'fixture',type:'human',label:'Fixture'},period:{start:'2031-04-01',end:'2031-04-30'}}}));
 const reordered=salesFixtureRows().reverse().map((row,index)=>({...row,rowNumber:index+2}));
 const variations=[reordered,salesFixtureRows().slice(1),salesFixtureRows().map((row,i)=>i===2?{...row,quantity:1,valueCents:1050}:row),salesFixtureRows().filter(row=>row.siteCode.trim()==='a001')];
 for(const incoming of variations){assert.deepEqual(await read(tx=>repository.coverageChange(tx,'2031-04',incoming)),oracle.salesCoverageChange('2031-04',incoming));}
 checks.push({case:'coverage-exact-multiset-reordering-corrections-and-sites',passed:true});
 const repeat=await success('same-file-idempotent-action-receipt', {...original,expectedRevision:0,currentMappingHash:'stale-ignored',action:{...original.action,id:randomUUID()}});
 const duplicateBefore=await state();assert.throws(()=>oracle.importSalesRows(repeat),error=>/UNIQUE constraint failed/.test(error.message));
 await assert.rejects(()=>write(repeat),error=>error.code==='23505'||/UNIQUE constraint failed/.test(error.message));
 assert.deepEqual(await state(),duplicateBefore);await parity();checks.push({case:'duplicate-action-cannot-publish-another-receipt',passed:true});
 const reduced=salesFixtureRows().slice(1),replacement=argsFor(reduced,'replacement');
 await refused('coverage-regression-needs-ack',replacement,'REGRESSION_ACK');
 await refused('stale-revision-no-write',{...replacement,expectedRevision:0},'STALE_REVISION');
 await refused('stale-mapping-no-write',{...replacement,currentMappingHash:'other'},'STALE_MAPPING');
 await success('acknowledged-replacement', {...replacement,regressionAcknowledged:true});
 await success('later-month-retains-history',argsFor(salesFixtureRows('2031-05'),'later'));
 const historical=argsFor(salesFixtureRows('2031-03'),'historical');
 await refused('historical-month-needs-ack',historical,'HISTORICAL_ACK');
 await success('acknowledged-historical-month',{...historical,historicalAcknowledged:true});
 return {passed:true,checks,lastRevision:revision,state:await state()};
}

/** Uses the shared synthetic target, unchanged application role and explicit importer capability. */
export async function runBusinessSalesPostgresContract({owner,core,fixture,oracle,archiveRoot}){
 await assertCoreFixture({owner,...fixture});
 assert.equal(resolve(process.env.MOBIUP_DATA_DIR||''),resolve(archiveRoot));
 const app=core.getBusinessRuntime(),importer=core.getBusinessImportRuntime();
 for(const runtime of [app,importer]){
  const rows=await runtime.database.read(tx=>tx.query(core.sqlQuery('read','SELECT 0',
   'SELECT current_database() AS database,data_generation::text AS generation FROM application.business_runtime_contract WHERE id=1 AND state=\'ready\'')));
  assert.equal(rows.rows[0]?.database,fixture.expectedDatabase);assert.equal(rows.rows[0]?.generation,fixture.dataGeneration);
 }
 const repository=new core.SalesRepository(app.schemas.sales),manager=fixture.users.manager;
 const authorization={userId:manager.id,profileVersion:Number(manager.profileVersion),managerScope:'global',tokenHash:sha(manager.token)};
 const source=await importer.database.read(tx=>core.postgresSalesMappingSource(tx,app.schemas.application));
 const allArchives=[];
 const write=async args=>{
  const result=await core.importPostgresSales({...args,authorization,expectedMappingSource:source});
  const path=resolve(archiveRoot,args.originalPath);assert.ok(path.startsWith(resolve(archiveRoot)+'/sales-imports/'));
  assert.equal(sha(readFileSync(path)),args.fileHash);allArchives.push({path,sha256:args.fileHash});return result;
 };
 const result=await runSalesRepositoryCases({api:core,repository,read:action=>app.database.read(action),write,oracle,schema:app.schemas.sales});
 const checks=[...result.checks];
 await assert.rejects(()=>app.database.write(tx=>tx.query(core.sqlQuery('write',"UPDATE sales_meta SET value=value WHERE key='revision'","UPDATE sales.sales_meta SET value=value WHERE key='revision'"))),error=>error.code==='42501');
 checks.push({case:'ordinary-application-role-cannot-write-sales',passed:true});
 const rows=salesFixtureRows('2031-05'),sourceBytes=Buffer.from('denied sales fixture'),fileHash=sha(sourceBytes);
 const args={rows,month:'2031-05',fileHash,sourceBytes,filename:'denied.xlsx',originalPath:oracle.salesOriginalPath(fileHash,'denied.xlsx'),
  importedBy:'Synthetic manager',expectedRevision:result.lastRevision,expectedMappingHash:'fixture-map',currentMappingHash:'fixture-map',
  historicalAcknowledged:true,regressionAcknowledged:true,expectedMappingSource:source};
 const before=await app.database.read(tx=>repository.current(tx,'2031-05'));
 await assert.rejects(()=>core.importPostgresSales({...args,authorization:{...authorization,tokenHash:'0'.repeat(64)}}),error=>error.name==='ImportAuthorizationChangedError');
 assert.ok(!existsSync(resolve(archiveRoot,args.originalPath)));
 assert.deepEqual(await app.database.read(tx=>repository.current(tx,'2031-05')),before);
 checks.push({case:'invalid-import-identity-neither-writes-nor-archives',passed:true});
 const capturedSession=(await owner.query('SELECT token_hash,user_id,expires_at::text AS expires_at FROM application.sessions WHERE token_hash=$1',[authorization.tokenHash])).rows;
 assert.equal(capturedSession.length,1);
 try{
  await assert.rejects(()=>core.withBusinessImport(importer,authorization,async(tx,check)=>{
   await repository.writeRows(tx,args);
   await owner.query('DELETE FROM application.sessions WHERE token_hash=$1',[authorization.tokenHash]);
   await check();
  }),error=>error.name==='ImportAuthorizationChangedError');
  assert.deepEqual(await app.database.read(tx=>repository.current(tx,'2031-05')),before);
 }finally{
  await owner.query('INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3) ON CONFLICT(token_hash) DO NOTHING',
   [capturedSession[0].token_hash,capturedSession[0].user_id,capturedSession[0].expires_at]);
 }
 checks.push({case:'revocation-after-row-writes-rolls-back-import-transaction',passed:true,revocation_injected_by_lab_owner:true});
 // A previously audited file can be repaired by idempotent import without a new ledger revision.
 const latest=allArchives.at(-1);assert.ok(latest);const saved=readFileSync(latest.path);unlinkSync(latest.path);
 const audit=(await owner.query('SELECT * FROM sales.sales_imports WHERE file_hash=$1 ORDER BY id DESC LIMIT 1',[latest.sha256])).rows[0];
 const repairs={...args,month:audit.month,fileHash:latest.sha256,sourceBytes:saved,filename:'repair.xlsx',rows:salesFixtureRows(audit.month)};
 const repaired=await core.importPostgresSales({...repairs,authorization});
 assert.equal(repaired.idempotent,true);assert.equal(sha(readFileSync(latest.path)),latest.sha256);
 assert.equal(await app.database.read(tx=>repository.revision(tx)),result.lastRevision);
 checks.push({case:'idempotent-import-repairs-audited-archive-without-new-revision',passed:true});
 return {passed:true,checks,archiveCount:new Set(allArchives.map(row=>row.path)).size,unknown_commit_fault_injected:false};
}
