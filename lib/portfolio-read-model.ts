import {sqlQuery,safeSqlInteger} from './sql-database';
import {paginationRevision,paginationClock} from './pagination-revision';
import {countyLabel, countySearch, routeTokens} from './portfolio-facets';
import {db,fail,sha256} from './server';
import {partnerScopeForWarehouses,portfolioRowView} from './partner-portfolio';
import {createReadProjectionCache} from './read-projection-cache';
import type {User} from './types';
import type {PartnerSummary} from './partner-map-types';
const normalize=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const cache=createReadProjectionCache();
const facetCache=createReadProjectionCache(4*1024*1024,64);
const candidateCache=createReadProjectionCache(6*1024*1024,16);
const scopeKey=(user:User,warehouseIds?:string[])=>JSON.stringify([user.id,user.role,user.managerScope,user.warehouseId,warehouseIds]);
// Rolling day filters must follow the instant of each read, not a cached bucket.
const usesClock=(params:URLSearchParams)=>!!params.get('days')&&params.get('days')!=='never';
let updating:Promise<boolean>|undefined;
let maintenanceTimer:ReturnType<typeof setTimeout>|undefined;
export const readModelMetrics={rebuilt:0,batches:0,buildMs:0,queries:0,facetHits:0,facetMisses:0,candidateHits:0,maintenanceErrors:0};
export async function portfolioVersion(){const database=db();return database.portfolioReadVersion?database.portfolioReadVersion():JSON.stringify(await database.prepare(sqlQuery('read','SELECT data_revision,scope_revision FROM portfolio_revision WHERE id=1','SELECT data_revision,scope_revision FROM application.portfolio_revision WHERE id=1')).first());}
async function rebuild(maxBatches=1000):Promise<boolean>{
 const start=Date.now();
 const state=await db().prepare(sqlQuery('read','SELECT version FROM portfolio_model_state WHERE id=1','SELECT version FROM application.portfolio_model_state WHERE id=1')).first();
 if(!state || safeSqlInteger(state.version)!==2){await db().batch([db().prepare(sqlQuery('write','INSERT OR IGNORE INTO portfolio_dirty SELECT id FROM customers','INSERT INTO application.portfolio_dirty SELECT id FROM application.customers ON CONFLICT(id) DO NOTHING')),db().prepare(sqlQuery('write','INSERT INTO portfolio_model_state VALUES(1,2) ON CONFLICT(id) DO UPDATE SET version=2','INSERT INTO application.portfolio_model_state VALUES(1,2) ON CONFLICT(id) DO UPDATE SET version=2'))]);}
 for(let batch=0;batch<maxBatches;batch++){
  const ids=(await db().prepare(sqlQuery('read','SELECT id FROM portfolio_dirty ORDER BY id LIMIT 500','SELECT id FROM application.portfolio_dirty ORDER BY id LIMIT 500')).all<{id:string}>()).results.map(r=>r.id);if(!ids.length){readModelMetrics.buildMs+=Date.now()-start;return true;}
  // Revision fence: external writer changes cannot be removed from dirty tracking.
  const version=await portfolioVersion();
  const rows=(await db().prepare(sqlQuery('read',`SELECT c.id,c.warehouse_id,c.data,'' contact,'' phone,'' email,p.latitude,p.longitude,p.position_source,p.position_accuracy,p.position_provider,p.position_metadata,p.address_fingerprint,p.revision,p.updated_at,(SELECT MAX(v.visited_at) FROM partner_visits v WHERE v.customer_id=c.id) last_visited_at FROM customers c LEFT JOIN partner_profiles p ON p.customer_id=c.id WHERE c.active=1 AND c.id IN (SELECT value FROM json_each(?))`,`SELECT c.id,c.warehouse_id,c.data,'' contact,'' phone,'' email,p.latitude,p.longitude,p.position_source,p.position_accuracy,p.position_provider,p.position_metadata,p.address_fingerprint,p.revision,p.updated_at,(SELECT MAX(v.visited_at) FROM application.partner_visits v WHERE v.customer_id=c.id) last_visited_at FROM application.customers c LEFT JOIN application.partner_profiles p ON p.customer_id=c.id WHERE c.active=1 AND c.id IN (SELECT value FROM json_array_elements_text($1::json) AS ids(value))`)).bind(JSON.stringify(ids)).all()).results;
  const statements=ids.map(id=>db().prepare(sqlQuery('write','DELETE FROM portfolio_read_rows WHERE id=?','DELETE FROM application.portfolio_read_rows WHERE id=$1')).bind(id));
  for(const row of rows){const p=portfolioRowView(row as Parameters<typeof portfolioRowView>[0]);const located=typeof p.latitude==='number'&&Number.isFinite(p.latitude)&&Math.abs(p.latitude)<=90&&typeof p.longitude==='number'&&Number.isFinite(p.longitude)&&Math.abs(p.longitude)<=180;
   const summary:PartnerSummary={id:p.id,warehouseIds:p.warehouseIds,historyCatalog:p.historyCatalog?{kind:p.historyCatalog.kind,franchiseCode:p.historyCatalog.franchiseCode,countySource:p.historyCatalog.countySource}:undefined,name:p.name,cui:p.cui,address:p.address,city:p.city,county:p.county,route:p.route,latitude:located?p.latitude:null,longitude:located?p.longitude:null,positionSource:located?p.positionSource:null,positionQuality:located?p.positionQuality:null,lastVisitedAt:p.lastVisitedAt};
   statements.push(db().prepare(sqlQuery('write','INSERT INTO portfolio_read_rows VALUES(?,?,?,?,?,?,?,?,?,?,?,?)','INSERT INTO application.portfolio_read_rows VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)')).bind(p.id,JSON.stringify(summary),p.name??null,normalize([p.id,p.name,p.cui,p.city,countySearch(p.county),p.address].join(' ')),normalize(p.city||''),typeof p.county==='string'?countyLabel(p.county):null,typeof p.city==='string'?p.city:null,typeof p.route==='string'?p.route:null,summary.latitude,summary.longitude,summary.positionSource,p.lastVisitedAt));
  }
  const rev=JSON.parse(version) as {data_revision:number;scope_revision:number};
  statements.push(db().prepare(sqlQuery('write','DELETE FROM portfolio_dirty WHERE id IN (SELECT value FROM json_each(?)) AND (SELECT data_revision FROM portfolio_revision WHERE id=1)=?','DELETE FROM application.portfolio_dirty WHERE id IN (SELECT value FROM json_array_elements_text($1::json) AS ids(value)) AND (SELECT data_revision FROM application.portfolio_revision WHERE id=1)=$2')).bind(JSON.stringify(ids),rev.data_revision));
  await db().batch(statements);readModelMetrics.batches++;readModelMetrics.rebuilt+=ids.length;
 }
 readModelMetrics.buildMs+=Date.now()-start;
 return false;
}
function updateReadModel(maxBatches:number){return updating??=rebuild(maxBatches).finally(()=>{updating=undefined;});}
/** Derivative-only maintenance: one bounded batch, shared with foreground reads. */
export async function maintainReadModelBatch(){return updateReadModel(1);}
function scheduleMaintenance(delay=2000){
 if(maintenanceTimer||typeof process==='undefined'||process.env.NODE_ENV!=='production')return;
 maintenanceTimer=setTimeout(()=>{maintenanceTimer=undefined;void maintainReadModelBatch().then(complete=>scheduleMaintenance(complete?2000:50)).catch(()=>{readModelMetrics.maintenanceErrors++;scheduleMaintenance(5000);});},delay);
 (maintenanceTimer as unknown as {unref?:()=>void}).unref?.();
}
export async function readyReadModel(){
 if(!await updateReadModel(1000)&&!await updateReadModel(1000))fail(503,'Portofoliul se actualizează. Reîncearcă.');
 scheduleMaintenance();
}
export function selectedSql(user:User,params:URLSearchParams,warehouseIds?:string[],bbox?:[number,number,number,number],cutoff?:number){
 const scope=partnerScopeForWarehouses(user,warehouseIds),args:(string|number)[]=[...scope.args],where=['c.active=1',scope.sql],pgWhere=['c.active=1',scope.postgresql()];
 const scopePredicateCount=where.length;
 const parameter=(value:string|number)=>{args.push(value);return '$'+args.length;};
 for(const key of ['q','county','city','route'])if((params.get(key)?.length||0)>300)fail(400,'Filtrul este prea lung.');
 const q=params.get('q')||'',city=(params.get('city')||'').trim(),county=params.get('county')||'',route=params.get('route')||'',position=params.get('position')||'',days=params.get('days')||'';
 if(!['','yes','no'].includes(position)||!['','never','7','14','30','60','90'].includes(days))fail(400,'Filtrul este invalid.');
 if(q){where.push('instr(m.search,?)>0');pgWhere.push(`strpos(m.search,${parameter(normalize(q))})>0`);}
 if(city){where.push('instr(m.city_search,?)>0');pgWhere.push(`strpos(m.city_search,${parameter(normalize(city))})>0`);}
 if(county){where.push('m.county=?');pgWhere.push(`m.county=${parameter(countyLabel(county))}`);}
 if(route&&!route.trim()){where.push('0');pgWhere.push('FALSE');}
 else if(route){
  where.push("EXISTS (SELECT 1 FROM json_each('[' || replace(json_quote(COALESCE(m.route,'')), ',', '\",\"') || ']') t WHERE trim(t.value,?)=?)");
  const whitespace=parameter(' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'),selected=parameter(route.trim());
  pgWhere.push(`EXISTS (SELECT 1 FROM unnest(string_to_array(COALESCE(m.route,''),',')) AS t(value) WHERE btrim(t.value,${whitespace})=${selected})`);
 }
 if(position){const clause='m.latitude IS '+(position==='yes'?'NOT ':'')+'NULL';where.push(clause);pgWhere.push(clause);}
 if(days==='never'){where.push("(m.last_visited_at IS NULL OR m.last_visited_at='')");pgWhere.push("(m.last_visited_at IS NULL OR m.last_visited_at='')");}
 else if(days){where.push('julianday(m.last_visited_at)<=julianday(?)-?');const at=parameter(new Date(cutoff??paginationClock(params)).toISOString()),amount=parameter(Number(days));pgWhere.push(`CASE WHEN pg_input_is_valid(m.last_visited_at,'timestamp with time zone') THEN extract(epoch FROM m.last_visited_at::timestamptz)<=extract(epoch FROM ${at}::timestamptz)-${amount}::double precision*86400 ELSE FALSE END`);}
 if(bbox){where.push(`m.latitude BETWEEN ? AND ? AND ${bbox[0]<=bbox[2]?'m.longitude BETWEEN ? AND ?':'(m.longitude>=? OR m.longitude<=?)'}`);const south=parameter(bbox[1]),north=parameter(bbox[3]),west=parameter(bbox[0]),east=parameter(bbox[2]);pgWhere.push(`m.latitude BETWEEN ${south} AND ${north} AND ${bbox[0]<=bbox[2]?`m.longitude BETWEEN ${west} AND ${east}`:`(m.longitude>=${west} OR m.longitude<=${east})`}`);}
 return {unfiltered:where.length===scopePredicateCount,from:'portfolio_read_rows m JOIN customers c ON c.id=m.id',where:where.join(' AND '),args,postgresql:{from:'"application".portfolio_read_rows m JOIN "application".customers c ON c.id=m.id',where:pgWhere.join(' AND ')}};
}
export async function selectedSummaries(user:User,params:URLSearchParams,warehouseIds?:string[],bbox?:[number,number,number,number]){
 await readyReadModel();const q=selectedSql(user,params,warehouseIds,bbox);readModelMetrics.queries++;
 return (await db().prepare(sqlQuery('read',`SELECT m.summary FROM ${q.from} WHERE ${q.where} ORDER BY m.name,m.id`,`SELECT m.summary FROM ${q.postgresql.from} WHERE ${q.postgresql.where} ORDER BY m.name NULLS FIRST,m.id`)).bind(...q.args).all<{summary:string}>()).results.map(r=>JSON.parse(r.summary) as PartnerSummary);
}
type Browse = import('./partner-map-types').PartnerBrowse;
type BillingCandidate = {id:string;cui:string};
/** Only identity columns are needed to test billing membership. Never decode the full national summary here. */
export async function selectedBillingCandidates(user:User,params:URLSearchParams,warehouseIds?:string[],bbox?:[number,number,number,number],attempt=0):Promise<BillingCandidate[]> {
 await readyReadModel();
 const version=await portfolioVersion(),key=JSON.stringify([scopeKey(user,warehouseIds),params.toString(),bbox]);
 const cached=usesClock(params)?undefined:candidateCache.get<BillingCandidate[]>(key,version);
 if(cached){readModelMetrics.candidateHits++;return cached;}
 const q=selectedSql(user,params,warehouseIds,bbox);
 const result=(await db().prepare(sqlQuery('read',`SELECT m.id,COALESCE(json_extract(m.summary,'$.cui'),'') cui FROM ${q.from} WHERE ${q.where} ORDER BY m.id`,`SELECT m.id,COALESCE(application.business_json_text(m.summary,ARRAY['cui']),'') cui FROM ${q.postgresql.from} WHERE ${q.postgresql.where} ORDER BY m.id`)).bind(...q.args).all<BillingCandidate>()).results;
 if(version!==await portfolioVersion()){
  if(attempt>=2)fail(503,'Portofoliul se modifică. Reîncearcă.');
  return selectedBillingCandidates(user,params,warehouseIds,bbox,attempt+1);
 }
 if(!usesClock(params))candidateCache.put(key,version,result,30000);
 return result;
}
type Facets = Browse['facets'];
type Totals = {
 total:number; located:number; geocoded:number|null;
 west:number|null; south:number|null; east:number|null; north:number|null;
 counties?:string; cities?:string; routes?:string;
};
function sortedFacets(counties:string[],cities:string[],routes:string[]):Facets {
 const compare=(a:string,b:string)=>a.localeCompare(b,'ro');
 return {counties:counties.sort(compare),cities:cities.sort(compare),
  routes:[...new Set(routes.sort(compare).flatMap(routeTokens))].sort(compare)};
}
// The unfiltered landing page needs the same authorized rows for totals and
// dropdowns. Aggregate only distinct labels, never the full customer records.
function facetColumns(postgres:boolean) {
 const columns = [['county','counties'],['city','cities'],['route','routes']];
 return columns.map(([field,alias])=>{
  const aggregate=postgres?'json_agg':'json_group_array';
  const sql=`${aggregate}(DISTINCT m.${field}) FILTER (WHERE m.${field} IS NOT NULL AND m.${field}<>'')`;
  return `,${postgres?`COALESCE((${sql})::text,'[]')`:sql} AS ${alias}`;
 }).join('');
}
async function browseFacets(user:User,warehouseIds:string[]|undefined,county:string):Promise<Facets>{
 const scope=selectedSql(user,new URLSearchParams(),warehouseIds);
 const local=selectedSql(user,new URLSearchParams(county?{county}:{}),warehouseIds);
 const values=async(field:'county'|'city'|'route',q:typeof scope)=>(await db().prepare(sqlQuery('read',`SELECT DISTINCT m.${field} value FROM ${q.from} WHERE ${q.where} AND m.${field} IS NOT NULL AND m.${field}<>''`,`SELECT DISTINCT m.${field} value FROM ${q.postgresql.from} WHERE ${q.postgresql.where} AND m.${field} IS NOT NULL AND m.${field}<>''`)).bind(...q.args).all<{value:string}>()).results.map(r=>r.value);
 return sortedFacets(await values('county',scope),await values('city',local),await values('route',local));
}
export async function pagedBrowse(user:User,params:URLSearchParams,warehouseIds:string[]|undefined,offset:number,limit:number,selectedIds?:string[],attempt=0,sourceRevision?:string,cutoff?:number):Promise<Browse>{
 await readyReadModel();
 const version=await portfolioVersion();
 const configured=await db().prepare(sqlQuery('read',"SELECT value FROM settings WHERE key='partner-map-style-url'","SELECT value FROM application.settings WHERE key='partner-map-style-url'")).first<{value:string}>();
 const configuredRevision=JSON.stringify(configured);
 // An explicit empty billing selection differs from no selection. Digest keeps keys bounded.
 const selection=selectedIds===undefined?null:sha256(JSON.stringify([...new Set(selectedIds)].sort()));
 const clock=usesClock(params)?cutoff??paginationClock(params):0;
 const revision=paginationRevision(params,[version,scopeKey(user,warehouseIds),configuredRevision,selection,sourceRevision],clock);
 const requestedParams = params;
 // Carry the first read's cutoff through every query, including retries.
 params=new URLSearchParams(params);params.set('revision',revision);
 const key=JSON.stringify([scopeKey(user,warehouseIds),params.toString(),offset,limit,selection]);
 const cached=usesClock(params)?undefined:cache.get<Browse>(key,version+configuredRevision);
 if(cached&&version===await portfolioVersion())return cached;
 const q=selectedSql(user,params,warehouseIds);
 if(selectedIds!==undefined){q.where+=' AND m.id IN (SELECT value FROM json_each(?))';q.args.push(JSON.stringify(selectedIds));q.postgresql.where+=` AND m.id IN (SELECT value FROM json_array_elements_text($${q.args.length}::json) AS ids(value))`;}
 const county=params.get('county')||'';
 const facetKey=JSON.stringify([scopeKey(user,warehouseIds),county]);
 const cachedFacets=facetCache.get<Facets>(facetKey,version);
 if(cachedFacets)readModelMetrics.facetHits++;else readModelMetrics.facetMisses++;
 // A filtered result (including an explicitly empty billing selection) cannot
 // supply the available choices. Inspect the predicates built by selectedSql.
 const inlineFacets=!cachedFacets && q.unfiltered && selectedIds===undefined;
 const aggregate=`SELECT COUNT(*) total,COUNT(m.latitude) located,SUM(CASE WHEN m.position_source='geocoding' THEN 1 ELSE 0 END) geocoded,MIN(m.longitude) west,MIN(m.latitude) south,MAX(m.longitude) east,MAX(m.latitude) north`;
 const totals=await db().prepare(sqlQuery('read',
   `${aggregate}${inlineFacets?facetColumns(false):''} FROM ${q.from} WHERE ${q.where}`,
   `${aggregate}${inlineFacets?facetColumns(true):''} FROM ${q.postgresql.from} WHERE ${q.postgresql.where}`
 )).bind(...q.args).first<Totals>();
 if(!totals)throw new Error('Missing portfolio totals');
 totals.total=safeSqlInteger(totals.total);totals.located=safeSqlInteger(totals.located);
 totals.geocoded=totals.geocoded===null?0:safeSqlInteger(totals.geocoded);
 const page=await db().prepare(sqlQuery('read',`SELECT m.summary FROM ${q.from} WHERE ${q.where} ORDER BY m.name,m.id LIMIT ? OFFSET ?`,`SELECT m.summary FROM ${q.postgresql.from} WHERE ${q.postgresql.where} ORDER BY m.name NULLS FIRST,m.id LIMIT $${q.args.length+1} OFFSET $${q.args.length+2}`)).bind(...q.args,limit,offset).all<{summary:string}>();
 const facets=cachedFacets ?? (inlineFacets
   ? sortedFacets(JSON.parse(totals.counties!),JSON.parse(totals.cities!),JSON.parse(totals.routes!))
   : await browseFacets(user,warehouseIds,county));
 const styleUrl=configured?.value?.trim()||'https://tiles.openfreemap.org/styles/positron';
 if(!styleUrl.startsWith('https://')&&!/^\/(?!\/)/.test(styleUrl))fail(500,'Configurația hărții este invalidă.');
 const result:Browse={revision,facetVersion:2,partners:page.results.map(r=>JSON.parse(r.summary)),total:totals.total,located:totals.located,geocoded:totals.geocoded||0,nextOffset:offset+limit<totals.total?offset+limit:null,bounds:totals.west===null?null:[totals.west,totals.south!,totals.east!,totals.north!],facets,styleUrl,observedAt:new Date().toISOString()};
 if(version!==await portfolioVersion()){
  if(attempt>=2)fail(503,'Portofoliul se modifică. Reîncearcă.');
  return pagedBrowse(user,requestedParams,warehouseIds,offset,limit,selectedIds,attempt+1,sourceRevision,clock);
 }
 // Publish both caches only after checking the data and scope revision.
 if(!cachedFacets)facetCache.put(facetKey,version,facets,60000);
 if(!usesClock(params))cache.put(key,version+configuredRevision,result,30000);
 return result;
}
