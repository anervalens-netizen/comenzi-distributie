import type {RequestAuthority} from './request-write-context';
import {db, fail, sessionToken, sha256} from './server';
import type {User} from './types';
import {postgresBusinessEnabled,getBusinessRuntime} from './business-runtime-node';
import {businessApplication} from './business-application';
import {AccountWriteError} from './session-repository-async';
import {requireOrderWriteActor} from './order-write-authority-async';
import {sqlIdentifier} from './sql-database';

/** Capture the authenticated profile and the assignment generation before any body or scope lookup. */
export async function captureRequestAuthority(req:Request,user:User,denialStatus:401|409=409):Promise<RequestAuthority> {
  if(postgresBusinessEnabled()){
    const denied=()=>fail(denialStatus,'Sesiunea sau drepturile s-au modificat. Reautentifică-te și reîncearcă.');
    const {accounts,runtime}=businessApplication();
    const actor=await accounts.captureRequestActor({userId:user.id,tokenHash:sha256(sessionToken(req))});
    if(actor.profileVersion!==Number(user.profileVersion)||actor.role!==user.role||actor.warehouseId!==user.warehouseId
      ||actor.managerScope!==user.managerScope||actor.mustChangePassword!==user.mustChangePassword)return denied();
    return {sql:'SELECT 0',args:[],denied,actor,postgresql:async tx=>{
      try{await requireOrderWriteActor(tx,sqlIdentifier(runtime.schemas.application),actor,Date.now);}
      catch(error){if(error instanceof AccountWriteError&&[401,409].includes(error.status))return denied();throw error;}
    }};
  }
  const table = (clock:string)=>`FROM sessions s JOIN users u ON u.id=s.user_id CROSS JOIN portfolio_revision p
    WHERE p.id=1 AND s.token_hash=?
    AND u.id=? AND u.active=1 AND u.profile_revision=? AND u.role=? AND u.warehouse_id IS ?
    AND (u.role!='manager' OR (u.manager_scope=? AND u.must_change_password=?)) AND s.expires_at>${clock}`;
  const args=[sha256(sessionToken(req)),user.id,Number(user.profileVersion),user.role,user.warehouseId,user.managerScope,Number(user.mustChangePassword)];
  const denied=()=>fail(denialStatus,'Sesiunea sau drepturile s-au modificat. Reautentifică-te și reîncearcă.');
  const scope=await db().prepare('SELECT p.scope_revision '+table('?')).bind(...args,Date.now()).first<{scope_revision:number}>();
  if(!scope)return denied();
  const writeClock="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
  return {sql:'SELECT 1 '+table(writeClock)+' AND p.scope_revision=?',args:[...args,scope.scope_revision],denied};
}

export async function assertRequestAuthority(authority:RequestAuthority) {
  if(authority.postgresql)return getBusinessRuntime().database.read(authority.postgresql);
  if(!await db().prepare(authority.sql).bind(...authority.args).first())authority.denied();
}
