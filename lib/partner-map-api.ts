import {customerFieldSql} from './customer-read-sql';
import {sqlQuery} from './sql-database';
import {businessReportSourceVersion} from './business-report-source';
import {paginationRevision,paginationClock} from './pagination-revision';
import {countyLabel, countyMatches, countySearch, routeMatches, routeTokens} from './portfolio-facets';
import {portfolioSummary} from './partner-portfolio';
import {pagedBrowse,portfolioVersion,readyReadModel,selectedSql} from './portfolio-read-model';
import {aggregateMapPoints} from './partner-map-aggregation';
import {activityReadFence} from './partner-activity-api';
import {salesYield} from './client-sales-cooperative';
import {readActivitySnapshotAsync} from './partner-activity-snapshot';
import {validBillingPeriod,billingPeriodMatches} from './partner-billing-period';
import { db, fail } from './server';
import { managerFilter } from './manager-scope';
import type { User } from './types';
import type {
  MapBounds,
  PartnerBrowse,
  PartnerMapData,
  PartnerSummary,
} from './partner-map-types';

export const DEFAULT_MAP_STYLE =
  'https://tiles.openfreemap.org/styles/positron';
function integer(
  params: URLSearchParams,
  key: string,
  fallback: number,
  min: number,
  max: number,
) {
  const raw = params.get(key);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'Pagina este invalidă.');
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    fail(400, 'Pagina este invalidă.');
  return n;
}
export function parseBounds(raw: string | null): MapBounds | undefined {
  if (raw === null) return undefined;
  const parts = raw.split(',');
  const b = parts.map(Number);
  if (
    parts.length !== 4 ||
    parts.some((p) => !p.trim()) ||
    b.some((n) => !Number.isFinite(n)) ||
    Math.abs(b[0]) > 180 ||
    Math.abs(b[2]) > 180 ||
    Math.abs(b[1]) > 90 ||
    Math.abs(b[3]) > 90 ||
    b[1] > b[3]
  )
    fail(400, 'Zona hărții este invalidă.');
  return b as MapBounds;
}
export function partnerBounds(partners: PartnerSummary[]): MapBounds | null {
  let west = Infinity,
    south = Infinity,
    east = -Infinity,
    north = -Infinity;
  for (const p of partners)
    if (p.latitude !== null && p.longitude !== null) {
      west = Math.min(west, p.longitude);
      east = Math.max(east, p.longitude);
      south = Math.min(south, p.latitude);
      north = Math.max(north, p.latitude);
    }
  return Number.isFinite(west) ? [west, south, east, north] : null;
}
async function billingSelection<T extends {id:string;cui:string}>(partners:T[],params:URLSearchParams) {
  const period=params.get('salesPeriod')||'';
  if(!validBillingPeriod(period))fail(400,'Perioada de facturare este invalidă.');
  if(!period)return partners;
  const snapshot=await readActivitySnapshotAsync(partners,undefined,undefined,{period,scope:'company'});
  if(snapshot.state!=='ready')fail(409,snapshot.message);
  const selected:T[]=[];
  for(let i=0;i<partners.length;i++){const p=partners[i];if(billingPeriodMatches(snapshot.rows.get(p.id),period,snapshot.asOf))selected.push(p);if(i%128===0)await salesYield();}
  return selected;
}
export async function browsePartners(user:User,params:URLSearchParams,authenticatedUser:User=user):Promise<PartnerBrowse>{
  const verify=params.get('salesPeriod')?await activityReadFence(user,params,authenticatedUser):undefined;
  const result=await browsePartnersRead(user,params);await verify?.();return result;
}
export async function mapPartners(user:User,params:URLSearchParams,authenticatedUser:User=user):Promise<PartnerMapData>{
  const verify=params.get('salesPeriod')?await activityReadFence(user,params,authenticatedUser):undefined;
  const result=await mapPartnersRead(user,params);await verify?.();return result;
}
/** Live scoped IDs on every request, in bounded batches; never cache membership. */
async function selectedBillingCandidates(user:User,params:URLSearchParams,warehouseIds?:string[],bbox?:MapBounds,cutoff?:number){
  const q=selectedSql(user,params,warehouseIds,bbox,cutoff),result:{id:string;cui:string}[]=[];
  let cursor='';
  for(;;){
    const rows=(await db().prepare(sqlQuery('read',`SELECT m.id,COALESCE(json_extract(m.summary,'$.cui'),'') cui FROM ${q.from} WHERE ${q.where} AND m.id>? ORDER BY m.id LIMIT 256`,`SELECT m.id,COALESCE(application.business_json_text(m.summary,ARRAY['cui']),'') cui FROM ${q.postgresql.from} WHERE ${q.postgresql.where} AND m.id>$${q.args.length+1} ORDER BY m.id LIMIT 256`)).bind(...q.args,cursor).all<{id:string;cui:string}>()).results;
    for(const row of rows)result.push(row);
    if(rows.length<256)return result;
    cursor=rows.at(-1)!.id;await salesYield();
  }
}
async function browsePartnersRead(
  user: User,
  params: URLSearchParams,
): Promise<PartnerBrowse> {
  if(!db().portfolioReadVersion)return legacyBrowse(user,params);
  const limit = integer(params, 'limit', 100, 1, 200),
    offset = integer(params, 'offset', 0, 0, 10000000);
  const period=params.get('salesPeriod')||'';if(!validBillingPeriod(period))fail(400,'Perioada de facturare este invalidă.');
  for(let attempt=0;attempt<3;attempt++){
    const clock=params.get('days')&&params.get('days')!=='never'?paginationClock(params):undefined;
    const scope=await managerFilter(user,params);
    if(!period)return pagedBrowse(user,params,scope?.warehouseIds,offset,limit);
    await readyReadModel();const version=await portfolioVersion();
    // Share only the verified source fingerprint, then select current scoped IDs.
    const ids=(await billingSelection(await selectedBillingCandidates(user,params,scope?.warehouseIds,undefined,clock),params)).map(p=>p.id);
    const result=await pagedBrowse(user,params,scope?.warehouseIds,offset,limit,ids,0,await businessReportSourceVersion(process.env.MOBIUP_DATA_DIR||'./work/server-data')+'|'+new Date().toISOString().slice(0,10),clock);
    if(version===await portfolioVersion())return result;
  }
  return fail(503,'Portofoliul se modifică. Reîncearcă.');
}

