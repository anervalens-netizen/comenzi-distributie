import {sqlQuery,sqlIdentifier} from './sql-database';
import {postgresBusinessEnabled} from './business-runtime-node';
import {businessActor,businessApplication} from './business-application';
import {requireOrderWriteActor} from './order-write-authority-async';
import {verifySim} from '#mobiup-activation-store';
import {db,fail} from './server';
import type {User} from './types';
async function simRequestFence(user:User){
 const actor=await businessActor(),{runtime}=businessApplication();
 const check=async()=>{
   const current=await runtime.database.read(tx=>requireOrderWriteActor(tx,sqlIdentifier(runtime.schemas.application),actor,Date.now));
   if(current.id!==user.id||current.profileVersion!==Number(user.profileVersion)||current.role!==user.role||
      current.managerScope!==user.managerScope||current.warehouseId!==user.warehouseId||current.siteCode!==(user.siteCode||'')||
      current.mustChangePassword!==user.mustChangePassword){
     fail(409,'Accesul la verificarea SIM s-a modificat. Reîncearcă.');
   }
 };
 await check();return check;
}
export async function simVerificationAccess(user:User){
 if(!['agent','manager'].includes(user.role)||user.active===0)fail(403,'Verificarea SIM nu este disponibilă pentru acest cont.');
 const ids=(process.env.MOBIUP_ACTIVATIONS_VODAFONE_ONLY_MANAGER_IDS||'').split(',').map(id=>id.trim()).filter(Boolean);
 const excluded=user.role==='agent'&&ids.length>0&&!!await db().prepare(sqlQuery('read','SELECT 1 FROM manager_agents WHERE agent_id=? AND manager_id IN (SELECT value FROM json_each(?)) LIMIT 1','SELECT 1 FROM application.manager_agents WHERE agent_id=$1 AND manager_id IN (SELECT value FROM json_array_elements_text($2::json) AS members(value)) LIMIT 1')).bind(user.id,JSON.stringify(ids)).first();
 return {vodafone:true,digi:!excluded};
}
export async function simVerification(user:User,body:Record<string,unknown>){
 const verifyRequest=postgresBusinessEnabled()?await simRequestFence(user):undefined;
 const access=await simVerificationAccess(user),provider=body.provider??'vodafone';
 if(Object.keys(body).some(key=>!['serial','provider'].includes(key))||(provider!=='vodafone'&&provider!=='digi'))fail(400,'Alege un operator valid.');
 if(provider==='digi'&&!access.digi)fail(403,'Verificarea Digi nu este disponibilă pentru acest cont.');
 const pattern=provider==='digi'?/^\s*[0-9]{19}\s*$/:/^\s*[0-9]{18,22}\s*$/;
 if(typeof body.serial!=='string'||!pattern.test(body.serial))fail(400,provider==='digi'?'Scanează sau introdu o serie Digi validă (19 cifre).':'Scanează sau introdu o serie SIM validă (18–22 cifre).');
 let result:Awaited<ReturnType<typeof verifySim>>;
 try{result=await verifySim((body.serial as string).trim(),provider as 'vodafone'|'digi');}catch{fail(503,'Verificarea SIM nu este disponibilă momentan. Încearcă din nou.');}
 if(verifyRequest){
   const currentAccess=await simVerificationAccess(user);
   if(provider==='digi'&&!currentAccess.digi)fail(403,'Verificarea Digi nu mai este disponibilă pentru acest cont.');
   await verifyRequest();
 }
 return result;
}
