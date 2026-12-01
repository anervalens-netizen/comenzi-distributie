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
import {BusinessProjectionPreparing} from './business-projection-budget';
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

async function warmCurrentPostgresLedger() {
  const projection=await getBusinessProjection(),settings=join(projection.directory,'mobiup.sqlite');
  const config=await configuration(settings);
  const status=await requestBusinessReport<ReturnType<typeof warmVodafoneBonusLedger>>(
    'warm-vodafone-bonus',[{...config,scope:null,month:null}],projection);
  if(projection.version!==await businessReportingVersion() ||
      JSON.stringify(config)!==JSON.stringify(await configuration(settings))){
    throw new ActivationPartnerProjectionChanged('Vodafone configuration changed during warmup');
  }
  return status;
}

export async function warmConfiguredVodafoneLedger() {
  if(postgresBusinessEnabled()){
    const deadline=performance.now()+vodafoneReportTimeoutMs;
    // The timer only warms a disposable report. Reopen the current snapshot when
    // another publisher owns the builder or the publication changes mid-read.
    for(;;){
      try{return await warmCurrentPostgresLedger();}
      catch(error){
        if(!(error instanceof BusinessProjectionPreparing || error instanceof ActivationPartnerProjectionChanged)
            || performance.now()+5_000>=deadline)throw error;
        await delay(5_000);
        if(performance.now()>=deadline)throw error;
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