async function mapPartnersRead(
  user: User,
  params: URLSearchParams,
  attempt=0,
): Promise<PartnerMapData> {
  if(!db().portfolioReadVersion)return legacyMap(user,params);
  const bbox = parseBounds(params.get('bbox'));
  const scope = await managerFilter(user, params);
  const rawZoom=params.get('zoom');const zoom=rawZoom===null?undefined:integer(params,'zoom',0,0,22);
  const period=params.get('salesPeriod')||'';if(!validBillingPeriod(period))fail(400,'Perioada de facturare este invalidă.');
  await readyReadModel();const version=await portfolioVersion();const query=selectedSql(user,params,scope?.warehouseIds,bbox);query.where+=' AND m.latitude IS NOT NULL AND m.longitude IS NOT NULL';query.postgresql.where+=' AND m.latitude IS NOT NULL AND m.longitude IS NOT NULL';
  if(period){const ids=(await billingSelection(await selectedBillingCandidates(user,params,scope?.warehouseIds,bbox),params)).map(p=>p.id);query.where+=' AND m.id IN (SELECT value FROM json_each(?))';query.args.push(JSON.stringify(ids));query.postgresql.where+=` AND m.id IN (SELECT value FROM json_array_elements_text($${query.args.length}::json) AS ids(value))`;}
  const points=(await db().prepare(sqlQuery('read',`SELECT m.id,m.name,m.latitude,m.longitude,json_extract(m.summary,'$.positionQuality') quality FROM ${query.from} WHERE ${query.where} ORDER BY m.id`,`SELECT m.id,m.name,m.latitude,m.longitude,${customerFieldSql('positionQuality','value')} quality FROM ${query.postgresql.from} WHERE ${query.postgresql.where} ORDER BY m.id`)).bind(...query.args).all<{id:string;name:string;latitude:number;longitude:number;quality:string|null}>()).results;
  if(zoom===undefined&&points.length>50000)fail(413,'Prea multe puncte în această zonă. Mărește harta sau restrânge filtrele.');
  const data:PartnerMapData={type:'FeatureCollection',features:points.map(p=>({type:'Feature',id:p.id,geometry:{type:'Point',coordinates:[p.longitude,p.latitude]},properties:{id:p.id,name:p.name,approximate:!!p.quality?.endsWith('_approximate')}}))};
  if(version!==await portfolioVersion()){if(attempt>=2)fail(503,'Portofoliul se modifică. Reîncearcă.');return mapPartnersRead(user,params,attempt+1);}
  return zoom===undefined?data:aggregateMapPoints(data,zoom);
}

