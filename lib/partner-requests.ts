import {customerFieldSql} from './customer-read-sql';
import {getBusinessRuntime,postgresBusinessEnabled} from './business-runtime-node';
import {businessIdentity} from './business-application';
import {AccountWriteError,requireSessionInTransaction} from './session-repository-async';
import {readUsersWithClientCounts} from './user-read-repository-async';
import {sqlQuery,safeSqlInteger,sqlIdentifier} from './sql-database';
import { db, fail, isGlobalManager, requireAgentAccess, requireManager, textField } from './server';
import { bucharestMonthKey, bucharestMonthUtcRange } from './bucharest-month';
import { managerFilter, type ManagerFilter } from './manager-scope';
import { normalizeCui } from './partner-identity';
import { choosePartnerCandidate } from './partner-matching';
import { sendPartnerRequestPush } from './push-notifications';
import { selectUsersWithClientCounts } from './customer-counts';
import type { Client, PartnerLocation, PartnerRequest, PartnerRequestRecord, TeamActivityAgent, TeamActivityView, User } from './types';

type RequestRow={id:string;agent_id:string;warehouse_id:string;cui_key:string;status:string;payload:string;created_at:string;updated_at:string;confirmed_at:string|null;confirmed_by:string|null;customer_id:string|null;revision:number;agent_name?:string;warehouse_name?:string|null};
type CustomerRow={id:string;warehouse_id:string;data:string};
type InventoryRecord={id:string;warehouseId:string;createdBy:string;createdByName:string;scopeLabel:string;status:'draft'|'finalized'|'cancelled';createdAt:string;finalizedAt?:string|null;lines:{expected:number;counted:number|null}[]};
type InventoryDifference={delta:number;shortage:number;surplus:number;discrepantLines:number};

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const monthPattern=/^\d{4}-(0[1-9]|1[0-2])$/;
export const currentPartnerMonth=()=>bucharestMonthKey(new Date());
function monthValue(value:string|null){const month=value||currentPartnerMonth();if(!monthPattern.test(month))fail(400,'Luna este invalidă.');return month;}
function customerFromRow(row:CustomerRow){return JSON.parse(row.data) as Client;}
function location(row:CustomerRow):PartnerLocation{const client=customerFromRow(row);return {id:row.id,name:client.name,cui:client.cui,city:client.city,county:client.county,address:client.address,warehouseIds:client.warehouseIds||[row.warehouse_id]};}
async function allActiveCustomers(){return (await db().prepare(sqlQuery('read','SELECT id,warehouse_id,data FROM customers WHERE active=1','SELECT id,warehouse_id,data FROM application.customers WHERE active=1')).all<CustomerRow>()).results;}
function requestPayload(row:RequestRow){return JSON.parse(row.payload) as PartnerRequest;}
function summarizeInventory(record:InventoryRecord):InventoryDifference{return record.lines.reduce((summary,line)=>{const diff=(line.counted??0)-line.expected;if(diff<0)summary.shortage+=-diff;else if(diff>0)summary.surplus+=diff;if(diff!==0)summary.discrepantLines++;summary.delta+=diff;return summary;},{delta:0,shortage:0,surplus:0,discrepantLines:0});}

export async function partnerLocations(cui:string){const key=normalizeCui(cui);if(!key)return [];const pattern='*'+key.split('').join('*')+'*';const rows=(await db().prepare(sqlQuery('read',"SELECT id,warehouse_id,data FROM customers WHERE active=1 AND upper(json_extract(data,'$.cui')) GLOB ?",`SELECT id,warehouse_id,data FROM application.customers c WHERE active=1 AND translate(${customerFieldSql('cui','text')},'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ') ~ ('^'||replace($1,'*','.*')||'$')`)).bind(pattern).all<CustomerRow>()).results;return rows.filter(row=>normalizeCui(customerFromRow(row).cui)===key).map(location);}
async function decorate(rows:RequestRow[]){if(!rows.length)return [];const keys=new Set(rows.map(row=>row.cui_key)),customers=await allActiveCustomers();const byKey=new Map<string,PartnerLocation[]>();for(const row of customers){const item=location(row),key=normalizeCui(item.cui);if(!keys.has(key))continue;byKey.set(key,[...(byKey.get(key)||[]),item]);}return rows.map(row=>{const partner=requestPayload(row);return {...partner,id:row.id,agentId:row.agent_id,agentName:row.agent_name||'',warehouseId:row.warehouse_id,warehouseName:row.warehouse_name||'',status:row.status==='confirmed'?'confirmed':'requested',createdAt:row.created_at,updatedAt:row.updated_at,confirmedAt:row.confirmed_at,confirmedBy:row.confirmed_by,customerId:row.customer_id,revision:Number(row.revision),existingLocations:byKey.get(row.cui_key)||[]} satisfies PartnerRequestRecord;});}

