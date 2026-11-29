import {importAuthorization,withImportAuthorization} from './import-write-authorization';
import {getBusinessImportRuntime,withBusinessImport} from './business-import-runtime';
import {postgresBusinessEnabled} from './business-runtime-node';
import type {User} from './types';

/** HTTP admission only. Publication rechecks the captured identity on its own writer client. */
export async function withBusinessImportAuthorization<T>(req:Request,user:User,action:()=>T|Promise<T>):Promise<T>{
  if(!postgresBusinessEnabled())return withImportAuthorization(req,user,action);
  return withBusinessImport(getBusinessImportRuntime(),importAuthorization(req,user),async()=>action());
}
