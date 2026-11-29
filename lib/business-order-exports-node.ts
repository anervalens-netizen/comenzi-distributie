import {closeSync,constants,fstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import seed from '@/resources/seed.json';
import templates from '@/resources/templates.json';
import templateHashes from '@/resources/template-hashes.json';
import {getBusinessRuntime} from './business-runtime-node';
import {NodeOrderExportStorage,type HistoricalOrderExport} from './order-export-storage-node';
import {createOrderExportRenderer} from './order-export-renderer';
import {sqlIdentifier,sqlQuery} from './sql-database';
import type {OrderLimitOptions} from './order-limit-repository-async';
import type {Product} from './types';

export function businessOrderLimitOptions():OrderLimitOptions {
  const {schemas}=getBusinessRuntime();
  const pilotManagerIds=[...new Set([process.env.MOBIUP_ORDER_LIMIT_MANAGER_ID??'',
    ...(process.env.MOBIUP_ORDER_LIMIT_ADDITIONAL_MANAGER_IDS??'').split(',')].map(s=>s.trim()).filter(Boolean))];
  return {applicationSchema:schemas.application,salesSchema:schemas.sales,seedProducts:seed.products as Product[],pilotManagerIds};
}
function configuredPath(name:string):string {
  const value=process.env[name];
  if(!value||!isAbsolute(value)||resolve(value)!==value||realpathSync(value)!==value)throw new Error('An explicit canonical export path is required: '+name);
  return value;
}
function inventory(path:string):{dataGeneration:string;entries:HistoricalOrderExport[]} {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const before=fstatSync(fd,{bigint:true});
    if(!before.isFile()||before.nlink!==BigInt(1)||before.size>BigInt(16*1024*1024)
      ||!([BigInt(0),BigInt(process.getuid!())].includes(before.uid))||(before.mode&BigInt(0o022))!==BigInt(0))throw new Error('Unsafe historical export inventory');
    const bytes=readFileSync(fd),after=fstatSync(fd,{bigint:true});
    if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)throw new Error('Historical export inventory changed');
    const value=JSON.parse(Buffer.from(bytes).toString('utf8'));
    if(value?.format!=='comenzi-export-inventory-v1'||typeof value.dataGeneration!=='string'||!Array.isArray(value.entries)
      ||Object.keys(value).sort().join(',')!=='dataGeneration,entries,format')throw new Error('Invalid historical export inventory');
    return value;
  }finally{closeSync(fd);}
}
let prepared:Promise<NodeOrderExportStorage>|undefined;
export function businessOrderExports():Promise<NodeOrderExportStorage> {
  return prepared??= (async()=>{
    const runtime=getBusinessRuntime(),schema=sqlIdentifier(runtime.schemas.application);
    const root=configuredPath('MOBIUP_ORDER_EXPORT_ROOT'),historicalRoot=configuredPath('MOBIUP_EXPORT_HISTORY_ROOT');
    const history=inventory(configuredPath('MOBIUP_EXPORT_HISTORY_INVENTORY'));
    await runtime.database.read(async tx=>{
      const result=await tx.query(sqlQuery('read','SELECT 1',`SELECT data_generation::text AS generation FROM ${schema}.business_runtime_contract WHERE id=1 AND state='ready'`));
      if(result.rows.length!==1||result.rows[0].generation!==history.dataGeneration)throw new Error('Historical exports belong to another database generation');
    });
    const renderer=createOrderExportRenderer({seedProducts:seed.products as Product[],templates:{
      accesorii:{bytes:Buffer.from(templates.accesorii,'base64'),sha256:templateHashes.accesorii},
      standuri:{bytes:Buffer.from(templates.standuri,'base64'),sha256:templateHashes.standuri},
    }});
    return new NodeOrderExportStorage(runtime.database,businessOrderLimitOptions(),{root,renderer,historical:{root:historicalRoot,inventory:history.entries}});
  })();
}
