// One observed SQLite REAL/TEXT boundary. No database, role or schema is created here.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';

export const accuracyLabels=Object.freeze(['address','address_approximate','locality_approximate','street_approximate']);
export const accuracyCases=Object.freeze([null,0,8,12.25,Number.MIN_VALUE,Number.MAX_VALUE,...accuracyLabels]);

/** Real SQLite affinity oracle: these labels survive REAL affinity as TEXT. */
export function customerAccuracyOracle(){
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY,accuracy REAL CHECK(accuracy IS NULL OR accuracy>=0))');
  accuracyCases.forEach((value,i)=>db.prepare('INSERT INTO profiles(id,accuracy) VALUES(?,?)').run(i,value));
  const rows=db.prepare('SELECT id,accuracy,typeof(accuracy) AS storage_type FROM profiles ORDER BY id').all().map(row=>({...row}));
  for(const [i,row] of rows.entries()){
   assert.deepEqual(row.accuracy,accuracyCases[i]);
   assert.equal(row.storage_type,row.accuracy===null?'null':typeof row.accuracy==='string'?'text':'real');
  }
  // The previous PostgreSQL float8 declaration cannot represent the four native TEXT rows.
  assert.equal(rows.filter(row=>row.storage_type==='text').length,4);
  assert.throws(()=>db.prepare('INSERT INTO profiles(id,accuracy) VALUES(99,-1)').run(),/CHECK/);
  return rows;
 }finally{db.close();}
}

