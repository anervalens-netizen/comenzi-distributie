import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const chrome=process.env.CHROME_BIN||'/usr/bin/google-chrome';
const password=randomBytes(20).toString('base64url');

// This scenario modifies accounts, inventory, plans and visit history. Seed a
// new standalone instance for each run, even when the stock QA server is up.
function seed(db) {
  const salt=randomBytes(16).toString('hex');
  const hash='scrypt:'+salt+':'+scryptSync(password,salt,32,{N:32768,r:8,p:3,maxmem:40*1024*1024}).toString('hex');
  const addUser=db.prepare('INSERT INTO users (id,username,name,role,manager_scope,warehouse_id,password_hash,must_change_password,warehouse_name,site_code) VALUES (?,?,?,?,?,?,?,0,?,?)');
  for(const [id,role,warehouse,name,site] of [
    ['stock-manager','manager',null,'Manager QA',''],
    ['stock-agent','agent','g-5','GESTIUNE TR Bucuresti 01 Agent Exemplu','1138'],
    ['stock-agent2','agent','g-3','GESTIUNE TR Bacau 02','1158'],
  ])addUser.run(id,id,name,role,role==='manager'?'global':'assigned',warehouse,hash,name,site);
  const stock={warehouseId:'g-5',importedAt:new Date().toISOString(),filename:'stock.xls',
    rows:[{code:'DEMOACC2',name:'Produs A',quantity:12},{code:'ERP-ONLY',name:'Produs doar ERP',quantity:0}]};
  db.prepare("INSERT INTO settings (key,value) VALUES ('agent-stock-v1',?)").run(JSON.stringify({
    warehouses:{'g-5':stock},mappings:{},history:[],
  }));
  for(const id of ['browser-ph-located','browser-ph-unlocated']){
    const point={id,warehouseId:'g-5',warehouseIds:['g-5'],name:id,cui:'TEST-PH',address:'Strada Test 1',city:'București',county:'București',route:'browser'};
    db.prepare('INSERT INTO customers(id,warehouse_id,data,active) VALUES(?,?,?,1)').run(id,'g-5',JSON.stringify(point));
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM partner_day_plans').get().n,0,'Expected a fresh planning fixture');
}

async function removeFixture(directory) {
  // A Chrome utility process can finish a profile write after the main
  // process exits. Retry the whole directory and fail if anything remains.
  for(let attempt=0;;attempt++){
    try { await rm(directory,{recursive:true,force:true}); return; }
    catch(error) {
      if(attempt>=8||!['ENOTEMPTY','EBUSY','EPERM'].includes(error.code))throw error;
      await sleep(100*(attempt+1));
    }
  }
}

async function stopChild(child) {
  if(!child?.pid||child.exitCode!==null||child.signalCode!==null)return;
  const exited=new Promise(done=>child.once('exit',done));
  child.kill();
  const watchdog=setTimeout(()=>child.kill('SIGKILL'),3000);
  try{await exited;}finally{clearTimeout(watchdog);}
}

assert.equal(JSON.parse(readFileSync('resources/resource-mode.json','utf8')).mode,'synthetic');
mkdirSync('work',{recursive:true});
const host='127.0.0.1';
const probe=createServer();
await new Promise((done,reject)=>probe.once('error',reject).listen(0,host,done));
const serverPort=probe.address().port;
await new Promise(done=>probe.close(done));
const origin='http://'+host+':'+serverPort;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let checks=0;
const check=(value,label)=>{assert.ok(value,label);checks++;};

async function loginApi(username='stock-agent'){
  const response=await fetch(`${origin}/api/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password})});
  assert.equal(response.status,200,'Browser QA agent login precondition');
  return response.headers.get('set-cookie').split(';')[0];
}
async function api(path,cookie,method='GET',body){
  const options={method,headers:{Cookie:cookie}};
  if(body){options.headers['Content-Type']='application/json';options.body=JSON.stringify(body);}
  const response=await fetch(`${origin}/api/${path}`,options);
  const data=await response.json();
  assert.ok(response.ok,`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
  return data;
}
class Cdp {
  constructor(socket){this.socket=socket;this.nextId=1;this.pending=new Map();socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.method==='Page.javascriptDialogOpening'&&message.params.type==='beforeunload'&&this.acceptBeforeUnload){this.acceptBeforeUnload=false;void this.send('Page.handleJavaScriptDialog',{accept:true}).catch(error=>console.error(error.message));return;}if(message.method==='Page.loadEventFired')this.acceptBeforeUnload=false;if(!message.id)return;const pending=this.pending.get(message.id);if(!pending)return;this.pending.delete(message.id);clearTimeout(pending.timer);if(message.error)pending.reject(new Error(message.error.message));else pending.resolve(message.result);});}
  send(method,params={}){if(method==='Page.reload')this.acceptBeforeUnload=true;return new Promise((resolve,reject)=>{const id=this.nextId++;const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`CDP timeout: ${method} ${String(params.expression||'').slice(0,350)}`));},method==='Page.navigate'?45000:15000);this.pending.set(id,{resolve,reject,timer});this.socket.send(JSON.stringify({id,method,params}));});}
  async evaluate(expression){const result=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw new Error(result.exceptionDetails.text||'Browser evaluation failed');return result.result?.value;}
}
async function waitFor(fn,label,attempts=80){
  let last;
  for(let i=0;i<attempts;i++){try{last=await fn();if(last)return last;}catch(error){if(String(error.message).startsWith('CDP timeout:'))throw error;last=error;}await sleep(100);}
  throw new Error(`Timeout: ${label}${last instanceof Error?` (${last.message})`:''}`);
}
async function connectPage(port){
  const page=await fetch(`http://127.0.0.1:${port}/json/new?${origin}`,{method:'PUT'}).then(r=>r.json());
  const socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const cdp=new Cdp(socket);await cdp.send('Runtime.enable');await cdp.send('Page.enable');await cdp.send('Page.navigate',{url:origin});await waitFor(()=>cdp.evaluate(`location.origin===${JSON.stringify(origin)}&&document.readyState==='complete'`),'initial page load');return {cdp,socket};
}
async function clickTab(cdp,label){
  const encoded=JSON.stringify(label);
  await waitFor(()=>cdp.evaluate(`[...document.querySelectorAll('[role="tab"]')].some(node=>node.textContent?.includes(${encoded}))`),`tab ${label} to render`);
  const clicked=await cdp.evaluate(`(()=>{const tab=[...document.querySelectorAll('[role="tab"]')].find(node=>node.textContent?.includes(${encoded}));if(!tab)return false;tab.click();return true;})()`);
  check(clicked,`Tab ${label} exists and can be activated`);await sleep(120);
}
function syntheticDraftCui(id){
  const root=String(1000000+(Number.parseInt(id.replace(/-/g,'').slice(0,8),16)%8000000));
  const n=root.padStart(9,'0'),sum=Array.from(n,d=>Number(d)).reduce((t,d,i)=>t+d*Number('753217532'[i]),0);
  return root+(((sum*10%11)%10+1)%10);
}
async function fillPartner(cdp,company){
  const id=await cdp.evaluate("document.querySelector('[name=requestId]').value");
  const cui=syntheticDraftCui(id);
  const mode=await cdp.evaluate("document.querySelector('[name=onboardingMode]').value");
  if(mode!=='new-company'){
    const selected=await cdp.evaluate("(()=>{const b=[...document.querySelectorAll('.partner-paths button')].find(x=>x.textContent.includes('Firmă NOUĂ'));if(!b||b.disabled)return false;b.click();return true;})()");
    check(selected,'QA path selection available');
    await waitFor(()=>cdp.evaluate("document.querySelector('[name=onboardingMode]').value==='new-company'"),'QA new-company path selected');
  }
  await cdp.evaluate(`(()=>{const values={company:${JSON.stringify(company)},location:'Bucuresti',cui:${JSON.stringify(cui)},storeType:'MAGAZIN',contact:'QA',phone:'0700000000',email:'',address:'Strada QA 1',county:'Bucuresti'};for(const [key,value] of Object.entries(values)){const input=document.querySelector('[name="'+key+'"]');if(input instanceof HTMLInputElement&&input.value!==value){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));}}return true;})()`);
}
async function newPartner(cdp){
  const oldId=await cdp.evaluate("document.querySelector('[name=requestId]').value");
  await cdp.evaluate("window.confirm=()=>true;[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Cerere nouă')).click()");
  return waitFor(()=>cdp.evaluate(`document.querySelector('[name=requestId]').value!==${JSON.stringify(oldId)}&&document.querySelector('[name=requestId]').value`),'new request ID');
}
const directory=mkdtempSync(join(tmpdir(),'comenzi-remediations-'));
let server,chromeProcess,db,socket;
try {
  server=spawn(process.execPath,['dist/standalone/server.js'],{
    env:{PATH:process.env.PATH,HOST:host,PORT:String(serverPort),MOBIUP_DATA_DIR:directory,NODE_ENV:'production'},
    stdio:['ignore','ignore','inherit'],
  });
  let serverError;
  server.on('error',error=>{serverError=error;});
  await waitFor(async()=>{
    if(serverError)throw serverError;
    if(server.exitCode!==null||server.signalCode!==null)throw new Error('Standalone server exited');
    return (await fetch(origin+'/api/bootstrap',{signal:AbortSignal.timeout(2000)})).ok;
  },'isolated standalone server');
  db=new DatabaseSync(join(directory,'mobiup.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  seed(db);
  const cookie=await loginApi();
  const globalCookie=await loginApi('stock-manager'),regionalUsername=`browser-${randomUUID()}`;
  await api('admin/managers',globalCookie,'POST',{name:'Browser regional QA',username:regionalUsername,password,agentIds:['stock-agent']});
  await api('admin/manager-mail',await loginApi(regionalUsername),'PUT',{partner:'browser@example.invalid'});
  const inventoryA=(await api('inventory',cookie,'POST',{id:randomUUID(),warehouseId:'g-5',scope:'all',value:''})).inventory;
  await sleep(10);
  await api('inventory',cookie,'POST',{id:randomUUID(),warehouseId:'g-5',scope:'product',value:'DEMOACC2'});
  const deletedDraft=(await api('orders',cookie,'POST',{id:randomUUID(),kind:'combined',agentId:'stock-agent'})).order;
  const located=(await api('partner/portfolio/browser-ph-located',cookie)).partner;
  await api('partner/portfolio/browser-ph-located',cookie,'PATCH',{...located,latitude:44.43,longitude:26.1,positionSource:'manual',positionAccuracy:null});
  db.prepare("UPDATE partner_profiles SET position_source='geocoding',position_provider='geoapify',position_metadata=? WHERE customer_id='browser-ph-located'").run(JSON.stringify({positionQuality:'street_approximate'}));
  check((await api('partner/portfolio/browser-ph-located',cookie)).partner.positionQuality==='street_approximate','API exposes approximation quality');
  const stalePartnerId=randomUUID();
  const profile=join(directory,'chrome');
  chromeProcess=spawn(chrome,['--headless=new','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage','--no-sandbox','--no-first-run','--no-default-browser-check','--remote-debugging-port=0',`--user-data-dir=${profile}`,origin],{stdio:['ignore','ignore','pipe']});
  let chromeError,chromeStderr='';
  chromeProcess.on('error',error=>{chromeError=error;});
  chromeProcess.stderr.on('data',chunk=>{chromeStderr=(chromeStderr+chunk.toString()).slice(-8000);});
  let port;
  const deadline=Date.now()+30000;
  while(!port&&Date.now()<deadline){
    if(chromeError||chromeProcess.exitCode!==null||chromeProcess.signalCode!==null)throw new Error(`Chrome failed (${chrome}): ${chromeError?.message||chromeProcess.exitCode||chromeProcess.signalCode}\n${chromeStderr}`);
    try{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split(/\r?\n/)[0]);}catch{}
    if(!port)await sleep(100);
  }
  if(!port)throw new Error(`Timeout: Chrome DevTools port (${chrome})\n${chromeStderr}`);
  const connected=await connectPage(port);const cdp=connected.cdp;socket=connected.socket;
  const login=await cdp.evaluate(`fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'stock-agent',password:${JSON.stringify(password)}})}).then(async r=>({ok:r.ok,status:r.status}))`);
  check(login?.ok,'Browser session login succeeds');await cdp.send('Page.reload',{ignoreCache:true});
  const agentOrdersSelected="(()=>{const active=[...document.querySelectorAll('.main-nav [role=tab]')].find(node=>node.getAttribute('aria-selected')==='true');return active?.textContent?.includes('Comenzi')===true;})()";
  await waitFor(()=>cdp.evaluate(agentOrdersSelected),'authenticated agent application with Comenzi selected');
  check(await cdp.evaluate(agentOrdersSelected),'Agent defaults to Comenzi after login');
  let failedGlyphs=0;
  const interceptGlyph=event=>{
    const message=JSON.parse(event.data);
    if(message.method!=='Fetch.requestPaused')return;
    const first=failedGlyphs===0;
    if(first)failedGlyphs++;
    void cdp.send(first?'Fetch.failRequest':'Fetch.continueRequest',first?{requestId:message.params.requestId,errorReason:'Failed'}:{requestId:message.params.requestId}).catch(error=>console.error(error.message));
  };
  socket.addEventListener('message',interceptGlyph);
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:'*tiles.openfreemap.org/fonts/*',requestStage:'Request'}]});
  await clickTab(cdp,'Parteneri');
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.partner-card').length>0&&Number(document.querySelector('.partner-map')?.dataset.renderedPoints)>0"),'portfolio list and real WebGL point',200);
  await waitFor(()=>failedGlyphs===1,'one real basemap glyph request fails',100);
  await sleep(4500);
  check(await cdp.evaluate("!document.querySelector('.partner-map-status[role=alert]')"),'transient glyph failure recovers after the bounded retry without a persistent warning');
  await cdp.send('Fetch.disable');socket.removeEventListener('message',interceptGlyph);
  await clickTab(cdp,'Comenzi');await clickTab(cdp,'Parteneri');
  await waitFor(()=>cdp.evaluate("Number(document.querySelector('.partner-map')?.dataset.renderedPoints)>0"),'map remount after transient resource failure',180);
  let failedTiles=0;
  const interceptTiles=event=>{
    const message=JSON.parse(event.data);
    if(message.method!=='Fetch.requestPaused')return;
    failedTiles++;
    void cdp.send('Fetch.failRequest',{requestId:message.params.requestId,errorReason:'Failed'}).catch(error=>console.error(error.message));
  };
  socket.addEventListener('message',interceptTiles);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  // The provider's current style may use its backup vector source. Inject the
  // same real tile outage on both published routes, without intercepting fonts.
  await cdp.send('Fetch.enable',{patterns:['planet','backup_planet'].map(source=>({urlPattern:'*tiles.openfreemap.org/'+source+'/*',requestStage:'Request'}))});
  await cdp.evaluate("document.querySelector('.maplibregl-ctrl-zoom-out').click()");await sleep(450);
  await cdp.evaluate("document.querySelector('.maplibregl-ctrl-zoom-out').click()");
  await waitFor(()=>failedTiles>0,'post-load basemap requests intercepted',120);
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-map-status[role=alert]')?.textContent.includes('Harta poate fi incompletă')"),'persistent post-load basemap outage exposes retry',120);
  check(await cdp.evaluate("document.querySelectorAll('.partner-card').length>0"),'list remains usable during persistent map resource failure');
  await cdp.send('Fetch.disable');socket.removeEventListener('message',interceptTiles);
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:false});
  await cdp.evaluate("document.querySelector('.partner-map-status[role=alert] button').click()");
  await waitFor(()=>cdp.evaluate("Number(document.querySelector('.partner-map')?.dataset.renderedPoints)>0&&!document.querySelector('.partner-map-status[role=alert]')"),'retry restores real basemap and customer layers after outage',180);checks++;
  check(await cdp.evaluate("document.querySelector('.partner-hub').innerText.includes('Fără poziție')"),'Unlocated points remain explicitly labelled');
  await cdp.evaluate("(()=>{const input=document.querySelector('.partner-filters input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'browser-ph');input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.partner-card').length===2"),'partner search by name');checks++;
  for(const width of [390,768,1440]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width===390});await sleep(150);
    check(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),`Partner Hub has no document overflow at ${width}px`);
    const capture=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync(`work/partner-hub-${width}.png`,Buffer.from(capture.data,'base64'));
  }
  check(await cdp.evaluate("document.querySelector('.partner-hub').innerText.includes('Aproximativ · pe stradă')"),'Approximate street pin has an explicit list label');
  await waitFor(()=>cdp.evaluate("Number(document.querySelector('.partner-map')?.dataset.renderedApproximate)>0"),'approximate point rendered by WebGL'); checks++;
  // Real MapLibre worker/WebGL stress: 25k features, not DOM markers or a library mock.
  await cdp.evaluate(`(() => {
    window.__mapBaseFetch=window.fetch;
    const fixture={type:'FeatureCollection',features:Array.from({length:25000},(_,i)=>({type:'Feature',id:'stress-'+i,geometry:{type:'Point',coordinates:[21+(i%250)/40,44+Math.floor(i/250)/35]},properties:{id:'stress-'+i,name:'Map stress '+i,approximate:i%3===0}}))};
    window.fetch=async (...args)=>{
      const url=String(args[0]);
      if(url.startsWith('/api/partner/map?')&&url.includes('q=map-stress')){
        if(url.includes('q=map-stress-slow'))await new Promise(r=>setTimeout(r,1200));
        return new Response(JSON.stringify(fixture),{status:200,headers:{'Content-Type':'application/json'}});
      }
      return window.__mapBaseFetch(...args);
    };
    window.__setMapQuery=value=>{const input=document.querySelector('.partner-filters input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));};
    window.__mapStartedAt=performance.now();window.__setMapQuery('map-stress');
  })()`);
  await waitFor(()=>cdp.evaluate("Number(document.querySelector('.partner-map')?.dataset.featureCount)===25000&&Number(document.querySelector('.partner-map')?.dataset.renderedClusters)>0"),'25k points clustered by real worker/WebGL',250);
  const stress=await cdp.evaluate("({points:Number(document.querySelector('.partner-map').dataset.featureCount),clusters:Number(document.querySelector('.partner-map').dataset.renderedClusters),domMarkers:document.querySelectorAll('.maplibregl-marker').length,loadMs:Math.round(performance.now()-window.__mapStartedAt)})");
  check(stress.domMarkers===0&&stress.clusters>0,'25k points use cluster layers with no per-partner DOM markers');
  for(const width of [390,768,1440]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width===390}); await sleep(250);
    check(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),`25k map no overflow at ${width}px`);
    const image=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync(`work/maplibre-25k-${width}.png`,Buffer.from(image.data,'base64'));
  }
  await cdp.evaluate("document.querySelector('.maplibregl-ctrl-zoom-in').click()"); await sleep(600);
  check(await cdp.evaluate("!!document.querySelector('.maplibregl-canvas')&&Number(document.querySelector('.partner-map').dataset.featureCount)===25000"),'25k map stays operational after zoom');
  await cdp.evaluate("window.__setMapQuery('map-stress-slow')"); await sleep(700);
  await cdp.evaluate("window.__setMapQuery('empty-map-selection')"); await sleep(1700);
  check(await cdp.evaluate("document.querySelector('.partner-map').dataset.featureCount==='0'"),'stale map response cannot overwrite newer filter');
  await cdp.evaluate("window.fetch=window.__mapBaseFetch;window.__setMapQuery('browser-ph')");
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.partner-card').length===2&&Number(document.querySelector('.partner-map').dataset.renderedApproximate)>0"),'real scoped data restored after stress',160);
  writeFileSync('work/maplibre-browser-benchmark.json',JSON.stringify(stress,null,2));
  console.log('PASS: MapLibre 25k browser stress',JSON.stringify(stress));
  const pointCenter=await cdp.evaluate("(()=>{const r=document.querySelector('.partner-map').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()");
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...pointCenter});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...pointCenter});
  await waitFor(()=>cdp.evaluate("document.querySelector('dialog[open]')?.textContent.includes('browser-ph-located')"),'clicking a real WebGL point opens its existing detail sheet'); checks++;
  const noGl=await connectPage(port);
  try {
    await noGl.cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:"const original=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(kind,...args){return String(kind).includes('webgl')?null:original.call(this,kind,...args);};"});
    await noGl.cdp.send('Page.reload',{ignoreCache:true});
    await clickTab(noGl.cdp,'Parteneri');
    await waitFor(()=>noGl.cdp.evaluate("!!document.querySelector('.partner-layout-modes')"),'portfolio display controls');
    await noGl.cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Listă + Hartă').click()");
    await waitFor(()=>noGl.cdp.evaluate("document.querySelectorAll('.partner-card').length>0&&document.querySelector('.partner-map-status')?.textContent.includes('WebGL')"),'list usable when WebGL is unavailable',160).catch(async error=>{console.log('NOGL diagnostic',await noGl.cdp.evaluate("({body:document.body.innerText.slice(0,3000),layout:document.querySelector('.partner-hub')?.dataset.layout})"));throw error;}); checks++;
    await noGl.cdp.send('Page.close');
  } finally { noGl.socket.close(); }
  await cdp.evaluate("[...document.querySelectorAll('.partner-card')].find(b=>b.textContent.includes('browser-ph-located')).click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('dialog[open] a[href*=destination]')?.href.includes('44.43')"),'partner sheet navigation uses saved coordinates');
  check(await cdp.evaluate("document.querySelector('dialog').textContent.includes('Numărul magazinului nu a fost localizat')"),'Approximate street precision explained in store detail');
  check(await cdp.evaluate("!document.querySelector('dialog input[type=number]')"),'Coordinates cannot be typed manually');
  check(await cdp.evaluate("new URL(document.querySelector('dialog a[href*=waze]').href).searchParams.get('ll')==='44.43,26.1'"),'Waze receives saved store coordinates');
  await cdp.evaluate("Object.defineProperty(navigator,'geolocation',{configurable:true,value:{getCurrentPosition(ok){window.gpsCalls=(window.gpsCalls||0)+1;ok({coords:{latitude:44.431,longitude:26.101,accuracy:8}})}}})");
  check(await cdp.evaluate("!window.gpsCalls"),'GPS remains idle until explicit click');
  check(await cdp.evaluate("document.querySelector('.partner-sales').open&&!document.querySelector('.partner-contact-edit').open&&!document.querySelector('.partner-visits').open"),'Partner opens with sales first and editing/visits collapsed');
  check(await cdp.evaluate("(()=>{const b=document.querySelector('.partner-position-update');return b?.textContent.includes('Actualizează poziția magazinului')&&b.getBoundingClientRect().height>=56&&!!(b.compareDocumentPosition(document.querySelector('.partner-sales'))&Node.DOCUMENT_POSITION_FOLLOWING);})()"),'Large position action appears before sales');
  await cdp.evaluate("document.querySelector('.partner-position-update').click()");
  check(await cdp.evaluate("document.querySelector('.partner-contact-edit').open&&document.querySelector('.partner-position-correction').open&&document.activeElement===document.querySelector('.partner-position-link')&&!window.gpsCalls"),'Header shortcut opens and focuses GPS without requesting or saving location');
  await cdp.evaluate("document.querySelector('.partner-position-link').click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('dialog output')?.textContent.includes('Poziția a fost preluată')"),'GPS captured for confirmation');
  check((await api('partner/portfolio/browser-ph-located',cookie)).partner.latitude===44.43,'GPS does not save before confirmation');
  await cdp.evaluate("document.querySelector('dialog form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("document.querySelector('dialog output')?.textContent.includes('Datele au fost sincronizate')"),'GPS save acknowledged');
  const gpsPartner=(await api('partner/portfolio/browser-ph-located',cookie)).partner;
  check(gpsPartner.positionQuality===null,'GPS correction clears geocoding approximation');
  check(gpsPartner.latitude===44.431&&gpsPartner.positionSource==='gps'&&gpsPartner.positionAccuracy===8,'Confirmed GPS persists source and precision');

  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:900,deviceScaleFactor:1,mobile:true});await sleep(100);
  check(await cdp.evaluate("(()=>{const d=document.querySelector('dialog');return d.scrollWidth<=d.clientWidth+1&&d.getBoundingClientRect().right<=innerWidth;})()"),'Partner detail fits mobile width');
  await cdp.evaluate("document.querySelector('.partner-contact-edit').open=false");
  const sheetShot=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync('work/partner-sheet-390.png',Buffer.from(sheetShot.data,'base64'));

  await cdp.evaluate("document.querySelector('.partner-sales').open=true");
  const missingHistory=await api('partner/portfolio/browser-ph-located/sales?page=0&scope=auto',cookie);
  assert.equal(missingHistory.state,'unavailable','Missing-history fixture must return unavailable, not zero totals');
  assert.ok(typeof missingHistory.message==='string'&&missingHistory.message.length>0,'Unavailable history must explain why');
  await waitFor(()=>cdp.evaluate(`document.querySelector('.partner-sales')?.textContent.includes(${JSON.stringify(missingHistory.message)})`),'missing history is explicit');
  check(await cdp.evaluate("!document.querySelector('.partner-sales-kpis')"),'missing history is never shown as zero sales');
  await cdp.evaluate("document.querySelector('.partner-sales').open=false");
  await cdp.evaluate(`(()=>{window.__salesOriginalFetch=window.fetch;const fixture=${JSON.stringify({"state":"ready","scope":"company","pointHistoryAvailable":false,"companyHistoryAvailable":true,"through":"2026-09-30","from":"2025-09-30","to":"2026-09-30","activity":{"status":"overdue","asOf":"2026-09-30","sourceLagDays":0,"stale":false,"alertEligible":true,"firstBilling":"2026-04-01","lastBilling":"2026-08-30","daysSinceBilling":31,"billingDays":12,"cadenceDays":7,"cadenceMadDays":0,"previouslyRegular":true,"isNew":false,"reactivated":false,"seasonalPossible":false,"overdueAfterDays":14,"inactiveAfterDays":60,"sampleCount":12,"reason":"Ultima facturare acum 31 zile; ritmul obișnuit este de aproximativ 7 zile."},"coverageComplete":true,"unresolvedCompanyIdentities":0,"documents":{"count":1,"lastBilling":"2026-08-30"},"latestDocuments":[{"date":"2026-08-30","site":"QA","document":"EX-100","valueCents":12000,"sellers":["Agent istoric demonstrativ"],"products":[{"code":"EX-1","name":"Produs demonstrativ","quantityMicros":3000000,"valueCents":12000}],"hasMoreProducts":false}],"totals":{"rows":2,"valueCents":12000,"quantityMicros":3000000,"missingValues":0,"returnsCents":0},"monthly":[{"month":"2026-08","rows":2,"valueCents":12000,"quantityMicros":3000000,"missingValues":0}],"products":[{"code":"EX-1","name":"Produs demonstrativ pentru verificarea afișării","quantityMicros":3000000,"valueCents":12000}],"sellers":[{"seller":"Agent istoric demonstrativ","valueCents":12000,"rows":2}],"transactions":[{"date":"2026-08-30","document":"EX-100","site":"QA","itemCode":"EX-1","itemName":"Produs demonstrativ","quantityMicros":3000000,"valueCents":12000,"seller":"Agent istoric demonstrativ"}],"page":0,"hasMore":false})};window.fetch=async function(input,options){if(String(input).includes('/sales?')&&String(input).includes('/partner/portfolio/'))return new Response(JSON.stringify(fixture),{status:200,headers:{'Content-Type':'application/json'}});return window.__salesOriginalFetch.call(this,input,options);};})()`);
  await cdp.evaluate("document.querySelector('.partner-sales').open=true");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-sales-kpis')?.textContent.includes('120')"),'partner sales totals render');
  check(await cdp.evaluate("document.querySelector('.partner-sales-company')?.textContent.includes('Istoricul firmei')&&document.querySelector('.partner-sales-kpis')?.textContent.includes('Vânzări firmă')"),'Company fallback clearly identifies company-level totals');
  check(await cdp.evaluate("document.querySelector('.partner-sales-health').textContent.includes('7 zile')"),'cadence explanation retained');
  check(await cdp.evaluate("document.querySelector('.partner-invoices')?.textContent.includes('EX-100')&&!document.querySelector('.partner-invoice').open"),'Recent invoices visible with line items collapsed');
  await cdp.evaluate("document.querySelector('.partner-invoice').open=true");
  check(await cdp.evaluate("document.querySelector('.partner-invoice-body').textContent.includes('Produs demonstrativ')&&document.querySelector('.partner-invoice-body').textContent.includes('Agent istoric demonstrativ')"),'Invoice expands to its products and original seller');
  await cdp.evaluate("document.querySelector('.partner-invoice').open=false");
  await cdp.evaluate("document.querySelector('.partner-sales').scrollIntoView({block:'start'})");
  check(await cdp.evaluate("(()=>{const d=document.querySelector('dialog');return d.scrollWidth<=d.clientWidth+1;})()"),'sales section fits mobile sheet');
  const salesShot=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync('work/partner-sales-390.png',Buffer.from(salesShot.data,'base64'));
  await cdp.evaluate("window.fetch=window.__salesOriginalFetch;document.querySelector('.partner-sales').open=false");

  await cdp.evaluate("document.querySelector('.partner-visits').open=true;[...document.querySelectorAll('dialog button')].find(b=>b.textContent.includes('Înregistrează vizita acum')).click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('dialog output')?.textContent.includes('Vizita a fost sincronizată')"),'explicit visit saved from browser');checks++;
  await cdp.evaluate("document.querySelector('dialog [aria-label=\"Închide fișa\"]').click()");


  await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='Activitate și vânzări').click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-activity')?.textContent.includes('Centralizarea activității nu este încă pregătită')"),'activity missing snapshot is explicit');
  await cdp.evaluate("[...document.querySelectorAll('.partner-activity button')].find(b=>b.textContent.includes('Înapoi la Parteneri')).click()");
  const activityFixture={range:{from:'2023-01-01',to:'2026-09-30'},sort:'value',direction:'desc',state:'ready',through:'2026-09-30',asOf:'2026-09-30',recentStart:'2026-09-01',previousStart:'2026-08-02',stale:false,counties:['Județ demonstrativ'],counts:{all:1,attention:1,regular:0,overdue:1,inactive:0,reactivated:0,new:0,occasional:0,incomplete:0},total:1,page:0,hasMore:false,partners:[{metrics:{valueCents:12000,documents:5,lastBilling:'2026-08-30',missingValues:0},agents:[{id:'qa-agent1',name:'Agent demonstrativ'}],partner:{id:'browser-ph-located',name:'Partener demonstrativ',cui:'123',county:'Județ demonstrativ',city:'Localitate',address:'Adresă demonstrativă',lastVisitedAt:null},sales:{coverageComplete:true,recentCents:12000,previousCents:18000,activity:{status:'overdue',reason:'Ultima facturare acum 31 zile; ritmul obișnuit este de aproximativ 7 zile.',lastBilling:'2026-08-30',cadenceDays:7,reactivated:false,isNew:false,seasonalPossible:false}}}]};
  await cdp.evaluate(`window.__activityFetch=window.fetch;window.fetch=async(...args)=>String(args[0]).startsWith('/api/partner/activity?')?new Response(JSON.stringify(${JSON.stringify(activityFixture)}),{status:200,headers:{'Content-Type':'application/json'}}):window.__activityFetch(...args)`);
  await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='Activitate și vânzări').click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-sales-table')?.textContent.includes('Partener demonstrativ')"),'activity portfolio renders');
  check(await cdp.evaluate("(()=>{const t=document.querySelector('.partner-sales-table');return t.querySelectorAll('thead th').length===6&&t.textContent.includes('Agent demonstrativ')&&t.textContent.includes('120')&&t.querySelector('[aria-sort=descending]').textContent.includes('Vânzări');})()"),'sales table shows current agent, amount and default descending rank');
  await cdp.evaluate("document.querySelector('.partner-sales-table thead th:nth-child(2) button').click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-sales-table [aria-sort=ascending]')?.textContent.includes('Vânzări')"),'column sort toggles ascending');
  check(await cdp.evaluate("document.querySelector('.partner-activity').getBoundingClientRect().right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth"),'activity portfolio fits mobile');
  await cdp.evaluate("document.querySelector('.partner-activity').scrollIntoView({block:'start'})");
  const activityShot=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync('work/partner-activity-390.png',Buffer.from(activityShot.data,'base64'));
  await cdp.evaluate("[...document.querySelectorAll('.partner-activity button')].find(b=>b.textContent.includes('Înapoi la Parteneri')).click();window.fetch=window.__activityFetch");

  await cdp.evaluate(`(() => {
    window.__browseFetch=window.fetch;
    window.fetch=async(...args)=>String(args[0]).startsWith('/api/partner/browse')
      ?new Response(JSON.stringify({error:'Browse temporarily unavailable'}),{status:503,headers:{'Content-Type':'application/json'}})
      :window.__browseFetch(...args);
    const input=document.querySelector('.partner-filters input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'browse-failure-test');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-hub [role=alert]')?.textContent.includes('Browse temporarily unavailable')"),'browse error reproduced before planner entry');
  await cdp.evaluate('window.fetch=window.__browseFetch');
  await cdp.evaluate(`(() => {
    window.__plannerFetch=window.fetch;window.__catalogRequests=0;
    window.fetch=async(...args)=>{
      if(String(args[0]).startsWith('/api/partner/summary')){
        window.__catalogRequests++;
        if(window.__catalogRequests===1)return new Response(JSON.stringify({error:'Catalog temporarily unavailable'}),{status:503,headers:{'Content-Type':'application/json'}});
      }
      return window.__plannerFetch(...args);
    };
  })()`);
  await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Vizite și traseu')).click()");
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.partner-day').length===5"),'weekly planner has five working days');
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==='Reîncarcă lista de magazine')"),'failed planner catalog offers inline retry');
  check(await cdp.evaluate("document.querySelector('.partner-planning fieldset').disabled&&document.querySelector('.planner-search-status').textContent.includes('Reîncarcă lista')"),'missing catalog is labelled unavailable rather than an empty search result');
  await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='Reîncarcă lista de magazine').click()");
  await waitFor(()=>cdp.evaluate("window.__catalogRequests===2&&!document.querySelector('.partner-planning fieldset').disabled"),'planner catalog recovers without leaving the planner');checks++;
  check(await cdp.evaluate("!document.body.innerText.includes('Browse temporarily unavailable')&&!document.body.innerText.includes('Catalog temporarily unavailable')"),'working planner hides unrelated browse errors and clears recovered catalog errors');
  await cdp.evaluate("window.fetch=window.__plannerFetch");
  check(await cdp.evaluate("document.querySelector('.partner-planning').innerText.includes('browser-ph-located')"),'Central history includes explicit store visit');
  await cdp.evaluate("(()=>{const input=document.querySelector('.partner-planning fieldset input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'browser-ph');input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('.planner-store-options [role=option]')].some(b=>b.textContent.includes('browser-ph-located'))"),'planner searchable combobox finds target');
  await cdp.evaluate("[...document.querySelectorAll('.planner-store-options [role=option]')].find(b=>b.textContent.includes('browser-ph-located')).click()");
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('.partner-planning button')].some(b=>b.textContent==='Adaugă în plan'&&!b.disabled)"),'planner add enabled');
  await cdp.evaluate("[...document.querySelectorAll('.partner-planning button')].find(b=>b.textContent==='Adaugă în plan').click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-day ol').innerText.includes('browser-ph-located')"),'store added to Monday draft');
  await cdp.evaluate("document.querySelector('.partner-day .primary').click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-planning output')?.textContent.includes('sincronizat')"),'Monday plan persisted');
  for(const width of [390,768,1440]){await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width===390});await sleep(100);check(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),'Weekly planner fits '+width+'px');}
  check(await cdp.evaluate("document.querySelectorAll('.partner-day:not([hidden])').length===1&&!document.querySelector('.partner-day .primary')"),'Planner focuses one day and hides unchanged save actions');
  check(await cdp.evaluate("(()=>{window.dispatchEvent(new Event('beforeinstallprompt',{cancelable:true}));return !document.querySelector('.pwa-install')})()"),'No floating install invitation');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:768,height:1024,deviceScaleFactor:1,mobile:true});await sleep(100);
  const planShot=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync('work/partner-planner.png',Buffer.from(planShot.data,'base64'));
  await cdp.evaluate("[...document.querySelectorAll('.partner-planning button')].find(b=>b.textContent.includes('Înapoi la parteneri')).click()");
  await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Vizite și traseu')).click()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-day ol')?.innerText.includes('browser-ph-located')"),'persisted plan restored after remount');checks++;
  await cdp.evaluate("[...document.querySelectorAll('.partner-planning button')].find(b=>b.textContent.includes('Înapoi la parteneri')).click()");
  console.log('PASS: partner sheet and planner browser navigation/save/remount.');
  await clickTab(cdp,'Comenzi');
  const deletedOrderKey=`mobiup-work-v1:order:stock-agent:${deletedDraft.id}`;
  await waitFor(()=>cdp.evaluate(`document.body.innerText.includes(${JSON.stringify(deletedDraft.number)})`),'synthetic combined draft in order history');
  const openedDeletedDraft=await cdp.evaluate(`(()=>{const button=[...document.querySelectorAll('.order-link')].find(node=>node.textContent?.includes(${JSON.stringify(deletedDraft.number)}));if(!button)return false;button.click();return true;})()`);
  check(openedDeletedDraft,'Synthetic combined draft opens before remote deletion');
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.unified-group-tabs')"),'combined editor group controls');
  const groupSemantics=await cdp.evaluate(`(()=>{const group=document.querySelector('.unified-group-tabs'),buttons=[...group.querySelectorAll('button')];return !group.hasAttribute('role')&&buttons.length===3&&buttons.some(button=>button.textContent.includes('Mercantizare și consumabile'))&&buttons.every(button=>!button.hasAttribute('role')&&['true','false'].includes(button.getAttribute('aria-pressed')))&&buttons.filter(button=>button.getAttribute('aria-pressed')==='true').length===1;})()`);
  check(groupSemantics,'Combined product groups use button semantics with one aria-pressed selection');
  await cdp.evaluate(`(()=>{const area=document.querySelector('.cart textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(area,'LOCAL DELETE RECOVERY');area.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  await sleep(50);
  await api(`orders/${deletedDraft.id}`,globalCookie,'DELETE',{revision:deletedDraft.revision});
  await cdp.evaluate("document.querySelector('.back-link').click();true");
  await waitFor(()=>cdp.evaluate("document.body.innerText.includes('Comanda a fost ștearsă în altă sesiune.')"),'deleted order recovery state');
  check(await cdp.evaluate("document.body.innerText.includes('Copiază într-o ciornă nouă')"),'Deleted open order exposes recovery action');
  await cdp.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>cdp.evaluate("document.body.innerText.includes('Comanda nu mai există pe server')"),'orphaned local order recovery after reload');
  const recoveredFromReload=await cdp.evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find(node=>node.textContent?.includes('Copiază modificările într-o ciornă nouă'));if(!button)return false;button.click();return true;})()`);
  check(recoveredFromReload,'Orphaned local order can be copied after reload');
  await waitFor(()=>cdp.evaluate("document.querySelector('.cart textarea')?.value==='LOCAL DELETE RECOVERY'"),'recovered local order content');
  check(!(await cdp.evaluate(`localStorage.getItem(${JSON.stringify(deletedOrderKey)})`)),'Old orphaned local checkpoint is cleared after successful recovery');
  await cdp.evaluate("document.querySelector('.back-link').click();true");
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('[role=tab]')].some(node=>node.textContent?.includes('Stocul meu'))"),'main navigation after recovery');
  const inventoryKey=`mobiup-work-v1:inventory:stock-agent:${inventoryA.id}`;
  const partnerKey='mobiup-work-v1:partner:stock-agent:new';
  await cdp.evaluate(`localStorage.setItem(${JSON.stringify(inventoryKey)},${JSON.stringify(JSON.stringify({version:1,userId:'stock-agent',documentId:inventoryA.id,updatedAt:new Date().toISOString(),value:{warehouseId:'g-5',scanQueue:[],drafts:{DEMOACC2:{value:'9',baseCounted:0}}}}))});localStorage.setItem(${JSON.stringify(partnerKey)},${JSON.stringify(JSON.stringify({version:1,userId:'stock-agent',documentId:'new',updatedAt:new Date().toISOString(),value:{requestId:stalePartnerId,company:'CERERE VECHE QA',location:'Dumbrava',cui:'RO123456',storeType:'MAGAZIN',contact:'QA',phone:'0700000000',email:'',address:'Strada Principala 1',county:'Prahova'}}))});true`);
  await clickTab(cdp,'Stocul meu');await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('[role=tab]')].some(node=>node.textContent?.includes('Inventar'))"),'inventory subtab');await clickTab(cdp,'Inventar');
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.inventory-history-row').length>0"),'inventory history');
  const openedA=await cdp.evaluate(`(()=>{const row=[...document.querySelectorAll('.inventory-history-row')].find(node=>node.textContent?.includes('Inventar total')&&node.textContent?.includes('În lucru'));if(!row)return false;row.querySelector('.inventory-history-main')?.click();return true;})()`);
  check(openedA,'Inventory A opens from history');
  await waitFor(()=>cdp.evaluate("document.body.innerText.includes('Cantități locale în conflict')"),'conflict restored for inventory A');checks++;
  const wentBack=await cdp.evaluate(`(()=>{const button=document.querySelector('.inventory-back');if(!button)return false;button.click();return true;})()`);check(wentBack,'Return from inventory A');
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.inventory-history-row').length>0"),'inventory history after A');
  const openedB=await cdp.evaluate(`(()=>{const row=[...document.querySelectorAll('.inventory-history-row')].find(node=>node.textContent?.includes('DEMOACC2')&&node.textContent?.includes('În lucru'));if(!row)return false;row.querySelector('.inventory-history-main')?.click();return true;})()`);
  check(openedB,'Inventory B opens from history');
  await waitFor(()=>cdp.evaluate("document.querySelector('.inventory-header')?.textContent?.includes('DEMOACC2')"),'inventory B content');await sleep(200);
  check(!(await cdp.evaluate("document.body.innerText.includes('Cantități locale în conflict')")),'Inventory A conflict never leaks into inventory B');

  await clickTab(cdp,'Parteneri');await waitFor(()=>cdp.evaluate("!!document.querySelector('[name=requestId]')||[...document.querySelectorAll('button')].some(b=>b.textContent.includes('Adaugă partener'))"),'partner hub');await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Adaugă partener'))?.click()");await waitFor(()=>cdp.evaluate("document.querySelector('input[name=requestId]')!==null"),'partner form');
  check(await cdp.evaluate(`document.querySelector('input[name=requestId]')?.value===${JSON.stringify(stalePartnerId)}`),'Legacy/stale partner request id is restored for the regression scenario');
  check(await cdp.evaluate("[...document.querySelectorAll('button')].some(button=>button.textContent?.includes('Cerere nouă'))"),'New partner request action remains reachable when restored result state is absent');
  await clickTab(cdp,'Accesorii');
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-commerce h1')?.textContent==='Accesorii'"),'shared accessory reports');
  const reportControls=await cdp.evaluate(`(()=>{const labels=['Accesorii','Telefoane & Prepay','Pe clienți'];return labels.every(label=>{const button=[...document.querySelectorAll('.commerce-tabs button')].find(node=>node.textContent?.trim()===label);return button?.tagName==='BUTTON'&&button.hasAttribute('aria-pressed');});})()`);
  check(reportControls,'Shared product reports expose labeled selectable buttons');
  check(await cdp.evaluate(`(()=>{const button=[...document.querySelectorAll('.commerce-tabs button')].find(node=>node.textContent?.trim()==='Telefoane & Prepay');if(!button)return false;button.focus();return document.activeElement===button;})()`),'Other product report receives keyboard focus');
  // Enter needs its carriage-return text for Chrome's native keypress/button activation.
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('.commerce-tabs button')].some(button=>button.textContent==='Telefoane & Prepay'&&button.getAttribute('aria-pressed')==='true')"),'Enter opens other product report');checks++;
  await clickTab(cdp,'Parteneri');await waitFor(()=>cdp.evaluate("!!document.querySelector('[name=requestId]')||[...document.querySelectorAll('button')].some(b=>b.textContent.includes('Adaugă partener'))"),'partner hub');await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Adaugă partener'))?.click()");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('[name=requestId]')"),'partner form for delayed response');
  await cdp.evaluate(`window.originalFetch=window.fetch;window.partnerReleases=[];window.fetch=async(...args)=>{const response=await window.originalFetch(...args);if(String(args[0]).endsWith('/partner/mail'))await new Promise(resolve=>window.partnerReleases.push(resolve));return response;};true`);
  const idA=await newPartner(cdp);await fillPartner(cdp,'DELAYED A');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate('window.partnerReleases.length===1'),'A saved with response pending');
  const idB=await newPartner(cdp);await fillPartner(cdp,'DELAYED B');
  await cdp.evaluate('window.partnerReleases.shift()();true');await sleep(250);
  check(await cdp.evaluate(`document.querySelector('[name=requestId]').value===${JSON.stringify(idB)}&&document.querySelector('[name=company]').value==='DELAYED B'&&!document.querySelector('.partner-result')`),'Old response cannot change new request ID, fields or result');
  check(await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(partnerKey)})).value.company==='DELAYED B'`),'Old response cannot delete new local draft');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate('window.partnerReleases.length===1'),'B saved with response pending');
  await cdp.evaluate('window.partnerReleases.shift()();true');
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-result')?.textContent.includes('DELAYED B')"),'B result');
  await cdp.evaluate(`(()=>{const input=document.querySelector('[name=company]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'EDIT AFTER GENERATE');input.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  await waitFor(()=>cdp.evaluate("!document.querySelector('.partner-result')"),'generated partner result invalidated after editing');checks++;
  check(await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(partnerKey)})).value.company==='EDIT AFTER GENERATE'`),'Post-generation partner edit remains locally persisted');
  await cdp.evaluate("window.confirmCalls=0;window.confirm=()=>{window.confirmCalls++;return false};[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Cerere nouă')).click();true");
  check(await cdp.evaluate("window.confirmCalls===1&&document.querySelector('[name=company]').value==='EDIT AFTER GENERATE'"),'New request confirms before discarding post-generation edits');
  const savedRequests=(await api('partner/requests',cookie)).requests;
  check(savedRequests.find(r=>r.id===idA)?.company==='DELAYED A'&&savedRequests.find(r=>r.id===idB)?.company==='DELAYED B','Both submitted requests survive separately in server history');

  // Registration is immutable after commit; a delayed response still preserves newer local input.
  const r1Id=await newPartner(cdp);await fillPartner(cdp,'R1 SAVED');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate('window.partnerReleases.length===1'),'R1 registration response pending');
  await fillPartner(cdp,'R1 LOCAL NEWER');
  await cdp.evaluate('window.partnerReleases.shift()();true');
  await waitFor(()=>cdp.evaluate("!document.querySelector('.partner-generate').disabled"),'R1 response released');
  check(await cdp.evaluate("document.querySelector('[name=company]').value==='R1 LOCAL NEWER'&&!document.querySelector('.partner-result')"),'Delayed registration preserves newer local input and hides stale mail');
  const r1Saved=(await api('partner/requests/'+r1Id,cookie)).request;
  check(r1Saved.status==='confirmed'&&!!r1Saved.customerId,'Client is available without manager approval');
  await cdp.evaluate('window.fetch=window.originalFetch;true');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.partner-conflict')"),'Editing an already added client is explained');
  check(await cdp.evaluate("document.querySelector('.partner-conflict').textContent.includes('deja în portofoliu')&&![...document.querySelectorAll('.partner-conflict button')].some(b=>b.textContent.includes('Păstrează modificările mele'))"),'Registered client cannot be overwritten through an old creation form');
  await cdp.evaluate("window.confirm=()=>true;[...document.querySelectorAll('.partner-conflict button')].find(b=>b.textContent.includes('Încarcă versiunea serverului')).click();true");
  await waitFor(()=>cdp.evaluate("document.querySelector('[name=company]').value==='R1 SAVED'"),'Server registration restored');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-result')?.textContent.includes('Disponibil în portofoliu')"),'Idempotent retry shows registered result');
  check((await api('partner/requests/'+r1Id,cookie)).request.customerId===r1Saved.customerId,'Retrying the saved form preserves customer identity');

  // R3: a delayed conflict lookup for A must never attach to a newly-started request B.
  const r3Id=await newPartner(cdp);await fillPartner(cdp,'R3 REQUEST A');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-result')?.textContent.includes('R3 REQUEST A')"),'R3 A initial save');
  const r3External=(await api('partner/requests/'+r3Id,cookie)).request;
  await fillPartner(cdp,'R3 A LOCAL STALE');
  await cdp.evaluate(`window.originalFetch=window.fetch;window.conflictReleases=[];window.fetch=async(...args)=>{const response=await window.originalFetch(...args);const url=String(args[0]);if(url.includes('/api/partner/requests/')&&!url.endsWith('/confirm')&&(!args[1]||!args[1].method||args[1].method==='GET'))await new Promise(resolve=>window.conflictReleases.push(resolve));return response;};true`);
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate('window.conflictReleases.length===1'),'R3 A conflict lookup pending');
  const r3B=await newPartner(cdp);await fillPartner(cdp,'R3 REQUEST B');
  await cdp.evaluate(`(()=>{const values={cui:'887172002',address:'Different location 99',county:'Ilfov'};for(const [key,value] of Object.entries(values)){const input=document.querySelector('[name="'+key+'"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));}return true;})()`);
  await cdp.evaluate('window.conflictReleases.shift()();true');await sleep(200);
  check(await cdp.evaluate(`document.querySelector('[name=requestId]').value===${JSON.stringify(r3B)}&&document.querySelector('[name=company]').value==='R3 REQUEST B'&&!document.querySelector('.partner-conflict')`),'R3 delayed conflict for A cannot attach to request B');
  check(await cdp.evaluate(`(()=>{const value=JSON.parse(localStorage.getItem(${JSON.stringify(partnerKey)})).value;return value.requestId===${JSON.stringify(r3B)}&&value.company==='R3 REQUEST B'&&value.cui==='887172002';})()`),'R3 delayed conflict cannot rewrite B localStorage');
  const r3AAfter=(await api(`partner/requests/${r3Id}`,cookie)).request;
  check(r3AAfter.company==='R3 REQUEST A'&&r3AAfter.revision===r3External.revision,'R3 request A remains at the external version while B is being edited');
  await cdp.evaluate('window.fetch=window.originalFetch;true');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-result')?.textContent.includes('R3 REQUEST B')"),'R3 B saves independently');
  const r3BAfter=(await api(`partner/requests/${r3B}`,cookie)).request;
  check(r3BAfter.company==='R3 REQUEST B'&&r3BAfter.cui==='887172002'&&r3BAfter.address==='Different location 99','R3 B is created independently with its own identity');

  // R4: conflict lookup is by request ID, so an older-month request can reconcile normally.
  const r4Id=await newPartner(cdp);await fillPartner(cdp,'R4 PREVIOUS MONTH');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-result')?.textContent.includes('R4 PREVIOUS MONTH')"),'R4 initial save');
  const r4Revision=Number(await cdp.evaluate("document.querySelector('[name=revision]').value"));
  const now=new Date(),previousMonthDate=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,15,10,0,0)).toISOString();
  db.prepare('UPDATE partner_requests SET created_at=?,updated_at=?,confirmed_at=? WHERE id=?').run(previousMonthDate,previousMonthDate,previousMonthDate,r4Id);
  await fillPartner(cdp,'R4 LOCAL CHOICE');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.partner-conflict')"),'Previous-month registration conflict is found by ID');
  check(Number(await cdp.evaluate("document.querySelector('[name=revision]').value"))===r4Revision,'Local revision is preserved until explicit reconciliation');
  await cdp.evaluate("window.confirm=()=>true;[...document.querySelectorAll('.partner-conflict button')].find(b=>b.textContent.includes('Încarcă versiunea serverului')).click();true");
  await waitFor(()=>cdp.evaluate("document.querySelector('[name=company]').value==='R4 PREVIOUS MONTH'"),'Previous-month saved client restored');
  const r4Saved=(await api('partner/requests/'+r4Id,cookie)).request;
  check(r4Saved.company==='R4 PREVIOUS MONTH'&&r4Saved.revision===r4Revision,'Previous-month registration is not duplicated or overwritten');

  await cdp.evaluate(`window.originalFetch=window.fetch;window.partnerReleases=[];window.fetch=async(...args)=>{const response=await window.originalFetch(...args);if(String(args[0]).endsWith('/partner/mail'))await new Promise(resolve=>window.partnerReleases.push(resolve));return response;};true`);
  await newPartner(cdp);await fillPartner(cdp,'DELAYED C');
  await cdp.evaluate("document.querySelector('.partner-form').requestSubmit()");
  await waitFor(()=>cdp.evaluate('window.partnerReleases.length===1'),'C response pending before navigation');
  await clickTab(cdp,'Accesorii');await clickTab(cdp,'Parteneri');await waitFor(()=>cdp.evaluate("!!document.querySelector('[name=requestId]')||[...document.querySelectorAll('button')].some(b=>b.textContent.includes('Adaugă partener'))"),'partner hub');await cdp.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Adaugă partener'))?.click()");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('[name=requestId]')"),'partner remounted');
  const idD=await newPartner(cdp);await fillPartner(cdp,'DELAYED D');
  await cdp.evaluate('window.partnerReleases.shift()();true');await sleep(250);
  check(await cdp.evaluate(`document.querySelector('[name=requestId]').value===${JSON.stringify(idD)}&&JSON.parse(localStorage.getItem(${JSON.stringify(partnerKey)})).value.company==='DELAYED D'`),'Unmounted request cannot erase draft after remount');
  await cdp.evaluate('window.fetch=window.originalFetch;true');

  const managerLogin=await cdp.evaluate(`fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'stock-manager',password:${JSON.stringify(password)}})}).then(r=>r.ok)`);
  check(managerLogin,'Manager browser login');await cdp.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-overview h1')?.textContent==='Sinteză'"),'manager default activity dashboard');
  const managerNavigation=await cdp.evaluate("Array.from(document.querySelectorAll('.main-nav [role=tab]'), tab=>({label:tab.textContent.trim(),selected:tab.getAttribute('aria-selected')==='true'}))");
  assert.deepEqual(managerNavigation.map(tab=>tab.label),['Sinteză','Parteneri','Accesorii','Prepay','Focus','Echipă','Operațiuni','Concedii']);
  check(await cdp.evaluate("!!document.querySelector('.app-header .request-bell')&&!!document.querySelector('.app-header .manager-ai-trigger')"),'Notifications and AI have header shortcuts');
  check(managerNavigation[0].selected,'Manager defaults to Sinteză with all operational and reporting destinations available');
  check(await cdp.evaluate("document.querySelectorAll('.manager-summary-grid .manager-metric').length===4&&!document.querySelector('.activity-partners-card')"),'Manager overview has four operational metrics without an approval queue');

  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await cdp.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-overview h1')?.textContent==='Sinteză'"),'mobile manager activity dashboard');
  await clickTab(cdp,'Accesorii');
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.manager-commerce .commerce-tabs button').length===3"),'mobile sales sub-tabs');
  const mobileSalesNav=await cdp.evaluate("(()=>{const tabs=[...document.querySelectorAll('.manager-commerce .commerce-tabs button')];const rects=tabs.map(tab=>tab.getBoundingClientRect());return {labels:tabs.map(tab=>tab.textContent?.trim()),inside:rects.every(rect=>rect.left>=-0.5&&rect.right<=innerWidth+0.5),viewportWidth:innerWidth,scrollWidth:document.documentElement.scrollWidth};})()");
  check(mobileSalesNav.labels.some(label=>label?.includes('Accesorii'))&&mobileSalesNav.labels.some(label=>label?.includes('Telefoane & Prepay'))&&mobileSalesNav.labels.some(label=>label?.includes('Pe clienți')),'Mobile accessories show accessory, other-product and client reports');
  check(mobileSalesNav.inside,'Mobile Sales sub-tabs stay fully inside the viewport');
  check(mobileSalesNav.scrollWidth<=mobileSalesNav.viewportWidth+1,'Mobile Sales does not create document-level horizontal scrolling');
  await cdp.evaluate("([...document.querySelectorAll('.manager-commerce .commerce-tabs button')].find(tab=>tab.textContent?.includes('Telefoane & Prepay'))).click();true");
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('.manager-commerce .commerce-tabs button')].some(tab=>tab.textContent?.includes('Telefoane & Prepay')&&tab.getAttribute('aria-pressed')==='true')"),'mobile other-products tab');
  check(await cdp.evaluate("(()=>{const tabs=[...document.querySelectorAll('.manager-commerce .commerce-tabs button')];return tabs.every(tab=>{const rect=tab.getBoundingClientRect();return rect.left>=-0.5&&rect.right<=innerWidth+0.5;});})()"),'Mobile Sales keeps all three sub-tabs visible after switching to other products');
  await cdp.evaluate("window.__monthlyOriginalFetch=window.fetch;window.__monthlyUrls=[];window.fetch=(...args)=>{window.__monthlyUrls.push(String(args[0]));return window.__monthlyOriginalFetch(...args)};[...document.querySelectorAll('.manager-commerce .commerce-tabs button')].find(t=>t.textContent.includes('Pe clienți')).click();true");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.client-sales [role=alert]')"),'monthly report explicitly requests snapshot rebuild');
  check(await cdp.evaluate("window.__monthlyUrls.some(u=>u.startsWith('/api/sales/clients?'))&&!window.__monthlyUrls.some(u=>u.startsWith('/api/sales?'))"),'Real monthly tab fetches separate client history without daily sales');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:1,mobile:true});
  check(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),'Real monthly report fits 360px without document overflow');
  await clickTab(cdp,'Echipă');
  await cdp.evaluate("[...document.querySelectorAll('.manager-team-tabs [role=tab]')].find(t=>t.textContent.trim()==='Agenți').click();true");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.manager-team-links tbody tr')"),'actual Team agent links');
  const monthlyAgentName=await cdp.evaluate("document.querySelector('.manager-team-links tbody tr th').firstChild.textContent");
  await cdp.evaluate("[...document.querySelectorAll('.manager-team-links tbody tr:first-child button')].find(b=>b.textContent==='Vânzări pe clienți').click();true");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.client-sales [role=alert]')"),'actual Team to client report route');
  check(await cdp.evaluate(`document.querySelector('.client-sales header').textContent.includes(${JSON.stringify(monthlyAgentName)})&&window.__monthlyUrls.some(u=>u.startsWith('/api/sales/clients?')&&new URL(u,location.origin).searchParams.has('agentId'))`),'Real Team navigation selects the agent and labels the client portfolio');
  await cdp.evaluate("window.fetch=window.__monthlyOriginalFetch;localStorage.removeItem('manager-selection-v1:stock-manager');true");
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await cdp.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-overview h1')?.textContent==='Sinteză'"),'manager activity after mobile viewport regression');
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.manager-summary-grid .manager-metric').length===4"),'activity partner card ready after viewport reset');

  const unreadBefore=await cdp.evaluate("fetch('/api/notifications/inbox').then(r=>r.json()).then(r=>r.count)");
  await cdp.evaluate("document.querySelector('.request-bell').click();true");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.notification-center .notification-row-unread')"),'Informational client notification');
  check(await cdp.evaluate("document.querySelector('.notification-center').textContent.includes('necitite')&&!document.querySelector('.notification-center').textContent.includes('așteaptă confirmarea')"),'Inbox describes informational unread notifications, not approvals');
  const notificationTitle=await cdp.evaluate("document.querySelector('.notification-center .notification-row-unread strong').textContent");
  await cdp.evaluate(`[...document.querySelectorAll('.notification-center .notification-row-unread button')].find(b=>b.getAttribute('aria-label')===${JSON.stringify('Marchează ca citită: '+notificationTitle)}).click();true`);
  await waitFor(()=>cdp.evaluate("fetch('/api/notifications/inbox').then(r=>r.json()).then(r=>r.count)").then(count=>count===unreadBefore-1),'Read state saved without approval');
  checks++;
  await waitFor(()=>cdp.evaluate(`[...document.querySelectorAll('.notification-center .notification-row:not(.notification-row-unread) strong')].some(node=>node.textContent===${JSON.stringify(notificationTitle)})`),'Read partner notification stays in recent history');
  await cdp.evaluate(`[...document.querySelectorAll('.notification-center .notification-row')].find(row=>row.querySelector('strong').textContent===${JSON.stringify(notificationTitle)}).querySelector('button').click();true`);
  await waitFor(()=>cdp.evaluate("document.querySelector('.partner-activity-detail h1')?.textContent==='Clienți noi'"),'partner activity drill-down');
  check(await cdp.evaluate("!document.querySelector('.partner-detail-panel .status-filter')&&!document.querySelector('.partner-activity-detail').textContent.includes('așteptare')&&![...document.querySelectorAll('.partner-activity-detail button')].some(button=>button.textContent.includes('Confirmă'))"),'New clients have no approval filters, counters or actions');
  check(await cdp.evaluate("document.querySelector('.activity-detail-summary').textContent.includes('TOTAL ADĂUGAȚI')&&!document.querySelector('.partner-agent-filter')"),'Added-client count remains available without a duplicate local agent filter');
  check(await cdp.evaluate("document.querySelectorAll('.partner-agent-group').length>0"),'Partner drill-down groups requests by agent');
  for(const width of [390,768,1440]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width===390});await sleep(150);
    check(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),'New-client list fits '+width+'px');
    if(width===390||width===1440){
      const shot=await cdp.send('Page.captureScreenshot',{format:'png'});
      writeFileSync('work/qa-new-clients-'+width+'.png',Buffer.from(shot.data,'base64'));
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  await cdp.evaluate("document.querySelector('.activity-detail-head .back-link').click();true");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.manager-partner-hub')&&!document.querySelector('.manager-requests')"),'back to manager portfolio');
  const expectedR4Month=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest',year:'numeric',month:'2-digit'}).format(new Date(previousMonthDate));
  await cdp.evaluate(`history.replaceState(null,'',${JSON.stringify('/?request='+r4Id)});location.reload();true`);
  // Historical registration deep links resolve their event month independently.
  // Wait for both the row and selected month before checking focus.
  await waitFor(()=>cdp.evaluate(`!!document.getElementById(${JSON.stringify('partner-request-'+r4Id)})&&document.querySelector('.manager-requests .activity-toolbar input[type=month]')?.value===${JSON.stringify(expectedR4Month)}`),'historical partner deep-link and Bucharest month');
  check(await cdp.evaluate(`document.querySelector('.activity-toolbar input[type=month]')?.value===${JSON.stringify(expectedR4Month)}`),'Deep-link selects the request Bucharest month');
  check(await cdp.evaluate(`document.getElementById(${JSON.stringify('partner-request-'+r4Id)})?.classList.contains('request-focused')===true`),'Deep-link focuses the exact partner request');
  await cdp.evaluate("history.replaceState(null,'','/');true");
  await clickTab(cdp,'Echipă');
  check(!(await cdp.evaluate("[...document.querySelectorAll('.main-content [role=tab]')].some(node=>node.textContent?.trim()==='Activitate')")),'Echipă is a separate administration area without an Activitate subtab');
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-team-tabs [role=tab][aria-selected=true]')?.textContent.includes('Parole și conturi')"),'Passwords and accounts opens by default at the top of Team');
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==='Dezactivează')"),'agent toggle');
  await cdp.evaluate(`window.originalFetch=window.fetch;window.toggleFailure='conflict';window.fetch=async(...args)=>{if(String(args[0]).endsWith('/admin/users')){if(window.toggleFailure==='network')throw new TypeError('Failed to fetch');return new Response(JSON.stringify({error:'Datele agentului s-au modificat. Actualizează lista.'}),{status:409,headers:{'Content-Type':'application/json'}});}return window.originalFetch(...args);};[...document.querySelectorAll('button')].find(b=>b.textContent==='Dezactivează').click();true`);
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('[role=alert]')].some(e=>e.textContent.includes('Actualizează lista'))"),'visible stale toggle error');checks++;
  check(!(await cdp.evaluate("!!document.querySelector('[role=dialog]')")),'Toggle conflict visible with no dialog open');
  await cdp.evaluate("window.toggleFailure='network';[...document.querySelectorAll('button')].find(b=>b.textContent==='Dezactivează').click();true");
  await waitFor(()=>cdp.evaluate("[...document.querySelectorAll('[role=alert]')].some(e=>e.textContent.includes('Failed to fetch'))"),'visible network toggle error');checks++;
  await cdp.evaluate('window.fetch=window.originalFetch;true');

  await cdp.evaluate("window.kpiOriginalFetch=window.fetch;window.kpiUrls=[];window.fetch=(...args)=>{window.kpiUrls.push(String(args[0]));return window.kpiOriginalFetch(...args);};true");
  await clickTab(cdp,'Sinteză');
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.manager-agent-table')&&document.querySelectorAll('.manager-summary-grid .manager-metric').length===4"),'manager operational summary');
  await cdp.evaluate("document.querySelector('[aria-label=\"Actualizează sinteza\"]').click();true");
  await waitFor(()=>cdp.evaluate("window.kpiUrls.some(url=>url.startsWith('/api/manager/activity?'))"),'operational summary refresh request');
  check(await cdp.evaluate("(()=>{const labels=[...document.querySelectorAll('.manager-summary-grid .manager-metric>span')].map(node=>node.textContent);return JSON.stringify(labels)===JSON.stringify(['CLIENȚI NOI','INVENTARE FINALIZATE','COMENZI FINALIZATE','AVIZE FINALIZATE'])&&!window.kpiUrls.some(url=>url.startsWith('/api/sales?'));})()"),'Manager summary shows only operational KPIs and never fetches commercial sales');
  check(await cdp.evaluate("(()=>{const headings=[...document.querySelectorAll('.manager-agent-table thead th')].map(node=>node.textContent);return headings.includes('Clienți noi')&&!headings.includes('Confirmați')&&!headings.includes('Vânzări');})()"),'Operational agent table retains new-client terminology without duplicate sales');
  check(await cdp.evaluate("(async()=>{const url=window.kpiUrls.findLast(url=>url.startsWith('/api/manager/activity?'));const data=await window.kpiOriginalFetch(url).then(response=>response.json());const cards=document.querySelectorAll('.manager-summary-grid .manager-metric');return cards[2].querySelector('strong').textContent===String(data.finalizedOrders)&&cards[3].querySelector('strong').textContent===String(data.finalizedNotices);})()"),'Finalized document cards display actual scoped API totals');
  for(const width of [320,390,768,1440]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<1024});
    await sleep(120);
    const geometry=await cdp.evaluate("(()=>{const nav=document.querySelector('.manager-shell .main-nav'),rect=nav.getBoundingClientRect();return {width:innerWidth,scroll:document.documentElement.scrollWidth,count:nav.querySelectorAll('[role=tab]').length,left:rect.left,right:rect.right,bottom:rect.bottom};})()");
    check(geometry.scroll<=geometry.width+1,`Manager summary has no document overflow at ${width}px`);
    check(geometry.count===managerNavigation.length&&geometry.left>=0&&geometry.right<=width+1,`All manager destinations fit at ${width}px: ${JSON.stringify(geometry)}`);
    if(width<1024)check(geometry.bottom<=900&&geometry.bottom>=830,`Manager navigation stays at viewport bottom at ${width}px`);
    const metrics=await cdp.evaluate("(()=>{const grid=document.querySelector('.manager-summary-grid');return {columns:getComputedStyle(grid).gridTemplateColumns.split(' ').length,count:grid.children.length,valuesFit:[...grid.querySelectorAll('strong')].every(value=>value.scrollWidth<=value.clientWidth+1)};})()");
    check(metrics.count===4&&metrics.columns===(width>900?4:2),`Four operational cards use responsive columns at ${width}px`);
    check(metrics.valuesFit,`Operational values remain readable without clipping at ${width}px`);
    if(process.env.MANAGER_SCREENSHOT_DIR&&(width===390||width===1440)){const shot=await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});writeFileSync(join(process.env.MANAGER_SCREENSHOT_DIR,`manager-summary-${width}.png`),Buffer.from(shot.data,'base64'));}
  }
  await cdp.evaluate('window.fetch=window.kpiOriginalFetch;true');
  await cdp.evaluate("(()=>{const choice=[...document.querySelectorAll('.manager-scope-choice')].find(item=>item.querySelector('summary')?.getAttribute('aria-label')==='Agent / TR');choice.open=true;choice.querySelector('button[data-value=\"stock-agent\"]').click();return true;})()");
  await clickTab(cdp,'Parteneri');
  // The earlier request deep-link preserves its subview. Select the visible
  // portfolio explicitly; hidden mounted cards are not proof of navigation.
  await cdp.evaluate("[...document.querySelectorAll('.manager-partner-nav button')].find(button=>button.textContent==='Portofoliu').click();true");
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.manager-partner-hub .partner-card').length>0"),'manager scoped partner portfolio');
  check(await cdp.evaluate("![...document.querySelectorAll('.manager-partner-hub button')].some(button=>button.textContent.includes('Adaugă partener')||button.textContent.includes('Vizite și traseu'))"),'Manager does not expose agent-only request/planner actions');
  await cdp.evaluate("(()=>{const input=document.querySelector('.manager-partner-hub .partner-filters input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'browser-ph');input.dispatchEvent(new Event('input',{bubbles:true}));window.managerMapNode=document.querySelector('.manager-partner-hub .partner-map');return true;})()");
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.manager-partner-hub .partner-card').length===2"),'manager partner code search');
  await clickTab(cdp,'Accesorii');
  check(await cdp.evaluate("!document.querySelector('.manager-partner-hub .partner-map')"),'Hidden manager portfolio releases the map');
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.manager-commerce h1')"),'scoped manager sales');
  check(await cdp.evaluate("JSON.parse(localStorage.getItem('manager-selection-v1:stock-manager')).agentId==='stock-agent'"),'Agent selection persists across manager sections');
  await clickTab(cdp,'Operațiuni');
  check(await cdp.evaluate("(()=>{const buttons=[...document.querySelectorAll('.manager-operation-nav button')];return buttons.length===5&&['Comenzi','Avize','Transferuri','Stocuri','Catalog produse'].every((label,index)=>buttons[index].textContent===label);})()"),'Operations keeps existing destinations and adds transfers after notices');
  await clickTab(cdp,'Parteneri');
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.manager-partner-hub .partner-map')"),'manager map remount after navigation');
  check(await cdp.evaluate("document.querySelector('.manager-partner-hub .partner-filters input').value==='browser-ph'&&window.managerMapNode!==document.querySelector('.manager-partner-hub .partner-map')"),'Partner search survives navigation and the visible map remounts');
  await cdp.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-overview h1')?.textContent==='Sinteză'"),'manager reload restores workspace');
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-scope-options button[data-value=\"stock-agent\"]')?.getAttribute('aria-pressed')==='true'"),'saved agent selection restored');
  check(await cdp.evaluate("document.querySelector('.manager-scope-options button[data-value=\"stock-agent\"]')?.getAttribute('aria-pressed')==='true'"),'Selected agent is restored after reload');

  const regionalLogin=await cdp.evaluate(`fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:${JSON.stringify(regionalUsername)},password:${JSON.stringify(password)}})}).then(r=>r.ok)`);
  check(regionalLogin,'Regional manager browser login');await cdp.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>cdp.evaluate("document.querySelector('.manager-overview h1')?.textContent==='Sinteză'"),'regional manager default activity dashboard');
  check(await cdp.evaluate("!!document.querySelector('.manager-scope-choice summary[aria-label=\"Regiune\"]')"),'Regional manager can select all regions');

  await clickTab(cdp,'Echipă');
  // auth/session renders the account shell before compact bootstrap supplies
  // its roster. Assert access only after the assigned agent's row is visible.
  await waitFor(()=>cdp.evaluate("document.querySelector('.profile strong')?.textContent==='Browser regional QA'&&[...document.querySelectorAll('.team-table .person small')].some(node=>node.textContent==='stock-agent · Agent')"),'regional team roster');
  check(await cdp.evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent.includes('Schimbă parola mea'))"),'Regional manager has explicit own-password entry point');
  check(await cdp.evaluate("document.querySelectorAll('.team-table button[aria-label^=\"Resetează parola\"]').length===1"),'Only assigned agent has a password-reset control');
  await clickTab(cdp,'Parteneri');
  await waitFor(()=>cdp.evaluate("document.querySelectorAll('.manager-partner-hub .partner-card').length>0"),'regional manager partner access');
  check(await cdp.evaluate("!document.querySelector('.manager-partner-hub .error-banner')"),'Regional manager can load assigned partner map and list');
  await cdp.evaluate("document.querySelector('button[aria-label=\"Setări\"]').click();true");
  await waitFor(()=>cdp.evaluate("document.querySelector('.settings-form')&&[...document.querySelectorAll('.settings-tabs [role=tab]')].some(tab=>tab.textContent?.includes('Importuri'))"),'regional manager settings imports tab');
  check(await cdp.evaluate("[...document.querySelectorAll('.settings-tabs [role=tab]')].some(tab=>tab.textContent?.includes('Importuri'))"),'Regional manager sees Importuri in Settings');
  await cdp.evaluate("[...document.querySelectorAll('.settings-tabs [role=tab]')].find(tab=>tab.textContent?.includes('Importuri')).click();true");
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.settings-imports input[type=file]')"),'regional manager import tools');
  check(await cdp.evaluate("!!document.querySelector('.settings-imports select')&&document.querySelectorAll('.settings-imports input[type=date]').length>=2"),'Regional manager sees type and explicit date selection');
  check(await cdp.evaluate("[...document.querySelectorAll('.settings-imports h2')].some(node=>node.textContent?.includes('Jurnal importuri'))"),'Durable import journal is visible');
  await waitFor(()=>cdp.evaluate("!!document.querySelector('.settings-imports [role=alert]')"),'explicit unavailable service status');
  check(await cdp.evaluate("!!document.querySelector('.settings-imports [role=alert]')"),'Missing import service is reported explicitly');
} finally {
  try{socket?.close();}catch{}
  await Promise.all([stopChild(chromeProcess),stopChild(server)]);
  db?.close();
  await removeFixture(directory);
}
console.log(`PASS: ${checks} Chrome lifecycle/accessibility and audit regression checks.`);
