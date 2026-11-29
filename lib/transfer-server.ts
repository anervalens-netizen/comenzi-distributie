import {sqlQuery} from './sql-database';
import {operationalWriteGuard} from './operational-write-guard';
import {managerFilter} from './manager-scope';
import {db,fail,jsonBody,textField,response,userView,requireAgentAccess,settings,requireGlobalManager} from './server';
import {readCatalog} from './catalog';
import {stockForWarehouse} from './stock-server';
import {emlFor} from './exports';
import {transferExport,transferMail} from './transfer-export';
import {transferCategory,serializedCategory,validTransferSerial} from './transfer-types';
import type {Transfer,TransferTarget,TransferLine,TransferView} from './transfer-types';
import type {User} from './types';

const prefix='transfer-v1:';
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
async function targets():Promise<TransferTarget[]> {
  const rows=await db().prepare(sqlQuery("read","SELECT * FROM users WHERE role='agent' AND active=1 AND warehouse_id IS NOT NULL ORDER BY name,id","SELECT * FROM \"application\".users WHERE role='agent' AND active=1 AND warehouse_id IS NOT NULL ORDER BY name COLLATE \"C\",id COLLATE \"C\"")).all<Record<string,unknown>>();
  return rows.results.map(userView).filter(user=>user.warehouseName).map(user=>({agentId:user.id,agentName:user.name,warehouseId:user.warehouseId!,warehouseName:user.warehouseName!}));
}
async function access(record:Transfer,user:User,write=false){
  if(user.role==='agent'&&(record.source.agentId!==user.id||record.source.warehouseId!==user.warehouseId))fail(404,'Transferul nu a fost găsit.');
  if(write&&user.role!=='manager')await requireAgentAccess(user,record.source.agentId);
}
async function view(record:Transfer,user:User):Promise<TransferView>{const writable=user.role==='manager'||user.id===record.source.agentId&&record.source.warehouseId===user.warehouseId;return {...record,canEdit:writable&&record.status==='draft',canDelete:writable&&record.status==='draft'};}
async function get(id:string,user:User,write=false){
  if(!uuid(id))fail(400,'Identificator de transfer invalid.');
  const row=await db().prepare(sqlQuery("read",'SELECT value FROM settings WHERE key=?',"SELECT value FROM \"application\".settings WHERE key=$1")).bind(prefix+id).first<{value:string}>();
  if(!row)fail(404,'Transferul nu a fost găsit.');
  const record=JSON.parse(row.value) as Transfer;await access(record,user,write);return {record,raw:row.value};
}
type Routing={to:string;managerEmails:Record<string,string>};
async function config():Promise<Routing>{
  const row=await db().prepare(sqlQuery("read","SELECT value FROM settings WHERE key='transfer-mail-v1'","SELECT value FROM \"application\".settings WHERE key='transfer-mail-v1'")).first<{value:string}>();
  const value=row?JSON.parse(row.value):{};
  return {to:typeof value.to==='string'?value.to:(await settings()).standsEmail,managerEmails:value.managerEmails||{}};
}
const email=(value:string)=>/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value);
async function managerRoutes(){
  const rows=await db().prepare(sqlQuery("read","SELECT m.id,m.name,s.value FROM users m LEFT JOIN settings s ON s.key='manager-mail:'||m.id WHERE m.role='manager' AND m.active=1 AND EXISTS(SELECT 1 FROM manager_agents ma WHERE ma.manager_id=m.id) ORDER BY m.name","SELECT m.id,m.name,s.value FROM \"application\".users m LEFT JOIN \"application\".settings s ON s.key='manager-mail:'||m.id WHERE m.role='manager' AND m.active=1 AND EXISTS(SELECT 1 FROM \"application\".manager_agents ma WHERE ma.manager_id=m.id) ORDER BY m.name COLLATE \"C\"")).all<{id:string;name:string;value:string|null}>();
  return rows.results.map(row=>{const value=row.value?JSON.parse(row.value):{};return {id:row.id,name:row.name,address:value.transfer||value.stands||value.accessories||value.sim||value.partner||''};});
}
async function recipients(record:Transfer){
  const routing=await config(),to=routing.to;if(!email(to))fail(409,'Managerul trebuie să configureze adresa distribuției pentru transferuri.');
  const rows=await db().prepare(sqlQuery("read",'SELECT DISTINCT manager_id id FROM manager_agents WHERE agent_id IN (?,?)',"SELECT DISTINCT manager_id id FROM \"application\".manager_agents WHERE agent_id IN ($1,$2)")).bind(record.source.agentId,record.destination!.agentId).all<{id:string}>();
  const ids=new Set(rows.results.map(row=>row.id));
  const managers=(await managerRoutes()).filter(manager=>ids.has(manager.id));
  const missing=managers.filter(manager=>!email(routing.managerEmails[manager.id]||manager.address));
  if(missing.length)fail(409,`Lipsește adresa de transfer pentru: ${missing.map(manager=>manager.name).join(', ')}. Managerul general o poate configura în Transferuri → Destinatar distribuție.`);
  const cc=[...new Map(managers.map(manager=>routing.managerEmails[manager.id]||manager.address).filter(address=>address.toLowerCase()!==to.toLowerCase()).map(address=>[address.toLowerCase(),address])).values()];
  return {to,cc};
}
async function payload(body:Record<string,unknown>,record:Transfer,finalizing:boolean){
  const available=await targets();
  const source=available.find(target=>target.agentId===record.source.agentId&&target.warehouseId===record.source.warehouseId);
  if(!source)fail(409,'Agentul sau gestiunea sursă s-a modificat. Creează un transfer nou.');
  const destinationId=textField(body.destinationAgentId,100);
  const destination=destinationId?available.find(target=>target.agentId===destinationId):null;
  if(destinationId&&!destination)fail(400,'Alege un agent destinatar activ.');
  if(destination?.warehouseId===source.warehouseId)fail(400,'Selectează o altă gestiune decât cea sursă.');
  if(finalizing&&!destination)fail(400,'Alege gestiunea destinație.');
  if(!Array.isArray(body.lines)||body.lines.length>600)fail(400,'Lista de produse este invalidă (maximum 600).');
  const catalog=(await readCatalog()).products,seen=new Set<string>(),serials=new Set<string>();
  const lines:TransferLine[]=body.lines.map(raw=>{
    if(!raw||typeof raw!=='object')fail(400,'Produs invalid.');
    const item=raw as Record<string,unknown>,product=catalog.find(product=>product.id===item.id);
    if(!product||seen.has(product.id))fail(400,'Produs necunoscut sau duplicat.');
    seen.add(product.id);const category=transferCategory(product);if(!category)fail(400,'Categoria produsului nu permite transferul.');
    if(typeof item.quantity!=='number'||!Number.isSafeInteger(item.quantity)||item.quantity<1||item.quantity>9999)fail(400,'Cantitatea trebuie să fie între 1 și 9999.');
    if(!Array.isArray(item.serials)||item.serials.length>1000)fail(400,'Lista de serii este invalidă (maximum 1.000 pe produs).');
    const values=item.serials.map(value=>{
      if(typeof value!=='string')fail(400,'Seria trebuie transmisă ca text.');
      const serial=value.replace(/\s/g,'');
      if(!validTransferSerial(category,serial))fail(400,category==='phones'?'IMEI1 trebuie să aibă 15 cifre.':'Seria SIM trebuie să aibă 18–22 de cifre.');
      if(serials.has(serial))fail(400,'Aceeași serie apare de două ori în transfer.');serials.add(serial);return serial;
    });
    if(!serializedCategory(category)&&values.length)fail(400,'Accesoriile și standurile nu au serii.');
    if(finalizing&&serializedCategory(category)&&values.length!==item.quantity)fail(400,'Scanează câte o serie pentru fiecare telefon sau SIM.');
    return {id:product.id,code:product.code,name:product.name,category,quantity:item.quantity,serials:values};
  });
  if(finalizing&&!lines.length)fail(400,'Adaugă cel puțin un produs.');
  return {...record,source,destination:destination||null,lines,notes:textField(body.notes,2000),updatedAt:new Date().toISOString(),revision:record.revision+1};
}
export async function transfers(req:Request,user:User,path:string[]){
  const [,id,action]=path;
  if(id==='config'){
    requireGlobalManager(user);
    if(req.method==='GET')return response({...await config(),managers:await managerRoutes()});
    if(req.method==='PUT'){
      const body=await jsonBody(req),to=textField(body.to,254);if(!email(to))fail(400,'Adresă de e-mail invalidă.');
      const current=await config(),managerEmails={...current.managerEmails};
      if(body.managerEmails!==undefined){
        if(!body.managerEmails||typeof body.managerEmails!=='object'||Array.isArray(body.managerEmails))fail(400,'Adresele managerilor sunt invalide.');
        const managers=await managerRoutes();
        for(const [id,raw] of Object.entries(body.managerEmails)){const address=textField(raw,254);if(!managers.some(manager=>manager.id===id)||address&&!email(address))fail(400,'Adresă de manager invalidă.');managerEmails[id]=address;}
      }
      const guard=operationalWriteGuard(req,user,{globalOnly:true});
      const result=await db().prepare(sqlQuery("write",`INSERT INTO settings(key,value) SELECT 'transfer-mail-v1',? WHERE ${guard.sql} ON CONFLICT(key) DO UPDATE SET value=excluded.value`,`INSERT INTO "application".settings(key,value) SELECT 'transfer-mail-v1',$1 WHERE ${guard.postgresql(1)} ON CONFLICT(key) DO UPDATE SET value=excluded.value`)).bind(JSON.stringify({to,managerEmails}),...guard.args).run();
      if(!result.meta.changes)fail(409,'Drepturile sau sesiunea s-au modificat. Autentifică-te din nou.');
      return response({to,managerEmails});
    }
    fail(405,'Metodă nepermisă.');
  }
  if(!id&&req.method==='GET'){
    const params=new URL(req.url).searchParams,offset=Number(params.get('offset')||0);
    if(!Number.isSafeInteger(offset)||offset<0)fail(400,'Pagină invalidă.');
    const filter=user.role==='manager'?await managerFilter({...user,managerScope:'global'},params):null;
    const ids=user.role==='agent'?[user.id]:filter?.agentIds;
    const clause=ids?(ids.length?` AND json_extract(value,'$.source.agentId') IN (${ids.map(()=>'?').join(',')})`:' AND 0'):'';
    const pgClause=ids?(ids.length?` AND "application".business_json_text(value,ARRAY['source','agentId']) IN (${ids.map((_,i)=>'$'+(i+1)).join(',')})`:' AND FALSE'):'';
    const rows=await db().prepare(sqlQuery('read',`SELECT value FROM settings WHERE key LIKE 'transfer-v1:%'${clause} ORDER BY json_extract(value,'$.createdAt') DESC,key DESC LIMIT 41 OFFSET ?`,`SELECT value FROM "application".settings WHERE key LIKE 'transfer-v1:%'${pgClause} ORDER BY "application".business_json_text(value,ARRAY['createdAt']) COLLATE "C" DESC,key COLLATE "C" DESC LIMIT 41 OFFSET $${(ids?.length??0)+1}`)).bind(...(ids||[]),offset).all<{value:string}>();
    const available=await targets();
    return response({transfers:await Promise.all(rows.results.slice(0,40).map(async row=>{const record=JSON.parse(row.value) as Transfer;return {...await view(record,user),pieces:record.lines.reduce((sum,line)=>sum+line.quantity,0),lines:[]};})),hasMore:rows.results.length>40,nextOffset:offset+40,targets:available,sources:available.filter(target=>user.role==='manager'||target.agentId===user.id)});
  }
  if(!id&&req.method==='POST'){
    const body=await jsonBody(req);if(!uuid(body.id))fail(400,'Identificator de transfer invalid.');
    const agentId=user.role==='agent'?user.id:textField(body.sourceAgentId,100);if(user.role!=='manager')await requireAgentAccess(user,agentId);
    const source=(await targets()).find(target=>target.agentId===agentId);if(!source)fail(400,'Alege agentul expeditor activ.');
    const existing=await db().prepare(sqlQuery("read",'SELECT value FROM settings WHERE key=?',"SELECT value FROM \"application\".settings WHERE key=$1")).bind(prefix+body.id).first<{value:string}>();
    if(existing){const record=JSON.parse(existing.value) as Transfer;await access(record,user,true);if(record.source.agentId!==agentId||record.createdBy!==user.id)fail(409,'Identificator folosit pentru alt transfer.');return response({transfer:await view(record,user)});}
    const now=new Date().toISOString();
    const record:Transfer={id:body.id,number:`TRF-${now.slice(0,10).replace(/-/g,'')}-${body.id.slice(0,8).toUpperCase()}`,source,destination:null,createdBy:user.id,createdAt:now,updatedAt:now,finalizedAt:null,status:'draft',revision:1,lines:[],notes:''};
    const guard=operationalWriteGuard(req,user,{agentId:source.agentId,nationalManager:true});
    const result=await db().prepare(sqlQuery("write",`INSERT OR IGNORE INTO settings(key,value) SELECT ?,? WHERE ${guard.sql} AND EXISTS (SELECT 1 FROM users WHERE id=? AND active=1 AND role='agent' AND warehouse_id=?)`,`INSERT INTO "application".settings(key,value) SELECT $1,$2 WHERE ${guard.postgresql(2)} AND EXISTS (SELECT 1 FROM "application".users WHERE id=$12 AND active=1 AND role='agent' AND warehouse_id=$13) ON CONFLICT(key) DO NOTHING`)).bind(prefix+record.id,JSON.stringify(record),...guard.args,source.agentId,source.warehouseId).run();if(!result.meta.changes)fail(409,'Transferul a fost creat între timp. Reîncarcă lista.');
    return response({transfer:await view(record,user)});
  }
  if(!id)fail(405,'Metodă nepermisă.');
  const write=req.method!=='GET',{record,raw}=await get(id,user,write);
  if(req.method==='GET'){
    if(action==='stock')return response(await stockForWarehouse(record.source.warehouseId));
    if(!action)return response({transfer:await view(record,user)});
    if(record.status!=='finalized')fail(409,'Finalizează solicitarea înainte de export.');
    if(action==='mail')return response({mail:record.mail});
    if(action==='excel'||action==='eml'){
      const bytes=transferExport(record),mail=record.mail!;
      return new Response(action==='eml'?emlFor(mail,bytes):bytes as BodyInit,{headers:{'Content-Type':action==='eml'?'message/rfc822':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':`attachment; filename="${action==='eml'?mail.filename.replace(/\.xlsx$/,'.eml'):mail.filename}"`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    fail(404,'Resursă necunoscută.');
  }
  if(req.method==='DELETE'&&!action){
    const body=await jsonBody(req);if(record.status!=='draft')fail(409,'Solicitările finalizate rămân în istoric.');if(body.revision!==record.revision)fail(409,'Ciorna s-a modificat. Reîncarcă transferul.');
    const guard=operationalWriteGuard(req,user,{agentId:record.source.agentId,nationalManager:true});
    const result=await db().prepare(sqlQuery("write",`DELETE FROM settings WHERE key=? AND value=? AND ${guard.sql}`,`DELETE FROM "application".settings WHERE key=$1 AND value=$2 AND ${guard.postgresql(2)}`)).bind(prefix+id,raw,...guard.args).run();if(!result.meta.changes)fail(409,'Ciorna s-a modificat. Reîncarcă transferul.');return response({ok:true});
  }
  if((req.method==='PUT'&&!action)||(req.method==='POST'&&action==='finalize')){
    if(record.status==='finalized'){if(action==='finalize')return response({transfer:await view(record,user)});fail(409,'Transferul este finalizat.');}
    const body=await jsonBody(req);if(body.revision!==record.revision)fail(409,'Ciorna a fost modificată în altă sesiune. Redeschide transferul.');
    const next=await payload(body,record,action==='finalize');
    if(action==='finalize'){next.status='finalized';next.finalizedAt=next.updatedAt;const {to,cc}=await recipients(next);next.mail=transferMail(next,to,cc);}
    const guard=operationalWriteGuard(req,user,{agentId:record.source.agentId,nationalManager:true});
    const result=await db().prepare(sqlQuery("write",`UPDATE settings SET value=? WHERE key=? AND value=? AND ${guard.sql} AND EXISTS (SELECT 1 FROM users WHERE id=? AND active=1 AND role='agent' AND warehouse_id=?) AND (? IS NULL OR EXISTS (SELECT 1 FROM users WHERE id=? AND active=1 AND role='agent' AND warehouse_id=?))`,`UPDATE "application".settings SET value=$1 WHERE key=$2 AND value=$3 AND ${guard.postgresql(3)} AND EXISTS (SELECT 1 FROM "application".users WHERE id=$13 AND active=1 AND role='agent' AND warehouse_id=$14) AND ($15::text IS NULL OR EXISTS (SELECT 1 FROM "application".users WHERE id=$16 AND active=1 AND role='agent' AND warehouse_id=$17))`)).bind(JSON.stringify(next),prefix+id,raw,...guard.args,next.source.agentId,next.source.warehouseId,next.destination?.agentId??null,next.destination?.agentId??null,next.destination?.warehouseId??null).run();if(!result.meta.changes)fail(409,'Ciorna s-a modificat. Reîncarcă transferul.');
    return response({transfer:await view(next,user)});
  }
  fail(405,'Metodă nepermisă.');
}
