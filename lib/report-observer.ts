import {createHash,timingSafeEqual} from 'node:crypto';
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {readObserverActivations,readObserverBonus} from './report-observer-data';

const name='__Host-report-observer';
const projects='non_exclusiv,vodafone_nord,vodafone_sud';
type Policy={siteCode:string;pointCode:string;months:string[];bonusMonth:string;manager:string;agent:string};
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:{
  'Cache-Control':'private, no-store',Vary:'Cookie','Cross-Origin-Resource-Policy':'same-origin',
  'X-Content-Type-Options':'nosniff'
}});
const denied=()=>json({error:'Acces restricționat.'},403);
const validMonth=(v:unknown):v is string=>typeof v==='string'&&/^20\d\d-(0[1-9]|1[0-2])$/.test(v);
function validCode(v:unknown){return typeof v==='string'&&v.trim()===v&&/^[\p{L}\p{N}_. -]{1,80}$/u.test(v);}
async function policy(){
  const path=process.env.MOBIUP_REPORT_OBSERVER_FILE;
  if(!path?.startsWith('/'))return;
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.size>4096||(stat.mode&0o077)!==0||![0,process.getuid!()].includes(stat.uid))return;
    const raw=await file.readFile('utf8');
    const config:Policy=JSON.parse(raw);
    const {siteCode,pointCode,months,bonusMonth,manager,agent}=config;
    if(!validCode(siteCode)||!validCode(pointCode)||!Array.isArray(months)||months.length!==12||
      !months.every(validMonth)||!validMonth(bonusMonth)||!months.includes(bonusMonth)||
      ![manager,agent].every(hash=>typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash))||manager===agent)return;
    const date=new Date(months[0]+'-01T00:00:00Z');
    for(const month of months){
      if(month!==date.toISOString().slice(0,7))return;
      date.setUTCMonth(date.getUTCMonth()+1);
    }
    return {config,raw};
  }finally{await file.close();}
}

function exact(params:URLSearchParams,expected:Record<string,string>){
  return params.size===Object.keys(expected).length&&Object.entries(expected).every(([k,v])=>params.get(k)===v);
}

// A capability is never a business session. Even an invalid, ambiguous or revoked one
// takes this branch before login, bootstrap, write handling or account refresh.
export async function observerRequest(req:Request):Promise<Response|undefined>{
  const cookies=(req.headers.get('cookie')||'').split(';').map(c=>c.trim());
  const tokens=cookies.filter(c=>c.split('=',1)[0].trim()===name);
  if(!tokens.length)return req.headers.has('x-report-observer')?denied():undefined;
  try{
    const url=new URL(req.url);
    const origin=req.headers.get('origin'),site=req.headers.get('sec-fetch-site');
    if(req.method!=='GET'||tokens.length!==1||cookies.some(c=>/^mobiup_session\s*=/.test(c))||
       req.headers.has('authorization')||(origin!==null&&origin!==url.origin)||(site!==null&&site!=='same-origin'))return denied();
    const token=tokens[0].match(/^__Host-report-observer=([\w-]{43})$/)?.[1];
    if(!token)return denied();
    const state=await policy();
    if(!state)return denied();
    const {siteCode,pointCode,months,bonusMonth,manager,agent}=state.config;
    const hash=createHash('sha256').update(token).digest();
    const isManager=timingSafeEqual(hash,Buffer.from(manager,'hex')),isAgent=timingSafeEqual(hash,Buffer.from(agent,'hex'));
    if(isManager===isAgent)return denied();
    const role=isManager?'manager' as const:'agent' as const;
    const scope={siteCode,pointCode,months,bonusMonth,role};
    const id='observer-'+role;
    // P1 is the public alias of the sole authorized point. The projection uses
    // the real siteCode and pointCode internally and emits exactly that alias
    // in the bonus row. Neither business identifier belongs in the browser.
    const user={id,role,observer:true,siteCode:'P1',canViewActivations:true,mustChangePassword:false};
    const p=url.searchParams;
    const marker=req.headers.get('x-report-observer');
    if(marker!==null&&marker!==(url.pathname==='/api/auth/session'?'session':id))return denied();
    if(url.pathname==='/api/auth/session'&&!p.size)return json({user,months,...(isManager?{bonusMonth}:{})});
    const filters:Record<string,string>=isManager?{projects}:{};
    let data:unknown;
    if(url.pathname==='/api/activations'){
      const provider=p.get('provider'),phase=p.get('overviewPhase');
      if(provider!=='digi'&&provider!=='vodafone')return denied();
      if(provider==='vodafone'&&phase!=='totals'&&phase!=='panels')return denied();
      if(!exact(p,{...filters,provider,month:months[0],months:months.join(','),...(provider==='vodafone'?{overviewPhase:phase!}:{})}))return denied();
      data=await readObserverActivations(scope,provider);
    }else if(isManager&&url.pathname==='/api/vodafone/bonuses'&&exact(p,{projects,month:bonusMonth,view:'preview'})){
      data=await readObserverBonus(scope);
    }else return denied();
    if((await policy())?.raw!==state.raw)return denied();
    return json({observerId:id,data});
  }catch{return json({error:'Raport indisponibil.'},503);}
}
