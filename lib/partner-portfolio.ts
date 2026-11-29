import {sqlQuery,safeSqlInteger} from './sql-database';
import { createReadProjectionCache } from './read-projection-cache';
import { db, fail, isGlobalManager, sha256, textField } from './server';
import type { Client, User } from './types';
import type { PartnerFollowUp, PortfolioPartner, PartnerVisit } from './partner-portfolio-types';
import {consumerAccountCodes} from './partner-company-identity';
import {managerFilter} from './manager-scope';

type Row = {
  id: string;
  warehouse_id: string;
  data: string;
  contact: string | null;
  phone: string | null;
  email: string | null;
  latitude: number | null;
  longitude: number | null;
  position_source: 'manual' | 'gps' | 'geocoding' | null;
  position_provider: string | null;
  position_accuracy: number | string | null;
  position_metadata: string | null;
  address_fingerprint: string | null;
  revision: number | null;
  updated_at: string | null;
  last_visited_at: string | null;
};
const membership =
  "SELECT 1 FROM json_each(COALESCE(json_extract(c.data,'$.warehouseIds'),json_array(c.warehouse_id))) w";
// Reserved codes contain G and no digits. The partial index narrows the input
// before normalization. The uncorrelated ID set is evaluated once per statement.
const consumerCuis=consumerAccountCodes.flatMap(code=>[code,'RO'+code]);
const consumerCodesSql=consumerCuis.map(code=>"'"+code+"'").join(',');
const maxCodeLength=Math.max(...consumerCuis.map(code=>code.length));
const commercialRecord=`c.id NOT IN (
  WITH RECURSIVE fiscal(id,rest,code) AS (
    SELECT id,upper(CAST(json_extract(data,'$.cui') AS TEXT)),''
    FROM customers WHERE json_valid(data) AND CAST(json_extract(data,'$.cui') AS TEXT) GLOB '*[gG]*'
      AND CAST(json_extract(data,'$.cui') AS TEXT) NOT GLOB '*[0-9]*'
    UNION ALL
    SELECT id,substr(rest,2),code || CASE WHEN substr(rest,1,1) GLOB '[A-Z0-9]' THEN substr(rest,1,1) ELSE '' END
    FROM fiscal WHERE rest<>'' AND length(code)<=${maxCodeLength}
  )
  SELECT id FROM fiscal WHERE rest='' AND code IN (${consumerCodesSql})
)`;
function postgresPartnerScope(user:User,offset=0):string {
  // Select the small reserved-account set through its existing expression index.
  // The C range admits every nonempty key; NULL/empty keys cannot match a code.
  // Customer IDs are nonnull, so excluding these IDs preserves the old predicate.
  const excluded=`c.id NOT IN (SELECT reserved.id FROM "application".customers reserved WHERE "application"._customer_consumer_key(reserved.data) IS NOT NULL AND "application"._customer_consumer_key(reserved.data) COLLATE "C" > '' COLLATE "C" AND regexp_replace(translate("application"._customer_consumer_key(reserved.data),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ'),'[^A-Z0-9]','','g') IN (${consumerCodesSql}))`;
  const member='"application".business_customer_members(c.data,c.warehouse_id) w';
  if(isGlobalManager(user))return excluded;
  if(user.role==='agent')return `${excluded} AND EXISTS (SELECT 1 FROM ${member} WHERE w.kind='text' AND w.value=$${offset+1})`;
  return `${excluded} AND EXISTS (SELECT 1 FROM ${member} JOIN "application".users a ON a.warehouse_id=w.value JOIN "application".manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=$${offset+1} AND a.active=1)`;
}
export function partnerScope(user: User): { sql: string; args: string[]; postgresql:(offset?:number)=>string } {
  if (isGlobalManager(user)) return { sql: commercialRecord, args: [],postgresql:(offset=0)=>postgresPartnerScope(user,offset) };
  if (user.role === 'agent')
    return {
      sql: `${commercialRecord} AND EXISTS (${membership} WHERE w.value=?)`,
      args: [user.warehouseId || ''],postgresql:(offset=0)=>postgresPartnerScope(user,offset),
    };
  return {
    sql: `${commercialRecord} AND EXISTS (${membership} JOIN users a ON a.warehouse_id=w.value JOIN manager_agents ma ON ma.agent_id=a.id WHERE ma.manager_id=? AND a.active=1)`,
    args: [user.id],postgresql:(offset=0)=>postgresPartnerScope(user,offset),
  };
}
/** Uses the same live customer membership for read models and direct extracts. */
export function partnerScopeForWarehouses(user:User,warehouseIds?:string[]) {
  const scope=partnerScope(user);
  if(!warehouseIds)return scope;
  return {
    sql:`${scope.sql} AND EXISTS (${membership} WHERE w.value IN (SELECT value FROM json_each(?)))`,
    args:[...scope.args,JSON.stringify(warehouseIds)],
    postgresql:(offset=0)=>`${scope.postgresql(offset)} AND EXISTS (SELECT 1 FROM "application".business_customer_members(c.data,c.warehouse_id) w WHERE w.kind='text' AND w.value IN (SELECT value FROM json_array_elements_text($${offset+scope.args.length+1}::json) AS ids(value)))`,
  };
}
function fingerprint(c: Client) {
  return sha256(
    JSON.stringify([c.address || '', c.city || '', c.county || '']),
  );
}
export function portfolioRowView(row: Row): PortfolioPartner {
  const c = JSON.parse(row.data) as Client,
    fp = fingerprint(c),
    valid = row.address_fingerprint === fp;
  let quality: PortfolioPartner['positionQuality'] = null;
  if (
    valid &&
    (row.position_source === 'manual' || row.position_source === 'geocoding')
  ) {
    try {
      const metadata = JSON.parse(row.position_metadata || '{}');
      const recordedQuality = [
        'address',
        'address_approximate',
        'street_approximate',
        'locality_approximate',
      ].includes(metadata.positionQuality)
        ? metadata.positionQuality
        : null;
      if (recordedQuality?.endsWith('_approximate')) {
        quality = recordedQuality;
      } else if (row.position_source === 'geocoding') {
        quality = 'address';
      }
    } catch {
      if (row.position_source === 'geocoding') quality = 'address_approximate';
    }
  }
  return {
    ...c,
    positionQuality: quality,
    id: row.id,
    warehouseIds: c.warehouseIds || [row.warehouse_id],
    contact: row.contact || '',
    phone: row.phone || '',
    email: row.email || '',
    latitude: valid ? row.latitude : null,
    longitude: valid ? row.longitude : null,
    positionSource: valid ? row.position_source : null,
    positionAccuracy:
      valid &&
      typeof row.position_accuracy === 'number' &&
      Number.isFinite(row.position_accuracy) &&
      row.position_accuracy >= 0
        ? row.position_accuracy
        : null,
    positionProvider: valid ? row.position_provider : null,
    addressFingerprint: fp,
    revision: row.revision===null?0:safeSqlInteger(row.revision),
    updatedAt: row.updated_at,
    lastVisitedAt: row.last_visited_at,
  };
}
const select = `SELECT c.id,c.warehouse_id,c.data,COALESCE(p.contact,json_extract(r.payload,'$.contact'),'') contact,COALESCE(p.phone,json_extract(r.payload,'$.phone'),'') phone,COALESCE(p.email,json_extract(r.payload,'$.email'),'') email,p.latitude,p.longitude,p.position_source,p.position_accuracy,p.position_provider,p.position_metadata,p.address_fingerprint,p.revision,p.updated_at,(SELECT MAX(v.visited_at) FROM partner_visits v WHERE v.customer_id=c.id) last_visited_at FROM customers c LEFT JOIN partner_profiles p ON p.customer_id=c.id LEFT JOIN partner_requests r ON r.id=(SELECT pr.id FROM partner_requests pr WHERE pr.customer_id=c.id AND pr.status='confirmed' ORDER BY pr.confirmed_at DESC,pr.id DESC LIMIT 1)`;
const postgresSelect=`SELECT c.id,c.warehouse_id,c.data,CASE WHEN p.contact IS NOT NULL THEN to_json(p.contact) ELSE COALESCE(application.business_json_value(r.payload,ARRAY['contact']),'""'::json) END contact,CASE WHEN p.phone IS NOT NULL THEN to_json(p.phone) ELSE COALESCE(application.business_json_value(r.payload,ARRAY['phone']),'""'::json) END phone,CASE WHEN p.email IS NOT NULL THEN to_json(p.email) ELSE COALESCE(application.business_json_value(r.payload,ARRAY['email']),'""'::json) END email,p.latitude,p.longitude,p.position_source,p.position_accuracy,p.position_provider,p.position_metadata,p.address_fingerprint,p.revision,p.updated_at,(SELECT MAX(v.visited_at) FROM application.partner_visits v WHERE v.customer_id=c.id) last_visited_at FROM application.customers c LEFT JOIN application.partner_profiles p ON p.customer_id=c.id LEFT JOIN application.partner_requests r ON r.id=(SELECT pr.id FROM application.partner_requests pr WHERE pr.customer_id=c.id AND pr.status='confirmed' ORDER BY pr.confirmed_at DESC NULLS LAST,pr.id DESC LIMIT 1)`;
const pgName=`application.business_json_value(c.data,ARRAY['name'])`;
const postgresNameOrder=`CASE WHEN ${pgName} IS NULL THEN 0 WHEN json_typeof(${pgName})='number' THEN 1 ELSE 2 END,CASE WHEN json_typeof(${pgName})='number' THEN (${pgName} #>> ARRAY[]::text[])::double precision END,CASE WHEN json_typeof(${pgName})='string' THEN ${pgName} #>> ARRAY[]::text[] END COLLATE "C",c.id`;
function postgresAddressMatch(field:string,index:number,value:unknown){
 const json=`COALESCE(application.business_json_value(c.data,ARRAY['${field}']),'""'::json)`;
 return typeof value==='number'?`CASE WHEN json_typeof(${json})='number' THEN (${json} #>> ARRAY[]::text[])::double precision=$${index}::double precision ELSE FALSE END`:`CASE WHEN json_typeof(${json})='string' THEN (${json} #>> ARRAY[]::text[])=$${index}::text ELSE FALSE END`;
}

