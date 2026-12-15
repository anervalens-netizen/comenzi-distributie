import {mergeConcurrentOrders,orderSaveBody,sameEditableOrder} from './order-draft.ts';
import type {Order} from './types';
import type {PortfolioPartner} from './partner-portfolio-types';
import {transferBody,transferForm,sameTransferForm,type TransferWork} from './transfer-draft.ts';
import type {TransferView} from './transfer-types';
import {visitDateError} from './visit-date.ts';
import {currentLocalWorkUserId,readLocalWork,removeLocalWork,writeLocalWork} from './local-work.ts';
/** Account-bound durable work. Transactions never evict pending mutations. */
export type PendingOperation = { id:string; userId:string; entity:string; path:string; method:string; body:unknown; created:number; attempts:number; next:number; state:'pending'|'blocked'; error?:string; status?:number; orderWork?:{base:Order;local:Order}; transferWork?:TransferWork };
type Snapshot = {key:string;userId:string;path:string;value:unknown;at:number;bytes:number};
type SnapshotMetadata = {key:string;userId:string;path:string;at:number;bytes:number;pinned:boolean;fragments?:string[];arrayValue?:boolean};
type SnapshotStats = {key:'snapshot-stats';bytes:number;count:number;pinnedBytes:number};
type FragmentMarker = {__mobiupFragments:string[];property:string;count:number};
export type CoverageManifest = {
 version:1;
 preparedAt:number;
 paths:string[];
 valid:boolean;
 missing:string[];
 dataOnly:true;
 partners:{saved:number;total:number;limited:boolean};
 details:number;
 shellRequested:boolean;
};
export type SnapshotSaveResult = {saved:true;bytes:number;evicted:string[]};
export const OFFLINE_EVENT='mobiup-offline-work';
export const OFFLINE_CACHE_INVALIDATED_EVENT='mobiup-offline-cache-invalidated';
// Durable work stays at the original v1 format so an older installed PWA remains compatible.
const CACHE_DATABASE='mobiup-offline-cache-v1';
const MAX_SNAPSHOT_BYTES=8*1024*1024;
const MAX_TOTAL_BYTES=24*1024*1024;
const MAX_SNAPSHOTS=650;
const MAX_PINNED_ACCOUNT_BYTES=4*1024*1024;
const MAX_PINNED_TOTAL_BYTES=12*1024*1024;
const openings:Partial<Record<'cache'|'work',Promise<IDBDatabase>>>={};
const workChannel=typeof window!=='undefined'&&window.BroadcastChannel?new BroadcastChannel('mobiup-outbox-changes'):null;
const localNotify=()=>{if(typeof window!=='undefined')window.dispatchEvent(new Event(OFFLINE_EVENT));};
const transferEditors=new Set<string>();
const remoteTransferEditors=new Set<string>();
if(workChannel)workChannel.onmessage=event=>{
 const message=event.data;
 if(message?.type==='transfer-editor-query'){for(const id of transferEditors)workChannel.postMessage({type:'transfer-editor',id,dirty:true});return;}
 if(message?.type==='transfer-editor'){const changed=remoteTransferEditors.has(message.id)!==message.dirty;if(message.dirty)remoteTransferEditors.add(message.id);else remoteTransferEditors.delete(message.id);if(!changed)return;}
 localNotify();
};
/** Unsaved content also blocks activation when durable storage has failed. Only
 * random editor identities cross tabs; no account or transfer content does. */
export function setTransferEditorDirty(id:string,dirty:boolean){
 if(transferEditors.has(id)===dirty)return;
 if(dirty)transferEditors.add(id);else transferEditors.delete(id);
 workChannel?.postMessage({type:'transfer-editor',id,dirty});localNotify();
}

