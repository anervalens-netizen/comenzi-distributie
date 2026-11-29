import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {assertCoreFixture} from './business-core-postgres-contract.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const text=value=>['t',Buffer.from(value).toString('base64')];
const read=(api,sql)=>api.sqlQuery('read','SELECT 0 WHERE 0',sql);
const write=(api,sql)=>api.sqlQuery('write','INSERT INTO unavailable VALUES(0)',sql);
const query=(client,sql,args=[])=>client.query(sql,args);

/** Runs only in the already admitted, owner-marked disposable laboratory.
 * No container, schema, role, runtime selector or READY marker is created here. */
export async function runBusinessStorageContract({owner,api,fixture}){
  await assertCoreFixture({owner,...fixture});
  const app=api.getBusinessRuntime(),importer=api.getBusinessImportRuntime();
  const manager=fixture.users.manager,auth={userId:manager.id,tokenHash:hash(manager.token),
    profileVersion:Number(manager.profileVersion),managerScope:manager.managerScope};
  const prefix='storage_'+randomUUID().replaceAll('-',''),directory=mkdtempSync(resolve('work/storage-contract-'));
  const checks=[];
  const keyA=prefix+'_a',keyB=prefix+'_b',keyC=prefix+'_c';
  const metaSelect='SELECT key,value FROM history.history_meta WHERE key LIKE $1 ORDER BY key COLLATE "C"';
  const metaArgs=[prefix+'_%'];
  try{
    const identity=await app.database.read(tx=>tx.query(read(api,'SELECT current_database() AS name,data_generation::text AS generation FROM application.business_runtime_contract WHERE id=1')));
    assert.equal(identity.rows[0].name,fixture.expectedDatabase);assert.equal(identity.rows[0].generation,fixture.dataGeneration);
    await query(owner,"INSERT INTO history.history_revision(id,epoch,revision) VALUES(1,$1,0) ON CONFLICT(id) DO NOTHING",['a'.repeat(32)]);
    await query(owner,'INSERT INTO history.history_meta(key,value) VALUES($1,$2),($3,$4)',[keyA,'0007',keyB,'{"n":9007199254740993,"x":1,"x":2}']);
    const state=await importer.database.read(api.readBusinessSourceState);
    const schema=state.manifest.schemas.find(s=>s.key==='history'),table=schema.tables.find(t=>t.name==='history_meta');
    assert.ok(table&&table.columns.length===2);
    const kind='sales_location',dependencyKeys=api.stageDependencyKeys(kind);
    assert.deepEqual(dependencyKeys,['history','partner_activity','application']);
    const context={kind,manifest:state.manifest,generation:state.generation,manifestHash:state.manifestHash,rules:null,
      revisions:Object.fromEntries(dependencyKeys.map(key=>[key,state.revisions[key]])),changedSchemas:['history'],actionId:randomUUID()};
    context.sourceVersion=api.stageSourceVersion(state,dependencyKeys,null);
    const seal=(value='0008',badHash=false)=>{
      const records=[{kind:'begin',format:'comenzi-business-import-delta-v1',sourceVersion:context.sourceVersion,actionId:context.actionId},
        {kind:'table',schema:'history',table:'history_meta',mode:'keyed'},
        {kind:'delete',cells:[text(keyA)]},{kind:'upsert',cells:[text(keyB),text(value)]},
        {kind:'upsert',cells:[text(keyC),text('same source spelling: 0000')]},{kind:'end_table'},
        {kind:'end',changes:3,tables:1}];
      const raw=records.map(row=>JSON.stringify(row)+'\n').join('');
      writeFileSync(join(directory,'delta.ndjson'),raw,{mode:0o600});
      writeFileSync(join(directory,'delta-receipt.json'),JSON.stringify({sha256:badHash?'0'.repeat(64):hash(raw),bytes:Buffer.byteLength(raw),changes:3,tables:1}),{mode:0o600});
    };
    const original=(await query(owner,metaSelect,metaArgs)).rows;
    seal();
    await assert.rejects(app.database.write(tx=>tx.query(write(api,'UPDATE history.history_meta SET value=$1 WHERE key=$2'),['denied',keyA])));
    await assert.rejects(importer.database.read(tx=>tx.query(read(api,'SELECT token_hash FROM application.sessions LIMIT 1'))));
    await assert.rejects(importer.database.write(tx=>tx.query(write(api,"UPDATE application.business_runtime_contract SET state='ready' WHERE id=1"))));
    checks.push('Web ledger writes and importer session/admission access are denied');

    seal('should rollback',true);
    await assert.rejects(api.withBusinessImport(importer,auth,tx=>api.applyBusinessDelta(tx,directory,context)),/changed or is incomplete/);
    assert.deepEqual((await query(owner,metaSelect,metaArgs)).rows,original);
    assert.equal(await importer.database.read(tx=>api.currentStageVersion(tx,context)),context.sourceVersion);
    checks.push('A sealed-stream mismatch rolls back every applied row and source revision');

    seal('revocation must roll back');
    const session=(await query(owner,'SELECT user_id,expires_at FROM application.sessions WHERE token_hash=$1',[auth.tokenHash])).rows[0];
    try{
      await assert.rejects(api.withBusinessImport(importer,auth,async(tx,check)=>{
        await api.applyBusinessDelta(tx,directory,context);
        await query(owner,'DELETE FROM application.sessions WHERE token_hash=$1',[auth.tokenHash]);
        await check();
      }));
    }finally{
      await query(owner,'INSERT INTO application.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3) ON CONFLICT(token_hash) DO NOTHING',
        [auth.tokenHash,session.user_id,session.expires_at]);
    }
    assert.deepEqual((await query(owner,metaSelect,metaArgs)).rows,original);
    checks.push('Actor revocation before commit rolls back the real PostgreSQL delta');

    const exact='{"number":9223372036854775807,"code":"0007","x":1,"x":2}';seal(exact);
    const applied=await api.withBusinessImport(importer,auth,tx=>api.applyBusinessDelta(tx,directory,context));
    assert.deepEqual(applied,{changes:3,tables:1});
    assert.deepEqual((await query(owner,metaSelect,metaArgs)).rows,[{key:keyB,value:exact},{key:keyC,value:'same source spelling: 0000'}]);
    assert.notEqual(await importer.database.read(tx=>api.currentStageVersion(tx,context)),context.sourceVersion);
    checks.push('Typed publication preserves raw JSON/text and invalidates the prior source version');

    await query(owner,'INSERT INTO history.history_meta(key,value) VALUES($1,$2)',[keyA,'z'.repeat(3*1024**2)]);
    const target=new DatabaseSync(':memory:');
    try{
      target.exec('CREATE TABLE history_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
      let largest=0,fetches=0;
      await app.database.read(async tx=>api.exportProjectionTable({dialect:tx.dialect,async query(statement,args){
        const result=await tx.query(statement,args);
        if(statement.postgresql.includes('ctid::text')||statement.postgresql.includes('ORDER BY "key"')){
          largest=Math.max(largest,result.rows.length);fetches++;
        }
        return result;
      }},schema,table,target));
      const actual=target.prepare('SELECT key,value FROM history_meta WHERE key LIKE ? ORDER BY key').all(prefix+'_%').map(row=>({...row}));
      assert.deepEqual(actual,(await query(owner,metaSelect,metaArgs)).rows);
      assert.equal(largest,1);assert.ok(fetches>=3);
    }finally{target.close();}
    checks.push('Actual PostgreSQL large text uses bounded fetches and survives the SQLite read projection exactly');

    const referenceTable=schema.tables.find(t=>t.name==='history_references');
    const referenceId=prefix+'_reference',largeJson='{"payload":"'+'r'.repeat(50*1024**2)+'"}';
    const referenceValues={id:referenceId,created_at:'2030-01-01T00:00:00.000Z',rule_version:'synthetic-reference',partners_json:largeJson,master_json:'[]'};
    assert.ok(referenceTable&&referenceTable.columns.length===5);
    const referenceRecords=[{kind:'begin',format:'comenzi-business-import-delta-v1',sourceVersion:context.sourceVersion,actionId:context.actionId},
      {kind:'table',schema:'history',table:'history_references',mode:'keyed'},
      {kind:'upsert',cells:referenceTable.columns.map(column=>text(referenceValues[column.name]))},
      {kind:'end_table'},{kind:'end',changes:1,tables:1}];
    const referenceRaw=referenceRecords.map(row=>JSON.stringify(row)+'\n').join('');
    writeFileSync(join(directory,'delta.ndjson'),referenceRaw,{mode:0o600});
    writeFileSync(join(directory,'delta-receipt.json'),JSON.stringify({sha256:hash(referenceRaw),bytes:Buffer.byteLength(referenceRaw),changes:1,tables:1}),{mode:0o600});
    assert.deepEqual(await api.withBusinessImport(importer,auth,tx=>api.applyBusinessDelta(tx,directory,context)),{changes:1,tables:1});
    const referenceTarget=new DatabaseSync(':memory:');
    try{
      referenceTarget.exec(schema.objects.find(object=>object.type==='table'&&object.name==='history_references').sql);
      let maximumFetched=0;
      await app.database.read(tx=>api.exportProjectionTable({dialect:tx.dialect,async query(statement,args){
        const result=await tx.query(statement,args);
        if(statement.postgresql.includes('ctid::text')||statement.postgresql.includes('ORDER BY "id"'))maximumFetched=Math.max(maximumFetched,result.rows.length);
        return result;
      }},schema,referenceTable,referenceTarget));
      assert.equal(referenceTarget.prepare('SELECT partners_json FROM history_references WHERE id=?').get(referenceId).partners_json,largeJson);
      assert.equal(maximumFetched,1);
    }finally{referenceTarget.close();}
    checks.push('A 50 MiB historical reference survives typed publication and one-row PostgreSQL projection exactly');

    const heapSchema=state.manifest.schemas.find(s=>s.key==='digi_report'),heapTable=heapSchema.tables.find(t=>t.name==='monthly');
    const max='9223372036854775807',min='-9223372036854775808';
    for(const value of [max,max,min])await query(owner,
      'INSERT INTO digi_report.monthly(month,item_type,site,count,first_date,last_date,provider) VALUES($1,$2,$3,$4,NULL,NULL,$5)',
      ['2099-01','fixture',prefix,value,'digi']);
    const heap=new DatabaseSync(':memory:');
    try{
      heap.exec(heapSchema.objects.find(object=>object.type==='table'&&object.name==='monthly').sql);
      await app.database.read(tx=>api.exportProjectionTable(tx,heapSchema,heapTable,heap));
      const select=heap.prepare('SELECT count,first_date,last_date FROM monthly WHERE site=? ORDER BY count');select.setReadBigInts(true);
      assert.deepEqual(select.all(prefix).map(row=>({...row})),[
        {count:BigInt(min),first_date:null,last_date:null},
        {count:BigInt(max),first_date:null,last_date:null},{count:BigInt(max),first_date:null,last_date:null}]);
    }finally{heap.close();}
    checks.push('Actual PostgreSQL heap projection preserves duplicate NULL rows and both int64 extremes');
    return {passed:true,checks,productionEffects:false};
  }finally{
    await query(owner,'DELETE FROM history.history_references WHERE id=$1',[prefix+'_reference']);
    await query(owner,'DELETE FROM digi_report.monthly WHERE site=$1',[prefix]);
    await query(owner,'DELETE FROM history.history_meta WHERE key LIKE $1',[prefix+'_%']);
    rmSync(directory,{recursive:true,force:true});
  }
}
