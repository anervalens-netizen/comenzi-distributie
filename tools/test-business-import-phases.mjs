// Golden parity of the staged SIM import path.
//
// The phase harness runs the four phases of a staged Vodafone import on an
// isolated synthetic fixture: the private projection copy, the private
// calculation, the typed delta and the PostgreSQL publication. The harness
// prints one canonical digest of the semantic result of the import: the
// ledger, the derived report and the focus evidence, without the values that
// belong to a single run (action, generation, timestamps, auto identifiers).
//
// The frozen digest below was produced by the implementation before the
// import path was optimized. A change of a derived result must update this
// expectation deliberately, in a reviewed commit.
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {existsSync,mkdtempSync,readdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const tools=dirname(fileURLToPath(import.meta.url));
const root=resolve(tools,'..');
const FROZEN='0f1b1828cd5291e56c04746dc22fba2e0702c3665800df9c98e22b0fbd3a133e';

const parent=mkdtempSync(resolve(tmpdir(),'.phase-parent-'));
const sentinel=resolve(parent,'preexisting.txt');
writeFileSync(sentinel,'preserve');
try {
const result=spawnSync(process.execPath,['--import',resolve(tools,'test-phase-capacity.mjs'),resolve(tools,'bench-business-import-phases.mjs'),
  '--rows','500','--history','1','--history-rows','500','--label','golden-parity','--base',parent],
  {cwd:root,encoding:'utf8',maxBuffer:64*1024*1024,env:{...process.env,MOBIUP_IMPORT_TRACE:''}});
if(result.status!==0)throw Error('The phase harness failed: '+(result.stderr||'')+(result.stdout||''));
const document=JSON.parse(result.stdout);
assert.equal(readFileSync(sentinel,'utf8'),'preserve');
assert.deepEqual(readdirSync(parent),['preexisting.txt']);
if(existsSync('/proc/self/io'))assert.ok(document.phases.some(p=>p.io.rchar>0),'expected measured process I/O');
assert.equal(document.kind,'sim_sales_vodafone');
assert.deepEqual(document.phases.map(phase=>phase.phase),[
  'immutable projection copying','private calculation (preview)','private calculation (commit)',
  'typed delta generation','PostgreSQL publication']);
assert.equal(document.phases[1].state,'ready');
assert.equal(document.phases[2].state,'completed');
assert.ok(document.phases[3].changes>0,'the delta must carry the imported rows');
if(document.phases[4].skipped)assert.equal(document.publication,null);
else{
  assert.ok(document.publication.seeded>0,'historical projection must be loaded');
  assert.ok(document.publication.verified>document.publication.seeded,'verify the merged projection');
  assert.equal(document.phases[4].changes,document.phases[3].changes);
}
assert.equal(document.golden.digest,FROZEN,'the staged import result changed');
console.log(JSON.stringify({passed:true,golden:document.golden.digest,changes:document.phases[3].changes,
  publication:document.phases[4].skipped?'not measured on this host':'measured',liveDatabase:false,productionEffects:false}));
} finally {
  rmSync(parent,{recursive:true,force:true});
}
