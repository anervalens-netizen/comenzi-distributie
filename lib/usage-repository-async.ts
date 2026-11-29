import {randomUUID} from 'node:crypto';
import {safeSqlInteger,sqlIdentifier,sqlQuery,type AsyncSqlDatabase,type SqlReader,type SqlRow,type SqlWriter} from './sql-database';
import {unionIntervals,intervalDuration,USAGE_RETENTION_DAYS,type Interval,type UsagePulse,type UsageSnapshot,type UsageDay,type UsageVisit,type UsageAuth} from './usage-model';

const dayFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest',year:'numeric',month:'2-digit',day:'2-digit'});
export const usageDayAsync=(at:number)=>dayFormat.format(at);
function splitDays(intervals:Interval[]){
  const groups=new Map<string,Interval[]>();
  for(const [start,end] of intervals){
    const day=usageDayAsync(start);let boundary=end;
    if(day!==usageDayAsync(end-1)){
      let lo=start,hi=end;while(hi-lo>1){const mid=Math.floor((lo+hi)/2);if(usageDayAsync(mid)===day)lo=mid;else hi=mid;}boundary=hi;
    }
    groups.set(day,[...(groups.get(day)||[]),[start,boundary]]);
    if(boundary<end){const next=usageDayAsync(boundary);groups.set(next,[...(groups.get(next)||[]),[boundary,end]]);}
  }
  return groups;
}
function numeric<T>(row:SqlRow,keys:readonly string[]):T {
  const result={...row};
  for(const key of keys)if(result[key]!==null)result[key]=safeSqlInteger(result[key]);
  return result as T;
}

function storedIntervalText(value:unknown):string {
  if(value===undefined||value===null||value==='')return '[]';
  if(typeof value!=='string')throw new Error('Usage intervals must be stored as text');
  return value;
}

/** No file, schema, seed or transport opens here. Composed callers use the tx methods. */
export class UsageRepository {
  private readonly s:string;
  private prunedDay='';
  constructor(private readonly database:AsyncSqlDatabase,schema:string){this.s=sqlIdentifier(schema);}

