import {sqlQuery,safeSqlInteger} from './sql-database';
import mailDefaults from '@/resources/mail-defaults.json';
import { generateVapidKeys } from '@mmmike/web-push/vapid';
import { topicFromString, WebPushError, type PushSubscriptionData, type VapidConfig } from '@mmmike/web-push/send';
import { isAllowedPushEndpoint, PUSH_ENDPOINT_MAX, sendBrowserPushBatch } from './push-delivery';
import { notificationRecipientScope,notificationRecipientScopePostgresql } from './notification-center';
import { operationalWriteGuard } from './operational-write-guard';
import { db, fail, isGlobalManager, requireManager, textField } from './server';
import type { ManagerRequestInbox, ManagerRequestInboxItem, PartnerRequest, User } from './types';

const VAPID_KEY='push-vapid-v1';
const VAPID_SUBJECT=mailDefaults.publicOrigin;
const endpointMax=PUSH_ENDPOINT_MAX,keyMax=512;
const subscriptionLimit=10;
const b64url=/^[A-Za-z0-9_-]+$/;

type StoredVapid={publicKey:string;privateKey:string};
type PushRow={endpoint:string;p256dh:string;auth:string;user_id:string;updated_at:string};
type PushPayload={title:string;body:string;url:string;tag:string};
type InboxRow={id:string;agent_id:string;agent_name:string;created_at:string;payload:string};

