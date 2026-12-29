'use client';
import {useEffect,useState} from 'react';
import {ActivationOperatorCard} from '@/components/activations';
import {ReportPeriod} from '@/components/report-period';
import {activationDateLabel} from '@/lib/activation-labels';
import {observerRead} from '@/lib/report-observer-client';
import './observe.css';

type Profile={user:{id:string;role:'manager'|'agent';observer:true};months:string[];bonusMonth?:string};
type Bonus={month:string;sourceDate:string;rows:{pointCode:string;sim0Bonus:number;totalBonus:number|null}[]};
const projects='non_exclusiv,vodafone_nord,vodafone_sud';

function Register({id,month}:{id:string;month:string}){
 const [report,setReport]=useState<Bonus>(),[error,setError]=useState(false);
 useEffect(()=>{
   const abort=new AbortController();
   const query=new URLSearchParams({projects,month,view:'preview'});
   observerRead<Bonus>(id,'vodafone/bonuses?'+query,abort.signal)
     .then(data=>{
       if(data.month!==month||data.rows.length!==1||data.rows[0].pointCode!=='P1')throw new Error();
       if(!abort.signal.aborted)setReport(data);
     }).catch(()=>{if(!abort.signal.aborted)setError(true);});
   return ()=>abort.abort();
 },[id,month]);
 if(error)return <p role="alert">Registrul nu a putut fi confirmat.</p>;
 return <section className="vodafone-bonus panel" aria-label="Registru pe punct">
   <h2>Registru pe punct</h2>
   <select aria-label="Luna raportului" disabled value={month}><option>{month}</option></select>
   {!report?<output>Se încarcă registrul…</output>:<>
    <p className="commerce-source">Raport final din {activationDateLabel(report.sourceDate)} · un punct</p>
    <div className="distribution-table-scroll"><table className="distribution-table">
      <thead><tr><th>Punct</th><th>Bonus SIM 0 calculat</th><th>Total calculat</th></tr></thead>
      <tbody>{report.rows.map(row=><tr key={row.pointCode}>
        <th><small>{row.pointCode}</small></th><td>{row.sim0Bonus.toLocaleString('ro-RO')}</td>
        <td>{row.totalBonus?.toLocaleString('ro-RO')??'—'}</td>
      </tr>)}</tbody>
    </table></div>
   </>}
 </section>;
}

function Reports({profile}:{profile:Profile}){
 const {user,months,bonusMonth}=profile;
 const [selected,select]=useState(months);
 const [view,setView]=useState<'closed'|'period'|'annual'|'bonus'>('closed');
 const annual=selected.join(',')===months.join(',');
 const bonus=user.role==='manager'&&!!bonusMonth&&selected.length===1&&selected[0]===bonusMonth;
 const query=new URLSearchParams({month:months[0],months:months.join(',')});
 if(user.role==='manager')query.set('projects',projects);
 return <>
  <p>Profil de citire · {user.role==='manager'?'manager':'agent'} · punct P1</p>
  <nav className="main-nav"><button onClick={()=>setView('period')}>Prepay</button></nav>
  {view!=='closed'&&<section className="prepay-workspace">
   <nav aria-label="Prepay">
    <button aria-pressed={view==='period'} onClick={()=>setView('period')}>Perioadă</button>
    <button aria-pressed={view!=='period'} disabled={!annual&&!bonus} onClick={()=>setView('annual')}>Activări</button>
   </nav>
   <ReportPeriod selected={selected} onChange={values=>{select(values);setView('period');}} maxMonth={months.at(-1)}/>
   <p>Interval aprobat · {months[0]} – {months.at(-1)}</p>
   <button onClick={()=>{select(months);setView('period');}}>Selectează anul</button>
   {user.role==='manager'&&bonusMonth&&<button onClick={()=>{select([bonusMonth]);setView('period');}}>Selectează luna de bonus · {bonusMonth}</button>}
   {view!=='period'&&<div className="activation-workspace">
    {annual&&<div className="observer-cards">
     {(['vodafone','digi'] as const).map(provider=><ActivationOperatorCard key={provider} provider={provider} query={query.toString()} userId={user.id} reload={0} observer/>)}
    </div>}
    {bonus&&<button onClick={()=>setView('bonus')}>Bonusuri Vodafone</button>}
    {bonus&&view==='bonus'&&<Register month={bonusMonth} id={user.id}/>}
   </div>}
  </section>}
 </>;
}

export default function Observe(){
 const [profile,setProfile]=useState<Profile|null>();
 useEffect(()=>{
   const abort=new AbortController();
   fetch('/api/auth/session',{cache:'no-store',redirect:'error',credentials:'same-origin',signal:abort.signal,headers:{'X-Report-Observer':'session'}})
    .then(async response=>{
      if(!response.ok)throw new Error();
      const p=await response.json() as Profile;
      if(p.user?.observer!==true||p.user.id!=='observer-'+p.user.role||!Array.isArray(p.months))throw new Error();
      if(!abort.signal.aborted)setProfile(p);
    }).catch(()=>{if(!abort.signal.aborted)setProfile(null);});
   return ()=>abort.abort();
 },[]);
 return <main className="observer-reports"><h1>Rapoarte Prepay</h1>
   {profile?<Reports profile={profile}/>:<p>{profile===null?'Este necesar un profil tehnic de citire.':'Verific accesul…'}</p>}
 </main>;
}
