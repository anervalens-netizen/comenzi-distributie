import {sqlQuery} from './sql-database';
import {postgresBusinessEnabled} from './business-runtime-node';
import {businessReportSourceVersion} from './business-report-source';
import {importPostgresSales} from './business-sales';
import {historicalSalesGeneration} from './historical-sales';
import {withSalesVat} from './sales-vat';
import {readDistributionRules} from './distribution-config';
import {importAuthorization,withImportAuthorization,withCapturedImportAuthorization,type ImportAuthorization} from './import-write-authorization';
import {projectIds,productGroup} from './distribution-rules';
import {distributionSales,combineSalesViews} from './distribution-sales';
import { AppError, catalog, db, fail, isGlobalManager, readLimited, requireManager, response } from './server';
import type { User } from './types';
import { readCatalog } from './catalog';
import { salesHash, SALES_FILE_LIMIT } from './sales-file';
import { parseSalesFileRuntime } from './sales-parser-runtime';
import {importSalesRows} from './sales-store';
import {currentSalesImport,latestSalesImport,latestSalesMonth,salesCoverageChange,salesRevision} from './business-sales';
import { getSalesViewRuntime } from './sales-view-runtime';
import { managerFilter } from './manager-scope';
import type { SalesView } from './sales-types';
import type { SalesAgentMapping } from './sales-types';
import { salesLocationKey, salesSiteKey as mappingKey, salesPairKey, type SalesScope } from './sales-location';

type SalesActor = { id: string; name: string; siteCode: string; warehouseName: string };

const salesActorsQuery = "SELECT id,name,role,site_code,warehouse_name FROM users WHERE active=1 AND (role='agent' OR (role='manager' AND TRIM(site_code)<>'')) ORDER BY name,id";
const salesAliasesKey = 'sales-agent-aliases-v1';

async function mappingSnapshot() {
  const result = await db().prepare(sqlQuery('read',salesActorsQuery,"SELECT id,name,role,site_code,warehouse_name FROM application.users WHERE active=1 AND (role='agent' OR (role='manager' AND btrim(site_code,' ')<>'')) ORDER BY name COLLATE \"C\",id COLLATE \"C\"")).all<{ id: string; name: string; role: string; site_code: string | null; warehouse_name: string | null }>();
  const actors: SalesActor[] = result.results.map(row => ({ id: String(row.id), name: String(row.name), siteCode: row.site_code?.trim() || '', warehouseName: row.role === 'agent' ? row.warehouse_name?.trim() || '' : '' }));
  // Owner-maintained aliases preserve explicit historical identity across renames.
  // Raw imports remain unchanged; aliases never resurrect inactive accounts.
  const aliasRow = await db().prepare(sqlQuery('read',"SELECT value FROM settings WHERE key=?","SELECT value FROM application.settings WHERE key=$1")).bind(salesAliasesKey).first<{value:string}>();
  if (aliasRow) {
    let aliases: unknown;
    try { aliases = JSON.parse(aliasRow.value); } catch { fail(503, 'Asocierile istorice de vânzări sunt invalide.'); }
    if (!Array.isArray(aliases) || aliases.length > 1000) fail(503, 'Asocierile istorice de vânzări sunt invalide.');
    const current = new Map(actors.map(actor => [actor.id, actor]));
    const identity = (actor: SalesActor) => JSON.stringify([actor.id, mappingKey(actor.siteCode), salesLocationKey(actor.warehouseName)]);
    const seen = new Set(actors.map(identity));
    for (const alias of aliases) {
      if (!alias || typeof alias !== 'object' || typeof alias.userId !== 'string' || typeof alias.siteCode !== 'string' || typeof alias.warehouseName !== 'string' ||
          alias.userId.length > 128 || alias.siteCode.length > 80 || alias.warehouseName.length > 200 || !mappingKey(alias.siteCode) || !salesLocationKey(alias.warehouseName))
        fail(503, 'Asocierile istorice de vânzări sunt invalide.');
      const owner = current.get(alias.userId);
      if (!owner) continue;
      const actor = {...owner, siteCode: alias.siteCode.trim(), warehouseName: alias.warehouseName.trim()};
      const key = identity(actor);
      if (!seen.has(key)) { seen.add(key); actors.push(actor); }
    }
  }
  const grouped = new Map<string, SalesActor[]>(), locations = new Map<string, SalesActor[]>();
  for (const actor of actors) {
    for (const [key, index] of [[mappingKey(actor.siteCode), grouped], [salesLocationKey(actor.warehouseName), locations]] as const) {
      if (key) index.set(key, [...(index.get(key) || []), actor]);
    }
  }
  const canonical = actors.map(actor => [actor.id, actor.name, mappingKey(actor.siteCode), salesLocationKey(actor.warehouseName)]);
  return { actors, grouped, locations, hash: salesHash(JSON.stringify(canonical)), sourceStamp: JSON.stringify([result.results,aliasRow?.value??null]), actorRows: result.results, aliasRaw: aliasRow?.value??null };
}

