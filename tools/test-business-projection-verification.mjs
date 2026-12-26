import assert from 'node:assert/strict';
import {chmodSync,copyFileSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,
  renameSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {build} from './test-node-bundle.mjs';

// Every consumer is a fresh Node process. Fixtures contain only a tiny synthetic
// SQLite table; counters observe real hash streams and real SQLite quick_check.
mkdirSync(resolve('work'),{recursive:true});
const root=mkdtempSync(resolve('work/projection-verification-test-'));
const version='a'.repeat(64),key='sales';
let checks=0;
try {
  const bundle=join(root,'api.mjs'),child=join(root,'child.mjs'),hook=join(root,'observe.mjs');
  await build({entryPoints:['lib/business-projection-verification.ts'],outfile:bundle,
    bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent'});
  // Observe the actual SQLite call inside the short-lived thread. Pause there
  // until the main thread has completed the selected race or HTTP round trip.
  writeFileSync(hook,String.raw`
import {workerData} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
const original=DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare=function(sql,...args){
  if(sql==='PRAGMA quick_check'){
    const {signal,gate,fault}=workerData;
    signal.postMessage('quick');
    if(Atomics.wait(gate,0,0,5000)==='timed-out')throw Error('Main thread failed to respond');
    if(fault==='exit')process.exit(0);
    if(fault==='error')throw Error('Synthetic SQLite error');
  }
  return original.call(this,sql,...args);
};
`);
  writeFileSync(child,String.raw`
import fs from 'node:fs';
import {dirname,join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import threads,{MessageChannel} from 'node:worker_threads';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
const input=JSON.parse(process.argv[2]),counts={hash:0,quick:0};
let raced=false;
const oldStream=fs.createReadStream,oldRead=fs.readSync,oldReadFile=fs.readFileSync,oldOpen=fs.openSync;
function replaceFile(path){const temp=path+'.replacement';fs.copyFileSync(path,temp);fs.chmodSync(temp,0o400);fs.renameSync(temp,path);}
function race(phase,fd){
  if(raced||input.race!==phase)return;raced=true;
  if(phase==='receipt-after-hash')replaceFile(join(dirname(input.path),'receipt.json'));
  else if(phase==='memo-during-read')replaceFile(join(dirname(input.path),'verification.json'));
  else if(phase==='memo-removed-during-read')fs.rmSync(join(dirname(input.path),'verification.json'));
  else if(phase==='memo-writable-during-read')fs.chmodSync(join(dirname(input.path),'verification.json'),0o600);
  else if(phase==='memo-symlink-during-read'){
    const memo=join(dirname(input.path),'verification.json');fs.renameSync(memo,memo+'.original');fs.symlinkSync(memo+'.original',memo);
  }else if(phase==='memo-and-data-during-read'){replaceFile(join(dirname(input.path),'verification.json'));replaceFile(input.path);}
  else if(phase==='memo-and-receipt-during-read'){replaceFile(join(dirname(input.path),'verification.json'));replaceFile(join(dirname(input.path),'receipt.json'));}
  else if(phase==='memo-during-open')replaceFile(join(dirname(input.path),'verification.json'));
  else if(phase==='memo-removed-during-open')fs.rmSync(join(dirname(input.path),'verification.json'));
  else if(phase==='memo-unlinked-writable-during-open'){fs.fchmodSync(fd,0o600);fs.rmSync(join(dirname(input.path),'verification.json'));}
  else if(phase==='memo-hardlink-during-open'){const path=join(dirname(input.path),'verification.json');fs.linkSync(path,path+'.alias');}
  else if(phase==='memo-unlinked-symlink-during-open'){
    const path=join(dirname(input.path),'verification.json');fs.rmSync(path);fs.symlinkSync(input.path,path);
  }else if(phase==='memo-and-data-during-open'){replaceFile(join(dirname(input.path),'verification.json'));replaceFile(input.path);}
  else if(phase==='memo-and-receipt-during-open'){replaceFile(join(dirname(input.path),'verification.json'));replaceFile(join(dirname(input.path),'receipt.json'));}
  else if(phase==='directory-during-quick'){
    fs.renameSync(dirname(input.path),dirname(input.path)+'.moved');
    fs.mkdirSync(dirname(input.path),{mode:0o700});
  }else replaceFile(input.path);
}
fs.createReadStream=function(...args){counts.hash++;const stream=oldStream.apply(this,args);
  stream.once('end',()=>{race('data-after-hash');race('receipt-after-hash');});return stream;};
let responded=false;
threads.Worker=class extends threads.Worker{
  constructor(file,options){
    if(Object.keys(options.env).length||options.execArgv.length)throw Error('Inherited worker settings');
    const {port1,port2}=new MessageChannel(),gate=new Int32Array(new SharedArrayBuffer(4));
    super(file,{...options,workerData:{...options.workerData,signal:port2,gate,fault:input.fault},
      transferList:[port2],execArgv:['--import',pathToFileURL(input.hook).href]});
    this.once('exit',()=>port1.close());
    port1.on('message',async()=>{
      counts.quick++;race('data-during-quick');race('directory-during-quick');
      if(input.health){
        const server=createServer((req,res)=>{res.writeHead(req.url==='/api/health'?200:404);res.end('ready');});
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        try{
          const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/health');
          responded=response.status===200&&await response.text()==='ready';
        }finally{server.close();}
      }
      Atomics.store(gate,0,1);Atomics.notify(gate,0);
    });
  }
};
fs.readSync=function(...args){const count=oldRead.apply(this,args);
  if(fs.readlinkSync('/proc/self/fd/'+args[0]).endsWith('/verification.json')){
    for(const phase of ['data-during-memo','memo-during-read','memo-removed-during-read','memo-writable-during-read',
      'memo-symlink-during-read','memo-and-data-during-read','memo-and-receipt-during-read'])race(phase);
  }
  return count;};
fs.openSync=function(path,...args){const fd=oldOpen.call(this,path,...args);
  if(String(path).endsWith('/verification.json')){
    for(const phase of ['memo-during-open','memo-removed-during-open','memo-unlinked-writable-during-open',
      'memo-hardlink-during-open','memo-unlinked-symlink-during-open','memo-and-data-during-open','memo-and-receipt-during-open'])race(phase,fd);
  }
  return fd;};
if(input.noBoot)fs.readFileSync=function(path,...args){if(path==='/proc/sys/kernel/random/boot_id')throw Error('Synthetic boot identity unavailable');return oldReadFile.call(this,path,...args);};
syncBuiltinESMExports();
const api=await import(pathToFileURL(input.bundle));
try{
  let component;
  if(input.action==='prepare'){
    const proof=await api.prepareProjectionComponent(input.path,{key:input.key,version:input.version,path:input.finalPath});
    if(input.loser){
      const other=await api.prepareProjectionComponent(input.otherPath,{key:input.key,version:input.version,path:input.finalPath});
      fs.renameSync(dirname(input.path),dirname(input.finalPath));proof.publishVerification();
      other.publishVerification();
    }else{
      fs.renameSync(dirname(input.path),dirname(input.finalPath));proof.publishVerification();component=proof.component;
    }
  }else if(input.concurrent){
    const values=await Promise.all([api.readVerifiedProjectionComponent(input.path,input.key,input.version),
      api.readVerifiedProjectionComponent(input.path,input.key,input.version)]);
    if(JSON.stringify(values[0])!==JSON.stringify(values[1]))throw Error('Concurrent verification disagrees');
    component=values[0];
  }else component=await api.readVerifiedProjectionComponent(input.path,input.key,input.version);
  console.log(JSON.stringify({passed:true,counts,component,raced,responded}));
}catch(error){console.log(JSON.stringify({passed:false,counts,error:String(error.message),raced}));}
`);
  function invoke(input){
    const result=spawnSync(process.execPath,[child,JSON.stringify({bundle,key,version,hook,...input})],
      {encoding:'utf8',timeout:20_000,maxBuffer:256*1024});
    assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
    const value=JSON.parse(result.stdout.trim());checks++;return value;
  }
  function database(directory){
    mkdirSync(directory,{recursive:true,mode:0o700});const path=join(directory,'data.sqlite');
    const db=new DatabaseSync(path);db.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY,value TEXT NOT NULL); INSERT INTO fixture VALUES(1,'synthetic')");db.close();
    chmodSync(path,0o400);return path;
  }
  let serial=0;
  function producer(){
    const path=database(join(root,'build-'+(++serial))),finalPath=join(root,'component-'+serial,'data.sqlite');
    const made=invoke({action:'prepare',path,finalPath});assert.equal(made.passed,true,JSON.stringify(made));
    assert.deepEqual(made.counts,{hash:1,quick:1});return finalPath;
  }
  function consumer(path,counts={hash:0,quick:0},extra={}){
    const result=invoke({path,...extra});assert.equal(result.passed,true,JSON.stringify(result));assert.deepEqual(result.counts,counts);return result;
  }
  function memo(path){return join(resolve(path,'..'),'verification.json');}
  function receipt(path){return join(resolve(path,'..'),'receipt.json');}
  function atomicFile(path,bytes){const tmp=path+'.tmp';writeFileSync(tmp,bytes,{mode:0o400,flag:'wx'});renameSync(tmp,path);}

  const fresh=producer();consumer(fresh);consumer(fresh);
  rmSync(memo(fresh));
  assert.equal(consumer(fresh,{hash:1,quick:1},{health:true}).responded,true);
  for(const fault of ['exit','error']){
    const path=producer();rmSync(memo(path));
    const result=invoke({path,fault});
    assert.equal(result.passed,false);assert.match(result.error,/integrity failed/);
    assert.deepEqual(result.counts,{hash:1,quick:1});assert.equal(existsSync(memo(path)),false);
  }
  // A legitimate concurrent publisher can atomically replace the optional memo.
  // Discard that memo and fully verify the same immutable data/receipt pair.
  for(const race of ['memo-during-read','memo-removed-during-read']){
    const result=consumer(fresh,{hash:1,quick:1},{race});assert.equal(result.raced,true);consumer(fresh);
  }
  for(const race of ['memo-writable-during-read','memo-symlink-during-read','memo-and-data-during-read','memo-and-receipt-during-read']){
    const path=producer(),result=invoke({path,race});assert.equal(result.raced,true);assert.equal(result.passed,false,race);
    assert.deepEqual(result.counts,race==='memo-and-receipt-during-read'?{hash:1,quick:1}:{hash:0,quick:0},race);
  }
  // Reproduce real unlink/rename after openSync and before the first fstat.
  // An unlinked safe memo is a miss; unsafe metadata and pair changes refuse.
  for(const race of ['memo-during-open','memo-removed-during-open']){
    const result=consumer(fresh,{hash:1,quick:1},{race});assert.equal(result.raced,true);consumer(fresh);
  }
  for(const race of ['memo-unlinked-writable-during-open','memo-hardlink-during-open','memo-unlinked-symlink-during-open',
    'memo-and-data-during-open','memo-and-receipt-during-open']){
    const path=producer(),result=invoke({path,race});assert.equal(result.raced,true);assert.equal(result.passed,false,race);
    assert.deepEqual(result.counts,race==='memo-and-receipt-during-open'?{hash:1,quick:1}:{hash:0,quick:0},race);
  }
  const initial=JSON.parse(readFileSync(memo(fresh),'utf8'));
  for(const file of ['data','receipt'])for(const field of ['dev','ino','mode','nlink','uid','gid','size','mtimeNs','ctimeNs']){
    assert.match(initial[file][field],/^\d+$/);assert.equal(typeof initial[file][field],'string');
  }
  assert.equal(initial.receiptSha256,createHash('sha256').update(readFileSync(receipt(fresh))).digest('hex'));

  // Existing warmup components have no memo. One fresh warmup process performs
  // the full checks; the next app process reuses that exact pair in this boot.
  rmSync(memo(fresh));consumer(fresh,{hash:1,quick:1});consumer(fresh);
  rmSync(memo(fresh));consumer(fresh,{hash:2,quick:2},{concurrent:true});consumer(fresh);
  for(const mutation of [value=>({...value,validator:'old-validator'}),value=>({...value,boot:'00000000-0000-0000-0000-000000000000'}),
    value=>({...value,data:{...value.data,ino:Number(value.data.ino)}}),value=>({...value,receiptSha256:'0'.repeat(64)})]){
    atomicFile(memo(fresh),JSON.stringify(mutation(JSON.parse(readFileSync(memo(fresh),'utf8')))));
    consumer(fresh,{hash:1,quick:1});consumer(fresh);
  }
  for(const malformed of ['', '{']){atomicFile(memo(fresh),malformed);consumer(fresh,{hash:1,quick:1});consumer(fresh);}
  rmSync(memo(fresh));consumer(fresh,{hash:1,quick:1},{noBoot:true});assert.equal(existsSync(memo(fresh)),false);
  consumer(fresh,{hash:1,quick:1},{noBoot:true});consumer(fresh,{hash:1,quick:1});consumer(fresh);

  // A restored mtime cannot conceal a chmod or same-size edit: ctime is part of
  // the strict bigint identity, as are inode, ownership, permissions and links.
  chmodSync(fresh,0o600);chmodSync(fresh,0o400);consumer(fresh,{hash:1,quick:1});consumer(fresh);
  const replacement=fresh+'.replacement';copyFileSync(fresh,replacement);chmodSync(replacement,0o400);renameSync(replacement,fresh);
  consumer(fresh,{hash:1,quick:1});consumer(fresh);
  atomicFile(receipt(fresh),readFileSync(receipt(fresh),'utf8')+'\n');consumer(fresh,{hash:1,quick:1});consumer(fresh);
  const tampered=producer(),previous=lstatSync(tampered),bytes=readFileSync(tampered);
  const offset=bytes.indexOf(Buffer.from('synthetic'));assert(offset>=0);bytes[offset]=83;
  chmodSync(tampered,0o600);writeFileSync(tampered,bytes);chmodSync(tampered,0o400);utimesSync(tampered,previous.atime,previous.mtime);
  const tamperResult=invoke({path:tampered});assert.equal(tamperResult.passed,false);assert.match(tamperResult.error,/checksum/);

  for(const unsafe of ['data-writable','receipt-writable','memo-writable','data-symlink','receipt-symlink','memo-symlink','data-hardlink','receipt-hardlink','journal']){
    const path=producer();
    const target=unsafe.startsWith('receipt')?receipt(path):unsafe.startsWith('memo')?memo(path):path;
    if(unsafe.endsWith('writable'))chmodSync(target,0o600);
    else if(unsafe.endsWith('symlink')){renameSync(target,target+'.original');symlinkSync(target+'.original',target);}
    else if(unsafe.endsWith('hardlink'))linkSync(target,target+'.alias');
    else writeFileSync(path+'-journal','synthetic',{mode:0o400});
    const result=invoke({path});assert.equal(result.passed,false,unsafe);assert.deepEqual(result.counts,{hash:0,quick:0});
  }
  const privatePath=producer();chmodSync(resolve(privatePath,'..'),0o750);
  assert.equal(invoke({path:privatePath}).passed,false);

  // Mutate a real pathname at the hash/SQLite/memo boundaries. A successful
  // check of the old descriptor may never certify its replacement.
  for(const race of ['data-after-hash','receipt-after-hash','data-during-quick','directory-during-quick','data-during-memo']){
    const path=producer();if(race!=='data-during-memo')rmSync(memo(path));
    const result=invoke({path,race});assert.equal(result.raced,true);assert.equal(result.passed,false,race);
    if(race!=='data-during-memo')assert.equal(existsSync(memo(path)),false,'A raced pair must not receive a memo');
  }
  const path=database(join(root,'loser-one')),otherPath=database(join(root,'loser-two')),finalPath=join(root,'winner','data.sqlite');
  const loser=invoke({action:'prepare',path,otherPath,finalPath,loser:true});assert.equal(loser.passed,false);
  assert.match(loser.error,/publication changed/);consumer(finalPath);
  const absent=invoke({path:join(root,'absent','data.sqlite')});assert.equal(absent.passed,true);assert.equal(absent.component,undefined);
  console.log(JSON.stringify({projectionVerification:'passed',checks,freshProcesses:true,syntheticOnly:true,liveDatabase:false}));
}finally{rmSync(root,{recursive:true,force:true});}
