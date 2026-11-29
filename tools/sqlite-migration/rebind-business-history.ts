import {createHash} from 'node:crypto';
import {BUSINESS_DATABASE_KEYS} from '../../lib/business-runtime';

type OwnerClient={query(text:string,values?:unknown[]):Promise<{rows:Record<string,unknown>[];rowCount?:number|null}>};
export type HistoryRebindProof={targetGeneration:string;manifestSha256:string;sourceCohortSha256:string;
  typedParitySha256:string;sourceLogicalRevision:string;activitySnapshotSha256:string;epoch:string;revision:string};
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');

/** Replace only the two top-level freshness strings. Preserve other JSON bytes,
 * numeric lexemes and nested duplicate keys from the qualified snapshot. */
export function rebindHistorySnapshot(raw:string,expected:string,replacement:string):string{
  const parsed=JSON.parse(raw);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Invalid activity snapshot object');
  let i=raw.indexOf('{')+1;const members=new Map<string,{start:number;end:number}>();
  const whitespace=()=>{while(/\s/.test(raw[i]||'!'))i++;};
  const stringEnd=()=>{i++;while(i<raw.length){if(raw[i]==='\\'){i+=2;continue;}if(raw[i++]==='"')return;}throw Error('Invalid activity JSON string');};
  for(;;){
    whitespace();if(raw[i]==='}')break;
    const keyStart=i;if(raw[i]!=='"')throw Error('Invalid activity JSON key');stringEnd();
    const key=JSON.parse(raw.slice(keyStart,i));whitespace();if(raw[i++]!==':')throw Error('Invalid activity JSON separator');
    whitespace();const start=i;let depth=0;
    while(i<raw.length){
      const c=raw[i];if(c==='"'){stringEnd();continue;}
      if(depth===0&&(c===','||c==='}'))break;
      if(c==='{'||c==='[')depth++;else if(c==='}'||c===']')depth--;i++;
    }
    let end=i;while(/\s/.test(raw[end-1]||'!'))end--;
    if(members.has(key))throw Error('Ambiguous top-level activity metadata');members.set(key,{start,end});
    if(raw[i]===','){i++;continue;}if(raw[i]==='}')break;throw Error('Unterminated activity metadata');
  }
  const logical=members.get('sourceLogicalRevision'),generation=members.get('sourceGeneration');
  if(!logical||!generation||JSON.parse(raw.slice(logical.start,logical.end))!==expected
    ||typeof JSON.parse(raw.slice(generation.start,generation.end))!=='string')throw Error('Captured activity is not fresh for its history source');
  let output=raw;
  for(const span of [logical,generation].sort((a,b)=>b.start-a.start))output=output.slice(0,span.start)+JSON.stringify(replacement)+output.slice(span.end);
  return output;
}

/** Owner-only initial adoption AFTER exact source/target parity. Caller owns an
 * explicit transaction and retains the independently verified proof documents.
 * This function never marks the candidate READY and never rebuilds stale data. */
export async function rebindCapturedHistory(client:OwnerClient,proof:HistoryRebindProof){
  for(const digest of [proof.manifestSha256,proof.sourceCohortSha256,proof.typedParitySha256,proof.activitySnapshotSha256])
    if(!/^[a-f0-9]{64}$/.test(digest))throw Error('Missing verified history adoption proof');
  if(!/^[a-f0-9]{32}$/.test(proof.epoch)||!/^(0|[1-9][0-9]*)$/.test(proof.revision)
    ||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(proof.targetGeneration))throw Error('Invalid history adoption generation');
  const marker=proof.sourceLogicalRevision.split(':');
  if(marker.length!==5||marker[2]!==proof.epoch||marker[3]!==proof.revision
    ||[marker[0],marker[1],marker[4]].some(value=>!/^(0|[1-9][0-9]*)$/.test(value)))throw Error('Captured history identity differs');
  const pinned=await client.query('SELECT pg_catalog.pg_current_xact_id()::text AS transaction_id,pg_catalog.pg_advisory_xact_lock(1129270605,1)');
  const result=await client.query(`SELECT pg_catalog.pg_current_xact_id()::text AS transaction_id,c.state,c.contract_version,c.schema_names,c.data_generation,
    h.epoch,h.revision::text AS revision,m.manifest_sha256 FROM application.business_runtime_contract c
    CROSS JOIN history.history_revision h CROSS JOIN application.business_storage_manifest m
    WHERE c.id=1 AND h.id=1 AND m.id=1 FOR UPDATE OF c,h,m`);
  const row=result.rows[0];
  if(result.rows.length!==1||!pinned.rows[0]?.transaction_id||row.transaction_id!==pinned.rows[0].transaction_id
    ||row.state!=='loading'||row.contract_version!=='comenzi-business-pg-v1'
    ||row.schema_names!==BUSINESS_DATABASE_KEYS.join(',')||row.data_generation!==proof.targetGeneration
    ||row.epoch!==proof.epoch||row.revision!==proof.revision||row.manifest_sha256!==proof.manifestSha256)throw Error('History adoption target preconditions differ');
  const snapshot=await client.query("SELECT value FROM partner_activity.meta WHERE key='snapshot' FOR UPDATE");
  const raw=snapshot.rows[0]?.value;
  if(snapshot.rows.length!==1||typeof raw!=='string'||sha(raw)!==proof.activitySnapshotSha256)throw Error('Activity snapshot differs from captured parity proof');
  const logical=JSON.stringify(['postgresql',proof.targetGeneration,'history',proof.epoch,proof.revision,'history-schema-v1']);
  const rebound=rebindHistorySnapshot(raw,proof.sourceLogicalRevision,logical);
  const update=await client.query("UPDATE partner_activity.meta SET value=$1 WHERE key='snapshot' AND value=$2",[rebound,raw]);
  if(update.rowCount!==1)throw Error('Activity metadata adoption lost its precondition');
  return {format:'comenzi-history-adoption-v1',targetGeneration:proof.targetGeneration,
    sourceCohortSha256:proof.sourceCohortSha256,typedParitySha256:proof.typedParitySha256,
    previousSnapshotSha256:proof.activitySnapshotSha256,newSnapshotSha256:sha(rebound),logicalGeneration:logical,
    changedTable:'partner_activity.meta',changedKey:'snapshot',changedFields:['sourceLogicalRevision','sourceGeneration'],ready:false};
}