/** Preserve exact active seller identity and owner-approved aliases for incentive calculations. */
export async function salesActorIdentities() {
  const snapshot = await mappingSnapshot();
  return {
    primary: snapshot.actorRows.filter(row => row.role === 'agent').map(row => ({
      id: row.id, name: row.name, siteCode: row.site_code?.trim() || '',
    })),
    identities: snapshot.actors.filter(actor => actor.warehouseName)
      .map(({id, siteCode, warehouseName}) => ({id, siteCode, warehouseName})),
  };
}

function validateMonth(value: string | null) {
  if (!value || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) fail(400, 'Luna trebuie să fie în formatul AAAA-LL.');
  return value;
}

function filenameFrom(req: Request) {
  let filename = '';
  try { filename = decodeURIComponent(req.headers.get('X-Sales-Filename') || ''); } catch { fail(400, 'Numele fișierului este invalid.'); }
  if (!filename || filename.length > 250 || /[\\/]/.test(filename) || filename.split('').some(c => c.charCodeAt(0) < 32)) fail(400, 'Numele fișierului este invalid.');
  return filename;
}

function mappingFor(site: { siteCode: string; location: string }, snapshot: Awaited<ReturnType<typeof mappingSnapshot>>): SalesAgentMapping {
  const locationMatches = snapshot.locations.get(salesLocationKey(site.location)) || [];
  const candidates = locationMatches.length === 1 ? locationMatches : snapshot.grouped.get(mappingKey(site.siteCode)) || [];
  // A historical location is not evidence that the current warehouse sold there.
  const owner = candidates.length === 1 ? candidates[0] : undefined;
  if (owner && (locationMatches.length === 1 || !owner.warehouseName || salesLocationKey(owner.warehouseName) === salesLocationKey(site.location))) return { ...site, userId: owner.id, name: owner.name, status: 'mapped' };
  if (candidates.length > 1) return { ...site, userId: null, name: null, status: 'duplicate', candidates: candidates.map(item => ({ id: item.id, name: item.name })) };
  return { ...site, userId: null, name: null, status: 'missing' };
}

function mappingsFor(sites: { siteCode: string; location: string }[], snapshot: Awaited<ReturnType<typeof mappingSnapshot>>) {
  const unique = new Map(sites.map(site => [salesPairKey(site), { siteCode: site.siteCode, location: site.location }]));
  return [...unique.values()].sort((a, b) => a.siteCode.localeCompare(b.siteCode, 'ro') || a.location.localeCompare(b.location, 'ro')).map(site => mappingFor(site, snapshot));
}

function decoratedView(view: SalesView, snapshot: Awaited<ReturnType<typeof mappingSnapshot>>) {
  return { ...withSalesVat(view), sites: view.sites.map(site => ({ ...site, agent: mappingFor(site, snapshot).name || '' })) };
}

async function regionManagerIds(managerId: string) {
  const rows = await db().prepare(sqlQuery('read',"SELECT m.id,a.id AS agent_id FROM users m LEFT JOIN manager_agents ma ON ma.manager_id=m.id LEFT JOIN users a ON a.id=ma.agent_id AND a.role='agent' WHERE m.role='manager' AND m.manager_scope='assigned' AND m.active=1","SELECT m.id,a.id AS agent_id FROM application.users m LEFT JOIN application.manager_agents ma ON ma.manager_id=m.id LEFT JOIN application.users a ON a.id=ma.agent_id AND a.role='agent' WHERE m.role='manager' AND m.manager_scope='assigned' AND m.active=1")).all<{ id: string; agent_id: string | null }>();
  const assignments = new Map<string, Set<string>>();
  for (const row of rows.results) {
    const ids = assignments.get(row.id) || new Set<string>();
    if (row.agent_id) ids.add(row.agent_id);
    assignments.set(row.id, ids);
  }
  const selected = assignments.get(managerId);
  return selected ? [...assignments].filter(([, ids]) => ids.size === selected.size && [...ids].every(id => selected.has(id))).map(([id]) => id) : [];
}

