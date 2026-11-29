import {build} from 'esbuild';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkNativeStandCases} from './partner-stand-contract.mjs';
const folder=mkdtempSync(join(tmpdir(),'stand-query-'));
try{
 const outfile=join(folder,'query.mjs');
 await build({entryPoints:[resolve('lib/partner-stand-query.ts')],outfile,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent'});
 const {partnerStandSlipQuery}=await import(pathToFileURL(outfile));
 const rows=checkNativeStandCases(partnerStandSlipQuery);
 console.log(JSON.stringify({passed:true,engine:'sqlite',fixtures:10,rows:rows.length,postgresql_executed:false}));
}finally{rmSync(folder,{recursive:true,force:true});}
