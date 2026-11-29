import {build,transformSync} from 'esbuild';
import {parse} from 'acorn';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

/** Original declarations, with a private native SQLite database and fixed SQLite environment. */
export async function loadNativeSalesOracle(sourceRoot=process.cwd()){
 const root=resolve(sourceRoot),folder=mkdtempSync(join(tmpdir(),'native-sales-oracle-'));
 const source=readFileSync(resolve(root,'lib/sales-store.ts'),'utf8');
 const code=transformSync(source,{loader:'ts',format:'esm',target:'node24'}).code;
 const nodes=parse(code,{ecmaVersion:'latest',sourceType:'module'}).body
  .map(node=>node.type==='ExportNamedDeclaration'?node.declaration:node).filter(Boolean);
 const names=['dataDirectory','salesDatabasePath','salesOriginalsDirectory','connection','database','safeText',
  'salesRevision','currentSalesImport','latestSalesImport','latestSalesMonth','salesCoverage','salesCoverageChange',
  'salesOriginalPath','publishOriginal','importSalesRows'];
 const declarations=names.map(name=>{
  const found=nodes.filter(node=>node.id?.name===name||node.type==='VariableDeclaration'&&node.declarations.some(item=>item.id.name===name));
  if(found.length!==1)throw new Error('Native sales declaration missing or duplicated: '+name);
  return code.slice(found[0].start,found[0].end);
 }).join('\n');
 const output=join(folder,'oracle.mjs');
 let api;
 try{
  await build({stdin:{contents:`
   import {DatabaseSync} from 'node:sqlite';
   import {mkdirSync,existsSync,unlinkSync,linkSync,writeFileSync,openSync,closeSync,fsyncSync} from 'node:fs';
   import {randomUUID} from 'node:crypto';import {resolve} from 'node:path';
   import {salesLocationKey} from './lib/sales-location';
   export function makeOracle(directory){
    const process={env:{MOBIUP_DATA_DIR:directory,MOBIUP_DATABASE_ENGINE:'sqlite'}};
    ${declarations}
    return {salesRevision,currentSalesImport,latestSalesImport,latestSalesMonth,salesCoverage,salesCoverageChange,
     salesOriginalPath,importSalesRows,sourceDirectory:directory,
     database:()=>database(),takeDatabase:()=>{const result=database();connection=undefined;return result;},
     query:(sql,values=[])=>database().prepare(sql).all(...values).map(row=>({...row})),
     close:()=>{connection?.close();connection=undefined;}};
   }`,loader:'ts',resolveDir:root},outfile:output,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent'});
  api=(await import(pathToFileURL(output).href)).makeOracle(folder);
  return {api,sourceSha256:createHash('sha256').update(source).digest('hex'),
   async close(){api.close();rmSync(output,{force:true});rmSync(folder,{recursive:true,force:true});}};
 }catch(error){api?.close();rmSync(output,{force:true});rmSync(folder,{recursive:true,force:true});throw error;}
}