export async function portfolio(user: User) {
  const s = partnerScope(user);
  const rows = await db()
    .prepare(
      sqlQuery('read',`${select} WHERE c.active=1 AND ${s.sql} ORDER BY json_extract(c.data,'$.name'),c.id`,`${postgresSelect} WHERE c.active=1 AND ${s.postgresql()} ORDER BY ${postgresNameOrder}`),
    )
    .bind(...s.args)
    .all<Row>();
  return {
    partners: rows.results.map(portfolioRowView),
    observedAt: new Date().toISOString(),
  };
}
async function get(user: User, id: string) {
  const s = partnerScope(user);
  const row = await db()
    .prepare(sqlQuery('read',`${select} WHERE c.id=? AND c.active=1 AND ${s.sql}`,`${postgresSelect} WHERE c.id=$1 AND c.active=1 AND ${s.postgresql(1)}`))
    .bind(id, ...s.args)
    .first<Row>();
  if (!row) fail(404, 'Partenerul nu a fost găsit.');
  return { ...portfolioRowView(row), canEdit: true };
}
export async function partnerDetail(
  user: User,
  id: string,
  cursor: string | null,
  writeUser: User = user,
) {
  const partner = await get(user, id);
  const scope = partnerScope(writeUser);
  partner.canEdit = !!await db().prepare(sqlQuery('read',`SELECT 1 FROM customers c WHERE c.id=? AND c.active=1 AND ${scope.sql}`,`SELECT 1 FROM application.customers c WHERE c.id=$1 AND c.active=1 AND ${scope.postgresql(1)}`)).bind(id, ...scope.args).first();
  let before = '';
  let args: string[] = [id];
  if (cursor) {
    let parts: unknown;
    try {
      parts = JSON.parse(cursor);
    } catch {
      fail(400, 'Pagina este invalidă.');
    }
    if (
      !Array.isArray(parts) ||
      parts.length !== 2 ||
      parts.some((x) => typeof x !== 'string')
    )
      fail(400, 'Pagina este invalidă.');
    before = ' AND (visited_at<? OR (visited_at=? AND id<?))';
    args = [id, parts[0], parts[0], parts[1]];
  }
  const rows = (
    await db()
      .prepare(
        sqlQuery('read',`SELECT id,customer_id customerId,agent_id agentId,agent_name agentName,visited_at visitedAt,notes,next_step nextStep,follow_up_date followUpDate,created_at createdAt FROM partner_visits WHERE customer_id=?${before} ORDER BY visited_at DESC,id DESC LIMIT 51`,`SELECT id,customer_id "customerId",agent_id "agentId",agent_name "agentName",visited_at "visitedAt",notes,next_step "nextStep",follow_up_date "followUpDate",created_at "createdAt" FROM application.partner_visits WHERE customer_id=$1${before?' AND (visited_at<$2 OR (visited_at=$3 AND id<$4))':''} ORDER BY visited_at DESC,id DESC LIMIT 51`),
      )
      .bind(...args)
      .all<PartnerVisit>()
  ).results;
  const visits = rows.slice(0, 50),
    last = visits.at(-1);
  const count = await db()
    .prepare(sqlQuery('read','SELECT COUNT(*) n FROM partner_visits WHERE customer_id=?','SELECT COUNT(*) n FROM application.partner_visits WHERE customer_id=$1'))
    .bind(id)
    .first<{ n: number }>();
  return {
    partner,
    visits,
    visitCount: count?safeSqlInteger(count.n):0,
    nextCursor:
      rows.length > 50 && last
        ? JSON.stringify([last.visitedAt, last.id])
        : null,
  };
}
export async function updatePartner(
  user: User,
  id: string,
  body: Record<string, unknown>,
) {
  const current = await get(user, id),
    expected = body.revision;
  if (
    !Number.isSafeInteger(expected) ||
    expected !== current.revision ||
    body.addressFingerprint !== current.addressFingerprint
  )
    fail(409, 'Datele s-au modificat. Reîncarcă fișa înainte de salvare.');
  const contact = textField(body.contact, 200),
    phone = textField(body.phone, 80),
    email = textField(body.email, 254);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    fail(400, 'Adresa de email este invalidă.');
  const latitude = body.latitude,
    longitude = body.longitude,
    source = body.positionSource,
    accuracy = body.positionAccuracy ?? null;
  if (latitude === null && longitude === null) {
    if (source !== null || accuracy !== null) fail(400, 'Poziție invalidă.');
  } else if (
    typeof latitude !== 'number' ||
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90 ||
    typeof longitude !== 'number' ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180 ||
    (source !== 'manual' &&
      source !== 'gps' &&
      !(
        source === 'geocoding' &&
        current.positionSource === source &&
        latitude === current.latitude &&
        longitude === current.longitude &&
        accuracy === current.positionAccuracy
      )) ||
    (accuracy !== null &&
      (typeof accuracy !== 'number' ||
        !Number.isFinite(accuracy) ||
        accuracy < 0))
  )
    fail(400, 'Coordonate invalide.');
  const s = partnerScope(user),
    now = new Date().toISOString();
  const result = await db()
    .prepare(
      sqlQuery('write',`INSERT INTO partner_profiles(customer_id,contact,phone,email,latitude,longitude,position_source,position_accuracy,position_provider,position_metadata,address_fingerprint,revision,updated_at,updated_by) SELECT c.id,?,?,?,?,?,?,?,(SELECT position_provider FROM partner_profiles WHERE customer_id=c.id),(SELECT position_metadata FROM partner_profiles WHERE customer_id=c.id),?,1,?,? FROM customers c WHERE c.id=? AND c.active=1 AND ${s.sql} AND COALESCE(json_extract(c.data,'$.address'),'')=? AND COALESCE(json_extract(c.data,'$.city'),'')=? AND COALESCE(json_extract(c.data,'$.county'),'')=? AND (?=0 OR EXISTS(SELECT 1 FROM partner_profiles WHERE customer_id=c.id AND revision=?)) ON CONFLICT(customer_id) DO UPDATE SET contact=excluded.contact,phone=excluded.phone,email=excluded.email,latitude=excluded.latitude,longitude=excluded.longitude,position_source=excluded.position_source,position_accuracy=excluded.position_accuracy,position_provider=CASE WHEN excluded.position_source IN ('manual','geocoding') AND excluded.position_source IS partner_profiles.position_source AND excluded.latitude IS partner_profiles.latitude AND excluded.longitude IS partner_profiles.longitude AND excluded.address_fingerprint IS partner_profiles.address_fingerprint THEN partner_profiles.position_provider ELSE NULL END,position_metadata=CASE WHEN excluded.position_source IN ('manual','geocoding') AND excluded.position_source IS partner_profiles.position_source AND excluded.latitude IS partner_profiles.latitude AND excluded.longitude IS partner_profiles.longitude AND excluded.address_fingerprint IS partner_profiles.address_fingerprint THEN partner_profiles.position_metadata ELSE NULL END,address_fingerprint=excluded.address_fingerprint,revision=partner_profiles.revision+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by WHERE partner_profiles.revision=?`,`INSERT INTO application.partner_profiles(customer_id,contact,phone,email,latitude,longitude,position_source,position_accuracy,position_provider,position_metadata,address_fingerprint,revision,updated_at,updated_by) SELECT c.id,$1,$2,$3,$4,$5,$6,to_json($7::float8),(SELECT position_provider FROM application.partner_profiles WHERE customer_id=c.id),(SELECT position_metadata FROM application.partner_profiles WHERE customer_id=c.id),$8,1,$9,$10 FROM application.customers c WHERE c.id=$11 AND c.active=1 AND ${s.postgresql(11)} AND ${postgresAddressMatch('address',12+s.args.length,current.address||'')} AND ${postgresAddressMatch('city',13+s.args.length,current.city||'')} AND ${postgresAddressMatch('county',14+s.args.length,current.county||'')} AND ($${15+s.args.length}::bigint=0 OR EXISTS(SELECT 1 FROM application.partner_profiles WHERE customer_id=c.id AND revision=$${16+s.args.length})) ON CONFLICT(customer_id) DO UPDATE SET contact=excluded.contact,phone=excluded.phone,email=excluded.email,latitude=excluded.latitude,longitude=excluded.longitude,position_source=excluded.position_source,position_accuracy=excluded.position_accuracy,position_provider=CASE WHEN excluded.position_source IN ('manual','geocoding') AND excluded.position_source IS NOT DISTINCT FROM partner_profiles.position_source AND excluded.latitude IS NOT DISTINCT FROM partner_profiles.latitude AND excluded.longitude IS NOT DISTINCT FROM partner_profiles.longitude AND excluded.address_fingerprint IS NOT DISTINCT FROM partner_profiles.address_fingerprint THEN partner_profiles.position_provider ELSE NULL END,position_metadata=CASE WHEN excluded.position_source IN ('manual','geocoding') AND excluded.position_source IS NOT DISTINCT FROM partner_profiles.position_source AND excluded.latitude IS NOT DISTINCT FROM partner_profiles.latitude AND excluded.longitude IS NOT DISTINCT FROM partner_profiles.longitude AND excluded.address_fingerprint IS NOT DISTINCT FROM partner_profiles.address_fingerprint THEN partner_profiles.position_metadata ELSE NULL END,address_fingerprint=excluded.address_fingerprint,revision=partner_profiles.revision+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by WHERE partner_profiles.revision=$${17+s.args.length}`),
    )
    .bind(
      contact,
      phone,
      email,
      latitude as number | null,
      longitude as number | null,
      source as string | null,
      accuracy as number | null,
      current.addressFingerprint,
      now,
      user.id,
      id,
      ...s.args,
      current.address || '',
      current.city || '',
      current.county || '',
      expected as number,
      expected as number,
      expected as number,
    )
    .run();
  if (!result.meta.changes)
    fail(409, 'Datele s-au modificat. Reîncarcă fișa înainte de salvare.');
  return { partner: await get(user, id) };
}
export async function recordVisit(
  user: User,
  id: string,
  body: Record<string, unknown>,
) {
  if(user.role!=='agent')fail(403,'Doar agenții pot înregistra vizite.');
  await get(user, id);
  const visitId = body.id,
    notes = textField(body.notes, 2000),
    nextStep = textField(body.nextStep, 500),
    followUpDate = body.followUpDate === null || body.followUpDate === undefined || body.followUpDate === '' ? null : body.followUpDate;
  if (
    typeof visitId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      visitId,
    )
  )
    fail(400, 'Identificator vizită invalid.');
  if(followUpDate!==null){
    if(typeof followUpDate!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(followUpDate)||followUpDate<'2020-01-01'||followUpDate>'2100-12-31'||new Date(followUpDate+'T12:00:00Z').toISOString().slice(0,10)!==followUpDate)fail(400,'Data revenirii este invalidă.');
    const day=new Date(followUpDate+'T12:00:00Z').getUTCDay();
    if(day===0||day===6)fail(400,'Planifică revenirea de luni până vineri.');
  }
  const s = partnerScope(user),
    now = new Date().toISOString();
  const statements=[db().prepare(
      sqlQuery('write',`INSERT INTO partner_visits(id,customer_id,agent_id,agent_name,visited_at,notes,next_step,follow_up_date,created_at) SELECT ?,c.id,?,?,?,?,?,?,? FROM customers c WHERE c.id=? AND c.active=1 AND ${s.sql} ON CONFLICT(id) DO NOTHING`,`INSERT INTO application.partner_visits(id,customer_id,agent_id,agent_name,visited_at,notes,next_step,follow_up_date,created_at) SELECT $1,c.id,$2,$3,$4,$5,$6,$7,$8 FROM application.customers c WHERE c.id=$9 AND c.active=1 AND ${s.postgresql(9)} ON CONFLICT(id) DO NOTHING`),
    ).bind(visitId, user.id, user.name, now, notes, nextStep, followUpDate as string|null, now, id, ...s.args)];
  // batch is atomic; changes() refers to the immediately preceding visit insert.
  // A duplicate UUID must never recreate or modify a later-edited day plan.
  if(followUpDate)statements.push(db().prepare(
    sqlQuery('write',`INSERT INTO partner_day_plans(agent_id,plan_date,stops,revision,updated_at) SELECT ?,?,json_array(c.id),1,? FROM customers c WHERE c.id=? AND c.active=1 AND ${s.sql} AND changes()=1 ON CONFLICT(agent_id,plan_date) DO UPDATE SET stops=json_insert(partner_day_plans.stops,'$[#]',?),revision=partner_day_plans.revision+1,updated_at=excluded.updated_at WHERE NOT EXISTS(SELECT 1 FROM json_each(partner_day_plans.stops) WHERE value=?)`,`INSERT INTO application.partner_day_plans(agent_id,plan_date,stops,revision,updated_at) SELECT $1,$2,json_build_array(c.id)::text,1,$3 FROM application.customers c WHERE c.id=$4 AND c.active=1 AND ${s.postgresql(4)} ON CONFLICT(agent_id,plan_date) DO UPDATE SET stops=application.business_json_text(application.business_add_warehouse('{"warehouseIds":'||partner_day_plans.stops||'}','',$${5+s.args.length}),ARRAY['warehouseIds']),revision=partner_day_plans.revision+1,updated_at=excluded.updated_at WHERE NOT EXISTS(SELECT 1 FROM application.business_customer_members('{"warehouseIds":'||partner_day_plans.stops||'}','') w WHERE w.kind='text' AND w.value=$${6+s.args.length})`),
  ).whenPreviousChanged().bind(user.id,followUpDate,now,id,...s.args,id,id));
  await db().batch(statements);
  const saved = await db()
    .prepare(sqlQuery('read','SELECT id,customer_id customerId,agent_id agentId,agent_name agentName,visited_at visitedAt,notes,next_step nextStep,follow_up_date followUpDate,created_at createdAt FROM partner_visits WHERE id=?','SELECT id,customer_id "customerId",agent_id "agentId",agent_name "agentName",visited_at "visitedAt",notes,next_step "nextStep",follow_up_date "followUpDate",created_at "createdAt" FROM application.partner_visits WHERE id=$1'))
    .bind(visitId)
    .first<PartnerVisit>();
  if (
    !saved ||
    saved.customerId !== id ||
    saved.agentId !== user.id ||
    saved.notes !== notes ||
    saved.nextStep !== nextStep ||
    saved.followUpDate !== followUpDate
  )
    fail(409, 'Vizita nu a putut fi salvată cu acest identificator.');
  // Confirm the exact idempotent write even when it is outside the first history page.
  return { ...await partnerDetail(user, id, null), visit: saved };
}

