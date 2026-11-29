import {db,fail} from './server';
import {parseDistributionRules,rulesSetting,type DistributionRules} from './distribution-rules';
import {sqlQuery} from './sql-database';
export async function readDistributionRules():Promise<DistributionRules|null>{
 const stored=await db().prepare(sqlQuery('read','SELECT value FROM settings WHERE key=?','SELECT value FROM application.settings WHERE key=$1')).bind(rulesSetting).first<{value:string}>();
 if(!stored)return null;
 try{return parseDistributionRules(stored.value);}catch{fail(503,'Configurația proiectelor necesită verificare.');}
}
