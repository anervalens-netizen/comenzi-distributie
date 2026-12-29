import {DatabaseSync} from 'node:sqlite';
import {createReadStream,existsSync,lstatSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {join,relative} from 'node:path';
import {createHash} from 'node:crypto';
import {events,parameter} from '../tools/sqlite-migration/business_pg_wire.mjs';
import {getBusinessImportRuntime,withBusinessImport,businessImportAuthority} from './business-import-runtime';
import {readBusinessSourceState} from './business-source-state';
import {readHistoryGeneration} from './business-history';
import {validateStorageManifest,storageIdentifier,type StorageTable} from './business-projection-contract';
import {sqlQuery,type SqlReader,type SqlWriter,type SqlValue} from './sql-database';
import type {BusinessDatabaseKey} from './business-runtime';
import type {ImportAuthorization} from './import-write-authorization';
import {activationMailKindForId} from './activation-mail-authority';
import {assertStageIdentity,prepareStage,publishStageArchives,readStage,runStageProcess,saveStage,
  stageDirectory,stageDependencyKeys,stageSourceVersion,verifySource,type ImportStage,type StagedImportRequest,type StagedImportResult} from './business-import-stage';
import {withImportStageLock,withAvailableImportStageLock,cleanupPublishedStage} from './business-import-stage';
import {historyLogicalRevision} from './history-source-generation';
import {businessRowByteLimit} from './business-resource-bounds';

const read=(text:string)=>sqlQuery('read','SELECT 0 WHERE 0',text);
const write=(text:string)=>sqlQuery('write','INSERT INTO business_import_unavailable DEFAULT VALUES',text);
function authorization(request:StagedImportRequest):ImportAuthorization{
  const payload=request.job.payload||{};
  const value=(request.action==='commit'?payload.commit_authorization:payload.preview_authorization||payload.authorization) as ImportAuthorization;
  const {job}=request;
  if(!value||value.userId!==job.actor.id)throw Error('Import actor is not authorized');
  if(job.channel==='mail'){
    if(job.kind!==activationMailKindForId(job.actor.id)||job.actor.type!=='service'||value.managerScope!=='assigned'){
      throw Error('Mail actor is not authorized');
    }
  }else if(job.kind.startsWith('sim_')&&value.managerScope!=='global')throw Error('Import actor is not authorized');
  return value;
}
async function savedReceipt(transaction:SqlReader,request:StagedImportRequest):Promise<StagedImportResult|null>{
  const result=await transaction.query(read('SELECT kind,actor_id,input_sha256,result_json FROM application.business_import_receipts WHERE id=$1'),[request.action_id]);
  if(!result.rows.length)return null;
  const row=result.rows[0];
  if(result.rows.length!==1||row.kind!==request.job.kind||row.actor_id!==request.job.actor.id||row.input_sha256!==request.job.source.sha256
    ||typeof row.result_json!=='string')throw Error('Import receipt belongs to another action');
  const value=JSON.parse(row.result_json) as StagedImportResult;
  if(value.state!=='completed'||value.receipt?.verified!==true||value.receipt?.action_id!==request.action_id
    ||value.receipt?.source_sha256!==request.job.source.sha256)throw Error('Invalid durable business receipt');
  return value;
}
export async function currentStageVersion(transaction:SqlReader,context:ImportStage){
  const state=await readBusinessSourceState(transaction);
  const rules=context.rules===null?null:(await transaction.query(read('SELECT application.business_import_distribution_rules() AS value'))).rows[0]?.value;
  if(rules!==null&&typeof rules!=='string')throw Error('Distribution rules unavailable');
  // Older stages retain their original broader fence. New history stages
  // compare the catalog used by activity refresh inside the same transaction.
  let catalogFingerprint:string|undefined;
  if(context.catalogFingerprint!==undefined){
    if(context.kind!=='sales_location'||!/^[a-f0-9]{64}$/.test(context.catalogFingerprint))throw Error('Invalid staged activity catalog');
    const fresh=(await transaction.query(read('SELECT application.business_import_history_catalog_fingerprint() AS value'))).rows[0]?.value;
    if(typeof fresh!=='string'||!/^[a-f0-9]{64}$/.test(fresh))throw Error('Activity catalog fingerprint unavailable');
    catalogFingerprint=fresh;
  }
  return stageSourceVersion(state,stageDependencyKeys(context.kind,catalogFingerprint),rules as string|null,catalogFingerprint);
}
async function assertSource(transaction:SqlReader,context:ImportStage){
  if(await currentStageVersion(transaction,context)!==context.sourceVersion)throw Error('Import preview is stale; prepare a new preview');
}

/** Apply a sealed typed delta with the same client that owns authorization and source CAS. */
export async function applyBusinessDelta(transaction:SqlWriter,directory:string,context:ImportStage):Promise<{changes:number;tables:number}>{
  if(transaction.dialect!=='postgresql')throw Error('PostgreSQL delta publication required');
  validateStorageManifest(context.manifest);
  const receipt=JSON.parse(readFileSync(join(directory,'delta-receipt.json'),'utf8')) as {sha256:string;bytes:number;changes:number;tables:number};
  const path=join(directory,'delta.ndjson'),info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink()||info.size!==receipt.bytes||!/^[a-f0-9]{64}$/.test(receipt.sha256))throw Error('Invalid sealed delta');
  const digest=createHash('sha256'),stream=createReadStream(path);stream.on('data',part=>digest.update(part));
  let begun=false,ended=false,table:StorageTable|undefined,tableName='',tableSchema='',mode='',tables=0,changes=0;
  const seen=new Set<string>();
  let rows:SqlValue[][]=[],rowBytes=0,cleared=false;
  // Decode the next bounded SIM batch while PostgreSQL applies the last one.
  // The writer is still strictly serial. Deletes, table boundaries and the
  // caller's authorization/receipt checks must observe a settled statement.
  let pending:Promise<unknown>|undefined;
  const flush=async(overlap=false)=>{
    if(pending){const previous=pending;pending=undefined;await previous;}
    if(!table||!rows.length)return;
    const columns=table.columns.map(c=>storageIdentifier(c.name)),values:SqlValue[]=[];
    const placeholders=rows.map(row=>'('+row.map(value=>{values.push(value);return '$'+values.length;}).join(',')+')');
    let statement=`INSERT INTO ${tableName}(${columns.join(',')}) VALUES ${placeholders.join(',')}`;
    if(mode==='keyed'){
      const keys=new Set(table.primaryKey),updated=table.columns.filter(c=>!keys.has(c.name));
      statement+=' ON CONFLICT ('+table.primaryKey.map(storageIdentifier).join(',')+') '+(updated.length
        ?'DO UPDATE SET '+updated.map(c=>storageIdentifier(c.name)+'=EXCLUDED.'+storageIdentifier(c.name)).join(','):'DO NOTHING');
    }
    const sent=transaction.query(write(statement),values);
    if(overlap){
      pending=sent;
      // Observe an early rejection while reading the stream. The original
      // promise is awaited before issuing any further statement.
      void sent.catch(()=>{});
    }else await sent;
    rows=[];rowBytes=0;
  };
  try{
    for await(const item of events(stream)){
      if(ended)throw Error('Trailing import delta data');
      if(!begun){
        if(item.kind!=='begin'||item.format!=='comenzi-business-import-delta-v1'||item.sourceVersion!==context.sourceVersion||item.actionId!==context.actionId)throw Error('Import delta header differs');
        begun=true;continue;
      }
      if(item.kind==='table'){
        if(table||!context.changedSchemas.includes(item.schema))throw Error('Invalid delta schema scope');
        table=context.manifest.schemas.find(s=>s.key===item.schema)?.tables.find(t=>t.name===item.table);
        if(!table||item.schema==='history'&&table.name==='history_revision'||!['keyed','replace'].includes(item.mode))throw Error('Invalid import delta table');
        tableSchema=item.schema;tableName=storageIdentifier(item.schema)+'.'+storageIdentifier(table.name);mode=item.mode;cleared=false;
        if(seen.has(tableName)||mode==='keyed'&&!table.primaryKey.length)throw Error('Repeated import delta table');
        seen.add(tableName);tables++;continue;
      }
      if(item.kind==='end'){
        if(table||item.changes!==changes||item.tables!==tables||changes!==receipt.changes||tables!==receipt.tables)throw Error('Import delta counts differ');
        ended=true;continue;
      }
      if(!table)throw Error('Import delta row has no table');
      if(item.kind==='end_table'){if(mode==='replace'&&!cleared)throw Error('Missing table replacement boundary');await flush();table=undefined;continue;}
      if(item.kind==='clear'){
        if(mode!=='replace'||rows.length||cleared)throw Error('Invalid table replacement');
        await transaction.query(write('DELETE FROM '+tableName));cleared=true;continue;
      }
      if(item.kind==='delete'){
        if(mode!=='keyed'||!Array.isArray(item.cells)||item.cells.length!==table.primaryKey.length)throw Error('Invalid typed deletion');
        await flush();
        const values=table.primaryKey.map((key,n)=>parameter(item.cells[n],table!.columns.find(c=>c.name===key)!)) as SqlValue[];
        // Ordinary equality admits a primary-key index scan. Keep the
        // null-safe predicate for a nullable historical identity.
        const match=values.includes(null)?' IS NOT DISTINCT FROM $':'=$';
        const deleted=await transaction.query(write('DELETE FROM '+tableName+' WHERE '+table.primaryKey.map((key,n)=>storageIdentifier(key)+match+(n+1)).join(' AND ')),values);
        if(deleted.changes!==1)throw Error('Import delete precondition differs');changes++;continue;
      }
      if((item.kind==='upsert'&&mode==='keyed'||item.kind==='insert'&&mode==='replace')&&Array.isArray(item.cells)&&item.cells.length===table.columns.length){
        if(mode==='replace'&&!cleared)throw Error('Missing table replacement boundary');
        const row=table.columns.map((column,n)=>parameter(item.cells[n],column)) as SqlValue[];
        const bytes=row.reduce<number>((sum,value)=>sum+(typeof value==='string'?Buffer.byteLength(value):value instanceof Uint8Array?value.byteLength:8)+16,0);
        if(bytes>businessRowByteLimit(tableSchema,table.name))throw Error('Import row exceeded byte bound');
        if(rowBytes+bytes>2*1024**2)await flush();
        rows.push(row);rowBytes+=bytes;changes++;
        if(rowBytes>=2*1024**2||rows.length>=Math.min(200,Math.floor(60000/table.columns.length)))
          await flush(context.kind==='sim_sales_vodafone'&&rowBytes<=2*1024**2);
      }else throw Error('Invalid typed import event');
    }
    if(!begun||!ended||digest.digest('hex')!==receipt.sha256)throw Error('Import delta changed or is incomplete');
    const after=lstatSync(path);if(after.ino!==info.ino||after.size!==info.size||after.mtimeMs!==info.mtimeMs)throw Error('Import delta changed during publication');
    return {changes,tables};
  }finally{
    stream.destroy();
    // A malformed or truncated stream can fail before the next flush.
    // Drain in-flight work before the caller starts its rollback.
    if(pending)await pending;
  }
}