const notify=()=>{localNotify();workChannel?.postMessage('changed');};
if(typeof window!=='undefined'){window.addEventListener('pagehide',()=>{for(const id of transferEditors)workChannel?.postMessage({type:'transfer-editor',id,dirty:false});});window.addEventListener('pageshow',()=>{for(const id of transferEditors)workChannel?.postMessage({type:'transfer-editor',id,dirty:true});});}
const request=<T>(req:IDBRequest<T>)=>new Promise<T>((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
const PINNED_PATHS=['bootstrap','bootstrap?compact=1','auth/session'];
const isPinnedPath=(path:string)=>PINNED_PATHS.includes(path);
const isFragmentMarker=(value:unknown):value is FragmentMarker=>!!value&&typeof value==='object'&&Array.isArray((value as FragmentMarker).__mobiupFragments)&&typeof (value as FragmentMarker).property==='string';
export class OfflineSnapshotCapacityError extends Error {
 code:'SNAPSHOT_TOO_LARGE'|'OFFLINE_CAPACITY';
 bytes:number;
 constructor(code:'SNAPSHOT_TOO_LARGE'|'OFFLINE_CAPACITY',message:string,bytes:number){super(message);this.name='OfflineSnapshotCapacityError';this.code=code;this.bytes=bytes;}
}
function database(kind:'cache'|'work'='work'):Promise<IDBDatabase>{
 if(typeof indexedDB==='undefined')return Promise.reject(new Error('Stocarea locală nu este disponibilă.'));
 return openings[kind]??=new Promise<IDBDatabase>((resolve,reject)=>{
  let settled=false;
  const req=indexedDB.open(kind==='cache'?CACHE_DATABASE:'mobiup-offline-v3',1);
  req.onupgradeneeded=()=>{
   const d=req.result;
   d.createObjectStore('snapshots',{keyPath:'key'});
   d.createObjectStore('meta',{keyPath:'key'});
   if(kind==='work'){
    d.createObjectStore('work',{keyPath:'key'});
    d.createObjectStore('outbox',{keyPath:'id'}).createIndex('user','userId');
   }else{
    const index=d.createObjectStore('snapshotIndex',{keyPath:'key'});index.createIndex('at','at');index.createIndex('user','userId');
   }
  };
  req.onsuccess=()=>{
   if(settled){req.result.close();return;}settled=true;
   const d=req.result;d.onversionchange=()=>{d.close();delete openings[kind];};
   void(kind==='cache'?adoptLegacyCache(d):Promise.resolve()).then(()=>resolve(d),error=>{d.close();delete openings[kind];reject(error);});
  };
  req.onerror=()=>{if(settled)return;settled=true;delete openings[kind];reject(req.error);};
  req.onblocked=()=>{if(settled)return;settled=true;delete openings[kind];reject(new Error('Stocarea locală este ocupată de o altă fereastră. Reîncearcă.'));};
 });
}
/** One-time cache-only adoption. The old database, work/outbox and old-client snapshots are never rewritten. */
async function adoptLegacyCache(cache:IDBDatabase){
 if(await request(cache.transaction('meta','readonly').objectStore('meta').get('legacy-cache-adopted')))return;
 const legacy=await database('work');
 const rows=await request(legacy.transaction('snapshots','readonly').objectStore('snapshots').getAll()) as Snapshot[];
 const selected=rows.filter(row=>row&&typeof row.key==='string'&&typeof row.path==='string'&&row.bytes<=MAX_SNAPSHOT_BYTES).sort((a,b)=>Number(isPinnedPath(b.path))-Number(isPinnedPath(a.path))||b.at-a.at);
 const tx=cache.transaction(['snapshots','snapshotIndex','meta'],'readwrite');
 const done=new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);tx.onerror=()=>{};});
 const meta=tx.objectStore('meta');
 if(!await request(meta.get('legacy-cache-adopted'))){
  let bytes=0,count=0,pinnedBytes=0;
  for(const row of selected){
   if(count>=MAX_SNAPSHOTS||bytes+row.bytes>MAX_TOTAL_BYTES)continue;
   const pinned=isPinnedPath(row.path);tx.objectStore('snapshots').put(row);tx.objectStore('snapshotIndex').put({key:row.key,userId:row.userId,path:row.path,at:row.at,bytes:row.bytes,pinned});bytes+=row.bytes;count++;if(pinned)pinnedBytes+=row.bytes;
  }
  meta.put({key:'snapshot-stats',bytes,count,pinnedBytes});meta.put({key:'legacy-cache-adopted',at:Date.now()});
 }
 await done;
}
async function transaction<T>(stores:string[],mode:IDBTransactionMode,run:(tx:IDBTransaction)=>Promise<T>,retry=true):Promise<T>{
 const kind=stores.some(store=>store==='snapshots'||store==='snapshotIndex')?'cache':'work';
 const d=await database(kind);let tx:IDBTransaction;
 try{tx=d.transaction(stores,mode);}
 catch(error){if(retry&&error instanceof DOMException&&error.name==='InvalidStateError'){delete openings[kind];return transaction(stores,mode,run,false);}throw error;}
 const done=new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||new Error('Datele nu au fost salvate local.'));tx.onerror=()=>{};});
 try{const value=await run(tx);await done;return value;}catch(e){try{tx.abort();}catch{}await done.catch(()=>{});throw e;}
}
export async function snapshot<T>(userId:string,path:string):Promise<{value:T;at:number}|null>{
 if(!userId)return null;
 // Hold the same read view through reconstruction, even if another tab replaces
 // or evicts this generation while it is being read.
 return transaction(['snapshots'],'readonly',async tx=>{
 const store=tx.objectStore('snapshots');
 const row=await request(store.get(userId+'|'+path)) as Snapshot|undefined;
 if(!row)return null;
 if(!isFragmentMarker(row.value))return {value:row.value as T,at:row.at};
 const values:unknown[]=[];
 for(const fragmentPath of row.value.__mobiupFragments){
  const fragment=await request(store.get(userId+'|'+fragmentPath)) as Snapshot|undefined;
  if(!fragment||!Array.isArray(fragment.value))return null;
  values.push(...fragment.value);
 }
 if(values.length!==row.value.count)return null;
 return {value:{[row.value.property]:values} as T,at:row.at};
 });
}
async function statsFor(tx:IDBTransaction){
 const meta=tx.objectStore('meta'),stored=await request(meta.get('snapshot-stats')) as SnapshotStats|undefined;
 if(stored&&await request(meta.get('compact-pin-v1')))return stored;
 const index=tx.objectStore('snapshotIndex');
 const rows=await request(index.getAll()) as SnapshotMetadata[];
 for(const row of rows)if(row.pinned!==isPinnedPath(row.path)){row.pinned=isPinnedPath(row.path);await request(index.put(row));}
 await request(meta.put({key:'compact-pin-v1',value:true}));
 const stats:SnapshotStats={key:'snapshot-stats',bytes:rows.reduce((sum,row)=>sum+row.bytes,0),count:rows.length,pinnedBytes:rows.filter(row=>row.pinned).reduce((sum,row)=>sum+row.bytes,0)};
 await request(meta.put(stats));return stats;
}
function preparedSnapshot(userId:string,path:string,value:unknown):Snapshot{
 // Capture the structured-clone payload before awaiting storage; retain the
 // existing JSON size accounting and IndexedDB serialization semantics.
 value=structuredClone(value);
 let encoded:string;
 try{encoded=JSON.stringify(value);}catch{throw new Error('Datele primite nu pot fi serializate pentru folosire offline.');}
 if(encoded===undefined)throw new Error('Datele primite nu pot fi păstrate offline.');
 const bytes=encoded.length*2;
 if(bytes>MAX_SNAPSHOT_BYTES)throw new OfflineSnapshotCapacityError('SNAPSHOT_TOO_LARGE','Setul de date este prea mare pentru stocarea offline într-o singură bucată.',bytes);
 return {key:userId+'|'+path,userId,path,value,at:Date.now(),bytes};
}
class SnapshotChanged extends Error {}
async function publishSnapshots(rows:Snapshot[],expected?:Snapshot['value']):Promise<SnapshotSaveResult>{
 const bytes=rows.reduce((sum,row)=>sum+row.bytes,0),evicted:string[]=[];
 const capacity=()=>new OfflineSnapshotCapacityError('OFFLINE_CAPACITY','Spațiul offline sigur este ocupat de date esențiale. Setul nou nu a fost salvat.',bytes);
 if(rows.length>MAX_SNAPSHOTS||bytes>MAX_TOTAL_BYTES)throw capacity();
 const result=await transaction(['snapshots','snapshotIndex','meta'],'readwrite',async tx=>{
  const snapshots=tx.objectStore('snapshots'),index=tx.objectStore('snapshotIndex'),meta=tx.objectStore('meta');
  if(expected!==undefined){
   const current=await request(snapshots.get(rows[0].key));
   if(JSON.stringify(current?.value)!==JSON.stringify(expected))throw new SnapshotChanged();
  }
  const stats=await statsFor(tx);
  // An array may be a fragment of a generic marker at ANY path, including
  // paths without '#'. Only replace it through the connected-group path below.
  // Missing v1/type metadata needs just this payload, never eager enrichment.
  if(rows.length===1&&!isFragmentMarker(rows[0].value)){
   const row=rows[0],previous=await request(index.get(row.key)) as SnapshotMetadata|undefined;
   let grouped=!!previous?.fragments?.length||previous?.arrayValue===true;
   if(previous&&!grouped&&(previous.fragments===undefined||previous.arrayValue===undefined)){
    const cached=await request(snapshots.get(row.key)) as Snapshot|undefined;
    grouped=isFragmentMarker(cached?.value)||Array.isArray(cached?.value);
   }
   const projectedBytes=stats.bytes+bytes-(previous?.bytes??0),projectedCount=stats.count+(previous?0:1);
   if(!grouped&&projectedBytes<=MAX_TOTAL_BYTES&&projectedCount<=MAX_SNAPSHOTS){
    const pinned=isPinnedPath(row.path),projectedPinned=stats.pinnedBytes+(pinned?bytes:0)-(previous?.pinned?previous.bytes:0);
    if(pinned){
     // There are exactly three pinned paths per account. Read their current
     // rows under this same write lock instead of scanning every account.
     const account=await Promise.all(PINNED_PATHS.map(path=>request(index.get(row.userId+'|'+path)))) as (SnapshotMetadata|undefined)[];
     const accountBytes=account.reduce((sum,other)=>sum+(other?.pinned?other.bytes:0),0)+bytes-(previous?.pinned?previous.bytes:0);
     if(projectedPinned>MAX_PINNED_TOTAL_BYTES||accountBytes>MAX_PINNED_ACCOUNT_BYTES)throw new OfflineSnapshotCapacityError('OFFLINE_CAPACITY','Datele minime de pornire depășesc bugetul offline sigur.',bytes);
    }
    const {key,userId,path,at}=row;
    snapshots.put(row);index.put({key,userId,path,at,bytes,pinned,fragments:[],arrayValue:Array.isArray(row.value)});
    await request(meta.put({key:'snapshot-stats',bytes:projectedBytes,count:projectedCount,pinnedBytes:projectedPinned}));
    return {saved:true as const,bytes,evicted};
   }
  }
  const existing=await request(index.index('at').getAll()) as SnapshotMetadata[];
  // Group membership is needed only for pressure, markers or array replacement.
  // Enrich v1 rows here, including rows written later by an older tab; keeping
  // this inside the publishing transaction preserves rollback and group integrity.
  for(const row of existing)if(!row.fragments){
   const cached=await request(snapshots.get(row.key)) as Snapshot|undefined;
   row.fragments=cached&&isFragmentMarker(cached.value)?cached.value.__mobiupFragments:[];
   await request(index.put(row));
  }
  const byKey=new Map(existing.map(row=>[row.key,row])),incoming=new Map(rows.map(row=>[row.key,row]));
  const links=new Map<string,Set<string>>();
  const link=(a:string,b:string)=>{if(!links.has(a))links.set(a,new Set());links.get(a)!.add(b);};
  for(const row of existing)for(const path of row.fragments??[]){const key=row.userId+'|'+path;link(row.key,key);link(key,row.key);}
  const group=(key:string)=>{
   const keys=new Set([key]);for(const next of keys)for(const linked of links.get(next)??[])keys.add(linked);
   return [...keys].map(key=>byKey.get(key)).filter((row):row is SnapshotMetadata=>!!row);
  };
  const removed=new Set<string>(),protectedKeys=new Set(incoming.keys());
  for(const row of rows)if(isFragmentMarker(row.value))for(const path of row.value.__mobiupFragments)protectedKeys.add(row.userId+'|'+path);
  let projectedBytes=stats.bytes+bytes,projectedCount=stats.count+rows.length;
  const remove=(row:SnapshotMetadata)=>{if(!removed.has(row.key)){removed.add(row.key);projectedBytes-=row.bytes;projectedCount--;}};
  // Replacement retires the previous generation in the publishing transaction.
  for(const row of rows)for(const old of group(row.key)){
   if(protectedKeys.has(old.key)&&!incoming.has(old.key))continue;
   if(old.pinned&&!incoming.has(old.key))throw capacity();
   remove(old);
  }
  for(const row of existing){
   if(projectedBytes<=MAX_TOTAL_BYTES&&projectedCount<=MAX_SNAPSHOTS)break;
   if(removed.has(row.key))continue;
   const members=group(row.key);
   if(members.some(member=>member.pinned||protectedKeys.has(member.key)))continue;
   for(const member of members){remove(member);evicted.push(member.key);}
  }
  if(projectedBytes>MAX_TOTAL_BYTES||projectedCount>MAX_SNAPSHOTS)throw capacity();
  const pinnedRows=[...existing.filter(row=>row.pinned&&!removed.has(row.key)),...rows.filter(row=>isPinnedPath(row.path))];
  const projectedPinned=pinnedRows.reduce((sum,row)=>sum+row.bytes,0);
  for(const row of rows)if(isPinnedPath(row.path)&&(
   projectedPinned>MAX_PINNED_TOTAL_BYTES||pinnedRows.filter(other=>other.userId===row.userId).reduce((sum,other)=>sum+other.bytes,0)>MAX_PINNED_ACCOUNT_BYTES
  ))throw new OfflineSnapshotCapacityError('OFFLINE_CAPACITY','Datele minime de pornire depășesc bugetul offline sigur.',bytes);
  // Also validate markers passed through saveSnapshot. A marker can only become
  // visible alongside its complete, same-account array fragments.
  for(const row of rows)if(isFragmentMarker(row.value)){
   let count=0;
   for(const path of row.value.__mobiupFragments){
    const key=row.userId+'|'+path;
    const fragment=incoming.get(key)??(!removed.has(key)?await request(snapshots.get(key)) as Snapshot|undefined:undefined);
    if(!fragment||!Array.isArray(fragment.value))throw new Error('Snapshotul offline fragmentat este incomplet.');
    count+=fragment.value.length;
   }
   if(count!==row.value.count)throw new Error('Snapshotul offline fragmentat este incomplet.');
  }
  // Queue all writes without a per-fragment transaction or round trip. Aborts,
  // quota errors and interrupted tabs roll back deletions, index and marker too.
  for(const key of removed){snapshots.delete(key);index.delete(key);}
  for(const row of rows){
   const {key,userId,path,at,bytes}=row;
   snapshots.put(row);index.put({key,userId,path,at,bytes,pinned:isPinnedPath(path),fragments:isFragmentMarker(row.value)?row.value.__mobiupFragments:[],arrayValue:Array.isArray(row.value)});
  }
  await request(meta.put({key:'snapshot-stats',bytes:projectedBytes,count:projectedCount,pinnedBytes:projectedPinned}));
  return {saved:true as const,bytes,evicted};
 });
 if(evicted.length)notify();
 return result;
}
export async function saveSnapshot(userId:string,path:string,value:unknown):Promise<SnapshotSaveResult|undefined>{
 if(!userId)return;
 return publishSnapshots([preparedSnapshot(userId,path,value)]);
}
export async function saveFragmentedSnapshot(userId:string,path:string,property:string,values:unknown[],chunkSize=250){
 if(!userId)throw new Error('Contul pentru stocarea offline lipsește.');
 if(!Number.isSafeInteger(chunkSize)||chunkSize<1)throw new Error('Dimensiunea fragmentului offline este invalidă.');
 const stamp=crypto.randomUUID(),fragmentPaths:string[]=[];
 const rows:Snapshot[]=[];
 for(let offset=0;offset<values.length;offset+=chunkSize){
  const fragmentPath=path+'#'+stamp+'-'+fragmentPaths.length;
  rows.push(preparedSnapshot(userId,fragmentPath,values.slice(offset,offset+chunkSize)));
  fragmentPaths.push(fragmentPath);
 }
 rows.push(preparedSnapshot(userId,path,{__mobiupFragments:fragmentPaths,property,count:values.length}));
 await publishSnapshots(rows);
 return {fragments:fragmentPaths,count:values.length};
}
export async function saveCoverageManifest(userId:string,manifest:CoverageManifest){
 await saveWork(userId,'coverage','portfolio',manifest);
}
export async function readCoverageManifest(userId:string):Promise<CoverageManifest|null>{
 const manifest=await readWork<CoverageManifest>(userId,'coverage','portfolio');
 if(!manifest||manifest.version!==1)return null;
 const missing:string[]=[];
 for(const path of manifest.paths)if(!await snapshot(userId,path))missing.push(path);
 if(!missing.length&&manifest.valid)return manifest;
 const checked={...manifest,valid:manifest.valid&&missing.length===0,missing};
 if(JSON.stringify(checked)!==JSON.stringify(manifest))await saveCoverageManifest(userId,checked);
 return checked;
}
// Shared session authority uses only metadata in the original v1 store.
export type SessionFence={epoch:string;rejected:boolean;userId?:string;admissionEpoch?:string};
let memoryFence:SessionFence={epoch:'',rejected:false};
let durableSession=true;
export const sessionStorageAvailable=()=>durableSession;
const sessionStorageError=()=>new Error('Verificarea stocării locale nu este disponibilă. Modul offline este dezactivat în această filă.');
// A blocked open or stalled transaction must never hold online login hostage.
// Once degraded, this document cannot read or publish authentication snapshots.
async function sessionMetadata<T>(run:(store:IDBObjectStore)=>Promise<T>,fallback:()=>T):Promise<T>{
 if(!durableSession)return fallback();
 let active=true,tx:IDBTransaction|undefined;
 let timer:ReturnType<typeof setTimeout>|undefined;
 const operation=(async()=>{
  const db=await database();
  if(!active)throw sessionStorageError();
  tx=db.transaction('meta','readwrite');
  const done=new Promise<void>((resolve,reject)=>{tx!.oncomplete=()=>resolve();tx!.onabort=()=>reject(tx!.error||sessionStorageError());tx!.onerror=()=>{};});
  try{const result=await run(tx.objectStore('meta'));await done;return result;}
  catch(error){try{tx.abort();}catch{}await done.catch(()=>{});throw error;}
 })();
 try{return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{active=false;try{tx?.abort();}catch{}reject(sessionStorageError());},1000);})]);}
 catch{
  if(durableSession){durableSession=false;if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('mobiup-storage-error',{detail:sessionStorageError().message}));}
  return fallback();
 }finally{active=false;clearTimeout(timer);}
}
export async function sessionFence():Promise<SessionFence>{
 const value=await sessionMetadata(async store=>(await request(store.get('session-fence')))?.value??{epoch:'',rejected:false},()=>memoryFence);
 memoryFence=value;return value;
}
function admittedFence(current:SessionFence,expected:SessionFence,userId:string):SessionFence|null{
 // Concurrent positives may join the same uninterrupted account admission.
 // Rejection or A -> B -> A starts a new admission, fencing older positives.
 const sameAccount=!current.rejected&&current.userId===userId;
 if(current.epoch!==expected.epoch&&!(sameAccount&&current.admissionEpoch!==undefined&&(current.admissionEpoch===expected.epoch||(expected.userId===userId&&expected.admissionEpoch===current.admissionEpoch))))return null;
 return {epoch:crypto.randomUUID(),rejected:false,userId,admissionEpoch:sameAccount?current.admissionEpoch??current.epoch:current.epoch};
}
export async function rejectSessionFence(expected?:SessionFence,confirmedAdmissionUser?:string){
 const value:SessionFence={epoch:crypto.randomUUID(),rejected:true};
 const matches=(current:SessionFence)=>!expected||current.epoch===expected.epoch||(
  !!confirmedAdmissionUser&&!current.rejected&&!expected.rejected&&current.userId===confirmedAdmissionUser&&current.admissionEpoch!==undefined&&(
   expected.userId===confirmedAdmissionUser&&expected.admissionEpoch===current.admissionEpoch||
   !expected.userId&&current.admissionEpoch===expected.epoch));
 // Only a server-confirmed logout may supersede refreshes of its captured
 // admission. The comparison and rejection share one metadata transaction;
 // a new login, A -> B -> A or rejection never joins that old admission.
 const accepted=await sessionMetadata(async store=>{
  const current=(await request(store.get('session-fence')))?.value as SessionFence|undefined;
  if(!matches(current??{epoch:'',rejected:false}))return false;
  await request(store.put({key:'session-fence',value}));return true;
 },()=>matches(memoryFence));
 if(accepted)memoryFence=value;return accepted?value:null;
}
export async function acceptSessionFence(expected:SessionFence,userId:string){
 const value=await sessionMetadata(async store=>{
  const current=(await request(store.get('session-fence')))?.value??{epoch:'',rejected:false};
  const next=admittedFence(current,expected,userId);if(!next)return null;
  await request(store.put({key:'session-fence',value:next}));
  await request(store.put({key:'active',value:userId}));return next;
 },()=>admittedFence(memoryFence,expected,userId));
 if(value)memoryFence=value;return !!value;
}
let sessionGateTail:Promise<unknown>=Promise.resolve();
function documentSessionGate<T>(run:()=>Promise<T>):Promise<T>{
 const result=sessionGateTail.then(run,run);sessionGateTail=result.catch(()=>{});return result;
}
export async function withSessionGate<T>(run:()=>Promise<T>,online=false):Promise<T>{
 if(typeof navigator==='undefined'||!navigator.locks){if(online)return documentSessionGate(run);throw sessionStorageError();}
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),1000);
 let entered=false;
 try{return await navigator.locks.request('mobiup-session-binding',{signal:controller.signal},()=>{entered=true;clearTimeout(timer);return run();});}
 catch(error){if(entered||!online)throw error;return documentSessionGate(run);}
 finally{clearTimeout(timer);}
}
// All cooperating tabs serialize queue additions with worker activation. Legacy
// installed clients do not honor this lock; retaining their assets remains vital.
export function withOutboxGate<T>(run:()=>Promise<T>,activation=false):Promise<T>{
 if(typeof navigator!=='undefined'&&navigator.locks)return navigator.locks.request('mobiup-outbox-activation',run);
 if(activation)return Promise.reject(new Error('Actualizarea sigură între file nu este disponibilă. Sincronizează lucrul și redeschide aplicația într-un browser actualizat.'));
 return run(); // Saving remains available; this browser cannot offer activation.
}
export async function pendingOperationCount(){
 // Advisory UI signals, not acknowledgements from frozen/background tabs. Safe
 // activation must keep the current documents and their old shell caches; this
 // timeout must never authorize a reload or cache eviction. Durable work below
 // is counted transactionally across all accounts.
 if(workChannel){workChannel.postMessage({type:'transfer-editor-query'});await new Promise(resolve=>setTimeout(resolve,30));}
 return transaction(['outbox','work'],'readonly',async tx=>{
 const count=await request(tx.objectStore('outbox').count());
 const work=await request(tx.objectStore('work').getAll()) as {key:string;value:TransferWork}[];
 return count+transferEditors.size+remoteTransferEditors.size+work.filter(row=>row.key.includes('|transfer|')&&(row.value.branches?.length||!sameTransferForm(row.value.local,transferForm(row.value.base)))).length;
});}
/** Transfer edits and their queue entry commit together. A stale tab retains a
 * recovery branch instead of overwriting another tab's durable draft. */