/** Register and associate a point atomically. confirmed_by=agent_id identifies self-registration. */
export async function savePartnerRequest(user:User,requestId:unknown,revisionInput:unknown,partner:PartnerRequest,locationResolutionInput?:unknown){
  if(user.role!=='agent'||!user.warehouseId)fail(403,'Clientul nou se adaugă din contul agentului.');
  let id=textField(requestId,80);if(!id)id=crypto.randomUUID();if(!uuid.test(id))fail(400,'Identificatorul cererii este invalid.');
  const existing=await db().prepare(sqlQuery('read','SELECT * FROM partner_requests WHERE id=?','SELECT * FROM application.partner_requests WHERE id=$1')).bind(id).first<RequestRow>();
  const now=new Date().toISOString(),payload=JSON.stringify(partner),cuiKey=normalizeCui(partner.cui);if(!cuiKey)fail(400,'CUI/CIF invalid.');
  if(existing){
    if(existing.agent_id!==user.id)fail(409,'Identificatorul cererii este deja folosit.');
    if(existing.status==='confirmed'){
      if(existing.payload===payload&&existing.cui_key===cuiKey&&existing.warehouse_id===user.warehouseId)return getPartnerRequest(user,id);
      fail(409,'Clientul a fost deja adăugat. Modifică fișa din Parteneri sau pornește un client nou.');
    }
    if(!Number.isSafeInteger(Number(revisionInput))||Number(revisionInput)!==Number(existing.revision))fail(409,'Cererea s-a modificat în altă fereastră. Păstrează datele curente și reîncarcă istoricul.');
  }
  // Reject a changed customer snapshot before any write, including parallel registration.
  const version=await db().prepare(sqlQuery('read','SELECT data_revision FROM portfolio_revision WHERE id=1','SELECT data_revision FROM application.portfolio_revision WHERE id=1')).first<{data_revision:number}>();
  if(!version)fail(503,'Portofoliul se actualizează. Reîncearcă.');
  const samePoint=await resolveRequestCustomer(partner,cuiKey,locationResolutionInput);
  const customerId=samePoint?.id||'partner-'+id,expected=existing?Number(existing.revision)+1:1;
  const requestStatement=existing
    ?db().prepare(sqlQuery('write',"UPDATE partner_requests SET warehouse_id=?,cui_key=?,payload=?,updated_at=?,revision=revision+1 WHERE id=? AND agent_id=? AND status='requested' AND revision=? AND (SELECT data_revision FROM portfolio_revision WHERE id=1)=?","UPDATE application.partner_requests SET warehouse_id=$1,cui_key=$2,payload=$3,updated_at=$4,revision=revision+1 WHERE id=$5 AND agent_id=$6 AND status='requested' AND revision=$7 AND (SELECT data_revision FROM application.portfolio_revision WHERE id=1)=$8")).bind(user.warehouseId,cuiKey,payload,now,id,user.id,existing.revision,version.data_revision)
    :db().prepare(sqlQuery('write',"INSERT OR IGNORE INTO partner_requests(id,agent_id,warehouse_id,cui_key,status,payload,created_at,updated_at,revision) SELECT ?,?,?,?,'requested',?,?,?,1 WHERE (SELECT data_revision FROM portfolio_revision WHERE id=1)=?","INSERT INTO application.partner_requests(id,agent_id,warehouse_id,cui_key,status,payload,created_at,updated_at,revision) SELECT $1,$2,$3,$4,'requested',$5,$6,$7,1 WHERE (SELECT data_revision FROM application.portfolio_revision WHERE id=1)=$8 ON CONFLICT(id) DO NOTHING")).bind(id,user.id,user.warehouseId,cuiKey,payload,now,now,version.data_revision);
  const guard="EXISTS (SELECT 1 FROM partner_requests WHERE id=? AND agent_id=? AND status='requested' AND revision=? AND updated_at=? AND payload=?)";
  const guardPg=(offset:number)=>`EXISTS (SELECT 1 FROM application.partner_requests WHERE id=$${offset+1} AND agent_id=$${offset+2} AND status='requested' AND revision=$${offset+3} AND updated_at=$${offset+4} AND payload=$${offset+5})`;
  const args=[id,user.id,expected,now,payload];
  let customerStatement;
  if(samePoint)customerStatement=db().prepare(sqlQuery('write',"UPDATE customers SET data=json_set(data,'$.warehouseIds',json_insert(COALESCE(json_extract(data,'$.warehouseIds'),json_array(warehouse_id)),'$[#]',?)) WHERE id=? AND active=1 AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(data,'$.warehouseIds'),json_array(warehouse_id))) WHERE value=?) AND "+guard,`UPDATE application.customers SET data=application.business_add_warehouse(data,warehouse_id,$1) WHERE id=$2 AND active=1 AND NOT EXISTS (SELECT 1 FROM application.business_customer_members(data,warehouse_id) w WHERE w.kind='text' AND w.value=$3) AND ${guardPg(3)}`)).bind(user.warehouseId,customerId,user.warehouseId,...args);
  else {
    const client:Client={id:customerId,warehouseId:user.warehouseId,warehouseIds:[user.warehouseId],name:partner.company,cui:partner.cui,city:partner.location,county:partner.county,address:partner.address,route:''};
    customerStatement=db().prepare(sqlQuery('write',"INSERT INTO customers(id,warehouse_id,data,active) SELECT ?,?,?,1 WHERE "+guard,`INSERT INTO application.customers(id,warehouse_id,data,active) SELECT $1,$2,$3,1 WHERE ${guardPg(3)}`)).bind(customerId,user.warehouseId,JSON.stringify(client),...args);
  }
  const results=await db().batch([requestStatement,customerStatement,db().prepare(sqlQuery('write',"UPDATE partner_requests SET status='confirmed',confirmed_at=?,confirmed_by=?,customer_id=?,revision=revision+1 WHERE id=? AND agent_id=? AND status='requested' AND revision=? AND updated_at=? AND payload=? AND EXISTS (SELECT 1 FROM customers WHERE id=? AND active=1)","UPDATE application.partner_requests SET status='confirmed',confirmed_at=$1,confirmed_by=$2,customer_id=$3,revision=revision+1 WHERE id=$4 AND agent_id=$5 AND status='requested' AND revision=$6 AND updated_at=$7 AND payload=$8 AND EXISTS (SELECT 1 FROM application.customers WHERE id=$9 AND active=1)")).bind(now,user.id,customerId,...args,customerId)]);
  if(!results[2]?.meta.changes){
    const current=await db().prepare(sqlQuery('read','SELECT * FROM partner_requests WHERE id=?','SELECT * FROM application.partner_requests WHERE id=$1')).bind(id).first<RequestRow>();
    if(current?.agent_id===user.id&&current.status==='confirmed'&&current.payload===payload&&current.warehouse_id===user.warehouseId)return getPartnerRequest(user,id);
    fail(409,'Portofoliul sau cererea s-a modificat. Reîncearcă adăugarea clientului.');
  }
  void sendPartnerRequestPush(user,id,partner);
  return getPartnerRequest(user,id);
}

