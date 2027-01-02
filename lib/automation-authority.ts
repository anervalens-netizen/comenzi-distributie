import {zeroActivityPeriod} from './arsis-zero-activity';
import type {User} from './types';
import type {ActivationReport} from './activation-types';
import {isActivationMailIdentity} from './activation-mail-authority';

export const automationName='MobiPro Automatizări';
const automationKinds:ReadonlySet<string>=new Set([
  'sales_agent','sales_location','stock_tr','sim_sales_digi','sim_sales_vodafone',
  'sim_activations_digi','sim_activations_vodafone',
]);
export function automationKind(kind:unknown) {
  return typeof kind==='string'&&automationKinds.has(kind);
}

// Keep the existing binding, username and signed actor untouched. A display label is not an identity.
export function isAutomationId(id:unknown){
  const pinned=process.env.MOBIUP_EVA_USER_ID;
  return Boolean(pinned&&id===pinned);
}
export function displayUser<T extends {id:string;name:string}>(user:T):T {
  return isAutomationId(user.id)?{...user,name:automationName}:user;
}

export function automationRequestAllowed(req:Request,user:User) {
  if(!isAutomationId(user.id))return true;
  if(isActivationMailIdentity(user)||user.role!=='manager'||user.managerScope!=='global'||
     user.active!==1||user.mustChangePassword)return false;
  const {pathname:path,searchParams:params}=new URL(req.url);
  if(req.method==='GET'&&path==='/api/activations'){
    return params.size===2&&params.get('provider')==='digi'&&/^20\d{2}-(0[1-9]|1[0-2])$/.test(params.get('month')||'');
  }
  if(req.method==='GET'&&path==='/api/imports/jobs')return arsisPage(params);
  if(req.method==='GET'&&path==='/api/imports/zero-activity')return zeroActivityPeriod(params)!==null;
  if(params.size)return false;
  if(req.method==='GET')return path==='/api/auth/session'||path==='/api/imports/catalog'||
    /^\/api\/imports\/jobs\/[0-9a-f-]{36}$/.test(path);
  if(req.method!=='POST')return false;
  if(path==='/api/auth/logout')return true;
  if(path==='/api/imports/jobs')return req.headers.get('X-Import-Channel')==='eva'&&automationKind(req.headers.get('X-Import-Kind'));
  return /^\/api\/imports\/jobs\/[0-9a-f-]{36}\/(commit|preview)$/.test(path);
}

// The importer reconciles national monthly totals and the publication hash. Exclude all site/detail arrays.
export function digiEvidence(report:ActivationReport) {
  const {available,scoped,provider,month,selectedMonths,publication,operatorReported:op}=report;
  const counts=({total,matchedTR,otherChannels,noCommercialMatch}:NonNullable<typeof op>['monthly'][number]|
    NonNullable<typeof op>)=>({total,matchedTR,otherChannels,noCommercialMatch});
  return {available,scoped,provider,month,selectedMonths,publication,totals:{total:report.totals.total},
    operatorReported:op&&{...counts(op),sourceThrough:op.sourceThrough,unattributedTR:op.unattributedTR,
      monthly:op.monthly.filter(row=>row.month===month).map(row=>({month,...counts(row)}))}};
}

const arsisKinds=new Set(['sales_agent','sales_location','sim_sales_digi','sim_sales_vodafone']);
export function arsisKind(kind:unknown){
  return typeof kind==='string'&&arsisKinds.has(kind);
}
export function arsisPage(params:URLSearchParams) {
  return params.size===(params.has('before')?3:2)&&arsisKind(params.get('kind'))&&
    ['1','2','4'].includes(params.get('limit')||'')&&
    (!params.has('before')||/^[A-Za-z0-9_-]{1,256}$/.test(params.get('before')!));
}

// The manager edit form must send the stored account name, never persist the UI alias implicitly.
export function presentAccount<T extends {id:string;name:string}>(user:T) {
  return isAutomationId(user.id)?{...displayUser(user),automation:{registeredName:user.name,alias:'mobipro-automatizari'}}:user;
}
