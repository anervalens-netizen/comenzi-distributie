import {dirname,isAbsolute,resolve} from 'node:path';

const capabilityModules=['business-runtime','business-runtime-node','business-application','business-core-http',
 'business-import-runtime','business-projection-node','business-report-runtime'];
const nativeModules=[...capabilityModules,'report-observer','report-observer-data','business-sales','sql-postgres','business-import-publish','business-import-stage',
 'business-report-worker','order-export-storage-node','stock-parser-node','manager-ai-provider-node'];
const plain=id=>id.replace(/\\/g,'/').split('?')[0];

/** Exact module boundary, installed only for the Cloudflare target. */
export function businessCloudflareBoundary(directory){
 const root=resolve(directory),redirects=new Map();
 for(const name of [...capabilityModules,'business-sales']){
  const target=resolve(root,'lib',name==='business-sales'?'business-sales-cloudflare.ts':'business-cloudflare.ts');
  for(const extension of ['', '.ts'])redirects.set(resolve(root,'lib',name+extension),target);
 }
 for(const extension of ['', '.ts'])redirects.set(resolve(root,'lib/report-observer'+extension),resolve(root,'lib/report-observer-cloudflare.ts'));
 const forbidden=new Set(nativeModules.map(name=>plain(resolve(root,'lib',name+'.ts'))));
 return {
  name:'business-cloudflare-boundary',enforce:'pre',
  resolveId(source,importer){
   const clean=plain(source);let path;
   if(clean.startsWith('@/'))path=resolve(root,clean.slice(2));
   else if(isAbsolute(clean))path=resolve(clean);
   else if(clean.startsWith('.')&&importer)path=resolve(dirname(plain(importer)),clean);
   else return null;
   return redirects.get(path)??null;
  },
  generateBundle(_options,bundle){
   const unexpected=[];
   for(const chunk of Object.values(bundle))if(chunk.type==='chunk'){
    for(const [id,module] of Object.entries(chunk.modules)){
     if(module.renderedLength===0)continue;
     const path=plain(id);
     if(forbidden.has(path)||/\/node_modules\/(pg|pg-native|pg-cloudflare|pg-pool|pg-protocol)\//.test(path))unexpected.push(path);
    }
   }
   if(unexpected.length)this.error('Cloudflare bundle contains Node business capabilities: '+[...new Set(unexpected)].map(path=>path.replace(plain(root)+'/','')).join(', '));
  },
 };
}
