declare module '*.sql?raw' { const sql: string; export default sql; }
declare module '*.py?raw' { const source: string; export default source; }
declare module '#mobiup-runtime' {
  export const env: { DB: D1Database; FILES: R2Bucket };
  export const runtimeKind: 'node' | 'cloudflare';
  export const operationalStatus: typeof import('./operational-status-node').operationalStatus | (() => {state: 'unsupported'});
}
declare module '#mobiup-sales-parser' {
  export function parseSalesFileRuntime(bytes:Uint8Array,filename:string):Promise<import('./sales-types').SalesRow[]>;
}
declare module '#mobiup-stock-parser' {
  export function parseStockFileRuntime(bytes:Uint8Array,filename:string):Promise<import('./stock-file').ParsedStockGroup[]>;
}
declare module '#mobiup-sales-view' {
  export function getSalesViewRuntime(month:string,siteCode:import('./sales-location').SalesScope|undefined,fromMonth:string,toMonth:string,catalog:readonly import('./sales-classification').SalesCatalogEntry[]):Promise<import('./sales-types').SalesView>;
}
declare module '#mobiup-commercial-focus-runtime' {
  export const readFocusSalesAsync: typeof import('./commercial-focus-runtime-node').readFocusSalesAsync;
}

declare module '#mobiup-client-history-import' {
 export function historyImportStatus(req:Request,user:import('./types').User):Promise<Response>;
 export function historyImportPreview(req:Request,user:import('./types').User):Promise<Response>;
 export function historyImportCommit(req:Request,user:import('./types').User):Promise<Response>;
}

declare module '#mobiup-import-engine' {
 export function importsZeroActivity(req:Request,user:import('./types').User):Promise<Response>;
 export function importsCatalog(req:Request,user:import('./types').User):Promise<Response>;
 export function importsJobs(req:Request,user:import('./types').User):Promise<Response>;
 export function importsJob(req:Request,user:import('./types').User,id:string,part?:string):Promise<Response>;
}
