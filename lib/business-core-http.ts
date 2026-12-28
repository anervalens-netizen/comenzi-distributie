import {displayUser,presentAccount} from './automation-authority';
import {notificationTargets} from './notification-audience';
import {commissionPreviewProfile} from './commission-preview-access';
import {randomBytes,randomUUID} from 'node:crypto';
import {businessActor,businessApplication,businessIdentity,businessUser} from './business-application';
import {businessOrderExports,businessOrderLimitOptions} from './business-order-exports-node';
import {OrderLimitRepository,type ApprovalMutation} from './order-limit-repository-async';
import {requestIdentity} from './request-write-context';
import type {AccountRecord} from './session-repository-async';
import {sqlQuery} from './sql-database';
import {usageAuth} from './usage-api';
import {sendNotificationPush} from './push-notifications';
import {mailFor,emlFor} from './exports';
import {db,fail,jsonBody,textField,response,sha256,verifyPassword,hashPassword,
  SESSION_TTL_SECONDS,requireManager,requireGlobalManager,settingsForOrder,warehouses} from './server';
import type {User} from './types';

function cookie(req:Request,token:string,age=SESSION_TTL_SECONDS){return `mobiup_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${new URL(req.url).protocol==='https:'?'; Secure':''}`;}
function password(value:unknown):string {
  if(typeof value!=='string'||value.length<10||value.length>128)fail(400,'Parola trebuie să aibă între 10 și 128 de caractere.');
  return value;
}
function agents(body:Record<string,unknown>):string[]{return Array.isArray(body.agentIds)?[...new Set(body.agentIds.filter((id):id is string=>typeof id==='string').map(id=>id.trim()).filter(Boolean))]:[];}
async function target(id:string,role:'manager'|'agent',version:unknown):Promise<AccountRecord>{
  const found=await businessApplication().accounts.readAccount(id);
  if(!found||found.role!==role)fail(404,'Utilizatorul nu există.');
  const revision=Number(version);
  if(!Number.isSafeInteger(revision)||revision!==found.profileVersion)fail(409,'Datele contului s-au modificat. Redeschide editarea.');
  return found;
}
export async function businessReportingProfile(user:User):Promise<User>{
  const configured=await db().prepare(sqlQuery('read',"SELECT 1 FROM settings WHERE key='distribution-rules-v1'",'SELECT 1 FROM "application".settings WHERE key=\'distribution-rules-v1\'')).first();
  return commissionPreviewProfile({...displayUser(user),distributionConfigured:Boolean(configured)});
}
export async function businessLogin(req:Request):Promise<Response>{
  const body=await jsonBody(req),username=textField(body.username,80).toLowerCase();
  if(typeof body.password!=='string'||body.password.length>128||!username)fail(400,'Completează utilizatorul și parola.');
  const plaintext=body.password,token=Buffer.from(randomBytes(32)).toString('base64url'),tokenHash=sha256(token);
  const session=await businessApplication().accounts.authenticate({username,
    ipHash:sha256(req.headers.get('CF-Connecting-IP')||'local'),
    verify:encoded=>verifyPassword(plaintext,encoded||'scrypt:00000000000000000000000000000000:'+'0'.repeat(64)),
    issueTokenHash:()=>tokenHash});
  const context=requestIdentity.getStore();if(context)context.identity={userId:session.user.id,tokenHash};
  void usageAuth(req,session.user.id,'login',token);
  return response({user:await businessReportingProfile(businessUser(session.user))},200,{'Set-Cookie':cookie(req,token)});
}
function publishNotification(value:ApprovalMutation){
  if(!value.notification)return;
  const {recipients,eventKey}=value.notification;
  for(const target of notificationTargets(recipients,eventKey))
    void sendNotificationPush(target.recipientId,target.eventKey).catch(()=>{});
}

