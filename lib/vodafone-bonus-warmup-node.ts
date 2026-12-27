import {warmImportReserve} from './business-import-reserve';
import {statSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {isAbsolute,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseDistributionRules,rulesSetting} from './distribution-rules';
import {parseVodafoneBonusEvidence,vodafoneBonusEvidenceSetting} from './vodafone-bonus-evidence';
import {warmVodafoneBonusLedger} from './vodafone-bonus-node';
import {readVodafoneTopLocationsFile} from './vodafone-top-locations-file';
import {postgresBusinessEnabled} from './business-runtime-node';
import {getBusinessProjection,businessReportingVersion} from './business-projection-node';
import {requestBusinessReport,vodafoneReportTimeoutMs} from './business-report-runtime';
import {VodafoneBonusPreparing} from './vodafone-bonus-preparing';
import {BusinessProjectionPreparing,withinReportDeadline,remainingReportTime} from './business-projection-budget';
import {ActivationPartnerProjectionChanged} from './activation-portfolio';

const calendar=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Bucharest',year:'numeric',month:'2-digit',day:'2-digit'});

async function configuration(path:string) {
  const app=new DatabaseSync(path,{readOnly:true,timeout:500});
  let raw:Map<string,string>;
  try {
    const rows=app.prepare('SELECT key,value FROM settings WHERE key IN (?,?)').all(rulesSetting,vodafoneBonusEvidenceSetting);
    raw=new Map(rows.map(row=>[String(row.key),String(row.value)]));
  } finally {app.close();}
  return {today:calendar.format(new Date()),rules:parseDistributionRules(raw.get(rulesSetting)),
    evidence:parseVodafoneBonusEvidence(raw.get(vodafoneBonusEvidenceSetting)),targets:await readVodafoneTopLocationsFile()};
}

async function warmCurrentPostgresLedger(deadline:number) {
  const projection=await withinReportDeadline(deadline,()=>getBusinessProjection(deadline));
  const settings=join(projection.directory,'mobiup.sqlite');
  const config=await withinReportDeadline(deadline,()=>configuration(settings));
  const status=await requestBusinessReport<ReturnType<typeof warmVodafoneBonusLedger>>(
    'warm-vodafone-bonus',[{...config,scope:null,month:null}],projection,deadline);
  const remaining=remainingReportTime(deadline);
  if(remaining>300_000){
    try{await warmImportReserve(projection,AbortSignal.timeout(remaining-90_000));}
    catch{console.warn('SIM reserve unavailable. Imports will copy the verified projection on demand.');}
  }
  if(projection.version!==await withinReportDeadline(deadline,businessReportingVersion) ||
      JSON.stringify(config)!==JSON.stringify(await withinReportDeadline(deadline,()=>configuration(settings)))){
    throw new ActivationPartnerProjectionChanged('Vodafone configuration changed during warmup');
  }
  remainingReportTime(deadline);
  return status;
}

export async function warmConfiguredVodafoneLedger() {
  if(postgresBusinessEnabled()){
    const deadline=performance.now()+vodafoneReportTimeoutMs;
    // The timer only warms a disposable report. Reopen the current snapshot when
    // another publisher owns the builder or the publication changes mid-read.
    for(;;){
      try{return await warmCurrentPostgresLedger(deadline);}
      catch(error){
        if(!(error instanceof BusinessProjectionPreparing || error instanceof ActivationPartnerProjectionChanged ||
              error instanceof VodafoneBonusPreparing))throw error;
        if(remainingReportTime(deadline)<=5_000)throw Error('Business report deadline exceeded during warmup');
        await delay(5_000);
        remainingReportTime(deadline);
      }
    }
  }
  const directory=process.env.MOBIUP_DATA_DIR,activationDirectory=process.env.MOBIUP_ACTIVATIONS_DIR;
  if (!directory || !isAbsolute(directory) || !activationDirectory || !isAbsolute(activationDirectory)) {
    throw new Error('Configure absolute application and activation data directories');
  }
  const path=join(directory,'mobiup.sqlite'),uid=process.getuid?.();
  if (!uid || statSync(path).uid!==uid) throw new Error('Run as the application database owner');
  const config=await configuration(path);
  const status=warmVodafoneBonusLedger({...config,directory,activationDirectory,scope:null,month:null});
  if (JSON.stringify(config)!==JSON.stringify(await configuration(path))) throw new Error('Vodafone configuration changed during warmup');
  return status;
}
