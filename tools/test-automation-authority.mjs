import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {randomUUID} from 'node:crypto';

const fixture={id:randomUUID(),role:'manager',name:'Test account',username:'test-automation',active:1,managerScope:'global'};
process.env.MOBIUP_EVA_USER_ID=fixture.id;
const compiled=await build({entryPoints:['lib/automation-authority.ts'],write:false,bundle:true,platform:'node',format:'esm'});
const api=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].contents).toString('base64'));
assert.equal(api.displayUser(fixture).name,'MobiPro Automatizări');
assert.equal(api.presentAccount(fixture).automation.registeredName,fixture.name);
const human={...fixture,id:randomUUID()};
assert.equal(api.presentAccount(human),human);
const check=(method,path,expected,headers={})=>{
  const req=new Request('http://localhost/api/'+path,{method,headers});
  assert.equal(api.automationRequestAllowed(req,fixture),expected,path);
  assert.equal(api.automationRequestAllowed(req,human),true);
  assert.equal(api.automationRequestAllowed(req,{...fixture,active:0}),false);
  assert.equal(api.automationRequestAllowed(req,{...fixture,managerScope:'assigned'}),false);
};
check('GET','auth/session',true);
check('POST','auth/logout',true);
check('GET','bootstrap',false);
check('POST','auth/password',false);
check('POST','orders',false);
check('GET','imports/jobs?kind=sales_agent&limit=2',true);
check('GET','imports/jobs?kind=sales_agent&limit=2&limit=2',false);
check('GET','imports/jobs',false);
const localToday=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Bucharest'}).format(new Date());
const closedDay=new Date(Date.parse(localToday+'T00:00:00Z')-86400000).toISOString().slice(0,10);
const zeroQuery='imports/zero-activity?kind=sales_agent&start='+closedDay.slice(0,7)+'-01&end='+closedDay;
check('GET',zeroQuery,true);
check('GET',zeroQuery+'&extra=1',false);
check('POST',zeroQuery,false);
check('GET',zeroQuery.replace('sales_agent','stock_tr'),false);
check('GET','activations?provider=digi&month=2026-03',true);
check('GET','activations?provider=digi&month=2026-03&scope=all',false);
for(const kind of ['sales_agent','sales_location','stock_tr','sim_sales_digi','sim_sales_vodafone','sim_activations_digi','sim_activations_vodafone']){
 for(const channel of ['browser','mail','eva'])check('POST','imports/jobs',channel==='eva',{'X-Import-Channel':channel,'X-Import-Kind':kind});
}
check('POST','imports/jobs',false,{'X-Import-Channel':'eva','X-Import-Kind':'unknown'});
const report={available:true,provider:'digi',month:'2026-03',totals:{total:42},details:['omitted'],operatorReported:{total:30,monthly:[{month:'2026-03',total:30,details:['omitted']},{month:'2026-02',total:12}]}};
const evidence=api.digiEvidence(report);
assert.equal(evidence.operatorReported.monthly.length,1);
assert.equal(evidence.operatorReported.monthly[0].total,30);
assert.equal(JSON.stringify(evidence).includes('omitted'),false);
console.log('Automation access, aggregation and presentation checks passed.');
