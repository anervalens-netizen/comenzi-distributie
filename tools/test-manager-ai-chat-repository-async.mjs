import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';

const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`export * from './lib/manager-ai-chat-repository-async'; export {SqliteDatabase} from './lib/sql-sqlite';`},bundle:true,platform:'node',format:'esm',write:false,banner:{js:"import {createRequire as fixtureRequire} from 'node:module'; const require=fixtureRequire(process.cwd()+'/package.json');"},plugins:[{name:'synthetic-runtime',setup(build){build.onResolve({filter:/^#mobiup-runtime$/},()=>({path:'runtime',namespace:'synthetic'}));build.onLoad({filter:/.*/,namespace:'synthetic'},()=>({contents:"export const runtimeKind='node'; export const env={}; export const operationalStatus=()=>{throw Error('runtime observation forbidden in repository test');};"}));}}]});
const api=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
const connection=new DatabaseSync(':memory:');
connection.exec('PRAGMA foreign_keys=ON');
connection.exec(readFileSync('drizzle/0014_manager_ai_conversations.sql','utf8'));
connection.exec(readFileSync('drizzle/0017_manager_ai_presentations.sql','utf8'));
const database=new api.SqliteDatabase(connection),account={owner:'synthetic-owner',auth:{userId:'manager',tokenHash:'synthetic-token'},scopeRevision:1};
const write=fn=>database.write(tx=>fn(api.aiChatTransaction(tx,'main')));
const read=fn=>database.read(tx=>fn(api.aiChatTransaction(tx,'main')));
try{
  const conversation=await write(tx=>api.createAiConversation(tx,account.owner,'low'));
  const input={id:randomUUID(),digest:'same-request',text:'Synthetic request',context:'',scopeKey:'scope',files:[],model:'gpt-6.1-terra',effort:'low'};
  const concurrent=await Promise.all([write(tx=>api.beginAiSubmission(tx,account,conversation.id,'turn',input)),write(tx=>api.beginAiSubmission(tx,account,conversation.id,'turn',input))]);
  assert.deepEqual(concurrent.map(row=>row.created).sort((a,b)=>Number(a)-Number(b)),[false,true]);
  assert.equal(new Set(concurrent.map(row=>row.status.run_id)).size,1);
  const runId=concurrent[0].status.run_id,order=concurrent[0].status.order_key;
  await assert.rejects(write(tx=>api.beginAiSubmission(tx,account,conversation.id,'turn',{...input,digest:'different-request'})),error=>error.status===409);
  const before=connection.prepare('SELECT COUNT(*) AS n FROM manager_ai_messages').get().n;
  // Failure after message/artifact writes must roll back the entire terminal
  // transaction. It cannot leave a durable assistant message or completed run.
  connection.exec("CREATE TRIGGER fail_terminal BEFORE UPDATE OF state ON manager_ai_runs WHEN NEW.state='complete' BEGIN SELECT RAISE(ABORT,'synthetic terminal failure'); END");
  await assert.rejects(write(tx=>api.endAiRun(tx,account.owner,conversation.id,runId,order,{text:'Partial terminal',files:[{filename:'test.txt',mime_type:'text/plain',kind:'output',bytes:new Uint8Array([1,2,3])}],failed:false})),/synthetic terminal failure/);
  assert.equal(connection.prepare('SELECT COUNT(*) AS n FROM manager_ai_messages').get().n,before);
  assert.equal(connection.prepare('SELECT COUNT(*) AS n FROM manager_ai_artifacts').get().n,0);
  assert.equal(connection.prepare('SELECT state FROM manager_ai_runs WHERE id=?').get(runId).state,'running');
  connection.exec('DROP TRIGGER fail_terminal');
  const append=connection.prepare('INSERT INTO manager_ai_events SELECT ?,COALESCE(MAX(sequence),0)+1,? FROM manager_ai_events WHERE run_id=?');
  for(const raw of ['{"type":"delta","text":"discard"}','{"type":"reset","type":"delta"}','{"type":"delta","type":"reset","text":"first","text":"last"}','{"type":"delta","text":true}','{"type":"delta","text":[1e2, {"x":1,"x":2}]}'])append.run(runId,raw,runId);
  const nativeText=connection.prepare("SELECT json_extract(data,'$.text') text FROM manager_ai_events WHERE run_id=? AND sequence>(SELECT MAX(sequence) FROM manager_ai_events WHERE run_id=? AND json_extract(data,'$.type')='reset') AND json_extract(data,'$.type')='delta' ORDER BY sequence").all(runId,runId).map(row=>row.text).join('');
  assert.equal(nativeText,'first1[1e2,{"x":1,"x":2}]');
  const attempt=connection.prepare('SELECT attempt_id FROM manager_ai_runs WHERE id=?').get(runId).attempt_id,control=randomUUID();
  const stopped=await write(tx=>api.stopAiRun(tx,account,conversation.id,runId,attempt,control));
  assert.equal(stopped.message.text,nativeText);
  const repeated=await write(tx=>api.stopAiRun(tx,account,conversation.id,runId,attempt,control));
  assert.equal(repeated.message.id,stopped.message.id);
  await assert.rejects(read(tx=>api.readAiConversation(tx,'foreign-owner',conversation.id)),error=>error.status===404);
  const history=await read(tx=>api.readAiEvents(tx,conversation.id,input.id,0));
  assert.equal(history.terminal.id,stopped.message.id);
  assert.equal(new Set(history.events.map(event=>event.sequence)).size,history.events.length);
  // The exact PostgreSQL JSON-first-member expressions remain explicit. This
  // source assertion is not presented as a PostgreSQL execution qualification.
  const queries=api.aiChatTransaction({dialect:'postgresql',query:async()=>{throw Error('no mock database execution');}},'application').queries;
  for(const key of ['q12','q39','q49'])assert(queries[key].postgresql.includes('ORDER BY part.position LIMIT 1'));
  console.log(JSON.stringify({status:'PASS',checks:['concurrent deduplication','conflicting submission refusal','whole terminal rollback','first duplicate keys/reset/typed partial text','idempotent stop','owner isolation and event sequence']}));
}finally{await database.close();}