export async function saveTransferWork(userId:string,id:string,value:TransferWork,expectedVersion:string|null){
 const result=await withOutboxGate(()=>transaction(['work','outbox','meta'],'readwrite',async tx=>{
  const fence=(await request(tx.objectStore('meta').get('session-fence')))?.value as SessionFence|undefined;
  if(!userId||currentLocalWorkUserId()!==userId||fence?.rejected||fence?.userId&&fence.userId!==userId)throw new Error('Contul s-a schimbat. Redeschide transferul.');
  const store=tx.objectStore('work'),key=userId+'|transfer|'+id;
  const previous=(await request(store.get(key)))?.value as TransferWork|undefined;
  if((previous?.version??null)!==expectedVersion){
   const latest=previous??value;
   const branches=[...(latest.branches||[])];
   if(!sameTransferForm(latest.local,value.local)&&!branches.some(branch=>sameTransferForm(branch,value.local)))branches.push(value.local);
   const conflict={...latest,version:crypto.randomUUID(),branches};
   await request(store.put({key,value:conflict}));
   const outbox=tx.objectStore('outbox'),rows=await request(outbox.index('user').getAll(userId)) as PendingOperation[];
   for(const op of rows)if(op.path==='transfers/'+id)await request(outbox.put({...op,state:'blocked',error:'Modificări concurente păstrate. Compară versiunile.'}));
   return {work:conflict,conflict:true};
  }
  const work={...value,version:crypto.randomUUID()};
  const outbox=tx.objectStore('outbox'),rows=await request(outbox.index('user').getAll(userId)) as PendingOperation[];
  const path='transfers/'+id;
  const previousOp=rows.filter(op=>op.path===path&&op.method==='PUT'&&!op.attempts&&op.state==='pending').at(-1);
  const op:PendingOperation={id:previousOp?.id??crypto.randomUUID(),userId,path,entity:path,method:'PUT',body:transferBody(work.local,work.base.revision),transferWork:work,created:previousOp?.created??Math.max(Date.now(),...rows.map(row=>row.created+1)),attempts:0,next:0,state:'pending'};
  await request(store.put({key,value:work}));await request(outbox.put(op));return {work,conflict:false};
 }));notify();return result;
}
export async function acceptTransferWork(userId:string,record:TransferView){
 const pending=await transaction(['work','outbox'],'readwrite',async tx=>{
  const store=tx.objectStore('work'),key=userId+'|transfer|'+record.id;
  const work=(await request(store.get(key)))?.value as TransferWork|undefined;
  const rows=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
  if(rows.some(op=>op.path==='transfers/'+record.id)||work?.branches?.length||work&&!sameTransferForm(work.local,transferForm(record)))return true;
  await request(store.delete(key));return false;
 });notify();return pending;
}
export async function transferRecoveries(userId:string){return transaction(['work'],'readonly',async tx=>(await request(tx.objectStore('work').getAll()) as {key:string;value:TransferWork}[]).filter(row=>row.key.startsWith(userId+'|recovered-transfer|')).map(row=>({id:row.key.slice((userId+'|recovered-transfer|').length),work:row.value})));}
export async function transferWorks(userId:string){return transaction(['work'],'readonly',async tx=>(await request(tx.objectStore('work').getAll()) as {key:string;value:TransferWork}[]).filter(row=>row.key.startsWith(userId+'|transfer|')).map(row=>row.value));}