function actorScope(actorIds: string[], snapshot: Awaited<ReturnType<typeof mappingSnapshot>>, siteCode?: string): SalesScope {
  const actors = snapshot.actors.filter(actor => actorIds.includes(actor.id));
  const warehouseNames: string[] = [], siteCodes: string[] = [];
  const warehouseSites: { warehouseName: string; siteCode: string }[] = [];
  for (const actor of actors) {
    if (actor.warehouseName) {
      if (snapshot.locations.get(salesLocationKey(actor.warehouseName))?.length === 1) warehouseNames.push(actor.warehouseName);
      else {
        if (!actor.siteCode || snapshot.grouped.get(mappingKey(actor.siteCode))?.length !== 1) fail(409, 'Gestiunea nu este asociată unui singur agent activ.');
        warehouseSites.push({ warehouseName: actor.warehouseName, siteCode: mappingKey(actor.siteCode) });
      }
    } else if (actor.siteCode) {
      if (snapshot.grouped.get(mappingKey(actor.siteCode))?.length !== 1) fail(409, 'SiteCode-ul nu este asociat unui singur utilizator activ.');
      siteCodes.push(mappingKey(actor.siteCode));
    }
  }
  return { warehouseNames, warehouseSites, siteCodes, excludedWarehouseNames: [...snapshot.locations].filter(([, matches]) => matches.length === 1).map(([key]) => key), siteCode };
}

/** Share report attribution rules, together with a snapshot guard for order writers. */
export async function orderLimitSalesScope(agentId?: string) {
  const snapshot = await mappingSnapshot();
  let scope: SalesScope | null = null;
  if (agentId) {
    try {
      const resolved = actorScope([agentId], snapshot) as Exclude<SalesScope, string | string[]>;
      if (resolved.warehouseNames.length || resolved.warehouseSites?.length || resolved.siteCodes.length) scope = resolved;
    } catch (error) {
      // Ambiguous attribution cannot raise the order above its supported floor.
      if (!(error instanceof AppError) || error.status !== 409) throw error;
    }
  }
  return {
    scope, version: salesHash(snapshot.sourceStamp),
    guard: {
      sql: "(SELECT json_group_array(json_array(id,name,role,site_code,warehouse_name)) FROM (" + salesActorsQuery + "))=? " +
        "AND (SELECT value FROM settings WHERE key=?) IS ?",
      args: [
        JSON.stringify(snapshot.actorRows.map(row => [row.id,row.name,row.role,row.site_code,row.warehouse_name])),
        salesAliasesKey, snapshot.aliasRaw,
      ],
    },
  };
}

async function salesCatalog() {
  try { return (await readCatalog()).products; }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return catalog;
  }
}

async function duplicateImportMessage(kind:'Vânzările'|'Stocurile',userId:string) {
  const row=await db().prepare(sqlQuery('read','SELECT name FROM users WHERE id=?','SELECT name FROM application.users WHERE id=$1')).bind(userId).first<{name:string}>();
  return `${kind} din acest fișier au fost deja importate de ${row?.name||'un alt manager'}. Nu este nevoie să le imporți din nou.`;
}

