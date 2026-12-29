import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mock} from 'node:test';
import {build} from 'esbuild';

// No business runtime, local files or worker. Exercise the aggregate over an
// in-memory fixture, with SQLite equivalents for PostgreSQL JSON and booleans.
mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,29)});
const fixture=globalThis.observerFixture={};
const {outputFiles}=await build({
  stdin:{contents:"export * from './lib/report-observer-data'; export * from './lib/vodafone-bonus-ledger';",resolveDir:process.cwd()},
  write:false,bundle:true,platform:'node',format:'esm',plugins:[{name:'fixture',setup(b){
    b.onResolve({filter:/^\.\/(business-runtime-node|business-projection-node|distribution-config|vodafone-bonus-api|vodafone-bonus-runtime-node|vodafone-top-locations)$/},args=>({path:args.path,namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:[
      'const f=globalThis.observerFixture;',
      'export const getBusinessRuntime=()=>f.runtime;',
      'export const businessReportingVersion=async()=>f.version();',
      'export const readDistributionRules=async()=>f.rules;',
      'export const getEvidence=async()=>undefined;',
      'export const readVodafoneTopLocations=async()=>[];',
      'export const readVodafoneBonusAsync=async input=>f.ledger(input);',
    ].join('\n')}));
  }}]
});
const {readObserverActivations:read,readObserverBonus:bonus,vodafoneBonusLedger}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'));
const month='2026-06',pointCode='POINT_A',siteCode='SITE_A';
const months=Array.from({length:12},(_,i)=>'2026-'+String(i+1).padStart(2,'0'));
const scope={role:'manager',siteCode,pointCode,months,bonusMonth:month},agent={...scope,role:'agent'};
const rules=fixture.rules={assignments:[{siteCode}],products:{Z:'vodafone_0',C:'vodafone_credit'},revision:'live'};
const database=new DatabaseSync(':memory:');
database.exec("ATTACH ':memory:' AS application; CREATE TABLE application.settings(key TEXT,value TEXT)");
database.prepare('INSERT INTO application.settings VALUES(?,?)').run('distribution-rules-v1',JSON.stringify(rules));
for(const p of ['vodafone','digi']){
  const ledger=p+'_ledger',report=p+'_report';
  database.exec("ATTACH ':memory:' AS "+ledger+"; ATTACH ':memory:' AS "+report);
  database.exec('CREATE TABLE '+ledger+'.activation_meta(key TEXT,value TEXT); CREATE TABLE '+ledger+'.activation_imports(sha256,operator,row_count INTEGER,parser_version INTEGER,status)');
  database.exec('CREATE TABLE '+report+'.report_meta(key TEXT,value TEXT); CREATE TABLE '+report+'.details(provider,month,item_code,item_type,point_code,point_key,site,is_tr)');
  const record=['hash',p,2,1];
  database.prepare('INSERT INTO '+ledger+'.activation_imports VALUES(?,?,?,?,?)').run(...record,'complete');
  for(const [key,value] of Object.entries({schema_version:'3',facts_version:'3',generation:'gen'}))
    database.prepare('INSERT INTO '+ledger+'.activation_meta VALUES(?,?)').run(key,value);
  for(const [key,value] of Object.entries({version:'4',factsVersion:'3',sourceGeneration:'gen',sourceImports:JSON.stringify([record]),
    rules:JSON.stringify({...rules,revision:'old',products:{Z:'unmapped'}})}))
    database.prepare('INSERT INTO '+report+'.report_meta VALUES(?,?)').run(key,value);
}
function fact(provider='vodafone',point=pointCode,key='identity',site=siteCode,sku='Z',type='SIM',period=month,tr=1){
  database.prepare('INSERT INTO '+provider+'_report.details VALUES(?,?,?,?,?,?,?,?)').run(provider,period,sku,type,point,key,site,tr);
}
for(let i=0;i<5;i++)fact();
fact('vodafone',pointCode,'identity',siteCode,'C');
fact('vodafone',pointCode,'identity',siteCode,'Z','TELSIM');
fact('vodafone','OTHER','other');
fact('vodafone',pointCode,'other','OTHER','Z','SIM','2025-01');
fact('vodafone',pointCode,'other','OTHER','Z','SIM',month,0);
fact('digi','','');
let revision=1,reads=0,calculations=0,changed=false;
fixture.version=()=>revision.toString(16).padStart(64,'0');
fixture.runtime={engine:'postgresql',database:{read:fn=>fn({dialect:'postgresql',async query({kind,postgresql},values){
  assert.equal(kind,'read');
  assert.match(postgresql,/^SELECT\s/);
  assert.doesNotMatch(postgresql,/\b(users|clients|sales|orders|serial|customer|label|client_code|documents)\b/i);
  const statement=postgresql.replaceAll('COLLATE "C"','COLLATE BINARY')
    .replaceAll("value::jsonb - 'products'::text - 'revision'::text","json_remove(value,'$.products','$.revision')")
    .replace(/jsonb_array_elements_text\((\$\d)::jsonb\)/g,'value FROM json_each($1)')
    .replaceAll('value::jsonb','json(value)').replaceAll('jsonb_agg','json_group_array').replaceAll('jsonb_build_array','json_array');
  const rows=database.prepare(statement).all(Object.fromEntries(values.map((v,i)=>['$'+(i+1),v])));
  if(statement.includes(' AS ready'))return {rows:rows.map(r=>({ready:r.ready===1}))};
  reads++;
  if(changed)revision++;
  return {rows:rows.map(r=>({...r,identified:r.identified===1}))};
}})}};
let alter=()=>{};
fixture.ledger=({scope:sites,month:selection,preview})=>{
  calculations++;
  assert.deepEqual(sites,[siteCode]); assert.equal(selection,month);assert.equal(preview,false);
  const source={month,site:siteCode,pointCode,cui:'private',partner:'private',reason:'commercial'};
  const report=vodafoneBonusLedger({
    revision:'private',activation:[...Array(5).fill(source),{...source,pointCode:'OTHER'}],
    documents:[],portfolios:[],targets:[],coverage:[{month,sourceThrough:'2026-06-30',publishedOn:'2026-07-01'}]
  },sites,month);
  alter(report,report.points[0]);
  return report;
};