function validVapid(value:unknown):value is StoredVapid{
  if(!value||typeof value!=='object')return false;
  const item=value as Partial<StoredVapid>;
  return typeof item.publicKey==='string'&&typeof item.privateKey==='string'&&b64url.test(item.publicKey)&&b64url.test(item.privateKey);
}
async function vapid():Promise<VapidConfig>{
  const existing=await db().prepare(sqlQuery('read','SELECT value FROM settings WHERE key=?','SELECT value FROM "application".settings WHERE key=$1')).bind(VAPID_KEY).first<{value:string}>();
  if(existing){try{const parsed=JSON.parse(existing.value);if(validVapid(parsed))return {...parsed,subject:VAPID_SUBJECT};}catch{}}
  const generated=await generateVapidKeys();
  await db().prepare(sqlQuery('write','INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)','INSERT INTO "application".settings(key,value) VALUES ($1,$2) ON CONFLICT(key) DO NOTHING')).bind(VAPID_KEY,JSON.stringify(generated)).run();
  const row=await db().prepare(sqlQuery('read','SELECT value FROM settings WHERE key=?','SELECT value FROM "application".settings WHERE key=$1')).bind(VAPID_KEY).first<{value:string}>();
  if(!row)throw new Error('VAPID keys could not be persisted.');
  const parsed=JSON.parse(row.value);if(!validVapid(parsed))throw new Error('Stored VAPID keys are invalid.');
  return {...parsed,subject:VAPID_SUBJECT};
}
function parseSubscription(value:unknown):PushSubscriptionData{
  if(!value||typeof value!=='object'||Array.isArray(value))fail(400,'Abonamentul push este invalid.');
  const raw=value as {endpoint?:unknown;keys?:{p256dh?:unknown;auth?:unknown}};
  const endpoint=typeof raw.endpoint==='string'?raw.endpoint:'',p256dh=typeof raw.keys?.p256dh==='string'?raw.keys.p256dh:'',auth=typeof raw.keys?.auth==='string'?raw.keys.auth:'';
  if(!isAllowedPushEndpoint(endpoint))fail(400,'Furnizorul sau adresa abonamentului push nu este acceptat.');
  if(!p256dh||!auth||p256dh.length>keyMax||auth.length>keyMax||!b64url.test(p256dh)||!b64url.test(auth))fail(400,'Cheile abonamentului push sunt invalide.');
  return {endpoint,keys:{p256dh,auth}};
}
export async function managerRequestInbox(user:User):Promise<ManagerRequestInbox>{
  requireManager(user);
  const scope=isGlobalManager(user)
    ?"(pr.status='confirmed' AND pr.confirmed_by=pr.agent_id)"
    :"(pr.status='confirmed' AND pr.confirmed_by=pr.agent_id) AND EXISTS (SELECT 1 FROM manager_agents ma WHERE ma.manager_id=? AND ma.agent_id=pr.agent_id)";
  const where=scope+" AND NOT EXISTS (SELECT 1 FROM settings WHERE key='partner-read:'||?||':'||pr.id)";
  const countSql='SELECT COUNT(*) count FROM partner_requests pr WHERE '+where;
  const rowsSql="SELECT pr.id,pr.agent_id,u.name agent_name,pr.created_at,pr.payload FROM partner_requests pr JOIN users u ON u.id=pr.agent_id WHERE "+where+' ORDER BY pr.created_at DESC LIMIT 20';
  const pgWhere=(isGlobalManager(user)
    ? "(pr.status='confirmed' AND pr.confirmed_by=pr.agent_id)"
    : "(pr.status='confirmed' AND pr.confirmed_by=pr.agent_id) AND EXISTS (SELECT 1 FROM \"application\".manager_agents ma WHERE ma.manager_id=$1 AND ma.agent_id=pr.agent_id)")
    + ` AND NOT EXISTS (SELECT 1 FROM "application".settings WHERE key='partner-read:'||$${isGlobalManager(user)?1:2}::text||':'||pr.id)`;
  const countArgs=isGlobalManager(user)?[user.id]:[user.id,user.id],rowArgs=countArgs;
  const [countRow,rows]=await Promise.all([
    db().prepare(sqlQuery('read',countSql,'SELECT COUNT(*) count FROM "application".partner_requests pr WHERE '+pgWhere)).bind(...countArgs).first<{count:number}>(),
    db().prepare(sqlQuery('read',rowsSql,'SELECT pr.id,pr.agent_id,u.name agent_name,pr.created_at,pr.payload FROM "application".partner_requests pr JOIN "application".users u ON u.id=pr.agent_id WHERE '+pgWhere+' ORDER BY pr.created_at DESC LIMIT 20')).bind(...rowArgs).all<InboxRow>(),
  ]);
  const items:ManagerRequestInboxItem[]=rows.results.flatMap(row=>{
    try{
      const p=JSON.parse(row.payload) as PartnerRequest;
      return [{id:row.id,type:'partner' as const,title:p.company||'Partener nou',agentId:row.agent_id,agentName:row.agent_name,createdAt:row.created_at,location:p.location||'',county:p.county||''}];
    }catch{return [];}
  });
  return {count:safeSqlInteger(countRow?.count??0),items};
}
/** Read state is private to each manager and never changes client availability. */
export async function readPartnerNotifications(user:User,input:unknown){
  requireManager(user);
  const ids=(input as {ids?:unknown})?.ids;
  if(!Array.isArray(ids)||ids.length<1||ids.length>20||ids.some(id=>typeof id!=='string'||!/^[0-9a-f-]{36}$/i.test(id)))fail(400,'Notificările selectate sunt invalide.');
  const now=new Date().toISOString();
  await db().batch([...new Set(ids as string[])].map(id=>db().prepare(sqlQuery('write',"INSERT OR IGNORE INTO settings(key,value) SELECT 'partner-read:'||?||':'||pr.id,? FROM partner_requests pr WHERE pr.id=? AND pr.status='confirmed' AND pr.confirmed_by=pr.agent_id AND (?=1 OR EXISTS (SELECT 1 FROM manager_agents ma WHERE ma.manager_id=? AND ma.agent_id=pr.agent_id))",
    `INSERT INTO "application".settings(key,value) SELECT 'partner-read:'||$1::text||':'||pr.id,$2 FROM "application".partner_requests pr WHERE pr.id=$3 AND pr.status='confirmed' AND pr.confirmed_by=pr.agent_id AND ($4=1 OR EXISTS (SELECT 1 FROM "application".manager_agents ma WHERE ma.manager_id=$5 AND ma.agent_id=pr.agent_id)) ON CONFLICT(key) DO NOTHING`)).bind(user.id,now,id,isGlobalManager(user)?1:0,user.id)));
  return managerRequestInbox(user);
}
function requirePushAccount(user:User){
  if(user.active===0||(user.role!=='agent'&&user.role!=='manager'))fail(403,'Accesul la notificări este indisponibil.');
}
export async function pushPublicConfig(user:User){
  requirePushAccount(user);const cfg=await vapid();return {publicKey:cfg.publicKey};
}
export async function upsertPushSubscription(user:User,input:unknown,req:Request){
  requirePushAccount(user);const subscription=parseSubscription(input),now=new Date().toISOString();
  const guard=operationalWriteGuard(req,user);
  if((input as {existingOnly?:unknown}).existingOnly===true){
    const {endpoint,keys:{p256dh,auth}}=subscription;
    // A browser can already have a subscription owned by another signed-in account.
    const refreshed=await db().prepare(sqlQuery('write',`
      UPDATE push_subscriptions SET p256dh=?,auth=?,updated_at=?
      WHERE user_id=? AND endpoint=? AND (p256dh<>? OR auth<>?) AND ${guard.sql}
    `,`UPDATE "application".push_subscriptions SET p256dh=$1,auth=$2,updated_at=$3
      WHERE user_id=$4 AND endpoint=$5 AND (p256dh<>$6 OR auth<>$7) AND ${guard.postgresql(7)}`)).bind(p256dh,auth,now,user.id,endpoint,p256dh,auth,...guard.args).run();
    if(refreshed.meta.changes)return {ok:true,enabled:true};
    const existing=await db().prepare(sqlQuery('read',`
      SELECT EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id=? AND endpoint=? AND p256dh=? AND auth=?) enabled
      WHERE ${guard.sql}
    `,`SELECT EXISTS (SELECT 1 FROM "application".push_subscriptions WHERE user_id=$1 AND endpoint=$2 AND p256dh=$3 AND auth=$4) enabled
      WHERE ${guard.postgresql(4)}`)).bind(user.id,endpoint,p256dh,auth,...guard.args).first<{enabled:number}>();
    if(!existing)fail(409,'Sesiunea sau accesul s-a schimbat. Reîncarcă aplicația înainte de a continua.');
    return {ok:true,enabled:!!existing.enabled};
  }
  const result=await db().prepare(sqlQuery('write',"INSERT INTO push_subscriptions(endpoint,user_id,p256dh,auth,created_at,updated_at) SELECT ?,?,?,?,?,? WHERE ((SELECT COUNT(*) FROM push_subscriptions WHERE user_id=?)<? OR EXISTS (SELECT 1 FROM push_subscriptions WHERE endpoint=? AND user_id=?)) AND "+guard.sql+" ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at",
    `INSERT INTO "application".push_subscriptions(endpoint,user_id,p256dh,auth,created_at,updated_at) SELECT $1,$2,$3,$4,$5,$6 WHERE ((SELECT COUNT(*) FROM "application".push_subscriptions WHERE user_id=$7)<$8 OR EXISTS (SELECT 1 FROM "application".push_subscriptions WHERE endpoint=$9 AND user_id=$10)) AND ${guard.postgresql(10)} ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at`)).bind(subscription.endpoint,user.id,subscription.keys.p256dh,subscription.keys.auth,now,now,user.id,subscriptionLimit,subscription.endpoint,user.id,...guard.args).run();
  if(!result.meta.changes){
    if(!await db().prepare(sqlQuery('read','SELECT 1 ok WHERE '+guard.sql,'SELECT 1 ok WHERE '+guard.postgresql())).bind(...guard.args).first())fail(409,'Sesiunea sau accesul s-a schimbat. Reîncarcă aplicația înainte de a continua.');
    fail(429,'Limita de dispozitive push a fost atinsă. Elimină un abonament vechi înainte de a adăuga altul.');
  }
  return {ok:true};
}
export async function removePushSubscription(user:User,input:unknown){
  requirePushAccount(user);const endpoint=textField((input as {endpoint?:unknown})?.endpoint,endpointMax);
  if(!endpoint)fail(400,'Endpointul push lipsește.');
  await db().prepare(sqlQuery('write','DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?','DELETE FROM "application".push_subscriptions WHERE endpoint=$1 AND user_id=$2')).bind(endpoint,user.id).run();
  return {ok:true};
}
async function sendPush(rows:PushRow[],payload:PushPayload,eventKey:string){
  const allowed=rows.filter(row=>isAllowedPushEndpoint(row.endpoint));
  if(allowed.length!==rows.length)console.warn('Push subscriptions skipped',{kind:'endpoint-policy',count:rows.length-allowed.length});
  if(!allowed.length)return;
  const cfg=await vapid(),subscriptions=allowed.map(row=>({endpoint:row.endpoint,keys:{p256dh:row.p256dh,auth:row.auth}}));
  const result=await sendBrowserPushBatch(subscriptions,payload,cfg,await topicFromString(eventKey));
  if(result.gone.length){
    const gone=new Set(result.gone);
    await db().batch(allowed.filter(row=>gone.has(row.endpoint)).map(row=>db()
      .prepare(sqlQuery('write','DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=? AND updated_at=? AND p256dh=? AND auth=?','DELETE FROM "application".push_subscriptions WHERE endpoint=$1 AND user_id=$2 AND updated_at=$3 AND p256dh=$4 AND auth=$5'))
      .bind(row.endpoint,row.user_id,row.updated_at,row.p256dh,row.auth)));
  }
  for(const failure of result.failed){
    const err=failure.error;
    if(err instanceof WebPushError)console.warn('Push delivery failed',{statusCode:err.statusCode,retryAfterMs:err.retryAfterMs});
    else console.warn('Push delivery failed',{kind:err instanceof TypeError?'network':'invalid'});
  }
}