export function locateResults(directory:string,context:ImportStage){
  if(context.kind==='sales_location')return;
  const digi=context.kind.endsWith('_digi'),root=join(directory,'data',digi?'digi':''),current=realpathSync(join(root,'current'));
  if(!current.startsWith(join(root,'generations')+'/'))throw Error('Private generation escaped stage');
  const prefix=digi?'digi':'vodafone';
  context.resultPaths[(prefix+'_ledger') as BusinessDatabaseKey]=relative(join(directory,'data'),join(current,'activations.sqlite'));
  context.resultPaths[(prefix+'_report') as BusinessDatabaseKey]=relative(join(directory,'data'),join(current,'activation-report.sqlite'));
  if(!digi)context.resultPaths.vodafone_focus=relative(join(directory,'data'),join(current,'vodafone-focus-evidence.sqlite'));
}
function verifiedHistoryMetadata(directory:string):Record<string,unknown>{
  const history=new DatabaseSync(join(directory,'data','client-history','client-sales-history.sqlite'),{readOnly:true});
  const activity=new DatabaseSync(join(directory,'data','client-history','partner-activity.sqlite'),{readOnly:true});
  try{
    const row=activity.prepare("SELECT value FROM meta WHERE key='snapshot'").get();
    if(typeof row?.value!=='string')throw Error('Staged activity metadata unavailable');
    const value=JSON.parse(row.value) as Record<string,unknown>,logical=historyLogicalRevision(history);
    if(!logical||value.sourceLogicalRevision!==logical)throw Error('Staged activity does not match its history source');
    return value;
  }finally{history.close();activity.close();}
}