async function scopedSalesSelection(query: URLSearchParams, user: User, snapshot: Awaited<ReturnType<typeof mappingSnapshot>>) {
  const requestedSite = query.get('siteCode')?.trim() || undefined;
  let siteScope: SalesScope | undefined = requestedSite;
  let actorIds: string[] | undefined;
  if (user.role === 'agent') {
    const own = snapshot.actors.find(actor => actor.id === user.id);
    if (!own || (!own.warehouseName && !own.siteCode)) fail(409, 'Contul tău nu are o gestiune sau un SiteCode configurat.');
    actorIds = [user.id];
  } else if (!isGlobalManager(user)) {
    const assigned = await db().prepare(sqlQuery('read',"SELECT a.id FROM manager_agents ma JOIN users a ON a.id=ma.agent_id WHERE ma.manager_id=? AND a.role='agent' AND a.active=1 ORDER BY a.id","SELECT a.id FROM application.manager_agents ma JOIN application.users a ON a.id=ma.agent_id WHERE ma.manager_id=$1 AND a.role='agent' AND a.active=1 ORDER BY a.id")).bind(user.id).all<{ id: string }>();
    actorIds = [...assigned.results.map(actor => actor.id), user.id];
  }
  const selected = await managerFilter(user, query);
  if (selected) {
    const selectedIds = [...selected.agentIds];
    // Manager seller identity belongs only to sales, never to operational agent/warehouse scope.
    const managerId = query.get('managerId');
    if (!query.get('agentId')) {
      if (managerId && managerId !== '__unassigned') selectedIds.push(...await regionManagerIds(managerId));
      else if (!managerId && !isGlobalManager(user)) selectedIds.push(user.id);
    }
    const allowedIds = actorIds;
    actorIds = allowedIds ? selectedIds.filter(id => allowedIds.includes(id)) : selectedIds;
  }
  if(query.has('projects')){
    const projects=[...new Set(query.getAll('projects').flatMap(v=>v.split(',')).filter(Boolean))];
    if(projects.some(p=>!(projectIds as readonly string[]).includes(p)))fail(400,'Proiect invalid.');
    const rules=await readDistributionRules();if(!rules)fail(503,'Configurația proiectelor trebuie pregătită.');
    const projectActors=rules.assignments.filter(a=>projects.includes(a.projectId)).map(a=>a.userId);
    // The union of every project preserves authorized historical sellers without a current mapping.
    if(projects.length<projectIds.length)actorIds=actorIds?actorIds.filter(id=>projectActors.includes(id)):projectActors;
  }
  if (actorIds) siteScope = actorScope(actorIds, snapshot, user.role === 'agent' ? undefined : requestedSite);
  return siteScope;
}

/** Use exactly the active reporting identities and alias rules for analytical extracts. */
export async function managerSalesAnalysisScope(user: User, params: URLSearchParams) {
  requireManager(user);
  const snapshot = await mappingSnapshot();
  return {
    scope: await scopedSalesSelection(params, user, snapshot), revision: snapshot.hash,
    resolveSeller:(siteCode:string,location:string)=>mappingFor({siteCode,location},snapshot).userId,
  };
}

export async function salesView(req: Request, user: User, check?:()=>Promise<void>) {
  const query = new URL(req.url).searchParams;
  const month = validateMonth(query.get('month'));
  if(query.has('months')){
    const months=[...new Set(query.getAll('months').flatMap(value=>value.split(',')).filter(Boolean))].sort();
    if(months.length>36)fail(400,'Selectează maximum 36 de luni.');
    months.forEach(validateMonth);
    const rules=await readDistributionRules();
    if(!rules)fail(503,'Configurația proiectelor trebuie pregătită.');
    const historyGeneration=postgresBusinessEnabled()?await businessReportSourceVersion():historicalSalesGeneration(), generation=await salesRevision();
    const snapshot=await mappingSnapshot();
    const selection=new URLSearchParams(query);
    if(!months.length)selection.set('projects','');
    const scope=await scopedSalesSelection(selection,user,snapshot);
    const products=await salesCatalog();
    const views:SalesView[]=[];
    const checkActive=()=>{if(req.signal.aborted)fail(499,'Cererea de vânzări a fost anulată.');};
    const readMonth=async (selected:string,from:string,to:string)=>{
      checkActive();
      await check?.();
      const view=await getSalesViewRuntime(selected,scope,from,to,products);
      checkActive();
      return decoratedView(view,snapshot);
    };
    for(const selected of months){
      // Cached monthly reads can all resolve as microtasks. Let other HTTP requests
      // and a disconnected reader's abort event run between months.
      await new Promise<void>(resolve=>setTimeout(resolve,0));
      const view=await readMonth(selected,selected,selected);
      views.push(withSalesVat({...view,products:view.products.map(product=>({
        ...product,distributionGroup:productGroup(rules,product.itemCode),
      }))}));
    }
    let fallback=views[0];
    if(!fallback){
      const from=validateMonth(query.get('fromMonth')||query.get('from')||month);
      const to=validateMonth(query.get('toMonth')||query.get('to')||month);
      if(from>to)fail(400,'Intervalul lunar este invalid.');
      fallback=await readMonth(month,from,to);
    }
    checkActive();
    const current=await mappingSnapshot();
    if(historyGeneration!==(postgresBusinessEnabled()?await businessReportSourceVersion():historicalSalesGeneration())||generation!==await salesRevision()||snapshot.hash!==current.hash||
        JSON.stringify(scope)!==JSON.stringify(await scopedSalesSelection(selection,user,current))||
        JSON.stringify(rules)!==JSON.stringify(await readDistributionRules()))fail(409,'Datele s-au modificat. Reîncarcă selecția.');
    const combined=combineSalesViews(views,fallback);
    combined.products=combined.products.map(product=>({...product,distributionGroup:productGroup(rules,product.itemCode)}));
    return response({...combined,distribution:distributionSales(views,rules,months)});
  }
  // The current-month view must not aggregate the complete imported history.
  // History callers opt into a range explicitly.
  const fromMonth = validateMonth(query.get('fromMonth') || query.get('from') || month);
  const toMonth = validateMonth(query.get('toMonth') || query.get('to') || month);
  if (fromMonth > toMonth) fail(400, 'Intervalul lunar este invalid.');
  const snapshot = await mappingSnapshot();
  return response(decoratedView(await getSalesViewRuntime(month, await scopedSalesSelection(query, user, snapshot), fromMonth, toMonth, await salesCatalog()), snapshot));
}

