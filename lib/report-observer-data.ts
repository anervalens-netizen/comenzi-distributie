import {activationFactsVersion} from './activation-semantics';
import {emptyActivationCounts,type ActivationProvider,type ActivationReport,type ActivationProductBreakdown} from './activation-types';
import {getBusinessRuntime} from './business-runtime-node';
import {businessReportingVersion} from './business-projection-node';
import {readDistributionRules} from './distribution-config';
import {rulesSetting,type DistributionRules} from './distribution-rules';
import {salesSiteKey} from './sales-location';
import {sqlQuery,safeSqlInteger,type SqlReader} from './sql-database';
import {getEvidence} from './vodafone-bonus-api';
import {bonusDate,bonusMonth,parseVodafoneBonusEvidence} from './vodafone-bonus-evidence';
import {firstVodafoneBonusMonth} from './vodafone-bonus-types';
import {readVodafoneBonusAsync} from './vodafone-bonus-runtime-node';
import {vodafoneSim0Bonus} from './vodafone-bonus-rules';
import {readVodafoneTopLocations} from './vodafone-top-locations';
import {createReadProjectionCache} from './read-projection-cache';

type Scope = {role:'manager'|'agent';siteCode:string;pointCode:string;months:string[];bonusMonth:string};
type Annual = Record<ActivationProvider,ActivationReport>;
const calendar=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest',year:'numeric',month:'2-digit',day:'2-digit'});
const providers=['vodafone','digi'] as const;
const cache=createReadProjectionCache(256*1024,4);
const pending=new Map<string,Promise<Annual>>();
function requireValid(value:unknown):asserts value {
  if(!value)throw new Error('Observer report unavailable');
}
function validate(scope:Scope) {
  requireValid(scope.role==='agent'||scope.role==='manager');
  for(const code of [scope.siteCode,scope.pointCode]){
    requireValid(typeof code==='string'&&code.trim()===code&&/^[\p{L}\p{N}_. -]{1,80}$/u.test(code));
  }
  requireValid(Array.isArray(scope.months)&&scope.months.length===12&&scope.months.includes(scope.bonusMonth));
  const cursor=new Date(scope.months[0]+'-01T00:00:00Z');
  for(const month of scope.months){
    requireValid(typeof month==='string'&&bonusMonth(month)&&month===cursor.toISOString().slice(0,7));
    cursor.setUTCMonth(cursor.getUTCMonth()+1);
  }
  requireValid(getBusinessRuntime().engine==='postgresql');
  return {...scope,months:scope.months.slice(),siteCode:salesSiteKey(scope.siteCode)};
}
const read=(text:string)=>sqlQuery('read','SELECT 0 WHERE 0',text);
function products():ActivationProductBreakdown{return {zero:0,credit:0,packages:0,other:0,unknown:0};}

// The published dimension_monthly table has already lost the commercial
// point. Aggregate the same TR facts one level earlier, before any site rollup.
// Neither observer inherits a seller profile or any national read capability.
async function annual(tx:SqlReader,s:Scope,rules:DistributionRules):Promise<Annual>{
  requireValid(tx.dialect==='postgresql');
  for(const provider of providers){
    const meta=provider+'_report.report_meta', ledger=provider+'_ledger';
    const result=await tx.query(read(`SELECT
      (SELECT value FROM ${meta} WHERE key='version')='4'
      AND (SELECT value FROM ${ledger}.activation_meta WHERE key='schema_version')='3'
      AND (SELECT value FROM ${meta} WHERE key='factsVersion') IN ('2',$1)
      AND (SELECT value FROM ${meta} WHERE key='factsVersion')=(SELECT value FROM ${ledger}.activation_meta WHERE key='facts_version')
      AND (SELECT value FROM ${meta} WHERE key='sourceGeneration')=(SELECT value FROM ${ledger}.activation_meta WHERE key='generation')
      AND (SELECT value::jsonb FROM ${meta} WHERE key='sourceImports')=
        (SELECT jsonb_agg(jsonb_build_array(sha256,operator,row_count,parser_version) ORDER BY sha256 COLLATE "C")
         FROM ${ledger}.activation_imports WHERE status='complete')
      AND EXISTS(SELECT 1 FROM ${ledger}.activation_imports WHERE status='complete' AND operator=$2)
      AND EXISTS(SELECT 1 FROM ${provider}_report.details WHERE provider=$2 AND is_tr=1
                 AND month IN (SELECT jsonb_array_elements_text($4::jsonb)))
      AND (SELECT value::jsonb - 'products'::text - 'revision'::text FROM ${meta} WHERE key='rules')=
          (SELECT value::jsonb - 'products'::text - 'revision'::text FROM application.settings WHERE key=$3) AS ready`),
      [activationFactsVersion,provider,rulesSetting,JSON.stringify(s.months)]);
    requireValid(result.rows[0]?.ready===true);
  }
  const selects=providers.map(provider=>`SELECT provider,month,item_code,item_type,point_key,
       count(*) FILTER(WHERE upper(site)=$1) AS quantity,
       min(CASE WHEN upper(site)=$1 THEN 1 ELSE 0 END) AS owned
    FROM ${provider}_report.details
    WHERE provider='${provider}' AND is_tr=1 AND point_code=$2
      AND month IN (SELECT jsonb_array_elements_text($3::jsonb))
    GROUP BY provider,month,item_code,item_type,point_key`);
  // Check uniqueness across the whole period and both providers without
  // disclosing the key, client, company, seller, serial or address.
  const {rows}=await tx.query(read(`SELECT provider,month,item_code,item_type,quantity,
      owned=1 AND point_key<>'' AND min(point_key COLLATE "C") OVER ()=max(point_key COLLATE "C") OVER () AS identified
    FROM (${selects.join(' UNION ALL ')}) facts`),[s.siteCode,s.pointCode,JSON.stringify(s.months)]);
  requireValid(rows.length&&rows.every(row=>row.identified===true&&providers.some(p=>row.provider===p)));
  const make=(provider:ActivationProvider):ActivationReport=>{
    const totals=emptyActivationCounts(),breakdown=products();
    const monthly=s.months.map(month=>({month,reported:false,counts:emptyActivationCounts(),productBreakdown:products()}));
    for(const row of rows){
      if(row.provider!==provider)continue;
      const detail=monthly.find(item=>item.month===row.month),n=safeSqlInteger(row.quantity);
      requireValid(detail&&n>0&&typeof row.item_code==='string'&&typeof row.item_type==='string');
      detail.reported=true;
      for(const count of [detail.counts,totals]){
        count.total+=n;
        count[row.item_type==='SIM'?'sim':row.item_type==='TELSIM'?'telsim':'other']+=n;
        requireValid(Number.isSafeInteger(count.total));
      }
      // Match the product classification in distributionReport exactly.
      const group=rules.products[row.item_code];
      const key=row.item_type==='TELSIM'?'packages':group==='vodafone_0'?'zero':
        ['vodafone_3','vodafone_5','vodafone_credit'].includes(group)?'credit':!row.item_code?'unknown':'other';
      breakdown[key]+=n;
      detail.productBreakdown[key]+=n;
    }
    const coveredMonths=monthly.filter(r=>r.reported).map(r=>r.month);
    // Focus attribution is certified for sites/territories, never a point.
    // In particular, do not substitute site commissions or a numeric zero.
    requireValid(provider==='digi'||coveredMonths.length);
    return {provider,month:s.months[0],available:coveredMonths.length>0,scoped:true,selectedMonths:s.months,coveredMonths,
      importedAt:'',latestDate:null,months:[],history:[],sites:[],totals,
      monthly:provider==='digi'?monthly.map(({month,reported,counts})=>({month,reported,counts})):monthly,
      ...(provider==='vodafone'?{productBreakdown:breakdown,commissionCoverage:'outside_scope' as const}:{})};
  };
  return {vodafone:make('vodafone'),digi:make('digi')};
}

