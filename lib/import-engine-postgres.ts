import {executePostgresImport} from './business-import-publish';
import {closeBusinessImportRuntime} from './business-import-runtime';
import {closeBusinessRuntime} from './business-runtime-node';
import type {StagedImportRequest} from './business-import-stage';
let input='';for await(const part of process.stdin){input+=part;if(input.length>1024*1024)throw Error('Import input exceeded bound');}
const request=JSON.parse(input) as StagedImportRequest;
try{process.stdout.write(JSON.stringify(await executePostgresImport(request))+'\n');}
catch{
  // The engine can retry an interrupted preview on its existing action. Its
  // reconcile mode establishes that a preview had no publication effect.
  if(request.action==='preview'&&request.job.channel==='mail'){
    process.stdout.write(JSON.stringify({state:'uncertain',error:{code:'mail_preview_retryable',
      message:'Previzualizarea din mail trebuie reluată folosind aceeași operațiune.'}})+'\n');
  }else process.stdout.write(JSON.stringify({state:request.action==='preview'?'failed':'uncertain',error:{
    code:request.action==='preview'?'validation_failed':'reconciliation_required',
    message:request.action==='preview'?'Fișierul, perioada sau drepturile nu au putut fi validate.':'Rezultatul necesită verificare; importul nu a fost reluat.'}})+'\n');
}finally{await closeBusinessImportRuntime();await closeBusinessRuntime();}