export async function getPartnerRequest(user:User,id:string){
  if(!uuid.test(id))fail(400,'Identificatorul cererii este invalid.');
  const select="SELECT pr.*,u.name agent_name,COALESCE(u.warehouse_name,'') warehouse_name FROM partner_requests pr JOIN users u ON u.id=pr.agent_id WHERE pr.id=?";
  const row=await db().prepare(sqlQuery('read',select,"SELECT pr.*,u.name agent_name,COALESCE(u.warehouse_name,'') warehouse_name FROM application.partner_requests pr JOIN application.users u ON u.id=pr.agent_id WHERE pr.id=$1")).bind(id).first<RequestRow>();
  if(!row)fail(404,'Cererea nu a fost găsită.');
  if(user.role==='agent'){if(row.agent_id!==user.id)fail(404,'Cererea nu a fost găsită.');}
  else await requireAgentAccess(user,row.agent_id);
  return (await decorate([row]))[0];
}

export async function listPartnerRequests(user:User,monthInput:string|null){
  const month=monthValue(monthInput),{start,end}=bucharestMonthUtcRange(month),select="SELECT pr.*,u.name agent_name,COALESCE(u.warehouse_name,'') warehouse_name FROM partner_requests pr JOIN users u ON u.id=pr.agent_id";
  const pgSelect="SELECT pr.*,u.name agent_name,COALESCE(u.warehouse_name,'') warehouse_name FROM application.partner_requests pr JOIN application.users u ON u.id=pr.agent_id";
  let rows:RequestRow[];
  if(user.role==='agent')rows=(await db().prepare(sqlQuery('read',select+' WHERE pr.status=\'confirmed\' AND pr.agent_id=? AND pr.created_at>=? AND pr.created_at<? ORDER BY pr.created_at DESC',pgSelect+" WHERE pr.status='confirmed' AND pr.agent_id=$1 AND pr.created_at>=$2 AND pr.created_at<$3 ORDER BY pr.created_at DESC")).bind(user.id,start,end).all<RequestRow>()).results;
  else if(isGlobalManager(user))rows=(await db().prepare(sqlQuery('read',select+' WHERE pr.status=\'confirmed\' AND pr.created_at>=? AND pr.created_at<? ORDER BY pr.created_at DESC',pgSelect+" WHERE pr.status='confirmed' AND pr.created_at>=$1 AND pr.created_at<$2 ORDER BY pr.created_at DESC")).bind(start,end).all<RequestRow>()).results;
  else rows=(await db().prepare(sqlQuery('read',select+' WHERE pr.status=\'confirmed\' AND pr.created_at>=? AND pr.created_at<? AND EXISTS (SELECT 1 FROM manager_agents ma WHERE ma.manager_id=? AND ma.agent_id=pr.agent_id) ORDER BY pr.created_at DESC',pgSelect+" WHERE pr.status='confirmed' AND pr.created_at>=$1 AND pr.created_at<$2 AND EXISTS (SELECT 1 FROM application.manager_agents ma WHERE ma.manager_id=$3 AND ma.agent_id=pr.agent_id) ORDER BY pr.created_at DESC")).bind(start,end,user.id).all<RequestRow>()).results;
  return {month,requests:await decorate(rows)};
}