export async function rememberAccount(userId:string,expected?:SessionFence){
 await sessionMetadata(async store=>{
  if(expected&&(await request(store.get('session-fence')))?.value?.epoch!==expected.epoch)return;
  await request(store.put({key:'active',value:userId}));
 },()=>undefined);
}
export async function lastAccount(){return transaction(['meta'],'readonly',async tx=>(await request(tx.objectStore('meta').get('active')))?.value as string||'');}
export async function readWork<T>(userId:string,scope:string,id:string){return transaction(['work'],'readonly',async tx=>(await request(tx.objectStore('work').get(userId+'|'+scope+'|'+id)))?.value as T|undefined);}
// A draft is explicit user input. Older clients also saved unedited GETs, so
// retain their raw value for recovery without letting it shadow a newer GET.
export async function partnerWork(userId:string,id:string){
 return transaction(['work','outbox'],'readonly',async tx=>{
  const row=await request(tx.objectStore('work').get(userId+'|partner|'+id));
  const path='partner/portfolio/'+encodeURIComponent(id);
  const ops=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
  const pending=ops.filter(op=>op.path===path&&op.method==='PATCH').sort((a,b)=>b.created-a.created)[0];
  return {value:row?.value as PortfolioPartner|undefined,
   edited:row?.edited===true,pending:pending?.body as PortfolioPartner|undefined};
 });
}
export async function savePartnerEdit(userId:string,id:string,expected:PortfolioPartner|undefined,value:PortfolioPartner){
 if(!userId)throw new Error('Lipsește contul pentru salvarea locală.');
 return transaction(['work'],'readwrite',async tx=>{
  const store=tx.objectStore('work'),key=userId+'|partner|'+id;
  const row=await request(store.get(key));
  if(JSON.stringify(row?.value)!==JSON.stringify(expected))throw Object.assign(new Error('Fișa a fost modificată în altă filă. Redeschide fișa.'),{name:'PartnerEditConflict'});
  await putPartnerEdit(store,userId,id,row?.value,value);
 });
}
// An offline save may submit a pristine server form without triggering an
// input event first. Preserve any superseded edit in the same transaction.
async function putPartnerEdit(store:IDBObjectStore,userId:string,id:string,previous:PortfolioPartner|undefined,value:PortfolioPartner){
 if(previous&&(previous.revision!==value.revision||previous.addressFingerprint!==value.addressFingerprint)){
  await request(store.put({key:userId+'|recovered-partner|'+id+'|'+crypto.randomUUID(),value:previous}));
 }
 await request(store.put({key:userId+'|partner|'+id,value,edited:true}));
}
export function validPartnerConfirmation(saved:unknown,id:string):saved is PortfolioPartner{
 return object(saved)&&saved.id===id&&Number.isSafeInteger(saved.revision)&&typeof saved.addressFingerprint==='string'
  &&typeof saved.phone==='string'&&typeof saved.email==='string'&&typeof saved.contact==='string'
  &&(saved.latitude===null||Number.isFinite(saved.latitude))&&(saved.longitude===null||Number.isFinite(saved.longitude));
}
export function afterPartnerSync(current:PortfolioPartner|undefined,submitted:PortfolioPartner,saved:PortfolioPartner){
 if(!current||JSON.stringify(current)===JSON.stringify(submitted))return undefined;
 if(current.revision!==submitted.revision||current.addressFingerprint!==submitted.addressFingerprint||
    current.addressFingerprint!==saved.addressFingerprint)return current;
 return {...current,revision:saved.revision};
}
async function retirePartnerEdit(tx:IDBTransaction,userId:string,id:string,submitted:PortfolioPartner,saved?:PortfolioPartner,operationId?:string){
 const store=tx.objectStore('work'),key=userId+'|partner|'+id;
 const current=await request(store.get(key));
 if(!current)return;
 const path='partner/portfolio/'+encodeURIComponent(id);
 const ops=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
 if(ops.some(op=>op.id!==operationId&&op.path===path&&op.method==='PATCH'))return;
 if(JSON.stringify(current.value)===JSON.stringify(submitted)){await request(store.delete(key));return true;}
 else if(saved&&current.edited){
  const next=afterPartnerSync(current.value,submitted,saved);
  if(next&&next!==current.value){await request(store.put({...current,value:next}));return true;}
 }
}
export function confirmPartnerEdit(userId:string,id:string,submitted:PortfolioPartner){
 return transaction(['work','outbox'],'readwrite',tx=>retirePartnerEdit(tx,userId,id,submitted));
}
export async function saveWork(userId:string,scope:string,id:string,value:unknown){await transaction(['work'],'readwrite',tx=>request(tx.objectStore('work').put({key:userId+'|'+scope+'|'+id,value})));}
async function archiveOrderWork(store:IDBObjectStore,userId:string,id:string,value:unknown){
 const key=userId+'|recovered-order|'+id,previous=await request(store.get(key));
 if(previous&&JSON.stringify(previous.value)===JSON.stringify(value))return;
 await request(store.put({key:previous?key+'|'+crypto.randomUUID():key,value}));
}
export async function saveOrderWork(userId:string,id:string,value:{base:Order;local:Order}){
 await transaction(['work'],'readwrite',async tx=>{const store=tx.objectStore('work'),key=userId+'|order|'+id;
  const settled=(await request(store.get(userId+'|order-list|settled')))?.value;
  if(settled?.[id]==='deleted'){await archiveOrderWork(store,userId,id,value);return;}
  // A comparison base belongs to this editor's content, not to another tab.
  await request(store.put({key,value}));
 });
}
export async function clearConfirmedOrderWork(userId:string,id:string,confirmed:Order){
 await transaction(['work','outbox'],'readwrite',async tx=>{
  const work=tx.objectStore('work'),key=userId+'|order|'+id,row=await request(work.get(key));
  const pending=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
  if(row?.value?.local&&row.value.base?.revision===confirmed.revision&&sameEditableOrder(row.value.local,confirmed)&&!pending.some(op=>entityFor(op.path,op.body)==='orders/'+id))await request(work.delete(key));
 });
}
// Clean recovery copies can be retired against a live document, but an older
// response must never erase a newer comparison base or queued/unsaved edits.
function cleanOrderWork(value:{base:Order;local:Order}|undefined,remote:Order){
 return !!value?.base&&!!value.local&&value.base.id===remote.id&&value.local.id===remote.id
  &&value.base.revision<=remote.revision
  &&(sameEditableOrder(value.base,value.local)||sameEditableOrder(value.local,remote));
}
export async function acceptAuthoritativeOrder(userId:string,order:Order){
 const pending=await transaction(['work','outbox'],'readwrite',async tx=>{
  const store=tx.objectStore('work'),key=userId+'|order-list|confirmed';
  const projection=(await request(store.get(key)))?.value as Record<string,Order>||{};
  const previous=projection[order.id];
  if(!previous||(previous.status==='draft'&&order.status!=='draft')||(previous.status===order.status&&previous.revision<=order.revision))projection[order.id]=order;
  await request(store.put({key,value:projection}));
  await reconcileOrderListInTransaction(tx,userId,[order],false);
  const rows=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
  const pending=rows.some(op=>entityFor(op.path,op.body)==='orders/'+order.id);
  const workKey=userId+'|order|'+order.id,stored=await request(store.get(workKey));
  if(!pending&&cleanOrderWork(stored?.value,order))await request(store.delete(workKey));
  return pending;
 });
 // Re-read the legacy mirror after the transaction; do not remove a different
 // tab's edit captured before an await. Keep it when any request is unresolved.
 if(!pending&&cleanOrderWork(readLocalWork<{base:Order;local:Order}>('order',userId,order.id).value??undefined,order)){
  const error=removeLocalWork('order',userId,order.id);if(error)throw new Error(error);
 }
}
/** Only a provably invalid, byte-equivalent legacy visit can be retired locally.
 * Server date validation precedes all UUID side effects. Valid/lost-response
 * requests must retain their identity and are never eligible here. */
