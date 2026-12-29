// Synthetic ledger, distribution and CRM slices for exercising the real workers.
import assert from 'node:assert/strict';
import {chmodSync,existsSync,readFileSync,readdirSync,readlinkSync,renameSync,symlinkSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const month='2026-01',date=month+'-02';
const rules={version:1,revision:'synthetic-scope',history:'all',products:{Z:'vodafone_0'},assignments:[
  {userId:'north',siteCode:'N',projectId:'vodafone_nord',territoryId:'nord_a',counties:['CV']},
  {userId:'south',siteCode:'S',projectId:'vodafone_sud',territoryId:'sud',counties:['AG']},
]};
const query={rules,policy:'manager',projects:['vodafone_nord','vodafone_sud','non_exclusiv'],months:[month],page:0,q:''};
const focus={territory:'sud',historicalSites:[],includeSerials:true};
const point=JSON.stringify(['Example','12345','P']);
const serial='123456789012345678';

export function activationTables(key,table,objects){
  const [provider,kind]=key.split('_');
  if(key==='application'){
    table('customers','id,warehouse_id,data,active integer',[['one','S','{"name":"Example"}',1]]);
    table('activation_portfolio_memberships','customer_id,warehouse_id',[['one','S']]);
    table('crm_directory_revision','id integer,revision integer',[[1,1]]);
    table('users','id,role,warehouse_id,site_code',[['south','agent','S','S']]);
    table('orders','id,user_id,status,kind,finalized_at,warehouse_id,number,payload',
      [['order','south','finalized','sim',date+'T12:00:00Z','S','REF',JSON.stringify({serials:[serial],client:{cui:'12345'}})]]);
  }else if(kind==='ledger'){
    const serial=provider==='digi'?'1234567890123456789':'123456789012345678';
    table('activation_meta','key,value',[['schema_version','3'],['facts_version','3'],['generation','one']]);
    table('activation_imports','id integer,sha256,operator,row_count integer,parser_version integer,status,source_kind,company,source_at,period_start,period_end',
      [[1,'hash',provider,1,2,'complete','operator',provider==='digi'?'Digi':'Vodafone',date,month+'-01',date]]);
    table('activation_observations','import_id integer,serial,activation_date,county,handset,raw_json',
      [[1,serial,date,'AG','',JSON.stringify({DEALER_NAME:'MOBIUP DISTRIBUTION SRL - CONSIGNATIE',SIM_TYPE:'FREE_SIM',FIRST_RECHARGE_VALUE:3})]]);
    table('activation_effective_movements','movement_id integer,company,provider,serial,imei,site,is_tr integer,movement_date,quantity integer,raw_json',
      [[1,provider==='digi'?'Digi':'MobiUp',provider,serial,serial,'S',1,date,1,'{}']]);
    objects.push({type:'index',name:'effective_imei',table:'activation_effective_movements',sql:'CREATE INDEX effective_imei ON activation_effective_movements(company,provider,imei)'});
  }else if(kind==='report'){
    table('report_meta','key,value',[['version','4'],['factsVersion','3'],['sourceGeneration','one'],['builtAt',date],['importedAt',date],
      ['sourceImports',JSON.stringify([['hash',provider,1,2]])],['rules',JSON.stringify(rules)]]);
    table('sites','site,label',[['S','South'],['N','North']]);
    table('dimension_monthly','id integer,provider,is_tr integer,site,item_type,county,handset,contradictory integer,count integer,last_date,month',
      [[1,provider,1,'S','SIM','AG','SIM Zero with Recharge >= 5E',0,1,date,month],[2,provider,1,'N','SIM','CV','',0,1,date,month]]);
    table('details','id integer,provider,is_tr integer,site,item_type,item_code,county,handset,contradictory integer,activation_date,month,point_key,client_code,point_code,company,label,reasons',
      [[1,provider,1,'S','SIM','Z','AG','SIM Zero with Recharge >= 5E',0,date,month,point,'12345','P','Example','Point','[]']]);
    for(const [name,columns] of [['detail_point','point_key'],['detail_company_scope','company,client_code']])
      objects.push({type:'index',name,table:'details',sql:'CREATE INDEX '+name+' ON details('+columns+')'});
    table('cohorts','id integer,provider,site,item_code,distribution_month,activated integer',[[1,provider,'S','Z',month,1]]);
  }else return false;
  return true;
}

export async function testActivationProjection({api,rows,keys,exported,revisions,cache}){
  const {requestBusinessReport:report,getBusinessProjection:project}=api;
  const activationKeys=['application','vodafone_ledger','vodafone_report','digi_ledger','digi_report','vodafone_focus'];
  let onAdmission;
  let held=false,contention=0,invalidManifest=false,restored=false,bulkRows=0;
  const sql={async read(read){
    let lock=false;
    try{return await read({dialect:'postgresql',async query({postgresql:text,kind},values){
      assert.equal(kind,'read');
      if(text.includes('pg_try_advisory_xact_lock')){
        if(held){contention++;return {rows:[{admitted:false}],changes:0};}
        held=lock=true;
        onAdmission?.();
      }
      const result=rows(text);
      if(restored && result[0]?.data_generation)return {rows:[{...result[0],data_generation:'11111111-2222-3333-4444-666666666666'}]};
      if(invalidManifest && text.includes('business_storage_manifest'))return {rows:[{...result[0],manifest_sha256:'0'.repeat(64)}]};
      if(bulkRows && text.includes('"history"."history_allocations"') && !text.includes('maximum_row_bytes')){
        const start=Number(values?.[0]??0),length=Math.min(bulkRows-start,Number(text.match(/LIMIT ([0-9]+)/)[1]));
        return {rows:Array.from({length},(_,i)=>({id:start+i+1,payload:'x'.repeat(900)}))};
      }
      return {rows:result,changes:0};
    }});}finally{if(lock)held=false;}
  }};
  api.setRuntime({schemas:Object.fromEntries(keys.map(key=>[key,key])),database:sql});
  process.env.MOBIUP_PG_PROJECTION_DIR=cache;
  exported.clear();
  const subset=()=>project(undefined,'activations');
  const stage=()=>project(undefined,'sim-stage');
  const first=subset();
  assert.equal(first,subset());
  const slim=await first;
  assert.deepEqual([...exported],activationKeys);
  assert.equal('historyGeneration' in slim,false);
  assert.equal('state' in slim,false);
  const seed=await stage();
  assert.equal('historyGeneration' in seed,false);
  assert.equal(seed.directory,slim.directory);
  assert.deepEqual(seed.components.map(item=>item.key),activationKeys);
  await assert.rejects(report('sales-view',[],seed),/complete business projection/);
  assert.deepEqual(readdirSync(slim.directory).sort(),['activation-report.sqlite','activations.sqlite','digi','mobiup.sqlite','ready.json','vodafone-focus-evidence.sqlite']);
  assert.deepEqual(readdirSync(join(slim.directory,'digi')).sort(),['activation-report.sqlite','activations.sqlite']);
  await assert.rejects(report('sales-view',[],slim),/complete business projection/);
  // A partially restored subset cannot be trusted, but its missing receipt
  // must not block the full profile or evict the current components.
  const receipt=join(slim.directory,'ready.json'),saved=join(cache,'saved');
  renameSync(receipt,saved);
  await assert.rejects(subset(),/Incomplete activation collection/);
  await assert.rejects(stage(),/Incomplete activation collection/);
  const old=new Date(Date.now()-3600000);
  utimesSync(slim.directory,old,old);
  const full=await project();
  renameSync(saved,receipt);
  assert.notEqual(slim.directory,full.directory);
  assert.equal(slim.version,full.version);
  assert.deepEqual(seed.state,full.state);
  assert.equal(seed.publicationDirectory,full.directory);
  assert.equal(slim.publicationDirectory,full.directory);
  // A different publisher can complete the subset just before this reader
  // obtains the lock. Reopen its receipt, including all integrity checks.
  for(const broken of [false,true]){
    renameSync(slim.directory,saved);
    onAdmission=()=>{
      onAdmission=undefined;
      renameSync(saved,slim.directory);
      if(broken)renameSync(receipt,saved);
    };
    if(broken){
      await assert.rejects(stage(),/Incomplete activation collection/);
      renameSync(saved,receipt);
    }else assert.deepEqual((await stage()).components,seed.components);
    assert.equal(onAdmission,undefined);
  }
  const parity=async(operation,args)=>{
    const reference=await report(operation,args,full);
    assert.deepEqual(await report(operation,args),reference);
    return reference;
  };
  const activation=(provider,sites,extra={})=>parity('activations',[month,sites,provider,{...query,...extra}]);
  assert.equal((await activation('digi',null)).operatorReported.total,1);
  assert.equal((await activation('digi',['S'])).totals.total,1);
  assert.equal((await activation('vodafone',[])).totals.total,0);
  assert.equal((await activation('vodafone',['S'],{policy:'south',projects:['vodafone_sud']})).sites[0].site,'S');
  assert.equal((await activation('vodafone',null,{view:'partners'})).partners.rows.length,1);
  assert.equal((await activation('vodafone',null,{view:'detail',point})).detail.total,1);
  assert.equal((await activation('vodafone',null,{view:'export',company:JSON.stringify(['Example','12345'])})).detail.total,1);
  assert.equal((await activation('vodafone',['S'],{analysisLimit:2})).analysisDays.length,1);
  const totals=await activation('vodafone',null,{focusSummaries:[],progressiveTotals:true});
  assert.equal(totals.totals.total,2);
  const panels=await activation('vodafone',null,{focusSummaries:[focus],returnFocusCards:true});
  assert.equal(panels.focusCards.length,1);
  const cards=await activation('vodafone',null,{focusSummaries:[focus],returnFocusCards:true,focusCardsOnly:true});
  assert.equal(cards.focusCards.length,1);
  const detail=await activation('vodafone',null,{focus});
  assert.equal(detail.available,true);
  const workbook=await activation('vodafone',null,{focus:{...focus,exportAll:true},revision:detail.focus.revision});
  assert.ok(workbook.focusWorkbook);
  const input={userId:'manager',profileVersion:'1',role:'manager',managerScope:'global',month,sites:null,
    scope:{selected:['S'],owned:null},crmRevision:1,showDigi:true,sort:'label',direction:'asc',selectionParams:[null,null,null],
    query:{...query,view:'partners',todayWindow:{from:month+'-01',to:date}}};
  const combined=await parity('combined-activations',[input,0]);
  assert.equal(combined.operators.vodafone.available,true);
  assert.equal(combined.operators.digi.available,true);
  assert.ok(combined.partners.rows.length);
  const own=await parity('combined-activations',[{...input,sites:['N'],scope:{selected:['S'],owned:['N']}},0]);
  assert.equal(own.partners.rows.length,0);
  await assert.rejects(report('combined-activations',[{...input,crmRevision:2},0]),api.ActivationPartnerProjectionChanged);

  // After restart, two profiles must share one physical scan per component.
  const components=join(cache,'components');
  for(const name of readdirSync(components))unlinkSync(join(components,name,'verification.json'));
  let scans=0;
  const checks=api.ProjectionChecks.prototype,original=checks.check;
  checks.check=async function(path){scans++;return original.call(this,path);};
  try{
    const [a,b]=await Promise.all([subset(),project()]);
    assert.equal(a.directory,slim.directory);
    assert.equal(b.directory,full.directory);
    assert.equal(scans,9);
  }finally{checks.check=original;}

  // Neither a corrupt receipt nor a missing/swapped report may become 'no data'.
  const text=readFileSync(receipt,'utf8');
  const corrupt={...JSON.parse(text),profile:'other'};
  chmodSync(receipt,0o600);writeFileSync(receipt,JSON.stringify(corrupt));
  await assert.rejects(subset(),/Invalid reporting collection/);
  await assert.rejects(stage(),/Invalid reporting collection/);
  writeFileSync(receipt,text);chmodSync(receipt,0o400);
  const path=join(slim.directory,'activation-report.sqlite'),target=readlinkSync(path);
  renameSync(target,saved);
  await assert.rejects(report('combined-activations',[input,0]),/ENOENT|missing/);
  renameSync(saved,target);unlinkSync(path);
  await assert.rejects(report('activations',[month,['S'],'vodafone',query]),/ENOENT/);
  symlinkSync(join(slim.directory,'digi','activation-report.sqlite'),path);
  await assert.rejects(subset(),/Invalid activation collection/);
  unlinkSync(path);symlinkSync(target,path);
  const pointer=join(slim.directory,'current');
  symlinkSync(full.directory,pointer);
  await assert.rejects(subset(),/Invalid activation collection/);
  unlinkSync(pointer);
  for(const extra of ['sales.sqlite','digi/activation-report.sqlite-wal']){
    const unexpected=join(slim.directory,extra);
    symlinkSync(join(full.directory,'sales.sqlite'),unexpected);
    await assert.rejects(subset(),/Invalid activation collection/);
    unlinkSync(unexpected);
  }
  invalidManifest=true;
  await assert.rejects(subset(),/source state is not admitted/);
  await assert.rejects(stage(),/source state is not admitted/);
  invalidManifest=false;

  // Change a source outside the profile. The global publication fence still
  // changes and rejects the pinned report without materializing unrelated data.
  const bump=key=>{const row=revisions.find(r=>r.source_key===key);row.revision=String(Number(row.revision)+1);};
  exported.clear();bump('history');
  const refreshed=await stage();
  assert.notEqual(refreshed.state.revisions.history,seed.state.revisions.history);
  assert.notEqual(refreshed.directory,seed.directory);
  assert.deepEqual(refreshed.components,seed.components);
  assert.equal(exported.size,0);
  const args=[month,['S'],'digi',query];
  await assert.rejects(report('activations',args,full),/source changed/);
  const changed=await report('activations',args);
  assert.notEqual(changed.publication,full.version);
  assert.equal(changed.totals.total,1);
  assert.equal(exported.size,0);

  // Cold mixed publishers contend for the existing advisory lock. The full
  // projection alone must materialize history, and must never reuse the subset.
  // A stale subset missing its marker must not block a new publication.
  renameSync(receipt,saved);
  bump('digi_report');
  const a=subset(),b=project();
  assert.equal(subset(),a);assert.equal(project(),b);assert.notEqual(a,b);
  const [next,complete]=await Promise.all([a,b]);
  renameSync(saved,receipt);
  assert.equal(next.version,complete.version);
  assert.equal(complete.components.length,9);
  assert.equal(next.publicationDirectory,complete.directory);
  assert.ok(contention>0);
  assert.deepEqual(exported,new Set(['digi_report','history']));
  // A full publication starting first must not absorb a reduced request.
  const priorContention=contention;
  bump('application');
  const [whole,reduced]=await Promise.all([project(),subset()]);
  assert.ok(contention>priorContention);
  assert.equal(whole.directory,reduced.publicationDirectory);
  assert.equal(whole.version,reduced.version);
  assert.notEqual(whole.directory,reduced.directory);

  // Check routing from the public runtime itself, not just the builder.
  process.env.MOBIUP_PG_PROJECTION_DIR=cache+'-combined';
  exported.clear();
  assert.deepEqual(await report('combined-activations',[input,0]),combined);
  assert.deepEqual([...exported],activationKeys);

  // A restored source may have identical revision numbers but a different
  // database generation. Never join it to the old component set.
  // The recent collection can still have readers using an older component.
  // A truncated list is no basis for reclaiming that file.
  const before=await subset(),oldReceipt=join(before.directory,'ready.json');
  const malformed=JSON.parse(readFileSync(oldReceipt,'utf8'));
  const protectedFile=malformed.components[0].path;
  utimesSync(join(protectedFile,'..'),old,old);
  malformed.components=[];
  chmodSync(oldReceipt,0o600);writeFileSync(oldReceipt,JSON.stringify(malformed));chmodSync(oldReceipt,0o400);
  await assert.rejects(subset(),/Invalid reporting collection/);
  await assert.rejects(stage(),/Invalid reporting collection/);
  restored=true;exported.clear();
  const afterRestore=await report('activations',args);
  assert.notEqual(afterRestore.publication,whole.version);
  assert.equal(afterRestore.totals.total,1);
  assert.deepEqual([...exported],activationKeys);
  assert.ok(existsSync(oldReceipt));
  assert.ok(existsSync(protectedFile));
  restored=false;

  // Optional local measurement. Same synthetic source, separate cold roots,
  // real SQLite exports, worker and publication checks. No timing-based gate.
  if(process.env.MEASURE_ACTIVATION_PROJECTION==='1'){
    bulkRows=16384;
    for(const mode of ['full','activations','activations','full']){
      process.env.MOBIUP_PG_PROJECTION_DIR=cache+'-'+mode+'-'+performance.now();
      exported.clear();
      const start=performance.now();
      const source=mode==='full'?await project():undefined;
      const result=await report('activations',args,source);
      const ms=Math.round(performance.now()-start);
      assert.equal(result.totals.total,1);assert.equal(result.publication,whole.version);
      assert.equal(exported.size,mode==='full'?9:6);
      console.log(JSON.stringify({mode,ms,bulkRows,exported:[...exported]}));
    }
  }
  console.log('PASS activation-only projections, scoped report parity, publication identity, failures and concurrent builds');
}