async function resolveRequestCustomer(partner:PartnerRequest,cuiKey:string,locationResolutionInput?:unknown){
  const points=await partnerLocations(cuiKey);
  try {
    const selected=choosePartnerCandidate({cui:partner.cui,city:partner.location,county:partner.county,address:partner.address},points,textField(locationResolutionInput,100));
    return selected ? await db().prepare(sqlQuery('read','SELECT id,warehouse_id,data FROM customers WHERE id=? AND active=1','SELECT id,warehouse_id,data FROM application.customers WHERE id=$1 AND active=1')).bind(selected.id).first<CustomerRow>() : undefined;
  } catch(error) { fail(409,error instanceof Error?error.message:'Verifică punctul de lucru.'); }
}

export async function teamActivity(user:User,monthInput:string|null,selected:ManagerFilter|null=null):Promise<TeamActivityView>{
  return readTeamActivity(user,monthInput,selected,true);
}

type ActivityAgentRow={id:string;name:string;active:number;warehouse_id:string|null;warehouse_name:string;client_count:number};

async function nativeActivityAgents(user:User):Promise<ActivityAgentRow[]>{
  const runtime=getBusinessRuntime(),schema=sqlIdentifier(runtime.schemas.application),identity=businessIdentity();
  if(identity.userId!==user.id)throw new AccountWriteError(401,'session_changed');
  return runtime.database.read(async tx=>{
    const {user:viewer}=await requireSessionInTransaction(tx,schema,identity,Date.now());
    if(viewer.role!=='manager')throw new AccountWriteError(403,'manager_required');
    if(viewer.mustChangePassword)throw new AccountWriteError(428,'password_change_required');
    // Read routes intentionally grant every manager a national read view.
    // Keep the activity projection and database ordering; the shared helper's
    // user display-name fallbacks are intentionally not used here.
    const select="SELECT u.id,u.name,u.active,u.warehouse_id,COALESCE(u.warehouse_name,'') warehouse_name FROM "+schema+".users u WHERE u.role='agent'";
    const assigned=" AND EXISTS (SELECT 1 FROM "+schema+".manager_agents ma WHERE ma.manager_id=";
    const query=isGlobalManager(user)?sqlQuery('read',select+' ORDER BY u.name',select+' ORDER BY u.name'):
      sqlQuery('read',select+assigned+'? AND ma.agent_id=u.id) ORDER BY u.name',select+assigned+'$1 AND ma.agent_id=u.id) ORDER BY u.name');
    const rows=(await tx.query<Omit<ActivityAgentRow,'client_count'>>(query,isGlobalManager(user)?[]:[viewer.id])).rows;
    const counts=new Map((await readUsersWithClientCounts(tx,schema,viewer,[])).map(row=>[row.id,row.clientCount??0]));
    return rows.map(row=>({...row,client_count:counts.get(row.id)??0}));
  });
}