  async pruneInTransaction(tx:SqlWriter,now:number):Promise<void>{
    const s=this.s,cutoff=now-USAGE_RETENTION_DAYS*86400000;
    await tx.query(sqlQuery('write',`DELETE FROM ${s}.usage_days WHERE day<?`,`DELETE FROM ${s}.usage_days WHERE day<$1`),[usageDayAsync(cutoff)]);
    await tx.query(sqlQuery('write',`DELETE FROM ${s}.usage_visits WHERE last_seen<?`,`DELETE FROM ${s}.usage_visits WHERE last_seen<$1`),[cutoff]);
    await tx.query(sqlQuery('write',`DELETE FROM ${s}.usage_auth WHERE at<?`,`DELETE FROM ${s}.usage_auth WHERE at<$1`),[cutoff]);
  }
  private async write<T>(now:number,action:(tx:SqlWriter)=>Promise<T>):Promise<T>{
    const today=usageDayAsync(now),prune=this.prunedDay!==today;
    const value=await this.database.write(async tx=>{if(prune)await this.pruneInTransaction(tx,now);return action(tx);});
    // A refused/rolled-back transaction must not suppress a later prune.
    if(prune)this.prunedDay=today;
    return value;
  }
  recordAuth(userId:string,authId:string,event:'login'|'logout',ip:string,device:string,now=Date.now()):Promise<boolean>{
    return this.write(now,tx=>this.recordAuthInTransaction(tx,userId,authId,event,ip,device,now));
  }
  async recordAuthInTransaction(tx:SqlWriter,userId:string,authId:string,event:'login'|'logout',ip:string,device:string,now:number):Promise<boolean>{
    const s=this.s;
    await tx.query(sqlQuery('write',`INSERT INTO ${s}.usage_auth(id,user_id,auth_id,event,at,ip,device) VALUES(?,?,?,?,?,?,?)`,
      `INSERT INTO ${s}.usage_auth(id,user_id,auth_id,event,at,ip,device) VALUES($1,$2,$3,$4,$5,$6,$7)`),[randomUUID(),userId,authId,event,now,ip,device]);
    if(event==='logout')await tx.query(sqlQuery('write',`UPDATE ${s}.usage_visits SET closed_at=? WHERE auth_id=? AND closed_at IS NULL`,
      `UPDATE ${s}.usage_visits SET closed_at=$1 WHERE auth_id=$2 AND closed_at IS NULL`),[now,authId]);
    return true;
  }
  recordPulse(userId:string,authId:string,pulse:UsagePulse,ip:string,device:string,now=Date.now()):Promise<boolean>{
    return this.write(now,tx=>this.recordPulseInTransaction(tx,userId,authId,pulse,ip,device,now));
  }
  async recordPulseInTransaction(tx:SqlWriter,userId:string,authId:string,pulse:UsagePulse,ip:string,device:string,now:number):Promise<boolean>{
    const s=this.s;
    const old=(await tx.query(sqlQuery('read',`SELECT * FROM ${s}.usage_visits WHERE user_id=? AND id=?`,
      `SELECT * FROM ${s}.usage_visits WHERE user_id=$1 AND id=$2`),[userId,pulse.id])).rows[0];
    if(old&&(old.auth_id!==authId||safeSqlInteger(old.seq)>=pulse.seq||old.closed_at!==null))return true;
    if(old&&now-safeSqlInteger(old.last_seen)<5000&&!pulse.closed)return true;
    if(!old){
      const count=(await tx.query(sqlQuery('read',`SELECT COUNT(*) n FROM ${s}.usage_visits WHERE user_id=? AND started_at>?`,
        `SELECT COUNT(*) n FROM ${s}.usage_visits WHERE user_id=$1 AND started_at>$2`),[userId,now-3600000])).rows[0];
      if(safeSqlInteger(count.n)>120)return false;
    }
    const floor=old?safeSqlInteger(old.last_seen):now-90_000;
    const visible=unionIntervals(pulse.spans.map(span=>[Math.max(floor,now-Math.round(span.from)),now-Math.round(span.to)] as Interval));
    const active=unionIntervals(pulse.spans.filter(span=>span.active).map(span=>[Math.max(floor,now-Math.round(span.from)),now-Math.round(span.to)] as Interval));
    const byDay=splitDays(visible),activeByDay=splitDays(active),today=usageDayAsync(now);
    if(!byDay.has(today))byDay.set(today,[]);
    for(const [day,spans] of byDay){
      const previous=(await tx.query(sqlQuery('read',`SELECT visible,active,opens FROM ${s}.usage_days WHERE day=? AND user_id=?`,
        `SELECT visible,active,opens FROM ${s}.usage_days WHERE day=$1 AND user_id=$2`),[day,userId])).rows[0];
      const v=unionIntervals([...JSON.parse(storedIntervalText(previous?.visible)),...spans]);
      const a=unionIntervals([...JSON.parse(storedIntervalText(previous?.active)),...(activeByDay.get(day)||[])]);
      if(v.length>4096||a.length>4096)throw new Error('Usage interval budget exceeded');
      await tx.query(sqlQuery('write',
        `INSERT INTO ${s}.usage_days(user_id,day,visible,active,visible_ms,active_ms,opens,last_seen) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(day,user_id) DO UPDATE SET visible=excluded.visible,active=excluded.active,visible_ms=excluded.visible_ms,active_ms=excluded.active_ms,opens=excluded.opens,last_seen=excluded.last_seen`,
        `INSERT INTO ${s}.usage_days(user_id,day,visible,active,visible_ms,active_ms,opens,last_seen) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(day,user_id) DO UPDATE SET visible=excluded.visible,active=excluded.active,visible_ms=excluded.visible_ms,active_ms=excluded.active_ms,opens=excluded.opens,last_seen=excluded.last_seen`),
      [userId,day,JSON.stringify(v),JSON.stringify(a),intervalDuration(v),intervalDuration(a),(previous?safeSqlInteger(previous.opens):0)+(!old&&day===today?1:0),now]);
    }
    await tx.query(sqlQuery('write',
      `INSERT INTO ${s}.usage_visits(user_id,id,auth_id,started_at,last_seen,seq,ip,device,screen,visible_ms,active_ms,closed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET last_seen=excluded.last_seen,seq=excluded.seq,ip=excluded.ip,screen=excluded.screen,visible_ms=excluded.visible_ms,active_ms=excluded.active_ms,closed_at=excluded.closed_at`,
      `INSERT INTO ${s}.usage_visits(user_id,id,auth_id,started_at,last_seen,seq,ip,device,screen,visible_ms,active_ms,closed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(user_id,id) DO UPDATE SET last_seen=excluded.last_seen,seq=excluded.seq,ip=excluded.ip,screen=excluded.screen,visible_ms=excluded.visible_ms,active_ms=excluded.active_ms,closed_at=excluded.closed_at`),
    [userId,pulse.id,authId,old?safeSqlInteger(old.started_at):visible[0]?.[0]??now,now,pulse.seq,ip,device,pulse.screen,
      (old?safeSqlInteger(old.visible_ms):0)+intervalDuration(visible),(old?safeSqlInteger(old.active_ms):0)+intervalDuration(active),pulse.closed?now:null]);
    return true;
  }
  async read(from:string,to:string,userIds:string[],detailId:string|undefined,fromAt:number,toAt:number):Promise<UsageSnapshot>{
    const now=Date.now();
    if(this.prunedDay!==usageDayAsync(now))await this.write(now,async()=>undefined);
    return this.database.read(tx=>this.readInTransaction(tx,from,to,userIds,detailId,fromAt,toAt));
  }
  async readInTransaction(tx:SqlReader,from:string,to:string,userIds:string[],detailId:string|undefined,fromAt:number,toAt:number):Promise<UsageSnapshot>{
    const s=this.s,allowed=new Set(userIds);
    if(detailId!==undefined&&!allowed.has(detailId))throw new Error('Usage detail is outside the authorized set');
    const dayRows=(await tx.query(sqlQuery('read',`SELECT user_id,day,visible_ms,active_ms,opens,last_seen FROM ${s}.usage_days WHERE day>=? AND day<=?`,
      `SELECT user_id,day,visible_ms,active_ms,opens,last_seen FROM ${s}.usage_days WHERE day>=$1 AND day<=$2`),[from,to])).rows;
    const days=dayRows.filter(row=>allowed.has(String(row.user_id))).map(row=>numeric<UsageDay>(row,['visible_ms','active_ms','opens','last_seen']));
    const loginRows=(await tx.query(sqlQuery('read',`SELECT user_id,COUNT(*) n FROM ${s}.usage_auth WHERE event='login' AND at>=? AND at<? GROUP BY user_id`,
      `SELECT user_id,COUNT(*) n FROM ${s}.usage_auth WHERE event='login' AND at>=$1 AND at<$2 GROUP BY user_id`),[fromAt,toAt])).rows;
    const logins:Record<string,number>={};for(const row of loginRows)if(allowed.has(String(row.user_id)))logins[String(row.user_id)]=safeSqlInteger(row.n);
    const visits=detailId?(await tx.query(sqlQuery('read',`SELECT id,user_id,started_at,last_seen,ip,device,screen,visible_ms,active_ms,closed_at FROM ${s}.usage_visits WHERE user_id=? AND last_seen>=? AND started_at<? ORDER BY last_seen DESC LIMIT 101`,
      `SELECT id,user_id,started_at,last_seen,ip,device,screen,visible_ms,active_ms,closed_at FROM ${s}.usage_visits WHERE user_id=$1 AND last_seen>=$2 AND started_at<$3 ORDER BY last_seen DESC LIMIT 101`),[detailId,fromAt,toAt])).rows.map(row=>numeric<UsageVisit>(row,['started_at','last_seen','visible_ms','active_ms','closed_at'])):[];
    const events=detailId?(await tx.query(sqlQuery('read',`SELECT id,user_id,event,at,ip,device FROM ${s}.usage_auth WHERE user_id=? AND at>=? AND at<? ORDER BY at DESC LIMIT 101`,
      `SELECT id,user_id,event,at,ip,device FROM ${s}.usage_auth WHERE user_id=$1 AND at>=$2 AND at<$3 ORDER BY at DESC LIMIT 101`),[detailId,fromAt,toAt])).rows.map(row=>numeric<UsageAuth>(row,['at'])):[];
    const meta=(await tx.query(sqlQuery('read',`SELECT since FROM ${s}.usage_meta WHERE id=1`,`SELECT since FROM ${s}.usage_meta WHERE id=1`))).rows;
    if(meta.length!==1)throw new Error('Usage generation is not initialized');
    return {since:safeSqlInteger(meta[0].since),retentionDays:USAGE_RETENTION_DAYS,days,logins,visits:visits.slice(0,100),events:events.slice(0,100),detailsLimited:visits.length>100||events.length>100};
  }
}

/** Best-effort events never accumulate behind the application writer lock. */
export class BoundedUsageWriter {
  private pending:Promise<boolean>|undefined;
  constructor(private readonly observe:(reason:'busy'|'failed')=>void){}
  private report(reason:'busy'|'failed'):void{try{this.observe(reason);}catch{/* Analytics must not fail the business response. */}}
  run(action:()=>Promise<boolean>):Promise<boolean>{
    if(this.pending){this.report('busy');return Promise.resolve(false);}
    const work=Promise.resolve().then(action).catch(()=>{this.report('failed');return false;});
    this.pending=work;
    void work.then(()=>{if(this.pending===work)this.pending=undefined;});
    return work;
  }
  async drain():Promise<void>{await this.pending;}
}