const normalize=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
function legacyFilters(params: URLSearchParams,cutoff?:number) {
  for (const key of ['q', 'county', 'city', 'route'])
    if ((params.get(key)?.length || 0) > 300)
      fail(400, 'Filtrul este prea lung.');
  const position = params.get('position') || '',
    days = params.get('days') || '';
  if (
    !['', 'yes', 'no'].includes(position) ||
    !['', 'never', '7', '14', '30', '60', '90'].includes(days)
  )
    fail(400, 'Filtrul este invalid.');
  const q = normalize(params.get('q') || ''),
    city = normalize((params.get('city') || '').trim());
  const county = params.get('county') || '',
    route = params.get('route') || '',
    now = cutoff??(days&&days!=='never'?paginationClock(params):Date.now());
  return (p: PartnerSummary) =>
    (!q ||
      normalize(
        [p.id, p.name, p.cui, p.city, countySearch(p.county), p.address].join(' '),
      ).includes(q)) &&
    (!county || countyMatches(p.county, county)) &&
    (!city || normalize(p.city).includes(city)) &&
    (!route || routeMatches(p.route, route)) &&
    (!position ||
      (position === 'yes' ? p.latitude !== null : p.latitude === null)) &&
    (!days ||
      (days === 'never'
        ? !p.lastVisitedAt
        : !!p.lastVisitedAt &&
          now - Date.parse(p.lastVisitedAt) >= Number(days) * 86400000));
}
const legacyUnique = (values: string[]) =>
  [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ro'));

async function legacyBrowse(
  user: User,
  params: URLSearchParams,
): Promise<PartnerBrowse> {
  const clock=params.get('days')&&params.get('days')!=='never'?paginationClock(params):0;
  const match = legacyFilters(params,clock||undefined),
    limit = integer(params, 'limit', 100, 1, 200),
    offset = integer(params, 'offset', 0, 0, 10000000);
  const scope = await managerFilter(user, params);
  const all = await portfolioSummary(user, undefined, scope?.warehouseIds),
    selected = await billingSelection(all.filter(match),params);
  const inCounty = all.filter(
    (p) => !params.get('county') || countyMatches(p.county, params.get('county')!),
  );
  const configured = await db()
    .prepare(sqlQuery('read',"SELECT value FROM settings WHERE key='partner-map-style-url'","SELECT value FROM application.settings WHERE key='partner-map-style-url'"))
    .first<{ value: string }>();
  const styleUrl = configured?.value?.trim() || DEFAULT_MAP_STYLE;
  // Provider changes require only this server setting, never a browser rebuild/API key.
  if (!styleUrl.startsWith('https://') && !/^\/(?!\/)/.test(styleUrl))
    fail(500, 'Configurația hărții este invalidă.');
  return {
    revision:paginationRevision(params,[user.id,user.role,user.managerScope,user.warehouseId,scope,all,selected.map(p=>p.id),styleUrl,params.get('salesPeriod')?await businessReportSourceVersion(process.env.MOBIUP_DATA_DIR||'./work/server-data'):null],clock),
    partners: selected.slice(offset, offset + limit),
    total: selected.length,
    located: selected.filter((p) => p.latitude !== null).length,
    geocoded: selected.filter((p) => p.positionSource === 'geocoding').length,
    nextOffset: offset + limit < selected.length ? offset + limit : null,
    bounds: partnerBounds(selected),
    facetVersion:2,
    facets: {
      counties: legacyUnique(all.map((p) => countyLabel(p.county))),
      cities: legacyUnique(inCounty.map((p) => p.city)),
      routes: legacyUnique(inCounty.flatMap((p) => routeTokens(p.route))),
    },
    styleUrl,
    observedAt: new Date().toISOString(),
  };
}
async function legacyMap(
  user: User,
  params: URLSearchParams,
): Promise<PartnerMapData> {
  const match = legacyFilters(params),
    bbox = parseBounds(params.get('bbox'));
  const scope = await managerFilter(user, params);
  const partners = await billingSelection((await portfolioSummary(user, bbox, scope?.warehouseIds)).filter(
    (p) => p.latitude !== null && p.longitude !== null && match(p),
  ),params);
  // Do not silently truncate or mislabel cluster totals. Above this measured tier,
  // narrow the viewport/filters; a future MVT implementation can replace this API.
  if (partners.length > 50000)
    fail(
      413,
      'Prea multe puncte în această zonă. Mărește harta sau restrânge filtrele.',
    );
  return {
    type: 'FeatureCollection',
    features: partners.map((p) => ({
      type: 'Feature',
      id: p.id,
      geometry: { type: 'Point', coordinates: [p.longitude!, p.latitude!] },
      properties: {
        id: p.id,
        name: p.name,
        approximate:
          !!p.positionQuality?.endsWith('_approximate'),
      },
    })),
  };
}
