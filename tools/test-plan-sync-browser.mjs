// Real Chrome, React and IndexedDB with an isolated, synthetic HTTP service.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {browserFixture, waitFor} from './offline-browser-fixture.mjs';

const compiled = await build({
  stdin: {loader: 'tsx', resolveDir: process.cwd(), contents: `
    import {createRoot} from 'react-dom/client';
    import {PartnerPlanning} from './components/partner-planning';
    import {VodafoneFocusPanel} from './components/vodafone-focus';
    export * from './lib/client-api';
    export * from './lib/offline-work';
    export * from './lib/local-work';
    const root = createRoot(document.querySelector('main'));
    export const mount = () => root.render(<PartnerPlanning partners={[{id:'p', name:'Example'}]}
      catalogStatus="ready" onBack={()=>window.back=true} onOpen={id=>window.opened=id} refreshKey={0}/>);
    export const unmount = () => root.render(null);
    export const focus = revision => root.render(<VodafoneFocusPanel query="" reports={[{
      revision, territory:'sud', attributed:2, possibleStock:0, sites:[],
      months:[{month:'2026-10', coveredThrough:'2026-10-10', attributed:2, possibleStock:0}]
    }]}/>);
  `},
  bundle:true, write:false, format:'esm', platform:'browser', jsx:'automatic',
});
let mixed = true, revision = 2;
const server = createServer((req,res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/fixture.mjs') {
    res.setHeader('Content-Type','text/javascript');
    return res.end(compiled.outputFiles[0].text);
  }
  if (!url.pathname.startsWith('/api/')) {
    res.setHeader('Content-Type','text/html');
    return res.end('<!doctype html><main></main>');
  }
  res.setHeader('Content-Type','application/json');
  if (url.pathname === '/api/auth/session') return res.end(JSON.stringify({user:{id:'agent'}}));
  if (url.pathname === '/api/activations') {
    const row = {date:'2026-10-01', county:'AG', category:'zero3', kind:'attributed', site:'A'};
    return res.end(JSON.stringify({focus:{detail:{total:2, hasMore:false, rows:[
      {...row,id:'1',...(mixed ? {serial:'000000000000000001'} : {})},
      {...row,id:'2',clientCode:'Example',pointCode:'Point',document:{source:'erp',date:row.date,reference:'Ref'}}
    ]}}}));
  }
  if (req.method === 'PUT') {
    res.statusCode = 409;
    return res.end(JSON.stringify({error:'Conflict'}));
  }
  const week = url.searchParams.get('week');
  res.end(JSON.stringify({week,plans:[{date:week,stops:['p'],revision}],visits:[]}));
});

let browser;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser = await browserFixture('http://127.0.0.1:'+server.address().port);
  const {evaluate} = browser;
  await evaluate(`window.m = await import('/fixture.mjs'); await m.api('auth/session');
    const today = new Date(new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest'}).format(new Date())+'T12:00:00Z');
    today.setUTCDate(today.getUTCDate()-(today.getUTCDay()+6)%7);
    window.week=today.toISOString().slice(0,10);
    today.setUTCDate(today.getUTCDate()+1); window.other=today.toISOString().slice(0,10);
    window.queue = async draft => m.enqueue('agent','partner/planning','PUT',
      {date:week,stops:[],revision:1},{scope:'plans',id:week,value:draft});
    window.draft = () => m.readWork('agent','plans',week);
    window.replay = transport => m.replay('agent',transport,m.currentLocalWorkUserId);
    window.clickText = text => [...document.querySelectorAll('button')].find(b=>b.textContent===text)?.click();
    window.confirm=()=>{throw Error('Clean week unexpectedly asked for confirmation')};
    await queue({[week]:[]});
    await replay((p,method,body,id)=>m.networkApi(p,method,body,undefined,id,'agent'));
    m.mount();`);
  await waitFor(()=>evaluate("!!document.querySelector('.recovery-banner') && !!document.querySelector('.partner-day .primary')"),'blocked plan');
  revision = 3;
  await evaluate("clickText('Compară cu serverul')");
  await waitFor(()=>evaluate("document.body.innerText.includes('Folosește versiunea serverului')"),'plan comparison');
  await evaluate("clickText('Folosește versiunea serverului')");
  await waitFor(()=>evaluate("!document.querySelector('.recovery-banner') && !!document.querySelector('.partner-stop-name:enabled')"),'clean server plan');
  assert.deepEqual(await evaluate('await draft()'),{});
  assert.equal(await evaluate("const cached=await m.snapshot('agent','partner/planning?week='+week); cached.value.plans[0].revision"),3);
  assert.equal(await evaluate("!!document.querySelector('.partner-day .primary')"),false);
  assert.equal(await evaluate("document.querySelector('.partner-stop-name').click(); window.opened"),'p');
  assert.equal(await evaluate("document.querySelector('.planner-heading button').click(); window.back"),true);
  await evaluate('m.unmount()');
  await waitFor(()=>evaluate("!document.querySelector('.partner-planning')"),'closed planner');
  // A replay can complete in a different screen, with a newer edit in another tab.
  for (const newer of [false,true]) {
    const result = await evaluate(`await m.editPlanDay('agent',other,['p']);
      await m.editPlanDay('agent',week,[]);
      await queue({[week]:[]});
      await replay(async (_path,method)=>{
        if(method==='GET')return {plans:[]};
        if(${newer})await m.saveWork('agent','plans',week,{[week]:['p'],[other]:['p']});
        return {date:week,stops:[],revision:3};
      });
      const stored=await draft();
      [stored[week]??null,stored[other],(await m.pendingOperations('agent')).length]`);
    assert.deepEqual(result,[newer?['p']:null,['p'],0]);
  }
  assert.deepEqual(await evaluate(`await Promise.all([
    m.confirmPlanDay('agent',{date:week,stops:['p'],revision:4}),
    m.confirmPlanDay('agent',{date:other,stops:['p'],revision:5}),
  ]);(await m.snapshot('agent','partner/planning?week='+week)).value.plans.map(p=>p.revision).sort()`),[4,5]);
  for (mixed of [true,false]) {
    await evaluate(`m.focus('${mixed}')`);
    await waitFor(()=>evaluate("!!document.querySelector('.activation-trend-value') && !document.querySelector('.vodafone-focus section table')"),'Focus page');
    await evaluate("document.querySelector('.activation-trend-value').click()");
    await waitFor(()=>evaluate("!!document.querySelector('.vodafone-focus section tbody tr')"),'Focus rows');
    const [header,first,last] = await evaluate("[...document.querySelector('.vodafone-focus section table').rows].map(r=>[...r.cells].map(c=>c.textContent))");
    assert.equal(header.includes('ICCID'),mixed);
    assert.equal(first.length,header.length);
    assert.equal(last.length,header.length);
    if (mixed) assert.equal(last[header.indexOf('ICCID')],'—');
    assert.equal(last[header.indexOf('CIF / punct de lucru')],'Example · Point');
    assert.match(last[header.indexOf('Document')],/Ref$/);
  }
  console.log('PASS: planning conflict, closed-screen sync, newer edits, Focus columns');
} finally {
  await browser?.close();
  server.close();
}
