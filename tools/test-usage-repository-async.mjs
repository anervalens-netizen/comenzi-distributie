import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'usage-async-parity-'));process.env.MOBIUP_DATA_DIR=root;
async function load(contents){const {outputFiles}=await build({stdin:{contents,resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',write:false,banner:{js:"import {createRequire as fixtureRequire} from 'node:module'; const require=fixtureRequire(process.cwd()+'/package.json');"}});return import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));}
const {UsageRepository,BoundedUsageWriter,usageDayAsync,SqliteDatabase}=await load(`export * from './lib/usage-repository-async'; export {SqliteDatabase} from './lib/sql-sqlite';`);
const native=await load(`export * from './lib/usage-store-node';`);
const connection=new DatabaseSync(':memory:');
const nativeDdl=readFileSync('lib/usage-store-node.ts','utf8').match(/db\.exec\(`(CREATE TABLE IF NOT EXISTS usage_meta[\s\S]*?)`\);/)[1];
connection.exec(nativeDdl);
const now=Date.now(),since=now-1000;connection.prepare('INSERT INTO usage_meta VALUES(1,?)').run(since);
const database=new SqliteDatabase(connection),repo=new UsageRepository(database,'main');
const id='00000000-0000-4000-8000-000000000001';
const pulse={owner:'agent',id,seq:1,screen:'orders',closed:false,spans:[{from:30000,to:0,active:true}]};
try{
  for(const [time,changed,auth] of [[now,{},'auth'],[now+1000,{},'auth'],[now+30000,{seq:2,spans:[{from:30000,to:0,active:false}]},'auth'],[now+60000,{seq:3},'foreign'],[now+60000,{seq:3},'auth']]){
    assert.equal(await repo.recordPulse('agent',auth,{...pulse,...changed},'192.0.2.1','Synthetic',time),native.recordUsagePulse('agent',auth,{...pulse,...changed},'192.0.2.1','Synthetic',time));
  }
  await repo.recordAuth('agent','auth','login','','',now);native.recordUsageAuth('agent','auth','login','','',now);
  await repo.recordAuth('agent','auth','logout','','',now+60001);native.recordUsageAuth('agent','auth','logout','','',now+60001);
  await repo.recordPulse('agent','auth',{...pulse,seq:4},'','',now+90000);native.recordUsagePulse('agent','auth',{...pulse,seq:4},'','',now+90000);
  const day=usageDayAsync(now),actual=await repo.read(day,day,['agent'],'agent',now-3600000,now+3600000),expected=native.readUsage(day,day,['agent'],'agent',now-3600000,now+3600000);
  const project=x=>({...x,since:0,days:x.days.map(row=>({...row})),visits:x.visits.map(row=>({...row})),events:x.events.map(event=>{const row={...event};delete row.id;return row;})});assert.deepEqual(project(actual),project(expected));
  assert.equal(actual.since,since,'original usage generation is not re-seeded');
  await assert.rejects(database.read(tx=>repo.readInTransaction(tx,day,day,['agent'],'foreign',0,now)),/authorized/);
  const before=connection.prepare('SELECT COUNT(*) n FROM usage_auth').get().n;
  await assert.rejects(database.write(async tx=>{await repo.recordAuthInTransaction(tx,'agent','auth','login','','',now);throw Error('authority changed');}),/authority changed/);
  assert.equal(connection.prepare('SELECT COUNT(*) n FROM usage_auth').get().n,before,'failed enclosing transaction rolls back usage');
  const fresh={...pulse,id:'00000000-0000-4000-8000-000000000002'};
  await Promise.all([repo.recordPulse('agent','parallel',fresh,'','',now+120000),repo.recordPulse('agent','parallel',fresh,'','',now+120000)]);
  assert.equal(connection.prepare('SELECT COUNT(*) n FROM usage_visits WHERE id=?').get(fresh.id).n,1);
  const midnight=Date.parse('2026-10-24T21:00:00Z');
  await database.write(tx=>repo.recordPulseInTransaction(tx,'midnight','auth',{...pulse,id:'00000000-0000-4000-8000-000000000003'},'','',midnight+15000));
  assert.deepEqual(connection.prepare("SELECT day,visible_ms FROM usage_days WHERE user_id='midnight' ORDER BY day").all().map(r=>[r.day,r.visible_ms]),[['2026-10-24',15000],['2026-10-25',15000]]);
  let release;const notices=[],writer=new BoundedUsageWriter(reason=>notices.push(reason));let calls=0;
  const pending=writer.run(async()=>{calls++;return new Promise(resolve=>{release=resolve;});});await Promise.resolve();
  assert.equal(await writer.run(async()=>{calls++;return true;}),false);assert.equal(calls,1);release(true);assert.equal(await pending,true);await writer.drain();
  assert.equal(await writer.run(async()=>{throw Error('database unavailable');}),false);assert.deepEqual(notices,['busy','failed']);
  const brokenObserver=new BoundedUsageWriter(()=>{throw Error('logger unavailable');});assert.equal(await brokenObserver.run(async()=>{throw Error('db');}),false);await brokenObserver.drain();
  assert.equal(await writer.run(async()=>true),true,'capacity recovers after a recorded failure');
  console.log(JSON.stringify({status:'PASS',checks:['native SQLite parity','idempotent concurrent pulses','rollback','detail authority','midnight split','one in flight/no queue','observable handled failure','no runtime reseed']}));
}finally{await database.close();rmSync(root,{recursive:true,force:true});}