/** Caller supplies the sole shared disposable laboratory and its existing core runtime. */
export async function runCustomerAccuracyPostgresContract({owner,core,fixture}){
 const {assertCoreFixture}=await import('./business-core-postgres-contract.mjs');
 await assertCoreFixture({owner,...fixture});
 const database=core.getBusinessRuntime().database;
 const admitted=await database.read(tx=>tx.query(core.sqlQuery('read','SELECT 1',
  "SELECT current_database() AS database,data_generation::text AS generation FROM application.business_runtime_contract WHERE id=1 AND state='ready'")));
 assert.deepEqual(admitted.rows,[{database:fixture.expectedDatabase,generation:fixture.dataGeneration}]);
 const column=await owner.query("SELECT atttypid::integer AS oid FROM pg_attribute WHERE attrelid='application.partner_profiles'::regclass AND attname='position_accuracy' AND NOT attisdropped");
 assert.deepEqual(column.rows,[{oid:114}]);
 const checks=[],id=fixture.prefix+'_accuracy',agent=fixture.users.agent;
 const data={...JSON.parse(fixture.customers[0].raw),id,name:'Synthetic mixed accuracy'};
 await owner.query('INSERT INTO application.customers(id,warehouse_id,data,active) VALUES($1,$2,$3,1)',[id,agent.warehouseId,JSON.stringify(data)]);
 const request=()=>new Request('http://127.0.0.1/api/partner/portfolio/'+id,{method:'PATCH',headers:{Cookie:'mobiup_session='+agent.token,'Content-Type':'application/json'},body:'{}'});
 const detail=async()=>(await core.partnerDetail(agent,id,null)).partner;
 let current=await detail();
 const body={revision:current.revision,addressFingerprint:current.addressFingerprint,contact:'Synthetic',phone:'',email:'',latitude:45,longitude:25,positionSource:'manual',positionAccuracy:null};
 await core.withCoreRequest(request(),agent,()=>core.updatePartner(agent,id,body));
 const oracle=customerAccuracyOracle();
 for(const row of oracle){
  const value=row.accuracy,raw=value===null?null:JSON.stringify(value),source=typeof value==='number'?'gps':'manual';
  const metadata=typeof value==='string'?JSON.stringify({positionQuality:value}):null;
  await owner.query('UPDATE application.partner_profiles SET position_source=$2,position_accuracy=$3::json,position_metadata=$4,revision=revision+1 WHERE customer_id=$1',[id,source,raw,metadata]);
  const selected=await database.read(tx=>tx.query(core.sqlQuery('read','SELECT 1',
   'SELECT position_accuracy AS accuracy,position_accuracy IS NULL AS sql_null,json_typeof(position_accuracy) AS json_type FROM application.partner_profiles WHERE customer_id=$1'),[id]));
  assert.deepEqual(selected.rows,[{accuracy:value,sql_null:value===null,json_type:value===null?null:typeof value==='string'?'string':'number'}]);
  const view=await detail();
  assert.deepEqual(view.positionAccuracy,typeof value==='number'?value:null);
  assert.equal(view.positionQuality,typeof value==='string'&&value.endsWith('_approximate')?value:null);
  checks.push({case:'typed-native-roundtrip-'+row.id,storage_type:row.storage_type,passed:true});
 }
 const snapshot=async()=>({
  profile:(await owner.query('SELECT position_accuracy::text AS raw,position_metadata,revision::text FROM application.partner_profiles WHERE customer_id=$1',[id])).rows,
  generations:(await owner.query('SELECT data_revision::text,scope_revision::text FROM application.portfolio_revision WHERE id=1')).rows,
 });
 for(const raw of ['null','true','false','[]','{}','-1','"unknown"','"NaN"','"Infinity"','"-Infinity"','"8"','1e1000000']){
  const before=await snapshot();
  await assert.rejects(()=>owner.query('UPDATE application.partner_profiles SET position_accuracy=$2::json WHERE customer_id=$1',[id,raw]),error=>error.code==='23514');
  assert.deepEqual(await snapshot(),before);
  checks.push({case:'invalid-json-kind-or-domain-'+checks.length,passed:true});
 }
 for(const nonfinite of ['NaN','Infinity','-Infinity']){
  const before=await snapshot();
  await assert.rejects(()=>owner.query('UPDATE application.partner_profiles SET position_accuracy=to_json($2::float8) WHERE customer_id=$1',[id,nonfinite]),error=>error.code==='23514');
  assert.deepEqual(await snapshot(),before);
 }
 checks.push({case:'native-to-json-nonfinite-refused-with-no-trigger-effects',passed:true});
 await owner.query("UPDATE application.partner_profiles SET position_source='manual',position_accuracy=$2::json,position_metadata=$3,revision=revision+1 WHERE customer_id=$1",
  [id,JSON.stringify('locality_approximate'),JSON.stringify({positionQuality:'locality_approximate'})]);
 current=await detail();
 const contactOnly={...body,revision:current.revision,addressFingerprint:current.addressFingerprint,contact:'Edited synthetic',positionAccuracy:null};
 const edited=await core.withCoreRequest(request(),agent,()=>core.updatePartner(agent,id,contactOnly));
 assert.equal(edited.partner.positionQuality,'locality_approximate');
 assert.equal((await owner.query('SELECT position_accuracy IS NULL AS cleared FROM application.partner_profiles WHERE customer_id=$1',[id])).rows[0].cleared,true);
 checks.push({case:'native-contact-edit-preserves-quality-and-writes-sql-null',passed:true});
 current=await detail();
 const gps={...contactOnly,revision:current.revision,addressFingerprint:current.addressFingerprint,positionSource:'gps',positionAccuracy:8.125};
 const corrected=await core.withCoreRequest(request(),agent,()=>core.updatePartner(agent,id,gps));
 assert.equal(corrected.partner.positionAccuracy,8.125);assert.equal(corrected.partner.positionQuality,null);
 assert.deepEqual((await owner.query('SELECT position_accuracy AS accuracy,json_typeof(position_accuracy) AS kind FROM application.partner_profiles WHERE customer_id=$1',[id])).rows,[{accuracy:8.125,kind:'number'}]);
 checks.push({case:'real-application-gps-write-uses-json-number',passed:true});
 await owner.query('UPDATE application.customers SET data=$2 WHERE id=$1',[id,JSON.stringify({...data,address:'Synthetic changed address'})]);
 const cleared=(await owner.query('SELECT latitude,longitude,position_source,position_accuracy,position_metadata FROM application.partner_profiles WHERE customer_id=$1',[id])).rows;
 assert.deepEqual(cleared,[{latitude:null,longitude:null,position_source:null,position_accuracy:null,position_metadata:null}]);
 checks.push({case:'native-address-trigger-clears-sql-null-without-json-equality',passed:true});
 return {passed:true,codec:'sqlite-real-text-json-v1',column:'application.partner_profiles.position_accuracy',oid:114,checks};
}
