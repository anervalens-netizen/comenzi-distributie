import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {businessCloudflareBoundary} from './business-cloudflare-boundary.mjs';
import {resolve} from 'node:path';

const root=process.cwd(),plugin=businessCloudflareBoundary(root),importer=resolve(root,'lib/server.ts');
for(const specifier of ['./business-runtime-node','@/lib/business-runtime-node',resolve(root,'lib/business-runtime-node.ts')])
 assert.equal(plugin.resolveId(specifier,importer),resolve(root,'lib/business-cloudflare.ts'));
assert.equal(plugin.resolveId('./business-sales',importer),resolve(root,'lib/business-sales-cloudflare.ts'));
for(const specifier of ['./business-runtime-contract','./application-database-cloudflare','pg','./other-business-runtime-node'])
 assert.equal(plugin.resolveId(specifier,importer),null);
const context={error(message){throw new Error(message);}};
const chunk=id=>({main:{type:'chunk',modules:{[id]:{renderedLength:20}}}});
for(const id of [resolve(root,'lib/sql-postgres.ts'),resolve(root,'lib/business-report-runtime.ts'),resolve(root,'node_modules/pg/lib/index.js')])
 assert.throws(()=>plugin.generateBundle.call(context,{},chunk(id)),/Node business capabilities/);
plugin.generateBundle.call(context,{},chunk(resolve(root,'lib/runtime-cloudflare.ts')));
const result=await build({entryPoints:['lib/business-cloudflare.ts'],bundle:true,platform:'neutral',format:'esm',write:false,logLevel:'silent'});
const facade=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
assert.equal(facade.postgresBusinessEnabled(),false);assert.equal(facade.BUSINESS_DATABASE_KEYS.length,10);
for(const name of ['getBusinessRuntime','businessApplication','businessCoreRoute','requestBusinessReport','getBusinessImportRuntime'])
 assert.throws(()=>facade[name](),/unavailable in the Cloudflare runtime/);
console.log(JSON.stringify({passed:true,checks:4,production_effects:false}));
