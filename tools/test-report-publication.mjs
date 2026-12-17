import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'esbuild';

const dir = mkdtempSync(join(tmpdir(), 'report-transition-'));
const cwd = process.cwd();
try {
  const bundle = await build({stdin:{resolveDir:cwd, loader:'ts', contents:
    "export * from './lib/business-report-runtime'; export {state} from './lib/business-projection-node';"},
    platform:'node', format:'esm', bundle:true, write:false, plugins:[{name:'fixture',setup(p){
      p.onResolve({filter:/business-projection-node$/},()=>({path:'projection',namespace:'fixture'}));
      p.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        export const state={reads:0,version:0,changes:1};
        export async function getBusinessProjection(){state.reads++;return {directory:process.cwd(),version:String(state.version)};}
        export async function businessReportingVersion(){if(state.changes-->0)state.version++;return String(state.version);}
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
  const sql=readFileSync(join(cwd,'lib/activation-api.ts'),'utf8');
  assert.equal([...sql.matchAll(/SELECT DISTINCT (?:a\.)?warehouse_id COLLATE "C" AS id FROM application\.users[^`]*ORDER BY id`/g)].length,2);
  console.log('PASS report publication change, pinned source, bounded retries and warehouse collation');
} finally {process.chdir(cwd);rmSync(dir,{recursive:true,force:true});}
