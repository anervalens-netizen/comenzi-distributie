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
