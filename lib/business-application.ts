import seed from '@/resources/seed.json';
import mailDefaults from '@/resources/mail-defaults.json';
import {getBusinessRuntime} from './business-runtime-node';
import {requestIdentity, writeAuthority} from './request-write-context';
import {AuthorityRepository, type RequestActorSnapshot} from './authority-repository-async';
import {AccountWriteError, type AccountRecord, type SessionIdentity} from './session-repository-async';
import {CatalogCustomerRepository} from './catalog-customer-repository-async';
import {CustomerWriteRepository} from './customer-write-repository-async';
import {SettingsRepository} from './settings-repository-async';
import {UserReadRepository} from './user-read-repository-async';
import {OrderDraftRepository} from './order-draft-repository-async';
import {OrderListRepository} from './order-list-repository-async';
import {canViewActivations} from './activation-access';
import type {Product, User} from './types';

/** Repositories share the admitted application capability; no import-time I/O. */
export function businessApplication() {
  const runtime=getBusinessRuntime(), {database,schemas}=runtime;
  return {
    runtime,
    accounts:new AuthorityRepository(database,schemas.application),
    customers:new CatalogCustomerRepository(database,schemas.application,{products:seed.products as Product[],warehouses:seed.warehouses}),
    customerWrites:new CustomerWriteRepository(database,schemas.application,seed.warehouses),
    settings:new SettingsRepository(database,schemas.application,mailDefaults),
    users:new UserReadRepository(database,schemas.application,seed.warehouses),
    drafts:new OrderDraftRepository(database,schemas.application,{products:seed.products as Product[],warehouses:seed.warehouses}),
    orders:new OrderListRepository(database,schemas.application),
  };
}
export function businessIdentity():SessionIdentity {
  const identity=requestIdentity.getStore()?.identity;
  if(!identity)throw new AccountWriteError(401,'session_changed');
  return identity;
}
export async function businessActor():Promise<RequestActorSnapshot> {
  const actor=writeAuthority.getStore()?.actor;
  return actor??businessApplication().accounts.captureRequestActor(businessIdentity());
}
export function businessUser(user:AccountRecord):User {
  if(user.role!=='agent'&&user.role!=='manager')throw new AccountWriteError(403,'order_role_required');
  return {id:user.id,username:user.username,name:user.name,role:user.role,
    managerScope:user.managerScope,warehouseId:user.warehouseId,
    warehouseName:user.warehouseName||seed.warehouses.find(row=>row.id===user.warehouseId)?.name||null,
    siteCode:user.siteCode,profileVersion:String(user.profileVersion),
    mustChangePassword:user.mustChangePassword,active:Number(user.active),
    canViewActivations:canViewActivations({id:user.id,role:user.role,active:Number(user.active)})};
}