const deny=promise=>assert.rejects(promise,/Observer report unavailable/);
const [a,b,d]=await Promise.all([read(scope,'vodafone'),read(scope,'vodafone'),read(scope,'digi')]);
assert.equal(reads,1);
assert.deepEqual(a.totals,{total:7,sim:6,telsim:1,other:0,unassigned:0});
assert.deepEqual(a.productBreakdown,{zero:5,credit:1,packages:1,other:0,unknown:0});
assert.deepEqual(a.coveredMonths,[month]);assert.equal(a.monthly.length,12);
assert.equal(a.commissionCoverage,'outside_scope');assert.equal(a.totals.eligible,undefined);
assert.equal(d.available,false);assert.deepEqual(d.coveredMonths,[]);
assert.ok(d.monthly.every(m=>!m.reported));
assert.doesNotMatch(JSON.stringify([a,d]),/private|identity|POINT_A|SITE_A|pointCode|publication|revision|detail|customer|serial|order|partner|analysisDays/);
assert.deepEqual(a,b);a.totals.total=999;
assert.equal(b.totals.total,7);assert.deepEqual(await read(scope,'vodafone'),b);assert.equal(reads,1);
assert.deepEqual(await read(agent,'vodafone'),b);
await deny(bonus(agent));assert.equal(calculations,0);
assert.deepEqual(await bonus(scope),{month,sourceDate:'2026-07-01',rows:[{pointCode:'P1',sim0Bonus:2,totalBonus:null}]});
alter=(_,p)=>{p.topBonus=3;p.totalBonus=5;};
assert.equal((await bonus(scope)).rows[0].totalBonus,5);
for(alter of [
  r=>{r.points=[];},r=>r.points.push(r.points[0]),r=>{r.selectedMonth='2026-07';},
  r=>{r.months[0].publishedOn=null;},r=>{r.months[0].sourceThrough='2026-06-29';},
  (_,p)=>{p.partial=true;},(_,p)=>{p.sites[0].site='OTHER';},(_,p)=>{p.sim0Bonus=99;},
  (_,p)=>{p.topBonus=3;},()=>revision++
])await deny(bonus(scope));
alter=()=>{};
await deny(read(scope,'other'));
for(const patch of [{siteCode:'OTHER'},{pointCode:'MISSING'},{months:months.slice(1)},{role:'admin'}])
  await deny(read({...scope,...patch},'vodafone'));
for(const invalidate of [
  ()=>fact('vodafone',pointCode,'identity','OTHERSITE'),()=>fact('digi',pointCode,'other'),()=>fact('vodafone',pointCode,''),
  ()=>database.exec("DELETE FROM digi_report.details"),
  ()=>database.exec("UPDATE vodafone_ledger.activation_meta SET value='old' WHERE key='generation'"),
  ()=>database.exec("UPDATE vodafone_report.report_meta SET value='{}' WHERE key='rules'"),
  ()=>database.exec("UPDATE vodafone_ledger.activation_imports SET row_count=0"),
  ()=>database.exec("UPDATE digi_report.report_meta SET value='4' WHERE key='factsVersion'")
]){
  database.exec('SAVEPOINT failure');
  revision++;invalidate();
  await deny(read(scope,'digi'));await deny(bonus(scope));
  database.exec('ROLLBACK TO failure; RELEASE failure');
}
changed=true;revision++;await deny(read(scope,'vodafone'));
changed=false;revision++;fact('digi');
assert.equal((await read(scope,'digi')).totals.total,1);
database.close();delete globalThis.observerFixture;mock.timers.reset();
console.log('Observer projections passed (synthetic reporting sources, official ledger, point isolation and invalidation).');
