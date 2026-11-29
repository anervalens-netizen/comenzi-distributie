import {build} from 'esbuild';
import {mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

/** Compile only. The caller supplies already verified disposable credentials. */
export async function loadBusinessStorageContract(directory){
  const output=join(resolve(directory),'business-storage-api.mjs');mkdirSync(resolve(directory),{recursive:true,mode:0o700});
  await build({entryPoints:[resolve('tools/business-storage-postgres-entry.ts')],outfile:output,bundle:true,
    platform:'node',format:'esm',packages:'external',logLevel:'silent',
    banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}});
  return import(pathToFileURL(output).href);
}
