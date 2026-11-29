import * as legacy from './sales-store';

/** Preserve the pre-existing fallback; this module imports no PostgreSQL transport. */
export const salesRevision=()=>Promise.resolve(legacy.salesRevision());
export const currentSalesImport=(month:string)=>Promise.resolve(legacy.currentSalesImport(month));
export const latestSalesImport=()=>Promise.resolve(legacy.latestSalesImport());
export const latestSalesMonth=()=>Promise.resolve(legacy.latestSalesMonth());
export const salesCoverageChange=(month:string,rows:Parameters<typeof legacy.salesCoverageChange>[1])=>
  Promise.resolve(legacy.salesCoverageChange(month,rows));
export async function importPostgresSales():Promise<never>{throw new Error('PostgreSQL Sales import is unavailable in the Cloudflare runtime');}
export async function postgresSalesMappingSource():Promise<never>{throw new Error('PostgreSQL Sales mapping is unavailable in the Cloudflare runtime');}