/** Returns null only for another explicitly owned HTTP subsystem. */
export async function businessCoreRoute(req:Request,path:string[],user:User):Promise<Response|null>{
  const route=path.join('/'),method=req.method,app=businessApplication(),identity=businessIdentity();
  if(route==='auth/logout'&&method==='POST'){
    await app.accounts.logout(identity);void usageAuth(req,user.id,'logout');
    return response({ok:true},200,{'Set-Cookie':cookie(req,'',0)});
  }
  if(route==='auth/password'&&method==='POST'){
    requireManager(user);const body=await jsonBody(req),next=password(body.password);
    const credential=await app.accounts.ownPasswordCredential(identity);
    if(typeof body.currentPassword!=='string'||!await verifyPassword(body.currentPassword,credential.passwordHash))fail(400,'Parola curentă este incorectă.');
    if(next===body.currentPassword)fail(400,'Parola nouă trebuie să fie diferită.');
    await app.accounts.changeOwnPassword(identity,credential,await hashPassword(next));return response({ok:true});
  }
  if(route==='catalog'&&method==='GET')return response({products:(await app.customers.readCatalog(identity)).products});
  if(path.length===4&&path[0]==='catalog'&&path[1]==='photo'&&method==='GET')return app.customers.readProductPhoto(identity,path[2],path[3]);
  if(path[0]==='clients'&&method==='GET')return response({clients:await app.customers.listCustomers(identity,new URL(req.url).searchParams.get('warehouseId'))});
  if(path[0]==='orders'){
    const id=path[1];
    if(!id&&method==='GET'){
      const params=new URL(req.url).searchParams,profile=await businessReportingProfile(user);
      if(params.get('page')==='1')return response({user:profile,...await app.orders.listOrdersPage(identity,params)});
      const {orderWeekKey}=await import('./order-list-repository-async');
      return response({user:profile,orders:await app.orders.listOrders(identity),weekKey:orderWeekKey(new Date())});
    }
    if(!id&&method==='POST'){
      const actor=await businessActor(),result=await app.drafts.create(actor,await jsonBody(req));
      return response({order:result.order},result.created?201:200);
    }
    if(id&&!path[2]){
      if(method==='GET')return response({order:await app.drafts.read(identity,id)});
      if(method==='PUT')return response({order:await app.drafts.save(await businessActor(),id,await jsonBody(req))});
      if(method==='DELETE')return response(await app.drafts.remove(await businessActor(),id,await jsonBody(req)));
    }
    if(id&&path[2]==='finalize'&&method==='POST'){
      const actor=await businessActor(),body=await jsonBody(req),storage=await businessOrderExports();
      const result=await storage.finalize(actor,id,body),order=result.order;
      return response({order,mail:mailFor(order,await settingsForOrder(order))});
    }
    if(id&&path[2]==='mail'&&method==='GET'){
      const order=await app.drafts.read(identity,id);if(order.status!=='finalized')fail(400,'Finalizează comanda întâi.');
      return response({mail:mailFor(order,await settingsForOrder(order))});
    }
    if(id&&['excel','eml'].includes(path[2])&&method==='GET'){
      const {order,bytes}=await (await businessOrderExports()).readFinalized(identity,id);
      const mail=mailFor(order,await settingsForOrder(order));
      if(path[2]==='excel'){
        if(!bytes)fail(400,'Avizul pentru standuri este disponibil în corpul e-mailului, fără Excel.');
        return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':`attachment; filename="${mail.filename}"`,'Cache-Control':'no-store'}});
      }
      return new Response(emlFor(mail,bytes??undefined),{headers:{'Content-Type':'message/rfc822','Content-Disposition':`attachment; filename="${mail.filename.replace('.xlsx','.eml')}"`,'Cache-Control':'no-store'}});
    }
    if(id&&path[2]==='limits'&&method==='GET')return response(await new OrderLimitRepository(app.runtime.database,businessOrderLimitOptions()).limits(await businessActor(),id));
    if(id&&path[2]==='limit-approval'&&method==='POST'){
      const result=await new OrderLimitRepository(app.runtime.database,businessOrderLimitOptions()).request(await businessActor(),id,await jsonBody(req));
      publishNotification(result);return response({request:result.request},result.created?201:200);
    }
  }
  if(route==='order-limit-policy'){
    const repo=new OrderLimitRepository(app.runtime.database,businessOrderLimitOptions()),actor=await businessActor();
    if(method==='GET')return response(await repo.getPolicy(actor));
    if(method==='PUT')return response(await repo.setPolicy(actor,await jsonBody(req)));
    fail(405,'Operațiune indisponibilă.');
  }
  if(path[0]==='order-limit-approvals'){
    const repo=new OrderLimitRepository(app.runtime.database,businessOrderLimitOptions()),actor=await businessActor();
    if(!path[1]&&method==='GET')return response(await repo.list(actor,new URL(req.url).searchParams));
    if(path[1]&&!path[2]&&method==='GET')return response({request:await repo.approval(actor,path[1])});
    if(path[1]&&path[2]==='decision'&&method==='POST'){
      const result=await repo.decide(actor,path[1],await jsonBody(req));publishNotification(result);return response({request:result.request});
    }
    fail(405,'Operațiune indisponibilă.');
  }
  if(path[0]!=='admin')return null;
  requireManager(user);
  if(path[1]==='regional-settings'&&method==='PUT')return response(await app.settings.updateRegionalSettings(await businessActor(),await jsonBody(req)));
  if(path[1]==='manager-mail'&&method==='PUT')return response(await app.settings.updateManagerMailSettings(await businessActor(),await jsonBody(req)));
  if(path[1]==='settings'&&method==='PUT')return response(await app.settings.updateAppSettings(await businessActor(),await jsonBody(req)));
  if(path[1]==='managers'&&method==='POST'&&!path[2]){
    requireGlobalManager(user);const actor=await businessActor(),body=await jsonBody(req);
    await app.accounts.createManager(actor,{id:randomUUID(),username:textField(body.username,80).toLowerCase(),name:textField(body.name,100),agentIds:agents(body),passwordHash:await hashPassword(password(body.password))});
    return response({users:(await app.users.getUsers(identity)).map(presentAccount)});
  }
  if(path[1]==='managers'&&path[2]&&method==='PUT'){
    requireGlobalManager(user);const actor=await businessActor(),body=await jsonBody(req),current=await target(path[2],'manager',body.version);
    await app.accounts.updateManager(actor,{target:current,username:textField(body.username,80).toLowerCase(),name:textField(body.name,100),agentIds:current.managerScope==='global'?[]:agents(body),
      ...(body.password===undefined?{}:{passwordHash:await hashPassword(password(body.password))})});
    return response({users:(await app.users.getUsers(identity)).map(presentAccount)});
  }
  if(path[1]==='users'&&path[2]&&method==='PUT'){
    const actor=await businessActor(),body=await jsonBody(req),current=await target(path[2],'agent',body.version);
    if(body.username!==undefined||body.password!==undefined)await app.accounts.updateAgentCredentials(actor,current,textField(body.username,80).toLowerCase(),await hashPassword(password(body.password)));
    else await app.accounts.updateAgentProfile(actor,current,{name:textField(body.name,100),warehouseName:textField(body.warehouseName,200),siteCode:textField(body.siteCode,80)});
    return response({users:(await app.users.getUsers(identity)).map(presentAccount)});
  }
  if(path[1]==='users'&&method==='POST'){
    const actor=await businessActor(),body=await jsonBody(req);
    if(body.action==='reset'||body.action==='toggle'){
      const current=await target(textField(body.id),'agent',body.version);
      if(body.action==='reset')await app.accounts.resetAgentPassword(actor,current,await hashPassword(password(textField(body.password,128))));
      else await app.accounts.toggleAgentActive(actor,current);
    }else{
      requireGlobalManager(user);await app.accounts.createAgent(actor,{id:randomUUID(),username:textField(body.username,80).toLowerCase(),name:textField(body.name,100),warehouseId:textField(body.warehouseId),passwordHash:await hashPassword(password(textField(body.password,128)))},warehouses.map(row=>row.id));
    }
    return response({users:(await app.users.getUsers(identity)).map(presentAccount)});
  }
  if(path[1]==='clients'&&path[2]&&method==='PUT')return response(await app.customerWrites.edit(await businessActor(),path[2],await jsonBody(req)));
  if(path[1]==='import-clients'&&method==='POST')return response(await app.customerWrites.importClients(await businessActor(),await jsonBody(req)));
  return null;
}