export async function sendPartnerRequestPush(agent:User,requestId:string,partner:PartnerRequest){
  try{
    const rows=await db().prepare(sqlQuery('read',"SELECT ps.endpoint,ps.p256dh,ps.auth,ps.user_id,ps.updated_at FROM push_subscriptions ps JOIN users m ON m.id=ps.user_id WHERE m.role='manager' AND m.active=1 AND (m.manager_scope='global' OR EXISTS (SELECT 1 FROM manager_agents ma WHERE ma.manager_id=m.id AND ma.agent_id=?))",
      `SELECT ps.endpoint,ps.p256dh,ps.auth,ps.user_id,ps.updated_at FROM "application".push_subscriptions ps JOIN "application".users m ON m.id=ps.user_id WHERE m.role='manager' AND m.active=1 AND (m.manager_scope='global' OR EXISTS (SELECT 1 FROM "application".manager_agents ma WHERE ma.manager_id=m.id AND ma.agent_id=$1))`)).bind(agent.id).all<PushRow>();
    await sendPush(rows.results,{title:`Partener nou · ${partner.company}`,body:`Client adăugat în portofoliu de ${agent.name}`,url:`/?request=${requestId}`,tag:`partner-request-${requestId}`},'partner-request:'+requestId);
  }catch{
    console.warn('Push dispatch skipped',{kind:'unavailable'});
  }
}