/** Housekeeping cannot turn a read-back confirmed commit into an uncertain job. */
function retainVerifiedReceipt(request:StagedImportRequest,result:StagedImportResult){
  try{
    const directory=stageDirectory(request.job.id);if(!existsSync(directory))return;
    const context=readStage(directory);assertStageIdentity(context,request);
    if(context.actionId!==request.action_id)return;
    context.phase='published';context.result=result;saveStage(directory,context);cleanupPublishedStage(directory);
  }catch{console.warn('Verified business import retained its disposable stage for later cleanup');}
}

/** Durable entry point shared by the import engine and the direct history UI. */
async function executeLockedPostgresImport(request:StagedImportRequest):Promise<StagedImportResult>{
  const runtime=getBusinessImportRuntime();
  const saved=request.action==='commit'?await runtime.database.read(tx=>savedReceipt(tx,request)):null;
  if(saved){if(request.mode!=='reconcile')retainVerifiedReceipt(request,saved);return saved;}
  if(request.mode==='reconcile')return request.action==='preview'?{state:'not_committed'}:
    {state:'uncertain',error:{code:'reconciliation_required',message:'Rezultatul necesită verificare; importul nu a fost reluat.'}};
  const auth=authorization(request),authority=businessImportAuthority(runtime.schemas.application,auth);
  await runtime.database.read(tx=>authority(tx));
  if(request.action==='preview'){
    let {directory,context}=await prepareStage(request);
    const fresh=await runtime.database.read(async tx=>{await authority(tx);return await currentStageVersion(tx,context)===context.sourceVersion;});
    if(!fresh){rmSync(directory,{recursive:true});({directory,context}=await prepareStage(request));}
    await runtime.database.read(async tx=>{await authority(tx);await assertSource(tx,context);});
    const result=await runStageProcess(directory,'business_import_stage.py',request,900,true) as StagedImportResult;
    if(request.job.channel==='mail'&&result.state==='failed'&&result.error?.code==='mail_source_rejected'){
      rmSync(directory,{recursive:true});
      return result;
    }
    if(result.state!=='ready'||!result.preview)throw Error('Private preview failed');
    await runtime.database.read(async tx=>{await authority(tx);await assertSource(tx,context);});
    if(request.job.channel==='mail'&&result.preview.mailDisposition!=='eligible'){
      rmSync(directory,{recursive:true});
    }
    return {...result,preview:{...result.preview,businessSourceVersion:context.sourceVersion}};
  }
  if(request.job.channel==='mail'&&request.job.preview?.mailDisposition!=='eligible')throw Error('Mail report is held by canonical coverage');
  const directory=stageDirectory(request.job.id),context=readStage(directory);assertStageIdentity(context,request);
  if(context.phase!=='preview'||request.job.preview?.businessSourceVersion!==context.sourceVersion)throw Error('Import preview must be reconciled or renewed');
  await verifySource(request);
  await runtime.database.read(async tx=>{await authority(tx);await assertSource(tx,context);});
  context.phase='calculation';context.actionId=request.action_id;saveStage(directory,context);
  let calculated=await runStageProcess(directory,'business_import_stage.py',request,3600,true) as StagedImportResult;
  if(calculated.state==='committed_refresh_pending'&&calculated.receipt?.verified===true){
    const activityRefresh=await runStageProcess(directory,'import-engine-refresh.mjs',calculated,1800);
    if(!['incremental','full'].includes(String(activityRefresh.mode)))throw Error('Staged activity refresh failed');
    calculated={...calculated,state:'completed',result:{...calculated.result,activityRefresh}};
  }
  if(calculated.state!=='completed'||calculated.receipt?.verified!==true
    ||calculated.receipt?.source_sha256!==request.job.source.sha256||calculated.receipt?.action_id!==request.action_id)throw Error('Private import did not produce a matching receipt');
  locateResults(directory,context);context.result=calculated;context.phase='calculated';saveStage(directory,context);
  const historyMeta=context.kind==='sales_location'?verifiedHistoryMetadata(directory):undefined;
  await runStageProcess(directory,'business_import_delta_entry.py',{},3600,true);
  const result=await withBusinessImport(runtime,auth,async(transaction,check)=>{
    const existing=await savedReceipt(transaction,request);if(existing)return existing;
    await assertSource(transaction,context);
    const applied=await applyBusinessDelta(transaction,directory,context);
    if(historyMeta){
      const logical=await readHistoryGeneration(transaction,runtime.schemas);
      await transaction.query(write("UPDATE partner_activity.meta SET value=$1 WHERE key='snapshot'"),
        [JSON.stringify({...historyMeta,sourceLogicalRevision:logical,sourceGeneration:logical})]);
    }
    await check();await publishStageArchives(directory,context);await check();
    const value:StagedImportResult={...calculated,state:'completed',receipt:{...calculated.receipt,database:'postgresql',
      source_version:context.sourceVersion,changed_rows:applied.changes,changed_tables:applied.tables,verified:true}};
    await transaction.query(write('INSERT INTO application.business_import_receipts(id,kind,actor_id,input_sha256,source_version,result_json,committed_at) VALUES($1,$2,$3,$4,$5,$6,$7)'),
      [request.action_id,request.job.kind,request.job.actor.id,request.job.source.sha256,context.sourceVersion,JSON.stringify(value),new Date().toISOString()]);
    return value;
  });
  // A successful SQL command is insufficient: reconcile the durable receipt on
  // a new transaction before the job can report completion.
  const verified=await runtime.database.read(tx=>savedReceipt(tx,request));
  if(!verified||JSON.stringify(verified)!==JSON.stringify(result))throw Error('PostgreSQL import receipt readback differs');
  retainVerifiedReceipt(request,verified);return verified;
}
export async function executePostgresImport(request:StagedImportRequest):Promise<StagedImportResult>{
  // Reconciliation reads the immutable receipt and never replays calculation.
  if(request.mode!=='reconcile')return withImportStageLock(request.job.id,()=>executeLockedPostgresImport(request));
  const result=await executeLockedPostgresImport(request);
  if(result.state==='completed')try{await withAvailableImportStageLock(request.job.id,()=>retainVerifiedReceipt(request,result));}
    catch{console.warn('Verified business import stage cleanup is deferred');}
  return result;
}