async function readTeamActivity(user:User,monthInput:string|null,selected:ManagerFilter|null,includeRequests:boolean):Promise<TeamActivityView>{
  requireManager(user);
  const month=monthValue(monthInput),agentSelect=selectUsersWithClientCounts("u.id,u.name,u.active,u.warehouse_id,COALESCE(u.warehouse_name,'') warehouse_name")+" WHERE u.role='agent'";
  const pgAgentSelect="SELECT u.id,u.name,u.active,u.warehouse_id,COALESCE(u.warehouse_name,'') warehouse_name,COALESCE(counts.client_count,0) client_count FROM application.users u LEFT JOIN (SELECT membership.value warehouse_id,COUNT(DISTINCT c.id) client_count FROM application.customers c CROSS JOIN LATERAL application.business_customer_members(c.data,c.warehouse_id) membership WHERE c.active=1 GROUP BY membership.value) counts ON counts.warehouse_id=u.warehouse_id WHERE u.role='agent'";
  const visibleAgents=postgresBusinessEnabled()?await nativeActivityAgents(user):isGlobalManager(user)?(await db().prepare(sqlQuery('read','SELECT * FROM ('+agentSelect+') agents ORDER BY name',pgAgentSelect+' ORDER BY u.name')).all<{id:string;name:string;active:number;warehouse_id:string|null;warehouse_name:string;client_count:number}>()).results:(await db().prepare(sqlQuery('read','SELECT * FROM ('+agentSelect+' AND EXISTS (SELECT 1 FROM manager_agents ma WHERE ma.manager_id=? AND ma.agent_id=u.id)) agents ORDER BY name',pgAgentSelect+' AND EXISTS (SELECT 1 FROM application.manager_agents ma WHERE ma.manager_id=$1 AND ma.agent_id=u.id) ORDER BY u.name')).bind(user.id).all<{id:string;name:string;active:number;warehouse_id:string|null;warehouse_name:string;client_count:number}>()).results;
  const agentRows=visibleAgents.filter(agent=>!selected||selected.agentIds.includes(agent.id));
  const warehouseIds=new Set(agentRows.map(agent=>agent.warehouse_id).filter(Boolean));
  const partnerView=includeRequests?await listPartnerRequests(user,month):{month,requests:[] as PartnerRequestRecord[]};
  partnerView.requests=partnerView.requests.filter(request=>!selected||selected.agentIds.includes(request.agentId));
  const inventoryRows=(await db().prepare(sqlQuery('read',"SELECT value FROM settings WHERE key LIKE 'inventory-v1:%'","SELECT value FROM application.settings WHERE key LIKE 'inventory-v1:%'")).all<{value:string}>()).results;
  const inventories:InventoryRecord[]=[];
  for(const item of inventoryRows){try{const record=JSON.parse(item.value) as InventoryRecord;const eventAt=record.status==='finalized'?record.finalizedAt:record.status==='draft'?record.createdAt:null;
    // Warehouse determines scope, including manager and former-agent authors.
    // National totals also retain warehouses with no current agent assignment.
    if((!selected&&isGlobalManager(user)||warehouseIds.has(record.warehouseId))&&eventAt&&bucharestMonthKey(eventAt)===month)inventories.push(record);}catch{}}
  const agents:TeamActivityAgent[]=agentRows.map(agent=>{
    const requests=partnerView.requests.filter(item=>item.agentId===agent.id);
    const own=inventories.filter(item=>item.createdBy===agent.id).sort((a,b)=>(b.finalizedAt||b.createdAt).localeCompare(a.finalizedAt||a.createdAt));
    const finalized=own.filter(item=>item.status==='finalized');
    const summary=finalized.reduce((total,item)=>{const current=summarizeInventory(item);total.shortage+=current.shortage;total.surplus+=current.surplus;total.discrepantLines+=current.discrepantLines;total.delta+=current.delta;return total;},{delta:0,shortage:0,surplus:0,discrepantLines:0});
    const latest=own[0],latestSummary=latest?.status==='finalized'?summarizeInventory(latest):null;
    return {agentId:agent.id,agentName:agent.name,warehouseName:agent.warehouse_name,active:Boolean(agent.active),clientCount:Number(agent.client_count),partnerRequests:requests.length,partnerConfirmed:requests.filter(item=>item.status==='confirmed').length,inventories:own.length,finalizedInventories:finalized.length,inventoryDelta:summary.delta,inventoryShortage:summary.shortage,inventorySurplus:summary.surplus,inventoryDiscrepantLines:summary.discrepantLines,latestInventory:latest?{id:latest.id,createdAt:latest.createdAt,status:latest.status==='finalized'?'finalized':'draft',scopeLabel:latest.scopeLabel,delta:latestSummary?.delta??null,shortage:latestSummary?.shortage??null,surplus:latestSummary?.surplus??null,discrepantLines:latestSummary?.discrepantLines??null}:null};
  });
  // Per-agent rows describe actual authorship. Manager-created inventories belong
  // only to warehouse totals, never to every agent sharing that warehouse.
  const finalized=inventories.filter(item=>item.status==='finalized');
  const difference=finalized.reduce((total,item)=>{const value=summarizeInventory(item);for(const key of ['delta','shortage','surplus','discrepantLines'] as const)total[key]+=value[key];return total;},{delta:0,shortage:0,surplus:0,discrepantLines:0});
  return {month,agents,totals:{partnerRequests:partnerView.requests.length,partnerConfirmed:partnerView.requests.filter(item=>item.status==='confirmed').length,activeAgents:agents.filter(item=>item.active).length,agentsWithInventory:agents.filter(item=>item.inventories>0).length,finalizedInventories:finalized.length,inventoryDelta:difference.delta,inventoryShortage:difference.shortage,inventorySurplus:difference.surplus,inventoryDiscrepantLines:difference.discrepantLines},partnerRequests:partnerView.requests};
}