export async function salesImportStatus() {
  const latest=await latestSalesImport();
  return latest?{month:String(latest.month),filename:String(latest.filename),importedAt:String(latest.importedAt),rows:Number(latest.rows||0)}:null;
}

export async function salesUpload(req: Request, user: User, apply: boolean, internal?:{authorization:ImportAuthorization;action:{id:string;actor:unknown;period:{start:string;end:string}};onMutationStart?:()=>void}) {
  requireManager(user);
  if (Number(req.headers.get('content-length') || 0) > SALES_FILE_LIMIT) fail(413, 'Fișierul depășește limita de 8 MB.');
  const filename = filenameFrom(req);
  const bytes = await readLimited(req, SALES_FILE_LIMIT);
  let rows;
  try { rows = await parseSalesFileRuntime(bytes, filename); } catch (error) { fail(400, error instanceof Error ? error.message : 'Fișier Excel invalid.'); }
  const month = rows[0].month;
  const requestedMonth = req.headers.get('X-Sales-Month');
  if (requestedMonth && requestedMonth !== month) fail(400, 'Luna selectată nu corespunde datelor din fișier.');
  const fileHash = salesHash(bytes);
  const existing=await currentSalesImport(month);
  if(existing?.file_hash===fileHash&&existing.imported_by!==user.id)fail(409,await duplicateImportMessage('Vânzările',String(existing.imported_by)));
  let snapshot = await mappingSnapshot();
  const mappings = mappingsFor(rows, snapshot);
  const latestMonth=await latestSalesMonth();
  const historical = !!latestMonth && month < latestMonth;
  const firstDate = rows.reduce((earliest, row) => row.date < earliest ? row.date : earliest, rows[0].date);
  const lastDate = rows.reduce((latest, row) => row.date > latest ? row.date : latest, rows[0].date);
  if(internal&&(firstDate<internal.action.period.start||lastDate>internal.action.period.end))fail(400,'Perioada declarată nu cuprinde datele din fișier.');
  const coverageChange = await salesCoverageChange(month, rows);
  const { requiresRegressionAcknowledgement } = coverageChange;
  const currentRevision = await salesRevision();
  if (!apply) {
    const agents = new Map(mappings.map(mapping => [salesPairKey({ siteCode: mapping.siteCode, location: mapping.location || '' }), mapping.name || '']));
    const totals = new Map<string, {siteCode: string; location: string; agent: string; rows: number; quantity: number; valueCents: number}>();
    for (const row of rows) {
      const key = salesPairKey(row);
      let site = totals.get(key);
      if (!site) {
        site = { siteCode: row.siteCode, location: row.location, agent: agents.get(key) || '', rows: 0, quantity: 0, valueCents: 0 };
        totals.set(key, site);
      }
      site.rows++;
      site.quantity += row.quantity;
      site.valueCents += row.valueCents;
    }
    const sites = [...totals.values()].sort((a, b) => b.valueCents - a.valueCents || a.siteCode.localeCompare(b.siteCode)).map(({ valueCents, ...site }) => ({ ...site, value: valueCents / 100 }));
    return response({ month, firstDate, lastDate, fileHash, filename, revision: currentRevision, mappingHash: snapshot.hash, rowCount: rows.length, summary: { rows: rows.length, quantity: rows.reduce((sum, row) => sum + row.quantity, 0), value: rows.reduce((sum, row) => sum + row.valueCents, 0) / 100 }, sites, mappings, historical, requiresHistoricalAcknowledgement: historical, requiresRegressionAcknowledgement, coverageChange });
  }
  const expectedRevision = Number(req.headers.get('X-Sales-Revision') || req.headers.get('X-Sales-Version') || NaN);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail(409, 'Previzualizarea importului lipsește sau este expirată.');
  if (req.headers.get('X-Sales-Hash') !== fileHash) fail(409, 'Fișierul diferă de previzualizare. Reîncarcă previzualizarea.');
  const latestSnapshot = await mappingSnapshot();
  if (req.headers.get('X-Sales-Mapping-Hash') !== snapshot.hash || latestSnapshot.hash !== snapshot.hash) fail(409, 'Maparea agenților s-a modificat. Reîncarcă previzualizarea.');
  snapshot = latestSnapshot;
  if (historical && req.headers.get('X-Sales-Allow-Historical') !== '1') fail(409, 'Fișierul este pentru o lună mai veche. Confirmă explicit importul istoric.');
  if (requiresRegressionAcknowledgement && req.headers.get('X-Sales-Allow-Regression') !== '1') fail(409, 'Fișierul reduce acoperirea lunii existente. Confirmă explicit înlocuirea.');
  const finalSnapshot = await mappingSnapshot();
  if (finalSnapshot.hash !== snapshot.hash) fail(409, 'Maparea agenților s-a modificat. Reîncarcă previzualizarea.');
  try {
    const write=(check:()=>void,connection:import('node:sqlite').DatabaseSync)=>{
      // Mapping inputs and authorization share the same writer lock until commit.
      const actors=connection.prepare("SELECT id,name,role,site_code,warehouse_name FROM users WHERE active=1 AND (role='agent' OR (role='manager' AND TRIM(site_code)<>'')) ORDER BY name,id").all();
      const aliases=connection.prepare("SELECT value FROM settings WHERE key='sales-agent-aliases-v1'").get();
      if(JSON.stringify([actors,aliases?.value??null])!==finalSnapshot.sourceStamp)fail(409,'Maparea agenților s-a modificat. Reîncarcă previzualizarea.');
      internal?.onMutationStart?.();
      return importSalesRows({ rows, month, fileHash, filename, importedBy: user.id, sourceBytes: bytes, expectedRevision, expectedMappingHash: snapshot.hash, currentMappingHash: finalSnapshot.hash, historicalAcknowledged: req.headers.get('X-Sales-Allow-Historical') === '1', regressionAcknowledged: req.headers.get('X-Sales-Allow-Regression') === '1', authorizeCommit:check,action:internal?.action });
    };
    const result=postgresBusinessEnabled()?await importPostgresSales({rows,month,fileHash,filename,importedBy:user.id,sourceBytes:bytes,expectedRevision,expectedMappingHash:snapshot.hash,currentMappingHash:finalSnapshot.hash,historicalAcknowledged:req.headers.get('X-Sales-Allow-Historical')==='1',regressionAcknowledged:req.headers.get('X-Sales-Allow-Regression')==='1',action:internal?.action,authorization:internal?.authorization??importAuthorization(req,user),expectedMappingSource:finalSnapshot.sourceStamp,onMutationStart:internal?.onMutationStart})
      :internal?withCapturedImportAuthorization(internal.authorization,write):withImportAuthorization(req,user,write);
    if('idempotent' in result&&result.idempotent&&'importedBy' in result&&typeof result.importedBy==='string'&&result.importedBy!==user.id)fail(409,await duplicateImportMessage('Vânzările',result.importedBy));
    return response(result);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'STALE_REVISION') fail(409, 'Un alt import a fost salvat între timp. Reîncarcă previzualizarea.');
    if (code === 'STALE_MAPPING') fail(409, 'Maparea agenților s-a modificat. Reîncarcă previzualizarea.');
    if (code === 'HISTORICAL_ACK') fail(409, 'Confirmă explicit importul istoric.');
    if (code === 'REGRESSION_ACK') fail(409, 'Confirmă explicit regresul de acoperire.');
    throw error;
  }
}
