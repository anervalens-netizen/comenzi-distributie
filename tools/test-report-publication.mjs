import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock} from 'node:test';
import {build} from 'esbuild';

const dir = mkdtempSync(join(tmpdir(), 'report-transition-'));
const cwd = process.cwd();
try {
  const bundle = await build({stdin:{resolveDir:cwd, loader:'ts', contents:
    "export * from './lib/business-report-runtime'; export {state} from './lib/business-projection-node'; export {ReportProjectionWaitExpired} from './lib/business-projection-budget';"},
    platform:'node', format:'esm', bundle:true, write:false, plugins:[{name:'fixture',setup(p){
      p.onResolve({filter:/business-projection-node$/},()=>({path:'projection',namespace:'fixture'}));
      p.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        export const state={reads:0,version:0,changes:1};
        export async function getBusinessProjection(){state.reads++;return state.projection?.() ?? {directory:process.cwd(),version:String(state.version)};}
        export async function businessReportingVersion(){if(state.changes-->0)state.version++;return state.check?.() ?? String(state.version);}
      `}));
    }}]});
  const api = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  process.chdir(dir);
  writeFileSync('business-report-worker.mjs', `
    import {workerData,parentPort} from 'node:worker_threads';
    parentPort.postMessage({ok:true,result:{scope:workerData.args[0]}});
  `);
  assert.deepEqual(await api.requestBusinessReport('activations',[['one']]),{publication:'1',scope:['one']});
  assert.equal(api.state.reads,2);
  await assert.rejects(api.requestBusinessReport('activations',[],{directory:dir,version:'old'}),/source changed/);
  assert.equal(api.state.reads,2);
  api.state.changes=10;
  await assert.rejects(api.requestBusinessReport('activations',[]),/source changed/);
  assert.equal(api.state.reads,5);
  const pending=()=>new Promise(()=>{});
  const report=(ms,source)=>api.requestBusinessReport('sales-view',[],source,performance.now()+ms);
  const ordinaryDeadline=error=>error.constructor===Error && error.message==='Business report deadline exceeded';
  api.state.projection=pending;
  await assert.rejects(report(-1),ordinaryDeadline);
  assert.equal(api.state.reads,5,'expired before starting the projection');
  await assert.rejects(report(50),api.ReportProjectionWaitExpired);
  assert.equal(api.state.reads,6,'no retry after timing out');
  api.state.projection=()=>{throw new Error('Business report deadline exceeded');};
  await assert.rejects(report(5000),ordinaryDeadline);
  const source={directory:dir,version:'current'};
  let now=0;
  const clock=mock.method(performance,'now',()=>now);
  try{
    // A busy event loop can let the read finish before the timer callback.
    api.state.projection=()=>{now+=6000;return source;};
    await assert.rejects(report(5000),api.ReportProjectionWaitExpired);
    api.state.check=()=>{now+=6000;return source.version;};
    await assert.rejects(report(5000,source),ordinaryDeadline);
    assert.equal(now,12000,'the pinned report reached the final version check');
    assert.equal(api.state.reads,8,'a pinned source skips projection preparation');
  }finally{clock.mock.restore();}
  console.log('PASS only the caller waiting on projection preparation gets a distinct timeout');
  const sql=readFileSync(join(cwd,'lib/activation-api.ts'),'utf8');
  assert.equal([...sql.matchAll(/SELECT DISTINCT (?:a\.)?warehouse_id COLLATE "C" AS id FROM application\.users[^`]*ORDER BY id`/g)].length,2);
  console.log('PASS report publication change, pinned source, bounded retries and warehouse collation');
} finally {process.chdir(cwd);rmSync(dir,{recursive:true,force:true});}