export async function unlockVisitWork(userId:string,id:string,expected:unknown){
 if(!userId||!object(expected)||typeof expected.id!=='string'||typeof expected.followUpDate!=='string'||!visitDateError(expected.followUpDate))throw new Error('Vizita nu poate fi retrasă automat.');
 const run=async()=>{
  const token=await claimLease(userId);if(!token)throw new Error('Sincronizarea este în curs. Reîncearcă.');
  try{
   await withOutboxGate(()=>transaction(['work','outbox','meta'],'readwrite',async tx=>{
    if((await request(tx.objectStore('meta').get('lease|'+userId)))?.token!==token)throw new Error('Sincronizare preluată de altă fereastră.');
    const store=tx.objectStore('work'),outbox=tx.objectStore('outbox'),key=userId+'|visit|'+id,current=await request(store.get(key));
    const payload=JSON.stringify(expected);
    const editKey=userId+'|visit-edit|'+id,edit=await request(store.get(editKey));
    // Prior clients may already have unlocked this exact invalid payload while
    // leaving its outbox row behind. A newer pending copy still defeats CAS.
    if(JSON.stringify(current?current.value:edit?.value)!==payload)throw new Error('Vizita locală s-a schimbat. Redeschide fișa înainte de corectare.');
    if(edit&&JSON.stringify(edit.value)!==payload)throw new Error('Există deja o corectare locală. Redeschide fișa înainte de corectare.');
    const path='partner/portfolio/'+encodeURIComponent(id)+'/visits';
    const rows=await request(outbox.index('user').getAll(userId)) as PendingOperation[];
    for(const op of rows){
     if(op.userId!==userId||op.path!==path||op.entity!==path||op.method!=='POST'||JSON.stringify(op.body)!==payload)continue;
     await request(store.put({key:userId+'|resolved-operation|'+op.id,value:op}));
     await request(outbox.delete(op.id));
    }
    await request(store.put({key:editKey,value:expected}));
    await request(store.delete(key));
   }));
   notify();
   if(JSON.stringify(readLocalWork('visit',userId,id).value)===JSON.stringify(expected)){
    const error=removeLocalWork('visit',userId,id);if(error)throw new Error(error);
   }
  }finally{await releaseLease(userId,token);}
 };
 if(typeof navigator!=='undefined'&&navigator.locks)return navigator.locks.request('mobiup-outbox-'+userId,run);
 return run();
}
export async function removeWork(userId:string,scope:string,id:string){await transaction(['work'],'readwrite',tx=>request(tx.objectStore('work').delete(userId+'|'+scope+'|'+id)));}
export async function migrateLegacy(userId:string){
 if(!userId||typeof localStorage==='undefined')return;
 const prefix='mobiup-work-v1:';
 const rows: {key:string;value:unknown}[]=[];
 for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(!key?.startsWith(prefix))continue;try{const raw=JSON.parse(localStorage.getItem(key)||'null');const parts=key.split(':');if(raw?.version===1&&raw.userId===userId)rows.push({key:userId+'|'+decodeURIComponent(parts[1])+'|'+raw.documentId,value:raw.value});}catch{}}
 await transaction(['work'],'readwrite',async tx=>{for(const row of rows){if(!await request(tx.objectStore('work').get(row.key)))await request(tx.objectStore('work').put(row));}});
 // Legacy copies remain as an additional recovery source; never delete on migration.
}
export async function pendingOperations(userId:string){return transaction(['outbox'],'readonly',async tx=>(await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[]).sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id)));}
function entityFor(path:string,body:unknown){return path==='orders'?'orders/'+String((body as {id?:string})?.id):path==='partner/planning'?'plan/'+String((body as {date?:string})?.date):path;}
export class DeletedOrderWorkError extends Error {
 readonly status=404;
 constructor(){super('Comanda a fost ștearsă. Modificările locale sunt păstrate pentru recuperare.');}
}
export async function enqueue(userId:string,path:string,method:string,body:unknown,local?:{scope:string;id:string;value:unknown;expected?:unknown}){
 if(!userId)throw new Error('Contul trebuie pregătit online înainte de lucru offline.');
 if(!((path==='orders'&&method==='POST')||(/^orders\/[^/]+$/.test(path)&&method==='PUT')||(/^partner\/portfolio\/[^/]+$/.test(path)&&method==='PATCH')||(/^partner\/portfolio\/[^/]+\/visits$/.test(path)&&method==='POST')||(path==='partner/planning'&&method==='PUT')))throw new Error('Această operațiune necesită conexiune și confirmare pe server.');
 const operation:PendingOperation={id:crypto.randomUUID(),userId,path,method,body,entity:entityFor(path,body),created:Date.now(),attempts:0,next:0,state:'pending'};
 const retired=await withOutboxGate(()=>transaction(['work','outbox'],'readwrite',async tx=>{
  if(operation.entity.startsWith('orders/')){
   const store=tx.objectStore('work'),id=operation.entity.slice(7);
   if(method!=='POST'&&(await request(store.get(userId+'|order-list|settled')))?.value?.[id]==='deleted'){
    await request(store.put({key:userId+'|resolved-operation|'+operation.id,value:operation}));
    if(local)await archiveOrderWork(store,userId,id,local.value);
    return true;
   }
  }
  if(local){
   const key=userId+'|'+local.scope+'|'+local.id;
   const store=tx.objectStore('work');
   if(local.scope==='partner'){
    const existing=await request(store.get(key));
    if(Object.hasOwn(local,'expected')&&JSON.stringify(existing?.value)!==JSON.stringify(local.expected))throw new Error('Fișa s-a schimbat în altă filă. Redeschide fișa.');
    await putPartnerEdit(store,userId,local.id,existing?.value,local.value as PortfolioPartner);
   }else if(local.scope==='plans'&&path==='partner/planning'&&object(body)&&typeof body.date==='string'&&local.id===weekOf(body.date)){
    const draft=(await request(store.get(key)))?.value;
    if(draft?.[body.date]&&JSON.stringify(draft[body.date])!==JSON.stringify(body.stops))throw new Error('Planul s-a schimbat în altă filă. Redeschide planul.');
    const value={...(draft??(object(local.value)?local.value:{})),[body.date]:body.stops};
    await request(store.put({key,value}));
   }else await request(store.put({key,value:local.value}));
  }
  const all=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
  if(local?.scope==='order'&&object(local.value)&&object(local.value.base)&&object(local.value.local))operation.orderWork=local.value as {base:Order;local:Order};
  operation.created=Math.max(operation.created,...all.map(row=>row.created+1));
  // One not-yet-sent edit per entity. Never replace an ambiguous/attempted request.
  const previous=all.filter(o=>o.entity===operation.entity&&o.path===path&&o.method===method&&o.attempts===0&&o.state==='pending').at(-1);
  if(method==='POST'&&all.some(o=>o.path===path&&o.method===method&&JSON.stringify(o.body)===JSON.stringify(body)))return;
  if(previous&&method!=='POST'){operation.id=previous.id;operation.created=previous.created;}
  await request(tx.objectStore('outbox').put(operation));
 }));notify();if(retired)throw new DeletedOrderWorkError();return operation;
}
export async function removeOperation(id:string){await transaction(['outbox'],'readwrite',tx=>request(tx.objectStore('outbox').delete(id)));notify();}
async function updateOperation(op:PendingOperation,expected?:PendingOperation){
 const updated=await withOutboxGate(()=>transaction(['outbox'],'readwrite',async tx=>{
  const store=tx.objectStore('outbox'),current=await request(store.get(op.id));
  // A legacy tab may remove an in-flight row. An ambiguous failure must
  // restore that exact request under the activation gate, never lose it.
  if(current&&expected&&JSON.stringify(current)!==JSON.stringify(expected))return false;
  await request(store.put(op));return true;
 }));notify();return updated;
}
// Reconstruct a legacy operation from its own payload, never from a newer edit.
function operationOrder(op:PendingOperation,work:{base:Order;local:Order}):Order{
 if(op.orderWork)return op.orderWork.local;
 const body=op.body as ReturnType<typeof orderSaveBody>;
 const lines=(values:{id:string;quantity:number}[]|undefined,key:'items'|'standItems')=>(values||[]).map(value=>{
  const line=[...(work.local[key]||[]),...(work.base[key]||[])].find(line=>line.id===value.id);
  if(!line)throw new Error('Copia locală necesită verificare înainte de sincronizare.');
  return {...line,quantity:value.quantity};
 });
 const client=body.clientId===work.local.client?.id?work.local.client:body.clientId===work.base.client?.id?work.base.client:null;
 if(body.clientId&&!client)throw new Error('Clientul operațiunii vechi necesită verificare.');
 return {...work.base,items:lines(body.items,'items'),standItems:body.standItems?lines(body.standItems,'standItems'):work.base.standItems,serials:body.serials,client,notes:body.notes};
}
/** Confirmation and comparison-base advancement commit together with queue removal. */
type PlanDay={date:string;stops:string[];revision:number};
function weekOf(date:string){
 const day=new Date(date+'T12:00:00Z');
 day.setUTCDate(day.getUTCDate()-((day.getUTCDay()+6)%7));
 return day.toISOString().slice(0,10);
}
// Replay can finish while the planner is unmounted. Read the latest week
// inside the acknowledgement transaction, never a component's old closure.
async function retirePlanDay(tx:IDBTransaction,userId:string,plan:PlanDay,operationId?:string){
 const store=tx.objectStore('work'),key=userId+'|plans|'+weekOf(plan.date);
 const draft=(await request(store.get(key)))?.value;
 if(!draft||JSON.stringify(draft[plan.date])!==JSON.stringify(plan.stops))return;
 const rows=await request(tx.objectStore('outbox').index('user').getAll(userId)) as PendingOperation[];
 if(rows.some(row=>row.id!==operationId&&entityFor(row.path,row.body)==='plan/'+plan.date))return;
 delete draft[plan.date];
 await request(store.put({key,value:draft}));
}
export function editPlanDay(userId:string,date:string,stops:string[]){
 return transaction(['work'],'readwrite',async tx=>{
  const store=tx.objectStore('work'),key=userId+'|plans|'+weekOf(date);
  const draft=(await request(store.get(key)))?.value;
  await request(store.put({key,value:{...draft,[date]:stops}}));
 });
}
export async function confirmPlanDay(userId:string,plan:PlanDay){
 await cachePlanDay(userId,plan);
 await transaction(['work','outbox'],'readwrite',tx=>retirePlanDay(tx,userId,plan));
}
async function cachePlanDay(userId:string,plan:PlanDay){
 const path='partner/planning?week='+weekOf(plan.date);
 // Concurrent confirmations must merge into the latest week, including visits.
 for(let attempt=0;;attempt++){
  const cached=await snapshot<{week:string;plans:PlanDay[];visits:unknown[]}>(userId,path);
  if(!cached||!Array.isArray(cached.value.plans)||cached.value.plans.some(p=>p.date===plan.date&&p.revision>plan.revision))return;
  const next={...cached.value,plans:[...cached.value.plans.filter(p=>p.date!==plan.date),plan]};
  try{await publishSnapshots([preparedSnapshot(userId,path,next)],cached.value);return;}
  catch(e){if(!(e instanceof SnapshotChanged)||attempt>=6)throw e;}
 }
}
async function acknowledgeOperation(op:PendingOperation,result:unknown,token:string){
 return transaction(['work','outbox','meta'],'readwrite',async tx=>{
  const outbox=tx.objectStore('outbox'),store=tx.objectStore('work');
  if((await request(tx.objectStore('meta').get('lease|'+op.userId)))?.token!==token)throw new Error('Sincronizare preluată de altă fereastră.');
  let submitted:Order|undefined,partnerChanged:boolean|undefined;
  if(object(result)&&object(result.order)){
   const saved=result.order as unknown as Order,key=op.userId+'|order|'+saved.id;
   const row=await request(store.get(key));
   if(row?.value?.base&&row.value.local){
    submitted=op.method==='POST'?row.value.base:operationOrder(op,row.value);
    // Changes since the submitted snapshot survive, including an explicit revert.
    const local=mergeConcurrentOrders(submitted!,row.value.local,saved,'local').order;
    await request(store.put({key,value:{base:saved,local}}));
   }
   const all=await request(outbox.index('user').getAll(op.userId)) as PendingOperation[];
   for(const later of all){
    if(later.id===op.id||later.path!=='orders/'+saved.id||later.attempts||later.state!=='pending')continue;
    const basis=later.orderWork??row?.value;
    if(basis){const desired=operationOrder(later,basis);const local=submitted?mergeConcurrentOrders(submitted,desired,saved,'local').order:desired;later.orderWork={base:saved,local};later.body=orderSaveBody(local,saved.revision);await request(outbox.put(later));}
   }
   const projectionKey=op.userId+'|order-list|confirmed';
   const projection=(await request(store.get(projectionKey)))?.value||{};
   if(!projection[saved.id]||(projection[saved.id].status==='draft'&&projection[saved.id].revision<=saved.revision))projection[saved.id]=saved;
   await request(store.put({key:projectionKey,value:projection}));
   await reconcileOrderListInTransaction(tx,op.userId,[saved],false);
  }
  if(op.path.startsWith('transfers/')&&object(result)&&object(result.transfer)){
   const saved=result.transfer as unknown as TransferView,key=op.userId+'|transfer|'+saved.id;
   const current=(await request(store.get(key)))?.value as TransferWork|undefined;
   if(current){
    const next={...current,base:saved};
    await request(store.put({key,value:next}));
    const rows=await request(outbox.index('user').getAll(op.userId)) as PendingOperation[];
    for(const later of rows){if(later.id===op.id||later.path!==op.path||later.attempts||later.state!=='pending')continue;
     later.body=transferBody(later.transferWork?.local??current.local,saved.revision);
     later.transferWork={...(later.transferWork??next),base:saved};await request(outbox.put(later));
    }
   }
  }
  if(op.method==='PATCH'&&op.path.startsWith('partner/portfolio/')&&object(result)){
   partnerChanged=await retirePartnerEdit(tx,op.userId,decodeURIComponent(op.path.split('/')[2]),op.body as PortfolioPartner,result.partner as PortfolioPartner,op.id);
  }
  if(op.path==='partner/planning'){
   await retirePlanDay(tx,op.userId,op.body as PlanDay,op.id);
  }
  await request(outbox.delete(op.id));return {submitted,partnerChanged};
 });
}
// Lists retain only unconfirmed local creates. Absence from a page is never a tombstone.
async function reconcileOrderListInTransaction(tx:IDBTransaction,userId:string,remote:Order[],includeLocal=true){
 const store=tx.objectStore('work'),key=userId+'|draft-list|all',markerKey=userId+'|order-list|settled';
 const local=(await request(store.get(key)))?.value as Order[]|undefined;
 const settled=(await request(store.get(markerKey)))?.value as Record<string,'confirmed'|'deleted'|'finalized'>||{};
 for(const order of remote)if(settled[order.id]!=='deleted'&&settled[order.id]!=='finalized')settled[order.id]=order.status==='draft'?'confirmed':'finalized';
 const remaining=(local||[]).filter(order=>order.status==='draft'&&!settled[order.id]);
 await request(store.put({key,value:remaining}));await request(store.put({key:markerKey,value:settled}));
 const rows=[...(includeLocal?remaining:[]),...remote.filter(order=>settled[order.id]!=='deleted'&&(settled[order.id]!=='finalized'||order.status!=='draft'))];
 return [...new Map(rows.map(order=>[order.id,order])).values()];
}
export async function reconcileOrderList(userId:string,remote:Order[],offline=false){
 return transaction(['work'],'readwrite',async tx=>{
  const rows=await reconcileOrderListInTransaction(tx,userId,remote);
  if(!offline){
   const store=tx.objectStore('work'),key=userId+'|order-list|confirmed';
   const projection=(await request(store.get(key)))?.value as Record<string,Order>|undefined;
   if(projection){for(const order of remote)if(projection[order.id]&&(projection[order.id].status==='draft'||order.status!=='draft')&&order.revision>=projection[order.id].revision)projection[order.id]=order;await request(store.put({key,value:projection}));}
   return rows;
  }
  // Separate confirmed-local documents from server pages: never assert page or
  // filter membership, nor rewrite a cursor/count. The UI filters these copies.
  const store=tx.objectStore('work');
  const confirmed=(await request(store.get(userId+'|order-list|confirmed')))?.value as Record<string,Order>||{};
  const settled=(await request(store.get(userId+'|order-list|settled')))?.value||{};
  const byId=new Map(rows.map(order=>[order.id,order]));
  for(const order of Object.values(confirmed)){
   if(settled[order.id]==='deleted'||settled[order.id]==='finalized'||order.status!=='draft'){if(byId.get(order.id)?.status==='draft')byId.delete(order.id);continue;}
   if(!byId.has(order.id)||byId.get(order.id)!.revision<order.revision)byId.set(order.id,order);
  }
  return [...byId.values()];
 });
}
/** Serialize the network delete with replay. Only an authoritative deletion can
 * retire a create; 404 and local-only drafts never enter finalization. */
