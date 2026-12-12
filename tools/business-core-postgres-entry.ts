/** Test-only exports. The shared laboratory owns PostgreSQL, DDL and HTTP. */
export {getBusinessRuntime,closeBusinessRuntime} from '../lib/business-runtime-node';
export {sqlQuery} from '../lib/sql-database';
export {hashPassword} from '../lib/server';
export {repairOrderExport} from '../lib/exports';
export {orderFromRow} from '../lib/order-finalization-state-async';
export {OrderLimitRepository} from '../lib/order-limit-repository-async';
export {partnerStandSlipQuery} from '../lib/partner-stand-query';
export {businessApplication} from '../lib/business-application';
export {selectedSql,pagedBrowse,readyReadModel} from '../lib/portfolio-read-model';
export {partnerDetail,updatePartner,recordVisit,partnerScope,partnerScopeForWarehouses} from '../lib/partner-portfolio';
export {saveDayPlan,visitWeek} from '../lib/partner-planning';
export {stockUpload,stockForWarehouse} from '../lib/stock-server';
export {operationalStatus} from '../lib/runtime-node';
import {captureRequestAuthority} from '../lib/request-authority';
import {requestIdentity,writeAuthority} from '../lib/request-write-context';
import {sha256,sessionToken} from '../lib/server';
import type {User} from '../lib/types';

/** The real HTTP write boundary, with the same transaction authority callback. */
export async function withCoreRequest<T>(request:Request,user:User,action:()=>Promise<T>):Promise<T>{
 return requestIdentity.run({identity:{userId:user.id,tokenHash:sha256(sessionToken(request))}},async()=>{
  const authority=await captureRequestAuthority(request,user);
  return writeAuthority.run(authority,action);
 });
}

export {customerFieldSql,customerScopeSql} from '../lib/customer-read-sql';
