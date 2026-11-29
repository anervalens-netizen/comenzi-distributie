import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';

const root=mkdtempSync(join(tmpdir(),'analysis-pg-projection-'));
const directory=join(root,'collection'),unrelated=join(root,'unrelated-sqlite-runtime');
mkdirSync(join(directory,'client-history'),{recursive:true});
const previous=process.env.MOBIUP_DATA_DIR;
process.env.MOBIUP_DATA_DIR=unrelated;
const state=globalThis.syntheticAnalysisProjection={enabled:true,version:'generation-one',directory,gets:0,checks:0};
const digest=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
try{
  const sales=new DatabaseSync(join(directory,'sales.sqlite'));
  sales.exec(`CREATE TABLE sales_months(month TEXT,import_id INTEGER,revision INTEGER);
    CREATE TABLE sales_rows(import_id INTEGER,row_number INTEGER,date TEXT,site_code TEXT,location TEXT,item_code TEXT,item_name TEXT,brand TEXT,category TEXT,sub_category TEXT,quantity REAL,value_cents INTEGER);
    INSERT INTO sales_months VALUES('2026-05',1,7);
    INSERT INTO sales_rows VALUES(1,1,'2026-05-03','SYN-A','TR Synthetic A','CABLE','Synthetic cable','Example','Accessory','',2.0,300),
      (1,2,'2026-05-04','SYN-B','TR Synthetic B','CABLE','Outside scope','Example','Accessory','',5.0,900);`);
  sales.close();
  const history=new DatabaseSync(join(directory,'client-history','client-sales-history.sqlite'));
  history.exec(`CREATE TABLE history_imports(id INTEGER,period_start TEXT,period_end TEXT,imported_at TEXT,state TEXT);
    CREATE TABLE history_rows(import_id INTEGER,date TEXT,tr TEXT,site_id TEXT,item_code TEXT,item_name TEXT,brand TEXT,category TEXT,article_type TEXT,quantity_micros INTEGER,value_cents INTEGER,source_row INTEGER);
    INSERT INTO history_imports VALUES(1,'2026-04-01','2026-05-31','2026-06-01','active');
    INSERT INTO history_rows VALUES(1,'2026-04-02','TR Synthetic A','ERP-A','CABLE','History cable','Example','Accessory','Accessory',-1000000,-150,1),
      (1,'2026-04-03','TR Synthetic A','ERP-A','CABLE','Unknown amount','Example','Accessory','Accessory',1000000,NULL,2),
      (1,'2026-04-04','TR Synthetic B','ERP-B','CABLE','Outside history','Example','Accessory','Accessory',1000000,999,3),
      (1,'2026-05-03','TR Synthetic A','ERP-A','CABLE','Overlapping history','Example','Accessory','Accessory',1000000,99999,4);`);
  history.close();
  const paths=[join(directory,'sales.sqlite'),join(directory,'client-history','client-sales-history.sqlite')];
  const before=paths.map(digest);
  const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`
    export * from './lib/manager-ai-analysis-sales';
    export * from './lib/manager-ai-analysis-source';
    export {managerAiAnalysisRevision} from './lib/manager-ai-analysis-revision';
    export {historicalSalesPath,historicalSalesGeneration} from './lib/historical-sales';`},
    bundle:true,platform:'node',format:'esm',write:false,plugins:[{name:'synthetic-projection',setup(plugin){
      plugin.onResolve({filter:/^\.\/(business-projection-node|business-runtime-node|server|vodafone-bonus-node)$/},args=>({path:args.path.slice(2),namespace:'fixture'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:args.path==='business-projection-node'?`
        export async function getBusinessProjection(){const s=globalThis.syntheticAnalysisProjection;s.gets++;return {directory:s.directory,version:s.version};}
        export async function businessReportingVersion(){const s=globalThis.syntheticAnalysisProjection;s.checks++;return s.version;}`:
        args.path==='business-runtime-node'?`export const postgresBusinessEnabled=()=>globalThis.syntheticAnalysisProjection.enabled;`:
        args.path==='vodafone-bonus-node'?`export const vodafoneSim0CatalogRevision=()=>{throw Error('legacy revision accessed');};`:
        `export const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
        export const db=()=>{throw Error('legacy application SQL accessed');};
        export const sha256=()=>{throw Error('legacy revision hashing accessed');};`}));
    }}]});
  const api=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
  const scope={warehouseNames:['TR Synthetic A'],warehouseSites:[],siteCodes:[],excludedWarehouseNames:[]};
  const monthly=[];const monthlyCoverage=await api.scanManagerAiAnalysisSales('2026-05',scope,row=>monthly.push(row));
  assert.equal(monthlyCoverage.available,true);assert.equal(monthly.length,1);assert.equal(monthly[0].valueCents,300);
  assert.equal(monthly[0].source,'monthly_import','never combine the overlapping history');
  const historical=[];await api.scanManagerAiAnalysisSales('2026-04',scope,row=>historical.push(row));
  assert.deepEqual(historical.map(row=>[row.site,row.quantity,row.valueCents]),[['SYN-A',-1,-150],['SYN-A',1,null]]);
  assert.equal(api.historicalSalesPath(directory),paths[1]);assert.notEqual(api.historicalSalesGeneration(directory),'missing');
  assert.equal(process.env.MOBIUP_DATA_DIR,unrelated);assert.equal(existsSync(unrelated),false,'no SQLite runtime fallback or initialization');
  assert.deepEqual(paths.map(digest),before,'projection source bytes remain unchanged');
  const pinned={directory,version:state.version};state.version='generation-two';let rows=0;
  await assert.rejects(api.scanManagerAiAnalysisSales('2026-05',scope,()=>rows++,undefined,pinned),error=>error.status===409);
  assert.equal(rows,0,'stale snapshot is rejected before extraction');
  await assert.rejects(api.scanManagerAiAnalysisSales('2026-05',scope,()=>{state.version='generation-three';}),error=>error.status===409);
  assert.equal(await api.managerAiAnalysisRevision(['sales_lines','activation_detail']),state.version);
  assert.equal(await api.managerAiAnalysisRevision([]),'');
  state.enabled=false;const priorGets=state.gets,priorChecks=state.checks;
  assert.equal(await api.managerAiAnalysisSource(),null);await api.checkManagerAiAnalysisSource(null);
  assert.equal(state.gets,priorGets);assert.equal(state.checks,priorChecks);
  console.log(JSON.stringify({status:'PASS',checks:['explicit immutable collection, source precedence and scoped history','logical generation changes rejected before and after extraction','PostgreSQL revision without SQLite authority and unchanged environment']}));
}finally{
  if(previous===undefined)delete process.env.MOBIUP_DATA_DIR;else process.env.MOBIUP_DATA_DIR=previous;
  delete globalThis.syntheticAnalysisProjection;rmSync(root,{recursive:true,force:true});
}