export async function deleteOrderDurably<T>(userId:string,id:string,send:()=>Promise<T>):Promise<T>{
 const run=async()=>{
  const token=await claimLease(userId);if(!token)throw new Error('Sincronizarea este în curs. Reîncearcă.');
  try{
   return await withOutboxGate(async()=>{
    const before=readLocalWork<{base:Order;local:Order}>('order',userId,id);
    const result=await send();
    try{
     if(!object(result)||result.ok!==true)throw new Error('Confirmarea ștergerii este incompletă. Copia locală rămâne păstrată.');
     // New servers identify the deleted document explicitly. Older ok-only
     // responses can retire edits, but cannot resolve ambiguous POST creates.
     const provesCreate=result.deletedId===id;
     const mirror=readLocalWork<{base:Order;local:Order}>('order',userId,id);
     const recovery=await transaction(['work','outbox','meta'],'readwrite',async tx=>{
      if((await request(tx.objectStore('meta').get('lease|'+userId)))?.token!==token)throw new Error('Sincronizarea locală necesită verificare.');
      const store=tx.objectStore('work'),outbox=tx.objectStore('outbox');
      const rows=(await request(outbox.index('user').getAll(userId)) as PendingOperation[]).filter(op=>entityFor(op.path,op.body)==='orders/'+id);
      if(rows.some(op=>op.method==='POST')&&!provesCreate)throw new Error('Crearea comenzii nu este confirmată. Copia și operațiunea rămân păstrate.');
      for(const op of rows){await request(store.put({key:userId+'|resolved-operation|'+op.id,value:op}));await request(outbox.delete(op.id));}
      const key=userId+'|order|'+id,row=await request(store.get(key));
      const archive=async(value:{base:Order;local:Order}|null|undefined,suffix='')=>{
       if(value?.base&&value.local&&!sameEditableOrder(value.base,value.local))await archiveOrderWork(store,userId,id+suffix,value);
      };
      await archive(row?.value);await archive(mirror.value,row&&JSON.stringify(row.value)!==JSON.stringify(mirror.value)?'|mirror':'');
      await request(store.delete(key));
      const markerKey=userId+'|order-list|settled',settled=(await request(store.get(markerKey)))?.value||{};
      settled[id]='deleted';await request(store.put({key:markerKey,value:settled}));
      const projectionKey=userId+'|order-list|confirmed',projection=(await request(store.get(projectionKey)))?.value||{};
      delete projection[id];await request(store.put({key:projectionKey,value:projection}));
      await reconcileOrderListInTransaction(tx,userId,[]);
      return row?.value?.base&&row.value.local&&!sameEditableOrder(row.value.base,row.value.local)?row.value as {base:Order;local:Order}:null;
     });
     // Read again AFTER the transaction. Only clean content equal to the captured
     // mirror may be removed; dirty/newer/different legacy copies remain explicit.
     const current=readLocalWork<{base:Order;local:Order}>('order',userId,id);
     if(recovery&&!current.error&&JSON.stringify(current.value)===JSON.stringify(before.value)&&(!current.value||current.value.base&&current.value.local&&sameEditableOrder(current.value.base,current.value.local))){
      const error=writeLocalWork('order',userId,id,recovery);if(error)throw new Error(error);
     }else if(!recovery&&!current.error&&current.value?.base&&current.value.local&&JSON.stringify(current.value)===JSON.stringify(before.value)&&sameEditableOrder(current.value.base,current.value.local)){
      const error=removeLocalWork('order',userId,id);if(error)throw new Error(error);
     }
     invalidateReplayCache(userId,['orders']);notify();
    }catch(error){deletionCleanupError(error);}
    return result;
   });
  }finally{try{await releaseLease(userId,token);}catch(error){deletionCleanupError(error);}}
 };
 if(typeof navigator!=='undefined'&&navigator.locks)return navigator.locks.request('mobiup-outbox-'+userId,run);
 return run();
}
function deletionCleanupError(error:unknown){
 if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('mobiup-storage-error',{detail:'Comanda a fost ștearsă pe server. Recuperarea locală necesită verificare: '+(error instanceof Error?error.message:'stocare indisponibilă')}));
}

type ReplayTransport=(path:string,method:string,body:unknown,operationId?:string)=>Promise<unknown>;
/** Resolve only a freshly reviewed version. Attempted requests are verified with
 * their original identity; ambiguous replies and revoked access retain the queue. */
