import {build} from 'esbuild';
import {readFileSync} from 'node:fs';
import {unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';

/** Compile source-only test exports with the same Node adapters as the application. */
export async function loadBusinessCoreContract(directory=process.cwd()){
 const root=resolve(directory),output=resolve(root,'tools','.business-core-contract-'+randomUUID()+'.mjs');
 let core;
 try{
  await build({absWorkingDir:root,entryPoints:['tools/business-core-postgres-entry.ts'],outfile:output,
   bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent',
   alias:{'@':root,'@/lib/runtime':resolve(root,'lib/runtime-node.ts'),'#mobiup-runtime':resolve(root,'lib/runtime-node.ts'),
    '#mobiup-stock-parser':resolve(root,'lib/stock-parser-node.ts')},
   plugins:[{name:'raw-sql',setup(plugin){
    plugin.onResolve({filter:/^@\/drizzle\/.*\.sql\?raw$/},args=>({path:resolve(root,args.path.slice(2,-4)),namespace:'raw-sql'}));
    plugin.onLoad({filter:/.*/,namespace:'raw-sql'},args=>({contents:readFileSync(args.path,'utf8'),loader:'text'}));
   }}]});
  core=await import(pathToFileURL(output).href);
  return {core,async close(){await core.closeBusinessRuntime();await unlink(output);}};
 }catch(error){await core?.closeBusinessRuntime().catch(()=>{});await unlink(output).catch(()=>{});throw error;}
}
