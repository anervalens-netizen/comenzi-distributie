import type {User} from './types';

const accounts = [
  {id:'service-activation-mail-vodafone', username:'service.activation.mail.vodafone', kind:'sim_activations_vodafone'},
  {id:'service-activation-mail-digi', username:'service.activation.mail.digi', kind:'sim_activations_digi'},
] as const;

export function isActivationMailIdentity(user: Pick<User,'id'|'username'>) {
  return accounts.some(account=>account.id===user.id||account.username===user.username);
}

export function activationMailKindForId(id: string) {
  return accounts.find(account=>account.id===id)?.kind;
}

export function activationMailKind(user: User) {
  if(process.env.MOBIUP_ACTIVATION_MAIL_ENABLED!=='1'||process.env.MOBIUP_DATABASE_ENGINE!=='postgresql'||
     user.role!=='manager'||user.managerScope!=='assigned'||user.mustChangePassword)return undefined;
  return accounts.find(account=>account.id===user.id&&account.username===user.username)?.kind;
}

/** These accounts use the existing revocable session authority on only their own activation jobs. */
export function activationMailRequestAllowed(req: Request,user: User) {
  if(!activationMailKind(user))return false;
  const path=new URL(req.url).pathname;
  if(req.method==='POST'&&path==='/api/imports/jobs')return true;
  if(req.method==='GET')return /^\/api\/imports\/jobs\/[a-f0-9-]{36}$/.test(path);
  return req.method==='POST'&&/^\/api\/imports\/jobs\/[a-f0-9-]{36}\/commit$/.test(path);
}