export async function resolveQueuedWork(options:{expectedWork?:unknown;expectedOrder?:Order;userId:string;path:string;method:string;remote:unknown;body:unknown;local:{scope:string;id:string;value:unknown};transport:ReplayTransport;active:()=>string}){
 const {userId,path,method,remote,body,local,transport,active}=options;
 const entity=entityFor(path,body??remote);
 // Final/deleted documents fence every transfer PUT. Explicit local archival
 // needs only fresh terminal readback; it must never replay a forbidden write.
 const terminalTransfer=local.scope==='transfer'&&/^transfers\/[^/]+$/.test(path)&&body===null&&(remote===null||object(remote)&&remote.status==='finalized');
 const run=async()=>{
  const token=await claimLease(userId);if(!token)throw new Error('Sincronizarea este în curs. Reîncearcă.');
  try{
   const assertOwner=()=>{if(active()!==userId)throw new Error('Contul s-a schimbat. Redeschide documentul.');};assertOwner();
   const rows=(await pendingOperations(userId)).filter(op=>entityFor(op.path,op.body)===entity);
   const stored=await readWork<{local?:Order}>(userId,local.scope,local.id);
   if((options.expectedWork!==undefined||(local.scope==='partner'&&Object.hasOwn(options,'expectedWork')))&&JSON.stringify(options.expectedWork)!==JSON.stringify(stored))throw new Error('Lucrul local s-a schimbat în altă filă. Redeschide documentul.');
   if(options.expectedOrder&&stored?.local&&!sameEditableOrder(options.expectedOrder,stored.local))throw new Error('Modificările locale s-au schimbat în altă filă. Redeschide documentul.');
   if(terminalTransfer&&rows.some(op=>op.method!=='PUT'))throw new Error('Operațiunea locală necesită verificare înainte de arhivare.');
   let checkedSnapshot:{path:string;value:unknown}|undefined;
   const readRemote=async()=>{
    if(path==='partner/planning'){
     const date=(remote as {date:string}).date,day=new Date(date+'T12:00:00Z');day.setUTCDate(day.getUTCDate()-((day.getUTCDay()+6)%7));
     const week=day.toISOString().slice(0,10),weekPath='partner/planning?week='+week;
     const result=await transport(weekPath,'GET',undefined) as {week:string;plans:{date:string;stops:string[];revision:number}[];visits:unknown[]};
     if(result.week!==week||!Array.isArray(result.plans)||!Array.isArray(result.visits))throw new Error('Răspuns de planificare incomplet.');
     checkedSnapshot={path:weekPath,value:result};
     return result.plans.find(plan=>plan.date===date)??{date,stops:[],revision:0};
    }
    let result:{order?:Order;partner?:{canEdit?:boolean};transfer?:TransferView};
    try{result=await transport(path,'GET',undefined) as typeof result;}catch(error){if(terminalTransfer&&remote===null&&(error as {status?:number}).status===404)return null;throw error;}
    if(result.transfer&&!result.transfer.canEdit&&!(terminalTransfer&&result.transfer.status==='finalized'))throw Object.assign(new Error('Transferul nu mai poate fi editat. Copia locală rămâne păstrată.'),{status:403});
    if(result.partner&&result.partner.canEdit!==true)throw Object.assign(new Error('Acces retras. Copia locală rămâne păstrată; nu poate fi retrimisă.'),{status:403});
    if(local.scope==='partner'&&result.partner&&'visits' in result&&Array.isArray(result.visits))checkedSnapshot={path,value:result};
    return result.order??result.partner??result.transfer;
   };
   const checkRemote=async()=>{const current=await readRemote();assertOwner();if(JSON.stringify(current)!==JSON.stringify(remote))throw new Error('Documentul s-a schimbat din nou. Reîncarcă și compară înainte de rezolvare.');};
   await checkRemote();
   for(const op of rows){
    if(terminalTransfer||!op.attempts)continue;
    // A matching authoritative document already proves the desired write.
    const comparable=path.startsWith('orders/')?orderSaveBody(remote as Order,(remote as Order).revision):path.startsWith('transfers/')?transferBody(transferForm(remote as TransferView),(remote as TransferView).revision):remote as Record<string,unknown>;
    if(equalDesired(comparable,op.body as Record<string,unknown>))continue;
    try{const result=await transport(op.path,op.method,op.body,op.id);requireReplayContract(op,result);throw new Error('Operațiunea anterioară a fost confirmată. Reîncarcă documentul înainte de alegere.');}
    catch(error){if(![400,409,422].includes((error as {status?:number}).status??0))throw error;}
   }
   await checkRemote();
   // Only the last verified GET can replace the offline copy. If storage fails,
   // keep the draft and blocked operation available for another comparison.
   if(checkedSnapshot && body===null){
    await saveSnapshot(userId,checkedSnapshot.path,checkedSnapshot.value);
    invalidateReplayCache(userId,[path]);
   }
   await withOutboxGate(()=>transaction(['work','outbox','meta'],'readwrite',async tx=>{
    if((await request(tx.objectStore('meta').get('lease|'+userId)))?.token!==token)throw new Error('Sincronizare preluată de altă fereastră.');
    assertOwner();const outbox=tx.objectStore('outbox'),work=tx.objectStore('work'),key=userId+'|'+local.scope+'|'+local.id;
    const current=(await request(outbox.index('user').getAll(userId)) as PendingOperation[]).filter(op=>entityFor(op.path,op.body)===entity);
    if(current.length!==rows.length||current.some(row=>JSON.stringify(row)!==JSON.stringify(rows.find(expected=>expected.id===row.id)))||JSON.stringify((await request(work.get(key)))?.value)!==JSON.stringify(stored))throw new Error('Lucrul local s-a schimbat în altă filă. Redeschide documentul.');
    for(const op of rows){await request(work.put({key:userId+'|resolved-operation|'+op.id,value:op}));await request(outbox.delete(op.id));}
    if(local.scope==='transfer'&&stored)await request(work.put({key:userId+'|recovered-transfer|'+local.id+'|'+crypto.randomUUID(),value:stored}));
    if((local.scope==='order'||local.scope==='transfer'||local.scope==='partner')&&body===null)await request(work.delete(key));
    else if(local.scope==='partner')await putPartnerEdit(work,userId,local.id,stored as unknown as PortfolioPartner|undefined,local.value as PortfolioPartner);
    else await request(work.put({key,value:local.value}));
    if(body!==null){const op:PendingOperation={id:crypto.randomUUID(),userId,path,method,body,entity,created:Date.now(),attempts:0,next:0,state:'pending',...(local.scope==='order'?{orderWork:local.value as {base:Order;local:Order}}:local.scope==='transfer'?{transferWork:local.value as TransferWork}:{})};await request(outbox.put(op));}
   }));notify();
  }finally{await releaseLease(userId,token);}
 };
 if(typeof navigator!=='undefined'&&navigator.locks)return navigator.locks.request('mobiup-outbox-'+userId,run);
 return run();
}
/** Terminal recovery archives the original work and requests, never an ambiguous create. */
export async function retireOrderWork(userId:string,id:string,transport:ReplayTransport,active:()=>string){
 const run=async()=>{
  const token=await claimLease(userId);if(!token)throw new Error('Sincronizarea este în curs. Reîncearcă.');
  try{
   if(active()!==userId)throw new Error('Contul s-a schimbat.');
   let remote:Order|null=null;
   try{remote=(await transport('orders/'+id,'GET',undefined) as {order:Order}).order;}
   catch(error){if((error as {status?:number}).status!==404)throw error;}
   if(remote?.status==='draft')throw new Error('Comanda este încă editabilă. Compară versiunile înainte de rezolvare.');
   await withOutboxGate(()=>transaction(['work','outbox','meta'],'readwrite',async tx=>{
    if((await request(tx.objectStore('meta').get('lease|'+userId)))?.token!==token)throw new Error('Sincronizare preluată de altă fereastră.');
    if(active()!==userId)throw new Error('Contul s-a schimbat.');
    const outbox=tx.objectStore('outbox'),work=tx.objectStore('work');
    const rows=(await request(outbox.index('user').getAll(userId)) as PendingOperation[]).filter(op=>entityFor(op.path,op.body)==='orders/'+id);
    if(rows.some(op=>op.method==='POST'))throw new Error('Crearea comenzii nu este confirmată. Copia și operațiunea rămân păstrate.');
    for(const op of rows){await request(work.put({key:userId+'|resolved-operation|'+op.id,value:op}));await request(outbox.delete(op.id));}
    const key=userId+'|order|'+id,row=await request(work.get(key));
    if(row)await request(work.put({key:userId+'|recovered-order|'+id,value:row.value}));
    await request(work.delete(key));
    const markerKey=userId+'|order-list|settled',value=(await request(work.get(markerKey)))?.value||{};
    value[id]=remote?'finalized':'deleted';await request(work.put({key:markerKey,value}));await reconcileOrderListInTransaction(tx,userId,[]);
   }));notify();
  }finally{await releaseLease(userId,token);}
 };
 if(navigator.locks)return navigator.locks.request('mobiup-outbox-'+userId,run);
 return run();
}
/** Explicit retry retains the original identity and payload, including old queues. */
export async function retryBlockedOperation(userId:string,id:string){
 await withOutboxGate(()=>transaction(['outbox'],'readwrite',async tx=>{const store=tx.objectStore('outbox'),op=await request(store.get(id)) as PendingOperation|undefined;
  if(op?.userId===userId&&op.state==='blocked')await request(store.put({...op,state:'pending',next:0}));
 }));notify();
}
const invalidateReplayCache=(userId:string,prefixes:string[])=>{if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent(OFFLINE_CACHE_INVALIDATED_EVENT,{detail:{userId,prefixes}}));};
async function claimLease(userId:string){return transaction(['meta'],'readwrite',async tx=>{const s=tx.objectStore('meta'),key='lease|'+userId;const old=await request(s.get(key));if(old?.until>Date.now())return null;const token=crypto.randomUUID();await request(s.put({key,token,until:Date.now()+45000}));return token;});}
async function releaseLease(userId:string,token:string){await transaction(['meta'],'readwrite',async tx=>{const s=tx.objectStore('meta'),key='lease|'+userId;if((await request(s.get(key)))?.token===token)await request(s.delete(key));});}
function equalDesired(remote:Record<string,unknown>,body:Record<string,unknown>){return Object.entries(body).filter(([k])=>k!=='revision').every(([k,v])=>JSON.stringify(remote[k])===JSON.stringify(v));}
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
function visitRecord(value:unknown):value is Record<string,unknown>{
 return object(value)&&['id','customerId','agentId','agentName','notes','visitedAt','createdAt'].every(key=>typeof value[key]==='string')&&Number.isFinite(Date.parse(value.visitedAt as string))&&Number.isFinite(Date.parse(value.createdAt as string));
}
function confirmedVisit(op:PendingOperation,result:unknown){
 if(!object(result)||!object(op.body)||typeof op.body.id!=='string')return null;
 const body=op.body;
 const customerId=decodeURIComponent(op.path.split('/')[2]);
 const matches=(visit:unknown)=>visitRecord(visit)&&visit.id===body.id&&visit.customerId===customerId&&visit.agentId===op.userId&&visit.notes===(typeof body.notes==='string'?body.notes.trim().slice(0,2000):'')
  &&(!Object.hasOwn(body,'nextStep')||(Object.hasOwn(visit,'nextStep')&&visit.nextStep===(typeof body.nextStep==='string'?body.nextStep.trim().slice(0,500):'')))
  &&(!Object.hasOwn(body,'followUpDate')||(Object.hasOwn(visit,'followUpDate')&&visit.followUpDate===(body.followUpDate===null||body.followUpDate===undefined||body.followUpDate===''?null:body.followUpDate)));
 // Older servers confirm through the history page; never assume its first row is ours.
 return matches(result.visit)?result.visit:Array.isArray(result.visits)?result.visits.find(matches)??null:null;
}
function requireReplayContract(op:PendingOperation,result:unknown){
 const value=object(result)?result:null;
 let valid=true;
 if(/^transfers\/[^/]+$/.test(op.path))valid=!!value&&object(value.transfer)&&value.transfer.id===op.path.slice(10)&&Number.isSafeInteger(value.transfer.revision)&&Array.isArray(value.transfer.lines)&&sameTransferForm(transferForm(value.transfer as unknown as TransferView),op.transferWork?.local??op.body as import('./transfer-draft').TransferForm);
 else if(/^orders(?:\/[^/]+)?$/.test(op.path))valid=!!value&&object(value.order)&&value.order.id===(op.path==='orders'?(op.body as {id?:string})?.id:op.path.slice(7));
 else if(/^partner\/portfolio\/[^/]+$/.test(op.path))valid=!!value&&validPartnerConfirmation(value.partner,decodeURIComponent(op.path.split('/')[2]));
 else if(/^partner\/portfolio\/[^/]+\/visits$/.test(op.path))valid=!!value&&object(value.partner)&&value.partner.id===decodeURIComponent(op.path.split('/')[2])&&Array.isArray(value.visits)&&value.visits.every(v=>visitRecord(v)&&v.customerId===decodeURIComponent(op.path.split('/')[2]))&&Number.isInteger(value.visitCount)&&(value.visitCount as number)>0&&(value.visitCount as number)>=value.visits.length&&(value.nextCursor===null||typeof value.nextCursor==='string')&&!!confirmedVisit(op,value);
 else if(op.path==='partner/planning'){
  const desired=op.body as {date:string;stops:string[]};
  valid=!!value&&value.date===desired.date&&Number.isSafeInteger(value.revision)&&Array.isArray(value.stops)
    &&JSON.stringify(value.stops)===JSON.stringify(desired.stops);
 }
 if(!valid)throw Object.assign(new Error('Confirmarea serverului este incompletă. Operațiunea rămâne în coadă pentru verificare.'),{status:502});
}
async function reconcileReplaySnapshot(userId:string,op:PendingOperation,result:unknown){
 requireReplayContract(op,result);
 const prefixes=new Set<string>();
 if(op.path.startsWith('transfers/')&&object(result)&&object(result.transfer)){await saveSnapshot(userId,op.path,{transfer:result.transfer});prefixes.add('transfers');}
 if(/^orders(?:\/[^/]+)?$/.test(op.path)){
  const order=object(result)&&object(result.order)?result.order:null;
  if(order&&typeof order.id==='string'){
   await saveSnapshot(userId,'orders/'+order.id,{order});
   const list=await snapshot<{user:unknown;orders:Record<string,unknown>[];weekKey:string}>(userId,'orders');
   if(list&&Array.isArray(list.value.orders)&&typeof list.value.weekKey==='string'){
    await saveSnapshot(userId,'orders',{...list.value,orders:[...list.value.orders.filter(row=>row.id!==order.id),order]});
   }
  }
  prefixes.add('orders');
 }else if(/^partner\/portfolio\/[^/]+$/.test(op.path)&&op.method==='PATCH'){
  const cached=await snapshot<{partner:Record<string,unknown>;visits:unknown[]}>(userId,op.path);
  const partner=object(result)&&object(result.partner)?result.partner:null;
  if(cached&&object(cached.value.partner)&&Array.isArray(cached.value.visits)&&partner)await saveSnapshot(userId,op.path,{...cached.value,partner:{...cached.value.partner,...partner},visits:cached.value.visits});
  prefixes.add(op.path);prefixes.add('partner/browse');prefixes.add('partner/summary');
 }else if(/^partner\/portfolio\/[^/]+\/visits$/.test(op.path)&&op.method==='POST'){
  const parent=op.path.replace(/\/visits$/,'');
  if(object(result)){
   // Keep the authoritative first page, count and cursor together. The explicit
   // confirmation can be older than that page and must not corrupt pagination.
   const {partner,visits,visitCount,nextCursor}=result;
   await saveSnapshot(userId,parent,{partner,visits,visitCount,nextCursor});
  }
  prefixes.add(parent);prefixes.add('partner/browse');prefixes.add('partner/summary');
 }else if(op.path==='partner/planning'&&object(result)&&typeof result.date==='string'&&Array.isArray(result.stops)){
  await cachePlanDay(userId,result as unknown as PlanDay);
  prefixes.add('partner/planning');
 }
 invalidateReplayCache(userId,[...prefixes]);
}
let running=false;
export async function replay(userId:string,transport:(path:string,method:string,body:unknown,operationId?:string)=>Promise<unknown>,active:()=>string){
 if(running||!userId||active()!==userId||document.visibilityState==='hidden')return;
 running=true;
 const run=async()=>{const token=await claimLease(userId);if(!token)return;try{
  const blocked=new Set<string>();
  for(const op of await pendingOperations(userId)){
   if(active()!==userId)break;
   const dependency=entityFor(op.path,op.body);
   if(op.state==='blocked'||op.next>Date.now()||blocked.has(dependency)){blocked.add(dependency);continue;}
   const expected=structuredClone(op);
   try{
    let result:unknown;
    if(op.method==='PUT'&&op.path.startsWith('orders/')){
      const current=await transport(op.path,'GET',undefined) as {order:Order};const id=op.path.slice(7);const work=await readWork<{base:Order;local:Order}>(userId,'order',id);
      if(current.order.status!=='draft')throw Object.assign(new Error('Comanda a fost finalizată. Recuperează modificările locale.'),{status:409});
      if(equalDesired(orderSaveBody(current.order,current.order.revision),op.body as Record<string,unknown>))result=current;
      else if(!op.attempts&&work){
       const local=operationOrder(op,work),base=op.orderWork?.base??work.base;
       const merged=mergeConcurrentOrders(base,local,current.order,'local');
       if(merged.conflicts.length)throw Object.assign(new Error('Conflict: '+merged.conflicts.join(', ')),{status:409});
       op.orderWork??={base,local};
       if(sameEditableOrder(merged.order,current.order))result=current;
       else op.body=orderSaveBody(merged.order,current.order.revision);
      }
    }
    if(op.method==='PUT'&&op.path.startsWith('transfers/')){
     const work=await readWork<TransferWork>(userId,'transfer',op.path.slice(10));
     if(work?.branches?.length)throw Object.assign(new Error('Modificări din alte file sunt păstrate. Compară versiunile.'),{status:409});
     const current=await transport(op.path,'GET',undefined) as {transfer:TransferView};
     if(current.transfer.status!=='draft'||!current.transfer.canEdit)throw Object.assign(new Error('Transferul nu mai poate fi editat. Lucrul local este păstrat.'),{status:409});
     if(equalDesired(transferBody(transferForm(current.transfer),current.transfer.revision),op.body as Record<string,unknown>))result=current;
     else if(!op.attempts&&current.transfer.revision!==(op.body as {revision:number}).revision)throw Object.assign(new Error('Transferul s-a schimbat pe server. Compară versiunile înainte de sincronizare.'),{status:409});
    }
    if(op.method==='PATCH'&&op.path.startsWith('partner/portfolio/')){const current=await transport(op.path,'GET',undefined) as {partner:Record<string,unknown>};const desired=op.body as Record<string,unknown>;if(current.partner.canEdit!==true)throw Object.assign(new Error('Dreptul de editare s-a modificat.'),{status:403});if(['contact','phone','email','latitude','longitude','positionSource','positionAccuracy','addressFingerprint'].every(k=>JSON.stringify(current.partner[k])===JSON.stringify(desired[k])))result={partner:current.partner};}
    if(op.path==='partner/planning'){const desired=op.body as {date:string;stops:string[]};const day=new Date(desired.date+'T12:00:00Z');day.setUTCDate(day.getUTCDate()-((day.getUTCDay()+6)%7));const current=await transport('partner/planning?week='+day.toISOString().slice(0,10),'GET',undefined) as {plans:{date:string;stops:string[]}[]};const plan=current.plans.find(p=>p.date===desired.date);if(plan&&JSON.stringify(plan.stops)===JSON.stringify(desired.stops))result=plan;}

    await transaction(['meta'],'readwrite',async tx=>{const store=tx.objectStore('meta'),key='lease|'+userId;const lease=await request(store.get(key));if(lease?.token!==token)throw new Error('Sincronizare preluată de altă fereastră.');await request(store.put({...lease,until:Date.now()+45000}));});
    if(active()!==userId)break;
    // Freeze the exact wire payload before sending; retries never rewrite it.
    op.attempts++;if(!await updateOperation(op,expected))break;
    result??=await transport(op.path,op.method,op.body,op.id);
    if(active()!==userId)break;
    // Leave recovery work until the UI has reconciled the confirmed server document.
    await reconcileReplaySnapshot(userId,op,result);
    const {submitted,partnerChanged}=await acknowledgeOperation(op,result,token);notify();
    window.dispatchEvent(new CustomEvent('mobiup-sync-confirmed',{detail:{path:op.path,result,userId,submitted,partnerSubmission:op.method==='PATCH'?op.body:undefined,partnerChanged}}));
   }catch(e){const status=(e as {status?:number}).status;op.error=e instanceof Error?e.message:'Conexiune indisponibilă';op.status=status;
    if(status===401){op.next=Date.now()+60000;await updateOperation(op,op.attempts===expected.attempts?expected:undefined);break;}
    if(status&&status<500){op.state='blocked';}else{op.next=Date.now()+Math.min(60000,1000*2**Math.min(op.attempts,6));}
    await updateOperation(op,op.attempts===expected.attempts?expected:undefined);blocked.add(dependency);
   }
   // A new lease per bounded request avoids overlapping senders even with a long queue.
   break;
  }
 }finally{await releaseLease(userId,token);}};
 try{if(navigator.locks)await navigator.locks.request('mobiup-outbox-'+userId,{ifAvailable:true},lock=>lock?run():Promise.resolve());else await run();}finally{running=false;}
}