async function currentRules(s:Scope){
  const rules=await readDistributionRules();
  requireValid(rules&&rules.assignments.filter(a=>salesSiteKey(a.siteCode)===s.siteCode).length===1);
  return rules;
}
async function projection(s:Scope,version:string):Promise<Annual>{
  requireValid(/^[0-9a-f]{64}$/.test(version));
  const key=JSON.stringify([s.role,s.siteCode,s.pointCode,s.months]);
  const hit=cache.get<Annual>(key,version);
  if(hit)return hit;
  const operation=JSON.stringify([key,version]);
  let result=pending.get(operation);
  if(!result){
    result=(async()=>{
      const rules=await currentRules(s);
      const data=await getBusinessRuntime().database.read(tx=>annual(tx,s,rules));
      requireValid(await businessReportingVersion()===version);
      cache.put(key,version,data,30_000);
      return data;
    })().finally(()=>pending.delete(operation));
    pending.set(operation,result);
  }
  return structuredClone(await result);
}

export async function readObserverActivations(scope:Scope,provider:ActivationProvider):Promise<ActivationReport>{
  requireValid(providers.includes(provider));
  const s=validate(scope);
  return (await projection(s,await businessReportingVersion()))[provider];
}

export async function readObserverBonus(scope:Scope){
  requireValid(scope.role==='manager');
  const s=validate(scope),month=s.bonusMonth,today=calendar.format(new Date());
  requireValid(month>=firstVodafoneBonusMonth&&month<today.slice(0,7));
  const version=await businessReportingVersion();
  const {vodafone}=await projection(s,version);
  requireValid(vodafone.coveredMonths?.includes(month));
  const config=()=>Promise.all([currentRules(s),readVodafoneTopLocations(),getEvidence()]);
  const before=await config(),[rules,targets,raw]=before;
  // Only the official ledger can establish full visibility, closed publication
  // and a payable calculation. Never infer bonus from raw activation counts.
  const report=await readVodafoneBonusAsync({today,rules,targets,evidence:parseVodafoneBonusEvidence(raw),
    scope:[s.siteCode],month,preview:false});
  requireValid(report.selectedMonth===month&&JSON.stringify(await config())===JSON.stringify(before)
    && await businessReportingVersion()===version);
  const months=report.months.filter(m=>m.month===month);
  const points=report.points.filter(p=>p.pointCode===s.pointCode&&p.month===month);
  requireValid(months.length===1&&points.length===1);
  const sourceDate=months[0].publishedOn,row=points[0];
  requireValid(sourceDate&&bonusDate(sourceDate)&&sourceDate.slice(0,7)>month&&sourceDate<=today);
  const end=new Date(month+'-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth()+1,0);
  requireValid(months[0].sourceThrough===end.toISOString().slice(0,10));
  requireValid(row.partial===false&&row.sites.length===1&&row.sites[0].site===s.siteCode);
  const {sim0Bonus,totalBonus,topBonus,activations}=row;
  requireValid(Number.isSafeInteger(activations)&&activations>0&&row.sites[0].activations===activations);
  requireValid(sim0Bonus===vodafoneSim0Bonus(activations));
  requireValid(topBonus===null?totalBonus===null:Number.isSafeInteger(topBonus)&&topBonus>=0
    &&Number.isSafeInteger(totalBonus)&&totalBonus===sim0Bonus+topBonus);
  return {month,sourceDate,rows:[{pointCode:'P1',sim0Bonus,totalBonus}]};
}