/** Manager workspace: registrations with added-location KPIs by event month. */
export async function managerActivity(user: User, params: URLSearchParams) {
  requireManager(user);
  const month = monthValue(params.get('month'));
  const selected = await managerFilter(user, params);
  // This workspace uses registration event months below.
  // Skip the unused creation-month request query/decorating of the team view.
  const original = await readTeamActivity(user, month, selected, false);
  const scopedAgents = original.agents.filter(agent => !selected || selected.agentIds.includes(agent.agentId));
  const ids = new Set(scopedAgents.map(agent => agent.agentId));
  const {start, end} = bucharestMonthUtcRange(month);
  // Match the existing Comenzi/Avize tabs. A combined order is one order, not several documents.
  const documents = await db().prepare(sqlQuery('read',`SELECT
    COALESCE(SUM(CASE WHEN kind IN ('accessories','stands','combined') THEN 1 ELSE 0 END),0) finalizedOrders,
    COALESCE(SUM(CASE WHEN kind IN ('sim','stand_client') THEN 1 ELSE 0 END),0) finalizedNotices
    FROM orders WHERE status='finalized' AND finalized_at>=? AND finalized_at<?
    AND user_id IN (SELECT value FROM json_each(?))`,`SELECT COALESCE(SUM(CASE WHEN kind IN ('accessories','stands','combined') THEN 1 ELSE 0 END),0) "finalizedOrders",COALESCE(SUM(CASE WHEN kind IN ('sim','stand_client') THEN 1 ELSE 0 END),0) "finalizedNotices" FROM application.orders WHERE status='finalized' AND finalized_at>=$1 AND finalized_at<$2 AND user_id IN (SELECT value FROM json_array_elements_text($3::json) ids(value))`))
    .bind(start,end,JSON.stringify([...ids]))
    .first<{finalizedOrders:number;finalizedNotices:number}>();
  const agents=scopedAgents;
  const rows = (await db().prepare(sqlQuery('read',"SELECT pr.*,u.name agent_name,COALESCE(u.warehouse_name,'') warehouse_name FROM partner_requests pr JOIN users u ON u.id=pr.agent_id WHERE pr.status='confirmed' AND ((pr.created_at>=? AND pr.created_at<?) OR (pr.confirmed_at>=? AND pr.confirmed_at<?)) AND (EXISTS (SELECT 1 FROM manager_agents ma WHERE ma.manager_id=? AND ma.agent_id=pr.agent_id) OR ?=1) ORDER BY pr.created_at DESC,pr.id DESC","SELECT pr.*,u.name agent_name,COALESCE(u.warehouse_name,'') warehouse_name FROM application.partner_requests pr JOIN application.users u ON u.id=pr.agent_id WHERE pr.status='confirmed' AND ((pr.created_at>=$1 AND pr.created_at<$2) OR (pr.confirmed_at>=$3 AND pr.confirmed_at<$4)) AND (EXISTS (SELECT 1 FROM application.manager_agents ma WHERE ma.manager_id=$5 AND ma.agent_id=pr.agent_id) OR $6::integer=1) ORDER BY pr.created_at DESC,pr.id DESC")).bind(start,end,start,end,user.id,isGlobalManager(user)?1:0).all<RequestRow>()).results.filter(row => ids.has(row.agent_id));
  const requests = await decorate(rows);
  const confirmed = requests.filter(request => request.status === 'confirmed' && request.confirmedAt && bucharestMonthKey(request.confirmedAt) === month);
  const confirmedByAgent: Record<string, number> = {};
  for (const agent of agents) {
    confirmedByAgent[agent.agentId] = new Set(confirmed.filter(request => request.agentId === agent.agentId).map(request => request.customerId || request.id)).size;
  }
  const activity: TeamActivityView = {month, agents: agents.map(agent => ({...agent, partnerRequests: requests.filter(request => request.agentId === agent.agentId).length, partnerConfirmed: requests.filter(request => request.agentId === agent.agentId && request.status === 'confirmed').length})), partnerRequests: requests, totals: {partnerRequests: requests.length, partnerConfirmed: requests.filter(request => request.status === 'confirmed').length, activeAgents: agents.filter(agent => agent.active).length, agentsWithInventory: agents.filter(agent => agent.inventories > 0).length, finalizedInventories: original.totals.finalizedInventories, inventoryDelta: original.totals.inventoryDelta, inventoryShortage: original.totals.inventoryShortage, inventorySurplus: original.totals.inventorySurplus, inventoryDiscrepantLines: original.totals.inventoryDiscrepantLines}};
  // Zero-valued compatibility fields keep already-open PWA clients safe; no approval queue exists.
  const pendingByAgent=Object.fromEntries(agents.map(agent=>[agent.agentId,0]));
  return {activity, pending:0, pendingByAgent, confirmed: new Set(confirmed.map(request => request.customerId || request.id)).size, confirmedByAgent, finalizedOrders:documents?safeSqlInteger(documents.finalizedOrders):0, finalizedNotices:documents?safeSqlInteger(documents.finalizedNotices):0};
}
