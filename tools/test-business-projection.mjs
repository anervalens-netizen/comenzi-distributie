import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,rmSync,mkdirSync,writeFileSync,utimesSync,existsSync} from 'node:fs';
import {join,resolve,basename} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import {pathToFileURL} from 'node:url';
import {setImmediate as yieldTurn} from 'node:timers/promises';

const directory=mkdtempSync(resolve('work/business-projection-test-'));
let checks=0;
try {
  const output=join(directory,'contract.mjs');
  await build({stdin:{contents:[
    "export * from './lib/business-projection-node.ts';",
    "export * from './lib/business-projection-contract.ts';",
    "export * from './lib/business-source-state.ts';",
    "export * from './lib/business-history.ts';",
    "export * from './lib/postgres-business-projection-schema.ts';",
    "export * from './lib/business-sql.ts';",
    "export * from './tools/sqlite-migration/rebind-business-history.ts';",
  ].join('\n'),resolveDir:process.cwd(),loader:'ts'},outfile:output,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent'});
  const api=await import(pathToFileURL(output));

  // Exercise the production caller, not only the budget helper. Keep the real
  // source-state reader and timeout SQL; replace only runtime acquisition so no
  // live database is reachable. Stop at the first source read, before exports.
  const callerOutput=join(directory,'projection-caller.mjs');
  await build({stdin:{contents:[
    "export {getBusinessProjection} from './lib/business-projection-node.ts';",
    "export {BusinessProjectionPreparing} from './lib/business-projection-budget';",
    "export {setFixtureRuntime} from './lib/business-runtime-node';",
  ].join('\n'),resolveDir:process.cwd(),loader:'ts'},outfile:callerOutput,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent',
    plugins:[{name:'synthetic-projection-runtime',setup(plugin){
      plugin.onResolve({filter:/^\.\/(?:lib\/)?business-runtime-node(?:\.ts)?$/},()=>({path:'runtime',namespace:'fixture'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},()=>({loader:'js',contents:
        'let runtime; export function setFixtureRuntime(value){runtime=value;} export function getBusinessRuntime(){if(!runtime)throw Error("Fixture runtime missing");return runtime;}'}));
    }}]});
  const caller=await import(pathToFileURL(callerOutput));
  const previousProjectionRoot=process.env.MOBIUP_PG_PROJECTION_DIR;
  const callerRoot=join(directory,'caller-cache'),sourceBoundary=new Error('Synthetic source-read boundary');
  let snapshotActive=false,snapshots=0,budgetCalls=0,budgetReady=false,sourceReads=0;
  let boundedStarter=false;
  const callerTransaction={dialect:'postgresql',async query(query,values=[]){
    assert.equal(snapshotActive,true);assert.equal(query.kind,'read');
    if(query.postgresql.includes('pg_catalog.set_config(')){
      assert.equal(++budgetCalls,1);
      assert.match(query.postgresql,/set_config\('idle_in_transaction_session_timeout',\$1,true\)/);
      assert.match(query.postgresql,/set_config\('transaction_timeout',\$1,true\)/);
      if(boundedStarter)assert(Number(values[0])>0 && Number(values[0])<=10_000);
      else assert.deepEqual(values,[String(30*60_000)]);
      // Removing await at the production call site must fail too.
      await yieldTurn();budgetReady=true;
      return {rows:[{}],changes:0};
    }
    assert.equal(budgetReady,true,'Projection must await its local budgets before reading sources');
    assert.match(query.postgresql,/FROM application\.business_runtime_contract /);
    sourceReads++;throw sourceBoundary;
  }};
  caller.setFixtureRuntime({database:{async read(callback){
    assert.equal(snapshotActive,false);snapshotActive=true;snapshots++;
    try{return await callback(callerTransaction);}finally{snapshotActive=false;}
  }}});
  try{
    process.env.MOBIUP_PG_PROJECTION_DIR=callerRoot;
    for(boundedStarter of [false,true]){
      budgetCalls=0;budgetReady=false;
      const deadline=performance.now()+10_000;
      const first=caller.getBusinessProjection(boundedStarter?deadline:undefined);
      const follower=caller.getBusinessProjection(boundedStarter?undefined:deadline);
      const settled=await Promise.allSettled([first,follower]);
      assert.equal(first,follower,'All readers of this process must share the same projection build');
      assert(settled.every(result=>result.status==='rejected'&&result.reason===sourceBoundary));
      assert.equal(budgetCalls,1);
    }
    assert.equal(snapshots,2);assert.equal(sourceReads,2);
    let tries=0;
    caller.setFixtureRuntime({database:{async read(){
      if(++tries===1)throw new caller.BusinessProjectionPreparing();
      return 'republished';
    }}});
    const waiting=caller.getBusinessProjection(performance.now()+3000);
    assert.equal(caller.getBusinessProjection(),waiting);
    assert.equal(await waiting,'republished');
    assert.equal(tries,2);
    tries=0;
    await assert.rejects(caller.getBusinessProjection(performance.now()+25),caller.BusinessProjectionPreparing);
    assert.equal(tries,1);checks++;
    assert.equal(snapshotActive,false);assert.deepEqual(readdirSync(callerRoot),[]);checks++;
  }finally{
    if(previousProjectionRoot===undefined)delete process.env.MOBIUP_PG_PROJECTION_DIR;
    else process.env.MOBIUP_PG_PROJECTION_DIR=previousProjectionRoot;
  }

  const integer={name:'number',affinity:'integer',nullable:false};
  assert.equal(api.projectionValue(integer,'9223372036854775807'),9223372036854775807n);
  assert.equal(api.projectionValue(integer,'-9223372036854775808'),-9223372036854775808n);
  for(const value of ['9223372036854775808','01',1.2,Number.MAX_SAFE_INTEGER+1,{},null])assert.throws(()=>api.projectionValue(integer,value));
  assert.equal(api.projectionValue({name:'code',affinity:'text',nullable:false},'000123'),'000123');
  assert.equal(api.projectionValue({...integer,nullable:true},null),null);
  assert.deepEqual(api.projectionValue({name:'bytes',affinity:'blob',nullable:false},new Uint8Array([0,255])),new Uint8Array([0,255]));
  checks++;
  const statement=api.businessStatement('read',(dialect,bind)=>'SELECT '+bind('same')+','+bind(4n));
  assert.equal(statement.query.sqlite,'SELECT ?,?');assert.equal(statement.query.postgresql,'SELECT $1,$2');
  assert.throws(()=>api.businessStatement('read',(dialect,bind)=>'SELECT '+bind(dialect)));
  checks++;

  const source=new DatabaseSync(':memory:'),target=new DatabaseSync(':memory:');
  try {
    source.exec("ATTACH DATABASE ':memory:' AS history; CREATE TABLE history.facts(id INTEGER PRIMARY KEY,code TEXT NOT NULL,amount INTEGER,raw BLOB);");
    target.exec('CREATE TABLE facts(id INTEGER PRIMARY KEY,code TEXT NOT NULL,amount INTEGER,raw BLOB)');
    const insert=source.prepare('INSERT INTO history.facts VALUES(?,?,?,?)');
    for(let id=1;id<=1100;id++)insert.run(id,'000'+id,id%2?BigInt(id):null,new Uint8Array([id%256,0,255]));
    insert.run(9007199254740993n,'text-9007199254740993',9223372036854775807n,new Uint8Array());
    insert.run(9007199254740994n,'null-blob',null,null);
    const table={name:'facts',primaryKey:['id'],columns:[{name:'id',affinity:'integer',nullable:false},{name:'code',affinity:'text',nullable:false},{name:'amount',affinity:'integer',nullable:true},{name:'raw',affinity:'blob',nullable:true}]};
    let calls=0;
    const transaction={dialect:'postgresql',async query(query,values=[]){
      assert.equal(query.kind,'read');assert.equal(query.postgresql.includes('OFFSET'),false);calls++;
      if(query.postgresql.includes('maximum_row_bytes'))return {rows:[{maximum_row_bytes:'256'}],changes:0};
      const select=source.prepare(query.sqlite);select.setReadBigInts(true);
      return {changes:0,rows:select.all(...values).map(row=>Object.fromEntries(Object.entries(row).map(([key,value])=>[key,typeof value==='bigint'?String(value):value])))};
    }};
    assert.equal(await api.exportProjectionTable(transaction,{key:'history'},table,target),1102);
    assert.equal(calls,4);
    for(const db of [source,target]){const select=db.prepare(db===source?'SELECT * FROM history.facts ORDER BY id':'SELECT * FROM facts ORDER BY id');select.setReadBigInts(true);db.rows=select.all();}
    assert.deepEqual(target.rows,source.rows);
    assert.equal(target.prepare("SELECT COUNT(*) n FROM facts WHERE typeof(raw)='blob' AND length(raw)=0").get().n,1);
    assert.equal(target.prepare('SELECT COUNT(*) n FROM facts WHERE raw IS NULL').get().n,1);checks++;
  }finally{source.close();target.close();}

  // No declared identity: retain duplicate and NULL rows through a bounded
  // physical cursor, without putting that cursor into the resulting table.
  const heap=new DatabaseSync(':memory:');
  try{
    heap.exec('CREATE TABLE facts(code TEXT,amount INTEGER,raw BLOB)');
    const empty=heap.prepare("SELECT x'' AS raw").get().raw;
    const values=Array.from({length:1200},(_,n)=>({code:n%3===0?null:'0007',amount:n%2===0?'9223372036854775807':null,raw:n%3===0?null:n%3===1?empty:new Uint8Array([0,255]),
      __comenzi_projection_ctid:'('+Math.floor(n/10)+','+(n%10+1)+')'}));
    const tuple=value=>value.slice(1,-1).split(',').map(Number);
    const tx={dialect:'postgresql',async query(q,args=[]){
      assert(!q.postgresql.includes('OFFSET'));
      if(q.postgresql.includes('maximum_row_bytes'))return {rows:[{maximum_row_bytes:'128'}],changes:0};
      if(q.postgresql.includes('WHERE FALSE'))return {rows:[],changes:0};
      if(q.postgresql.includes('pg_relation_size'))return {rows:[{pages:'120'}],changes:0};
      const a=tuple(args[0]),b=tuple(args[1]);
      return {changes:0,rows:values.filter(row=>{const t=tuple(row.__comenzi_projection_ctid);return (t[0]>a[0]||t[0]===a[0]&&t[1]>a[1])&&(t[0]<b[0]||t[0]===b[0]&&t[1]<b[1]);}).slice(0,512)};
    }};
    const table={name:'facts',primaryKey:[],columns:[{name:'code',affinity:'text',nullable:true},{name:'amount',affinity:'integer',nullable:true},{name:'raw',affinity:'blob',nullable:true}]};
    assert.equal(await api.exportProjectionTable(tx,{key:'history'},table,heap),1200);
    assert.equal(heap.prepare('SELECT COUNT(*) n FROM facts WHERE code IS NULL').get().n,400);
    assert.equal(heap.prepare('SELECT COUNT(*) n FROM facts WHERE amount IS NULL').get().n,600);
    assert.equal(heap.prepare("SELECT COUNT(*) n FROM facts WHERE typeof(raw)='blob' AND length(raw)=0").get().n,400);
    assert.equal(heap.prepare('SELECT COUNT(*) n FROM facts WHERE raw IS NULL').get().n,400);
    assert.equal(heap.prepare("SELECT COUNT(*) n FROM facts WHERE raw=x'00FF'").get().n,400);
    const q=heap.prepare('SELECT amount FROM facts WHERE amount IS NOT NULL LIMIT 1');q.setReadBigInts(true);assert.equal(q.get().amount,9223372036854775807n);checks++;
  }finally{heap.close();}

  // A large but valid row reduces fetch size before the driver reads the body;
  // an oversized row fails before any body is fetched or target row is inserted.
  const bounded=new DatabaseSync(':memory:');
  try{
    bounded.exec('CREATE TABLE facts(id INTEGER PRIMARY KEY,body TEXT NOT NULL)');
    const body='x'.repeat(3*1024**2),table={name:'facts',primaryKey:['id'],columns:[
      {name:'id',affinity:'integer',nullable:false},{name:'body',affinity:'text',nullable:false}]};
    let maximum=body.length+96,reads=0;
    const tx={dialect:'postgresql',async query(q,values=[]){
      if(q.postgresql.includes('maximum_row_bytes'))return {rows:[{maximum_row_bytes:String(maximum)}],changes:0};
      assert.match(q.postgresql,/LIMIT 1$/);reads++;
      return {rows:values.length?[]:[{id:'1',body}],changes:0};
    }};
    assert.equal(await api.exportProjectionTable(tx,{key:'history'},table,bounded),1);assert.equal(reads,2);
    maximum=33*1024**2;reads=0;
    await assert.rejects(api.exportProjectionTable(tx,{key:'history'},table,bounded),/byte bound/);
    assert.equal(reads,0);assert.equal(bounded.prepare('SELECT COUNT(*) n FROM facts').get().n,1);checks++;
  }finally{bounded.close();}

  // Historical reference JSON has one explicit larger envelope. Preserve a
  // large value byte-for-byte, with the server bound still preceding body reads.
  const reference=new DatabaseSync(':memory:');
  try{
    reference.exec('CREATE TABLE history_references(id TEXT PRIMARY KEY,partners_json TEXT NOT NULL)');
    const body='{"payload":"'+'x'.repeat(50*1024**2)+'"}',table={name:'history_references',primaryKey:['id'],columns:[
      {name:'id',affinity:'text',nullable:true},{name:'partners_json',affinity:'text',nullable:false}]};
    let maximum=Buffer.byteLength(body)+64,reads=0;
    const tx={dialect:'postgresql',async query(q,values=[]){
      if(q.postgresql.includes('maximum_row_bytes'))return {rows:[{maximum_row_bytes:String(maximum)}],changes:0};
      if(q.postgresql.includes('WHERE FALSE'))return {rows:[],changes:0};
      if(q.postgresql.includes('pg_relation_size'))return {rows:[{pages:'1'}],changes:0};
      assert.match(q.postgresql,/LIMIT 1$/);reads++;
      return {rows:values[0]==='(0,0)'?[{id:'synthetic-reference',partners_json:body,__comenzi_projection_ctid:'(0,1)'}]:[],changes:0};
    }};
    assert.equal(await api.exportProjectionTable(tx,{key:'history'},table,reference),1);
    assert.equal(reads,2);assert.equal(reference.prepare('SELECT partners_json FROM history_references').get().partners_json,body);
    reads=0;
    await assert.rejects(api.exportProjectionTable(tx,{key:'history'},{...table,name:'history_meta'},reference),/byte bound/);
    await assert.rejects(api.exportProjectionTable(tx,{key:'application'},table,reference),/byte bound/);
    maximum=65*1024**2;
    await assert.rejects(api.exportProjectionTable(tx,{key:'history'},table,reference),/byte bound/);
    assert.equal(reads,0);checks++;
  }finally{reference.close();}

  const keys=['application','sales','usage','history','vodafone_ledger','vodafone_report','digi_ledger','digi_report','partner_activity','vodafone_focus'];
  const manifest={version:'comenzi-business-storage-v1',schemas:keys.map(key=>({key,tables:[{name:'fixture',columns:[{name:'id',affinity:'integer',nullable:false}],primaryKey:['id']}],objects:[{type:'table',name:'fixture',table:'fixture',sql:'CREATE TABLE fixture(id INTEGER PRIMARY KEY)'}]}))};
  assert.equal(api.validateStorageManifest(manifest),manifest);
  assert.throws(()=>api.validateStorageManifest({...manifest,schemas:manifest.schemas.slice(1)}));
  assert.throws(()=>api.storageIdentifier('x; DROP TABLE y'));
  assert.equal(api.projectedTable({key:'application'},{name:'sessions'}),undefined);
  const userProjection=api.projectedTable({key:'application'},{name:'users',primaryKey:['id'],columns:[{name:'id'},{name:'password_hash'},{name:'token_hash'},{name:'role'}]});
  assert.deepEqual(userProjection.columns.map(column=>column.name),['id','role']);checks++;

  const historyRow={state:'ready',contract_version:'comenzi-business-pg-v1',schema_names:keys.join(','),data_generation:'00000000-0000-4000-8000-000000000001',epoch:'a'.repeat(32),revision:'1000000000000000000'};
  const historyTx={dialect:'postgresql',async query(){return {rows:[historyRow],changes:0};}};
  const first=await api.readHistoryGeneration(historyTx,{application:'application',history:'history'});
  historyRow.data_generation='00000000-0000-4000-8000-000000000002';
  assert.notEqual(await api.readHistoryGeneration(historyTx,{application:'application',history:'history'}),first);
  historyRow.state='loading';await assert.rejects(api.readHistoryGeneration(historyTx,{application:'application',history:'history'}));checks++;

  // A new collection still needs components whose own revisions did not change.
  // Stop at the next source read: the real publisher and verification path run.
  const revisions=keys.map(source_key=>({source_key,revision:'1'}));
  const manifest_json=JSON.stringify(manifest).replaceAll('fixture','customers'),manifest_sha256=api.sourceDigest(manifest_json);
  const control={...historyRow,state:'ready',manifest_json,manifest_sha256};
  const seen=[];
  const tx={dialect:'postgresql',async query({postgresql:sql}){
    if(sql.includes('pg_catalog.set_config('))return {rows:[{}]};
    if(sql.includes('business_storage_manifest')||sql.includes('history_revision'))return {rows:[control]};
    if(sql.includes('business_source_revisions'))return {rows:revisions};
    if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{admitted:true}]};
    if(sql.includes('"history"."customers"'))throw sourceBoundary;
    assert.match(sql,/"(sales|application)"\."customers"/);
    if(sql.includes('maximum_row_bytes'))return {rows:[{maximum_row_bytes:'64'}]};
    if(sql.includes('"sales"'))seen.push('sales');return {rows:[{id:'7'}]};
  }};
  caller.setFixtureRuntime({schemas:{application:'application',history:'history'},database:{read:fn=>fn(tx)}});
  try{
    process.env.MOBIUP_PG_PROJECTION_DIR=callerRoot;
    await assert.rejects(caller.getBusinessProjection(),error=>error===sourceBoundary);
    const components=join(callerRoot,'components');
    const sales=join(components,readdirSync(components).find(name=>name.startsWith('sales-')));
    const stale=join(callerRoot,'collections','a'.repeat(64)),old=new Date(Date.now()-3600000);
    mkdirSync(stale,{recursive:true});
    writeFileSync(join(stale,'ready.json'),JSON.stringify({components:[{key:'sales',version:basename(sales).slice(6)}]}));
    utimesSync(stale,old,old);utimesSync(sales,old,old);
    revisions.find(r=>r.source_key==='history').revision='2';
    await assert.rejects(caller.getBusinessProjection(),error=>error===sourceBoundary);
    assert(!existsSync(stale));assert.deepEqual(seen,['sales'],'unchanged component was needlessly exported');
    // Keep old components only while needed. A changed revision must use a new file.
    revisions.find(r=>r.source_key==='sales').revision='2';
    await assert.rejects(caller.getBusinessProjection(),error=>error===sourceBoundary);
    assert(!existsSync(sales));assert.deepEqual(seen,['sales','sales']);checks++;
  }finally{
    if(previousProjectionRoot===undefined)delete process.env.MOBIUP_PG_PROJECTION_DIR;
    else process.env.MOBIUP_PG_PROJECTION_DIR=previousProjectionRoot;
  }

  const sourceMarker='1:2:'+'b'.repeat(32)+':4:5';
  const original='{"rows":9007199254740993,"nested":{"x":1,"x":2}, "sourceGeneration":"old|physical", "sourceLogicalRevision":'+JSON.stringify(sourceMarker)+'}';
  const adopted=api.rebindHistorySnapshot(original,sourceMarker,'logical-new');
  assert.equal(adopted,'{"rows":9007199254740993,"nested":{"x":1,"x":2}, "sourceGeneration":"logical-new", "sourceLogicalRevision":"logical-new"}');
  assert.throws(()=>api.rebindHistorySnapshot(original,'wrong','new'),/not fresh/);
  assert.throws(()=>api.rebindHistorySnapshot(original.replace('"rows":','"rows":0,"rows":'),sourceMarker,'new'),/Ambiguous/);checks++;

  const ddl=api.postgresBusinessProjectionSchema({ownerRole:'fixture_owner',readerRole:'fixture_reader',writerRole:'fixture_writer',importerRole:'fixture_importer',manifest});
  assert(ddl.createStatements.some(sql=>sql.includes('SECURITY DEFINER SET search_path=pg_catalog')));
  assert(ddl.createStatements.some(sql=>sql.includes('REVOKE ALL ON FUNCTION')));
  assert(!ddl.createStatements.some(sql=>/GRANT .*UPDATE.*business_source_revisions/.test(sql)));
  assert.equal(ddl.triggerStatements.length,9);checks++;
  console.log(JSON.stringify({businessProjectionContracts:'passed',checks,liveDatabase:false,productionEffects:false}));
}finally{rmSync(directory,{recursive:true,force:true});}
