import {build} from 'esbuild';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {loadNativeSalesOracle} from './load-business-sales-oracle.mjs';
import {runSalesRepositoryCases} from './business-sales-contract.mjs';

// The optional source root only supplies source bytes; this runner writes exclusively to its temporary directory.
const source=resolve(process.env.BUSINESS_SALES_SOURCE_ROOT||process.cwd());
const folder=mkdtempSync(join(tmpdir(),'business-sales-native-'));
let oracle,fixture,database;
try{
 const output=join(folder,'repository.mjs');
 await build({stdin:{contents:`
  export {SalesRepository} from './lib/sales-repository-async';
  export {SqliteDatabase} from './lib/sql-sqlite';
  export {sqlQuery,safeSqlInteger} from './lib/sql-database';`,resolveDir:source,loader:'ts'},
  outfile:output,bundle:true,platform:'node',format:'esm',packages:'external',logLevel:'silent'});
 const api=await import(pathToFileURL(output).href);
 oracle=await loadNativeSalesOracle(source);fixture=await loadNativeSalesOracle(source);
 database=new api.SqliteDatabase(fixture.api.takeDatabase());
 const repository=new api.SalesRepository('main');
 const result=await runSalesRepositoryCases({api,repository,read:action=>database.read(action),
  write:args=>database.write(tx=>repository.writeRows(tx,args)),oracle:oracle.api,schema:'main'});
 console.log(JSON.stringify({passed:true,engine:'sqlite',native_source_sha256:oracle.sourceSha256,
  checks:result.checks,postgresql_executed:false,final_revision:result.lastRevision}));
}finally{
 await database?.close();await fixture?.close();await oracle?.close();rmSync(folder,{recursive:true,force:true});
}
