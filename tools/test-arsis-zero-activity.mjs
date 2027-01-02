import assert from 'node:assert/strict';
import {build} from 'esbuild';
const compiled=await build({entryPoints:['lib/arsis-zero-activity.ts'],write:false,bundle:true,platform:'node',format:'esm'});
const api=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].contents).toString('base64'));
const now=new Date('2027-01-02T08:00:00Z');
const params=(kind,start='2027-01-01',end='2027-01-01')=>new URLSearchParams({kind,start,end});
for(const [kind,table] of [['sales_agent','sales.sales_rows'],['sales_location','history.history_rows'],['sim_sales_digi','digi_ledger.activation_movements'],['sim_sales_vodafone','vodafone_ledger.activation_movements']]){
  const p=api.zeroActivityPeriod(params(kind),now);
  assert.deepEqual(p,{kind,start:'2027-01-01',end:'2027-01-01'});
  const simulate=(rows)=>({dialect:'postgresql',query:async (q,v)=>{
    assert.equal(q.kind,'read');assert.ok(q.postgresql.includes(table));assert.deepEqual(v,['2027-01-01','2027-01-01']);
    return {rows,changes:0};
  }});
  assert.equal((await api.inspectZeroActivity(simulate([{rows:'0'}]),p)).verified,true);
  assert.equal((await api.inspectZeroActivity(simulate([{rows:'2'}]),p)).verified,false);
  await assert.rejects(api.inspectZeroActivity(simulate([]),p));
  await assert.rejects(api.inspectZeroActivity({...simulate([{rows:'0'}]),dialect:'sqlite'},p));
}
assert.equal(api.zeroActivityPeriod(params('stock_tr'),now),null);
assert.equal(api.zeroActivityPeriod(params('sales_agent','2026-12-01','2027-01-01'),now),null);
assert.equal(api.zeroActivityPeriod(params('sales_agent','2027-01-01','2027-01-02'),now),null);
assert.equal(api.zeroActivityPeriod(params('sales_agent','2026-12-01','2026-12-31'),now),null);
const extra=params('sales_agent');extra.append('kind','sales_location');
assert.equal(api.zeroActivityPeriod(extra,now),null);
console.log('PASS narrow closed month interval, fixed destination tables, zero actual rows, positive/unknown fails.');

const period=api.zeroActivityPeriod(params('sales_agent'),now);
const terminal={kind:'sales_agent',state:'failed',phase:'preview',receipt:null,error:{code:'validation_failed'},source:{date_start:'2027-01-01',date_end:'2027-01-01'}};
const old={kind:'sales_agent',state:'completed',phase:'commit',receipt:{},source:{date_start:'2026-12-01',date_end:'2026-12-31'}};
assert.equal(await api.inspectZeroJournal(period,async cursor=>cursor ? {jobs:[terminal],next_cursor:null} : {jobs:Array(100).fill(old),next_cursor:'older'}),true);
assert.equal(await api.inspectZeroJournal(period,async cursor=>cursor ? {jobs:[{...terminal,state:'queued',created_at:'2026-12-01'}],next_cursor:null} : {jobs:[old],next_cursor:'older'}),false);
assert.equal(await api.inspectZeroJournal(period,async()=>({jobs:[{...terminal,phase:'commit'}],next_cursor:null})),false);
await assert.rejects(api.inspectZeroJournal(period,async()=>({jobs:[old],next_cursor:'same'})));
await assert.rejects(api.inspectZeroJournal(period,async()=>({jobs:[{...terminal,source:{}}],next_cursor:null})));
console.log('PASS full internal journal coverage and old future-dated/failed-commit conflicts.');