export async function duePartnerFollowUps(user:User,params=new URLSearchParams()){
  const s=partnerScope(user),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const selection=await managerFilter(user,params),selectedAgents=selection?` AND v.agent_id IN (SELECT value FROM json_each(?))`:'';
  const agentScope=user.role==='agent'?'v.agent_id=?':isGlobalManager(user)?'1=1':'EXISTS(SELECT 1 FROM manager_agents ma JOIN users a ON a.id=ma.agent_id AND a.active=1 WHERE ma.manager_id=? AND ma.agent_id=v.agent_id)';
  const agentArgs=user.role==='agent'||!isGlobalManager(user)?[user.id]:[];
  let cursor:string[]|null=null;
  if(params.has('cursor')){
    try{cursor=JSON.parse(params.get('cursor')!);}catch{fail(400,'Invalid follow-up cursor');}
    if(!Array.isArray(cursor)||cursor.length!==3||cursor.some(value=>typeof value!=='string'||!value.length||value.length>256))fail(400,'Invalid follow-up cursor');
  }
  // Seek after immutable ordering values, not a shifting row count. A newer
  // visit can retire an earlier item between requests without skipping a row.
  const after=cursor?' AND (v.follow_up_date,v.customer_id,v.agent_id)>(?,?,?)':'';
  const offset=1+s.args.length,pgAgentScope=user.role==='agent'?`v.agent_id=$${offset+1}`:isGlobalManager(user)?'TRUE':`EXISTS(SELECT 1 FROM application.manager_agents ma JOIN application.users a ON a.id=ma.agent_id AND a.active=1 WHERE ma.manager_id=$${offset+1} AND ma.agent_id=v.agent_id)`;
  const selectionOffset=offset+agentArgs.length,pgSelection=selection?` AND v.agent_id IN (SELECT value FROM json_array_elements_text($${selectionOffset+1}::json) ids(value))`:'';
  const cursorOffset=selectionOffset+(selection?1:0),pgAfter=cursor?` AND (v.follow_up_date,v.customer_id,v.agent_id)>($${cursorOffset+1},$${cursorOffset+2},$${cursorOffset+3})`:'';
  const rows=await db().prepare(sqlQuery('read',`SELECT v.id visitId,v.customer_id customerId,json_extract(c.data,'$.name') customerName,v.agent_id agentId,v.agent_name agentName,v.follow_up_date followUpDate,v.next_step nextStep FROM partner_visits v JOIN customers c ON c.id=v.customer_id WHERE v.follow_up_date IS NOT NULL AND v.follow_up_date<=? AND c.active=1 AND ${s.sql} AND ${agentScope}${selectedAgents} AND NOT EXISTS(SELECT 1 FROM partner_visits newer WHERE newer.customer_id=v.customer_id AND newer.agent_id=v.agent_id AND (newer.visited_at>v.visited_at OR (newer.visited_at=v.visited_at AND newer.id>v.id))) ${after} ORDER BY v.follow_up_date,v.customer_id,v.agent_id LIMIT 21`,`SELECT v.id "visitId",v.customer_id "customerId",application.business_json_value(c.data,ARRAY['name']) "customerName",v.agent_id "agentId",v.agent_name "agentName",v.follow_up_date "followUpDate",v.next_step "nextStep" FROM application.partner_visits v JOIN application.customers c ON c.id=v.customer_id WHERE v.follow_up_date IS NOT NULL AND v.follow_up_date<=$1 AND c.active=1 AND ${s.postgresql(1)} AND ${pgAgentScope}${pgSelection} AND NOT EXISTS(SELECT 1 FROM application.partner_visits newer WHERE newer.customer_id=v.customer_id AND newer.agent_id=v.agent_id AND (newer.visited_at>v.visited_at OR (newer.visited_at=v.visited_at AND newer.id>v.id))) ${pgAfter} ORDER BY v.follow_up_date,v.customer_id,v.agent_id LIMIT 21`)).bind(today,...s.args,...agentArgs,...(selection?[JSON.stringify(selection.agentIds)]:[]),...(cursor??[])).all<PartnerFollowUp>();
  const followUps=rows.results.slice(0,20),last=followUps.at(-1);
  return {today,followUps,nextCursor:rows.results.length>20&&last?JSON.stringify([last.followUpDate,last.customerId,last.agentId]):null};
}

