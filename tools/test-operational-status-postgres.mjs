import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

mkdirSync('work',{recursive:true});
const directory=mkdtempSync(resolve('work/status-postgres-test-'));
try {
  const target=join(directory,'status.mjs');
  await build({entryPoints:['lib/operational-status-postgres.ts'],outfile:target,bundle:true,
    platform:'node',format:'esm',packages:'external',logLevel:'silent'});
  const {postgresOperationalStatus}=await import(pathToFileURL(target));
  const reads=[];
  let metadata={imports:'2',imported_at:'2026-01-03T12:00:00Z',period_start:'2026-01-01',period_end:'2026-01-02'},
    portfolio={data_revision:'7',scope_revision:'3',pending:'1',version:'1'};
  const runtime={engine:'postgresql',schemas:{application:'application',history:'history'},database:{
    async read(action){return action({async query(query){assert.equal(query.kind,'read');reads.push(query.postgresql);
      if(query.postgresql.includes('history_imports')){if(metadata instanceof Error)throw metadata;return {rows:[metadata],changes:0};}
      assert(query.postgresql.includes('"application".portfolio_revision'));return {rows:[portfolio],changes:0};
    }});},write(){throw new Error('Status must not write');}}};
  let value=await postgresOperationalStatus(runtime);
  assert.deepEqual(value.history,{state:'available',activeImports:2,lastImportedAt:'2026-01-03T12:00:00Z',from:'2026-01-01',through:'2026-01-02'});
  assert.deepEqual(value.portfolio,{state:'stale',dataRevision:7,scopeRevision:3,pendingRows:1});
  assert.equal(value.backup.state,'external');assert.equal(reads.length,2);
  portfolio={...portfolio,pending:'0'};assert.equal((await postgresOperationalStatus(runtime)).portfolio.state,'current');
  portfolio={...portfolio,version:null};assert.equal((await postgresOperationalStatus(runtime)).portfolio.state,'uninitialized');
  console.log(JSON.stringify({case:'postgres-metadata-uses-explicit-read-capability-and-typed-int8',passed:true,database_execution:false}));
  metadata=new Error('private credential or source path must stay private');
  value=await postgresOperationalStatus(runtime);assert.deepEqual(value.history,{state:'error',errorCode:'READ_FAILED'});
  assert.equal(value.portfolio.state,'uninitialized');assert.doesNotMatch(JSON.stringify(value),/private|credential|sqlite/);
  portfolio={...portfolio,data_revision:'9007199254740992'};
  assert.deepEqual((await postgresOperationalStatus(runtime)).portfolio,{state:'error',errorCode:'READ_FAILED'});
  await assert.rejects(()=>postgresOperationalStatus({...runtime,engine:'sqlite'}));
  console.log(JSON.stringify({case:'metadata-errors-and-unsafe-integers-stay-private-without-fallback',passed:true,database_execution:false}));
}finally{rmSync(directory,{recursive:true,force:true});}
