import {observeVodafoneBonus,VodafoneBonusPreparing} from './vodafone-bonus-preparing';
import {readVodafoneBonusAsync} from '#mobiup-activation-store';
import {canViewActivations} from './activation-access';
import {readDistributionRules} from './distribution-config';
import {managerFilter} from './manager-scope';
import {projectIds} from './distribution-rules';
import {bonusProjectSites} from './vodafone-bonus-rules';
import {db,fail,isGlobalManager,response} from './server';
import {salesSiteKey} from './sales-location';
import {bonusMonth,parseVodafoneBonusEvidence,vodafoneBonusEvidenceSetting} from './vodafone-bonus-evidence';
import {readVodafoneTopLocations} from './vodafone-top-locations';
import {firstVodafoneBonusMonth,type VodafoneBonusReport,type VodafoneBonusScope} from './vodafone-bonus-types';
import {vodafoneBonusWorkbook} from './vodafone-bonus-export';
import type {User} from './types';
import {sqlQuery,safeSqlInteger} from './sql-database';

const calendar = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest',year:'numeric',month:'2-digit',day:'2-digit'});
export async function authorizedScope(user: User, params: URLSearchParams): Promise<VodafoneBonusScope> {
  if (user.role!=='manager' || !canViewActivations(user)) fail(403,'Registrul Vodafone este disponibil managerilor cu acces la Activări.');
  const filter = await managerFilter(user,params) ??
    (isGlobalManager(user) ? null : await managerFilter(user,new URLSearchParams({managerId:user.id})));
  let sites = filter?.siteCodes ?? null;
  if (filter && sites?.length) {
    const owners=(await db().prepare(sqlQuery('read',`
      SELECT UPPER(TRIM(site_code)) site,MIN(id) owner,COUNT(*) count
      FROM users WHERE role='agent' AND UPPER(TRIM(site_code)) IN(SELECT value FROM json_each(?))
      GROUP BY UPPER(TRIM(site_code))`,
      `SELECT translate(btrim(site_code,' '),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ') AS site,MIN(id COLLATE "C") AS owner,COUNT(*) AS count
       FROM application.users WHERE role='agent' AND translate(btrim(site_code,' '),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ')
       IN(SELECT value FROM json_array_elements_text($1::json) AS members(value))
       GROUP BY translate(btrim(site_code,' '),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ')`)).bind(JSON.stringify(sites.map(salesSiteKey)))
      .all<{site:string;owner:string;count:number}>()).results;
    const agentIds=new Set(filter.agentIds);
    sites=owners.filter(row=>safeSqlInteger(row.count)===1 && agentIds.has(row.owner)).map(row=>row.site);
  }
  const selected = params.get('siteCode');
  if (selected!==null) {
    const site = salesSiteKey(selected);
    if (!site || site.length>100) fail(400,'Gestiunea este invalidă.');
    if (sites!==null && !sites.some(value=>salesSiteKey(value)===site)) fail(404,'Gestiunea nu face parte din selecție.');
    return [site];
  }
  return sites===null ? null : [...new Set(sites.map(salesSiteKey))].sort();
}
export async function getEvidence() {
  return (await db().prepare(sqlQuery('read','SELECT value FROM settings WHERE key=?','SELECT value FROM application.settings WHERE key=$1')).bind(vodafoneBonusEvidenceSetting).first<{value:string}>())?.value;
}
export async function readVodafoneBonusForManager(
  user: User, params: URLSearchParams, revalidate?: ()=>Promise<User>, progressive=false,
): Promise<VodafoneBonusReport> {
  const permittedSites = await authorizedScope(user,params);
  const keys = new Set<string>();
  for (const key of params.keys()) {
    if (!['managerId','agentId','siteCode','projects','month','all','view','revision','q'].includes(key) || keys.has(key)) fail(400,'Filtru necunoscut sau duplicat.');
    keys.add(key);
  }
  const today=calendar.format(new Date()), chosenMonth=params.get('month') || today.slice(0,7);
  if (!bonusMonth(chosenMonth) || chosenMonth<firstVodafoneBonusMonth || chosenMonth>today.slice(0,7)) fail(400,'Alege o lună disponibilă.');
  const all=params.get('all'), view=params.get('view'), revision=params.get('revision');
  if ((all!==null && all!=='1') || (view!==null && view!=='export' && view!=='preview') || (revision!==null && !/^[0-9a-f]{64}$/.test(revision))) fail(400,'Selecția registrului este invalidă.');
  const search=params.get('q');
  if (search!==null && (view!=='export' || search.length>180)) fail(400,'Căutarea pentru export este invalidă.');
  if (view==='preview' && all!==null) fail(400,'Alege o lună pentru afișarea registrului.');
  const projects=new Set(params.get('projects')?.split(',').filter(Boolean) ?? projectIds);
  if ([...projects].some(project=>!(projectIds as readonly string[]).includes(project))) fail(400,'Proiect necunoscut.');
  const [rules,targets,raw] = await Promise.all([readDistributionRules(),readVodafoneTopLocations(),getEvidence()]).catch(()=>{
    fail(503,'Sursele de configurare ale registrului nu sunt disponibile.');
  });
  if (!rules) fail(503,'Lipsește clasificarea produselor Vodafone.');
  const scope=bonusProjectSites(permittedSites,rules,projects);
  let evidence;
  try { evidence=parseVodafoneBonusEvidence(raw); } catch { fail(503,'Dovezile fiscale ale registrului necesită verificare.'); }
  const operation=readVodafoneBonusAsync({today,rules,targets,evidence,scope,month:all==='1'?null:chosenMonth,preview:view==='preview'});
  const report=await (progressive ? observeVodafoneBonus(operation) : operation).catch(error=>{
    if(error instanceof VodafoneBonusPreparing){
      if(progressive)return null;
      fail(503,'Registrul Vodafone se pregătește. Reîncearcă după actualizarea sursei.');
    }
    fail(503,'Registrul Vodafone nu este disponibil momentan. Reîncarcă raportul.');
  });
  const current = revalidate ? await revalidate() : user;
  if (current.id!==user.id || current.profileVersion!==user.profileVersion || current.managerScope!==user.managerScope ||
      JSON.stringify(permittedSites)!==JSON.stringify(await authorizedScope(current,params))) fail(409,'Accesul la registru s-a schimbat.');
  if (!report) throw new VodafoneBonusPreparing();
  const [updatedRules,updatedTargets,updatedEvidence]=await Promise.all([readDistributionRules(),readVodafoneTopLocations(),getEvidence()]).catch(()=>{
    fail(503,'Configurarea registrului nu a putut fi reverificată.');
  });
  if (JSON.stringify(updatedRules)!==JSON.stringify(rules) || JSON.stringify(updatedTargets)!==JSON.stringify(targets) ||
      raw!==updatedEvidence || revision!==null && revision!==report.revision) fail(409,'Registrul s-a actualizat. Reîncarcă selecția.');
  return report;
}

export async function vodafoneBonusResponse(user: User, params: URLSearchParams, revalidate: ()=>Promise<User>) {
  const query=new URLSearchParams(params),progressive=query.getAll('progressive');
  if(progressive.length>1 || (progressive.length===1 && progressive[0]!=='1'))fail(400,'Opțiunea de pregătire a registrului este invalidă.');
  query.delete('progressive');
  let report:VodafoneBonusReport;
  try {report=await readVodafoneBonusForManager(user,query,revalidate,progressive.length===1);}
  catch(error){
    if(error instanceof VodafoneBonusPreparing)return Response.json({state:'preparing'},{status:202,headers:{'Retry-After':'5','Cache-Control':'no-store'}});
    throw error;
  }
  const view=params.get('view');
  if (view==='export') return response({workbook:vodafoneBonusWorkbook(report,params.get('q') || '')});
  return response(report);
}
