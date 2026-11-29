import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const temp=await mkdtemp(join(tmpdir(),'comenzi-application-database-'));
try {
  const entry=join(temp,'fixture.mjs');
  await build({stdin:{contents:`export {postgresApplicationDatabase} from './lib/application-database-node';export {writeAuthority} from './lib/request-write-context';export {sqlQuery} from './lib/sql-database';`,resolveDir:process.cwd(),loader:'ts'},outfile:entry,bundle:true,platform:'node',format:'esm',target:'node24',packages:'external'});
  const {postgresApplicationDatabase,writeAuthority,sqlQuery}=await import(pathToFileURL(entry).href);
  const read=sqlQuery('read','SELECT ? AS value','SELECT $1 AS value'),write=sqlQuery('write','UPDATE settings SET value=? WHERE key=?','UPDATE application.settings SET value=$1 WHERE key=$2');
  const calls=[];let serial=0;let active=null;let changed=1;
  const authority=async tx=>{calls.push(['authority',tx.id]);};
  const database={async read(fn){assert.equal(active,null);const tx={id:++serial,dialect:'postgresql',async query(q,values){assert.equal(q.kind,'read');calls.push(['query',tx.id,q,values]);return {rows:[{value:values?.[0]}],changes:0};}};active=tx.id;try{return await fn(tx);}finally{active=null;}},async write(fn,guard){assert.equal(active,null);const tx={id:++serial,dialect:'postgresql',async query(q,values){calls.push(['query',tx.id,q,values]);return {rows:[],changes:changed};}};active=tx.id;calls.push(['begin',tx.id]);try{await guard?.(tx);const value=await fn(tx);await guard?.(tx);calls.push(['commit',tx.id]);return value;}catch(error){calls.push(['rollback',tx.id]);throw error;}finally{active=null;}},async close(){}};
  const app=postgresApplicationDatabase(()=>({database,schemas:{application:'application'}}));
  assert.throws(()=>app.prepare('SELECT 1'),/explicit dialect/);
  assert.equal(await app.prepare(read).bind('untouched').first('value'),'untouched');
  const guard={sql:'SELECT 0',args:[],denied:()=>new Error('denied'),postgresql:authority};
  await writeAuthority.run(guard,()=>app.prepare(write).bind('v','k').run());
  assert.deepEqual(calls.filter(c=>c[0]==='authority').map(c=>c[1]),[2,2]);
  assert.equal(calls.find(c=>c[0]==='query'&&c[1]===2)[2].postgresql,write.postgresql);
  await assert.rejects(()=>writeAuthority.run({...guard,postgresql:undefined},()=>app.prepare(write).bind('v','k').run()),/Missing PostgreSQL request authority/);
  console.log(JSON.stringify({case:'explicit-query-and-captured-authority',passed:true}));
  calls.length=0;changed=0;
  const result=await writeAuthority.run(guard,()=>app.batch([app.prepare(write).bind('first','k'),app.prepare(write).bind('photo','p').whenPreviousChanged()]));
  assert.deepEqual(result.map(x=>x.meta.changes),[0,0]);
  assert.equal(calls.filter(c=>c[0]==='query').length,1);
  assert.equal(new Set(calls.filter(c=>['begin','authority','query','commit'].includes(c[0])).map(c=>c[1])).size,1);
  await assert.rejects(()=>app.batch([app.prepare(write).whenPreviousChanged()]),/Missing batch dependency/);
  assert.equal(calls.at(-1)[0],'rollback');
  await assert.rejects(()=>app.batch([{}]),/Foreign application statement/);
  await assert.rejects(()=>app.prepare(write).whenPreviousChanged().run(),/requires a batch/);
  console.log(JSON.stringify({case:'one-transaction-conditional-write-and-failure',passed:true}));
} finally {await rm(temp,{recursive:true,force:true});}