export async function portfolioSummary(user:User,bbox?:import('./partner-map-types').MapBounds,warehouseIds?:string[]){
 if(!db().portfolioReadVersion)return legacyPortfolioSummary(user,bbox,warehouseIds);
 const {selectedSummaries}=await import('./portfolio-read-model');return selectedSummaries(user,new URLSearchParams(),warehouseIds,bbox);
}

const summaryCache=createReadProjectionCache();

// Lightweight read projection for lists/maps. No contact/request/financial data.
// Reuse the canonical fingerprint and scope, including shared work locations.
async function legacyPortfolioSummary(
  user: User,
  bbox?: import('./partner-map-types').MapBounds,
  warehouseIds?: string[],
) {
  const database=db();
  const cacheKey=JSON.stringify([user.id,user.role,user.managerScope,user.warehouseId,bbox||null,warehouseIds?[...warehouseIds].sort():null]);
  const version=await database.readVersion?.();
  if(version!==undefined){const cached=summaryCache.get<import('./partner-map-types').PartnerSummary[]>(cacheKey,version);if(cached)return cached;}
  const scope = partnerScope(user);
  const args: (string | number)[] = [...scope.args];
  let area = '';
  if (warehouseIds) {
    if (!warehouseIds.length) return [];
    area += ` AND EXISTS (${membership} WHERE w.value IN (SELECT value FROM json_each(?)))`;
    args.push(JSON.stringify(warehouseIds));
  }
  if (bbox) {
    const [west, south, east, north] = bbox;
    area += ` AND p.latitude BETWEEN ? AND ? AND ${west <= east ? 'p.longitude BETWEEN ? AND ?' : '(p.longitude>=? OR p.longitude<=?)'}`;
    args.push(south, north, west, east);
  }
  const rows = await db()
    .prepare(`SELECT c.id,c.warehouse_id,
    (SELECT json_group_object(j.key,CASE WHEN j.type IN ('array','object','true','false')
      THEN json(CASE j.type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE j.value END) ELSE j.value END)
     FROM json_each(c.data) j WHERE j.key IN ('id','warehouseId','warehouseIds','name','cui','address','city','county','route','historyCatalog')) data,
    '' contact,'' phone,'' email,p.latitude,p.longitude,p.position_source,
    p.position_accuracy,p.position_provider,p.position_metadata,p.address_fingerprint,
    p.revision,p.updated_at,
    (SELECT MAX(v.visited_at) FROM partner_visits v WHERE v.customer_id=c.id) last_visited_at
    FROM customers c LEFT JOIN partner_profiles p ON p.customer_id=c.id
    WHERE c.active=1 AND ${scope.sql}${area}
    ORDER BY json_extract(c.data,'$.name'),c.id`)
    .bind(...args)
    .all<Row>();
  const summaries=rows.results.map((row) => {
    const p = portfolioRowView(row);
    // Finite range checks also protect against malformed legacy/imported coordinates.
    const located =
      typeof p.latitude === 'number' &&
      Number.isFinite(p.latitude) &&
      Math.abs(p.latitude) <= 90 &&
      typeof p.longitude === 'number' &&
      Number.isFinite(p.longitude) &&
      Math.abs(p.longitude) <= 180;
    return {
      warehouseIds: p.warehouseIds || [p.warehouseId],
      historyCatalog: p.historyCatalog ? {kind:p.historyCatalog.kind,franchiseCode:p.historyCatalog.franchiseCode,countySource:p.historyCatalog.countySource}:undefined,
      id: p.id,
      name: p.name,
      cui: p.cui,
      address: p.address,
      city: p.city,
      county: p.county,
      route: p.route,
      latitude: located ? p.latitude : null,
      longitude: located ? p.longitude : null,
      positionSource: located ? p.positionSource : null,
      positionQuality: located ? p.positionQuality : null,
      lastVisitedAt: p.lastVisitedAt,
    } satisfies import('./partner-map-types').PartnerSummary;
  });
  if(version!==undefined && version===await database.readVersion?.())summaryCache.put(cacheKey,version,summaries);
  return summaries;
}