/** Send a generic device alert for a committed, still-visible inbox event. */
export async function sendNotificationPush(recipientId:string,eventKey:string){
  try{
    const rows=await db().prepare(sqlQuery('read',`
      SELECT ps.endpoint,ps.p256dh,ps.auth,ps.user_id,ps.updated_at,n.id notification_id
      FROM notifications n JOIN users recipient ON recipient.id=n.recipient_id
      JOIN push_subscriptions ps ON ps.user_id=recipient.id
      WHERE n.recipient_id=? AND n.event_key=? AND n.read_at IS NULL AND recipient.active=1
        AND (recipient.role='agent' OR (recipient.role='manager' AND recipient.must_change_password=0))
        AND ${notificationRecipientScope(recipientId)}
    `,`SELECT ps.endpoint,ps.p256dh,ps.auth,ps.user_id,ps.updated_at,n.id notification_id
      FROM "application".notifications n JOIN "application".users recipient ON recipient.id=n.recipient_id
      JOIN "application".push_subscriptions ps ON ps.user_id=recipient.id
      WHERE n.recipient_id=$1 AND n.event_key=$2 AND n.read_at IS NULL AND recipient.active=1
        AND (recipient.role='agent' OR (recipient.role='manager' AND recipient.must_change_password=0))
        AND ${notificationRecipientScopePostgresql(recipientId)}`)).bind(recipientId,eventKey).all<PushRow&{notification_id:string}>();
    if(!rows.results.length)return;
    await sendPush(rows.results,{
      title:'Comenzi Distribuție',body:'Ai o notificare nouă în aplicație.',
      url:'/?notifications=1',tag:'notification-'+rows.results[0].notification_id,
    },'notification:'+rows.results[0].notification_id);
  }catch{
    console.warn('Push dispatch skipped',{kind:'unavailable'});
  }
}
