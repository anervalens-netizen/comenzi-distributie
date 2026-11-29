import { randomUUID } from 'node:crypto';
import {sqliteJsonValue,postgresFirstJsonMember} from './business-json-read';
import type {ImportAuthorization} from './import-write-authorization';
import {safeSqlInteger,sqlIdentifier,sqlQuery,type SqlReader,type SqlQuery,type SqlValue,type SqlRow} from './sql-database';
import { managerAiInputContextLead, type ManagerAiPreparedArtifact } from './manager-ai-media';
import { managerAiAttachmentLimits } from './manager-ai-media-contract';
import { defaultManagerAiModel, type ManagerAiModel } from './manager-ai';
import type {
  ManagerAiArtifact, ManagerAiChatEvent, ManagerAiChatMessage, ManagerAiConversation,
  ManagerAiEffort, ManagerAiRunState, ManagerAiSubmissionStatus,
} from './manager-ai-chat-contract';
import {parsePresentation, type ManagerPresentation} from './manager-ai-presentation';
export class AiChatStoreError extends Error {constructor(readonly status:number,message:string){super(message);this.name='AiChatStoreError';}}
function fail(status:number,message:string):never {throw new AiChatStoreError(status,message);}

export type AiAccount = { auth:ImportAuthorization; owner:string; scopeRevision:number };
type Run = {
  id:string; account_id:string; attempt_id:string; scope_key:string; token_hash:string; state:ManagerAiRunState;
  processed_order_key:number|null; terminal_message_id:string|null; control_id:string|null;
};
type Submission = {
  id:string; order_key:number; mode:'turn'|'steer'; message_id:string; digest:string; context:string;
  run_id:string;
};
type RunOptions = { model:ManagerAiModel; effort:ManagerAiEffort };
type Submit = {
  id:string; digest:string; text:string; context:string; scopeKey:string; files:readonly ManagerAiPreparedArtifact[];
  model:ManagerAiModel|null; effort:ManagerAiEffort|null;
};
type MessageRow = Omit<ManagerAiChatMessage,'attachments' | 'has_presentation'> & {attachments:string; has_presentation?:number};
// Only a live producer can extend its lease. A crashed worker releases capacity on expiry.
const runLeaseMs=190_000;
export const managerAiLeaseHeartbeatMs=30_000;
const maxMessages=500;
const maxGlobalRuns=4;
const ownerArtifactLimit=100*1024*1024;
const globalArtifactLimit=512*1024*1024;

const now=()=>new Date().toISOString();
export type AiChatTransaction=Readonly<{tx:SqlReader;queries:ReturnType<typeof chatQueries>}>;
export function aiChatTransaction(tx:SqlReader,schema:string):AiChatTransaction {return {tx,queries:chatQueries(schema)};}
function decode(row:SqlRow):SqlRow {
  const result={...row};
  if('text_json' in result){result.text=sqliteJsonValue(result.text_json as string|null) as SqlRow[string];delete result.text_json;}
  for(const key of ['ordinal','ord','total','recent','files','position','sequence','expires_at','processed_order_key','order_key']){
    if(key in result&&result[key]!==null)result[key]=safeSqlInteger(result[key]);
  }
  if('bytes' in result&&!(result.bytes instanceof Uint8Array))result.bytes=safeSqlInteger(result.bytes);
  if('has_presentation' in result)result.has_presentation=typeof result.has_presentation==='boolean'?Number(result.has_presentation):safeSqlInteger(result.has_presentation);
  return result;
}
async function one<T>(db:AiChatTransaction,query:SqlQuery,...args:SqlValue[]):Promise<T|undefined>{
  const row=(await db.tx.query(query,args)).rows[0];return row?decode(row) as T:undefined;
}
async function many<T>(db:AiChatTransaction,query:SqlQuery,...args:SqlValue[]):Promise<T[]>{
  return (await db.tx.query(query,args)).rows.map(row=>decode(row) as T);
}
async function run(db:AiChatTransaction,query:SqlQuery,...args:SqlValue[]){return db.tx.query(query,args);}

export async function readAiConversation(db:AiChatTransaction,owner:string,id:string) {
  const item=(await one<ManagerAiConversation>(db,db.queries.q0,id,owner));
  if (!item) fail(404,'Conversația nu a fost găsită.');
  return item;
}

export async function listAiConversations(db:AiChatTransaction,owner:string,limit:number,offset:number) {
  return (await many<ManagerAiConversation>(db,db.queries.q1,owner,limit,offset));
}

export async function createAiConversation(db:AiChatTransaction,owner:string,effort:ManagerAiEffort) {
  // The caller holds the database writer lock. Admission and inserts are atomic.
  const time=now();
  const cutoff=new Date(Date.now()-30*24*60*60*1000).toISOString();
  // Reclaim abandoned drafts only. Preserve every conversation containing user work.
  (await run(db,db.queries.q2,cutoff));
  const recent=new Date(Date.now()-60_000).toISOString();
  const usage=(await one<{total:number; recent:number}>(db,db.queries.q3,recent,owner))!;
  if(usage.recent>=12)return new AiChatStoreError(429,'Ai creat mai multe conversații într-un minut. Reîncearcă peste un minut.');
  if(usage.total>=1000)return new AiChatStoreError(409,'Spațiul disponibil pentru conversațiile acestui cont este plin.');
  if((await one<{total:number}>(db,db.queries.q4))!.total>=10000)
    return new AiChatStoreError(503,'Spațiul disponibil pentru conversații este plin.');
  const id=randomUUID();
  (await run(db,db.queries.q5,id,owner,'Sesiune nouă',effort,time,time));
  return (await readAiConversation(db,owner,id));
}

function nativeMedia(file:{mime_type:string}) {
  return file.mime_type==='application/pdf'||file.mime_type.startsWith('image/');
}

type StoredAttachment = ManagerAiArtifact & {reportCard?: import('./manager-ai-report-card').ReportCardData};

function publicAttachment({reportCard,...metadata}:StoredAttachment):ManagerAiArtifact {
  return reportCard && !metadata.removed ? {...metadata,has_report_card:true} : metadata;
}

function message(row:MessageRow):ManagerAiChatMessage {
  const {has_presentation, ...fields} = row;
  return {...fields,...(has_presentation ? {has_presentation:true as const} : {}),attachments:(JSON.parse(row.attachments) as StoredAttachment[]).map(publicAttachment)};
}

export async function listAiMessages(db:AiChatTransaction,id:string,limit:number,before:number) {
  const rows=(await many<MessageRow>(db,db.queries.q6,id,before,limit+1));
  return {items:rows.slice(0,limit).reverse().map(message),has_more:rows.length>limit};
}

async function addEvent(db:AiChatTransaction,runId:string,event:ManagerAiChatEvent) {
  (await run(db,db.queries.q7,runId,JSON.stringify(event),runId));
}

async function insertArtifacts(db:AiChatTransaction,owner:string,conversationId:string,files:readonly ManagerAiPreparedArtifact[]):Promise<StoredAttachment[]> {
  if(!files.length)return [];
  const bytes=files.reduce((sum,file)=>sum+file.bytes.byteLength,0);
  const ownerTotal=(await one<{total:number}>(db,db.queries.q8,owner))!.total;
  const globalTotal=(await one<{total:number}>(db,db.queries.q9))!.total;
  if(ownerTotal+bytes>ownerArtifactLimit||globalTotal+bytes>globalArtifactLimit) fail(413,'Spațiul disponibil pentru fișiere AI este plin.');
  const time=now();
  const result:StoredAttachment[]=[];
  for(const file of files){
    const id=randomUUID();
    (await run(db,db.queries.q10,id,conversationId,owner,file.filename,file.mime_type,file.kind,file.bytes.byteLength,file.bytes,time));
    result.push({id,...(file.reportCard?{reportCard:file.reportCard}:{}),filename:file.filename,mime_type:file.mime_type,kind:file.kind,size_bytes:file.bytes.byteLength,created_at:time,
      download_url:`/api/manager-ai/conversations/${conversationId}/artifacts/${id}`});
  }
  return result;
}

export async function getAiArtifact(db:AiChatTransaction,owner:string,conversationId:string,id:string) {
  const item=(await one<Pick<ManagerAiPreparedArtifact,'filename'|'mime_type'|'bytes'>>(db,db.queries.q11,id,conversationId,owner));
  if(!item) {
    const link=(await findAiArtifactLink(db,owner,conversationId,id));
    if(link&&link.artifacts[link.position].removed)fail(410,'Fișierul a fost șters.');
    fail(404,'Fișierul nu a fost găsit.');
  }
  return item;
}

async function findAiArtifactLink(db:AiChatTransaction,owner:string,conversationId:string,id:string) {
  const link=(await one<{id:string;attachments:string;position:number}>(db,db.queries.q12,conversationId,owner,id));
  return link&&{id:link.id,position:link.position,artifacts:JSON.parse(link.attachments) as StoredAttachment[]};
}

export async function getAiReportCard(db:AiChatTransaction,owner:string,conversationId:string,id:string,scopeKey:string) {
  const link=(await findAiArtifactLink(db,owner,conversationId,id));
  const entry=link?.artifacts[link.position];
  if(entry?.removed)fail(410,'Fișierul a fost șters.');
  if(!link||entry?.kind!=='output'||!entry.reportCard)fail(404,'Fișa raportului nu este disponibilă.');
  const result=(await one<{scope_key:string}>(db,db.queries.q13,conversationId,link.id));
  if(result?.scope_key!==scopeKey)fail(403,'Deschide fișa în selecția în care a fost generat raportul.');
  return entry.reportCard;
}

export async function getAiPresentation(db:AiChatTransaction, owner:string, conversationId:string, id:string, scopeKey:string) {
  const row=(await one<{body:string;scope_key:string}>(db,db.queries.q14,id,conversationId,owner));
  if(!row) fail(404,'Fișa nu a fost găsită.');
  if(row.scope_key!==scopeKey) fail(403,'Deschide fișa în selecția în care a fost creată.');
  const data=parsePresentation(row.body);
  if(!data) fail(422,'Fișa nu mai este disponibilă.');
  return data;
}

async function removeAiInputExcerpt(db:AiChatTransaction,messageId:string,artifacts:ManagerAiArtifact[],id:string) {
  const submission=(await one<{context:string}>(db,db.queries.q15,messageId));
  if(!submission)return;
  const context=submission.context,start=context.indexOf(managerAiInputContextLead+'\n');
  if(start<0)return;
  const inputFiles=artifacts.filter(file=>file.kind==='input'&&!file.removed&&!nativeMedia(file));
  const excerptIndex=inputFiles.findIndex(file=>file.id===id);
  if(excerptIndex<0)return;
  const excerpts=context.slice(start+managerAiInputContextLead.length+1).split('\n');
  const remaining=excerpts.length===inputFiles.length?excerpts.filter((_,index)=>index!==excerptIndex):[];
  const inherited=context.slice(0,start).trimEnd();
  const updated=[inherited,remaining.length&&managerAiInputContextLead+'\n'+remaining.join('\n')].filter(Boolean).join('\n\n');
  (await run(db,db.queries.q16,updated,messageId));
}

export async function removeAiArtifact(db:AiChatTransaction,owner:string,conversationId:string,id:string) {
  const link=(await findAiArtifactLink(db,owner,conversationId,id));
  if(!link)fail(404,'Fișierul nu a fost găsit.');
  const existing=link.artifacts[link.position];
  if(existing.removed)return existing;
  // Follow-up analysis can still use input files from earlier turns in the conversation.
  if(existing.kind==='input'&&(await one(db,db.queries.q17,conversationId,Date.now()))) {
    fail(409,'Oprește analiza din această sesiune înainte de a șterge fișierele de intrare.');
  }
  if(existing.kind==='input'&&!nativeMedia(existing))(await removeAiInputExcerpt(db,link.id,link.artifacts,id));
  const {reportCard:_reportCard,...metadata}=existing;
  const removed={...metadata,removed:true as const};
  link.artifacts[link.position]=removed;
  (await run(db,db.queries.q18,id,conversationId,owner));
  (await run(db,db.queries.q19,JSON.stringify(link.artifacts),link.id));
  return removed;
}

async function addMessage(db:AiChatTransaction,owner:string,conversationId:string,role:'user'|'assistant',text:string,files:readonly ManagerAiPreparedArtifact[],status:ManagerAiChatMessage['status']='complete',id:string=randomUUID()) {
  const ordinal=(await one<{ordinal:number}>(db,db.queries.q20,conversationId))!.ordinal;
  if(ordinal>maxMessages) fail(409,'Conversația a atins limita de mesaje.');
  const created_at=now(),attachments=(await insertArtifacts(db,owner,conversationId,files));
  (await run(db,db.queries.q21,id,conversationId,ordinal,role,text,status,created_at,JSON.stringify(attachments)));
  (await run(db,db.queries.q22,created_at,conversationId));
  return {id,ordinal,role,text,status,created_at,attachments:attachments.map(publicAttachment)};
}

async function getRun(db:AiChatTransaction,id:string) {
  const row=(await one<Run&{expires_at:number}>(db,db.queries.q23,id));
  if(!row) fail(404,'Analiza nu a fost găsită.');
  return row.state==='running'&&row.expires_at<=Date.now()?{...row,state:'interrupted' as const}:row;
}

async function getSubmission(db:AiChatTransaction,conversationId:string,id:string) {
  return (await one<Submission>(db,db.queries.q24,conversationId,id));
}

async function getRunOptions(db:AiChatTransaction,runId:string) {
  return (await one<RunOptions>(db,db.queries.q25,runId));
}

function validateRunEffort(model:ManagerAiModel,effort:ManagerAiEffort) {
  if(model==='gpt-6.2-sol'&&effort==='none')fail(400,'Sol 6.2 necesită un nivel de analiză de cel puțin low.');
}

function submissionStatus(id:string,r?:Run,submission?:Submission):ManagerAiSubmissionStatus {
  return {
    submission_id:id,state:r?.state??'unseen', mode:submission?.mode??null,order_key:submission?.order_key??null,
    run_id:r?.id??null,attempt_id:r?.attempt_id??null,run_state:r?.state??null,
    processed_order_key:r?.processed_order_key??null,terminal_message_id:r?.terminal_message_id??null,
  };
}

export async function aiSubmissionStatus(db:AiChatTransaction,conversationId:string,id:string) {
  const submission=(await getSubmission(db,conversationId,id));
  return submissionStatus(id,submission&&(await getRun(db,submission.run_id)),submission);
}

export async function renewAiRunLease(db:AiChatTransaction, conversationId:string, runId:string, attemptId:string) {
  const time=Date.now();
  return (await run(db,db.queries.q26,
    time+runLeaseMs,conversationId,runId,attemptId,time)).changes===1;
}

// Persist only a generic failure for the same producer. The caller holds the
// conversation transaction and has freshly checked session, profile and scope.
export async function failAiLeaseRenewal(db:AiChatTransaction, account:AiAccount, conversationId:string, runId:string, attemptId:string) {
  const row=(await one<{ord:number}>(db,db.queries.q27,runId,attemptId,conversationId,account.auth.userId,account.auth.tokenHash,Date.now()));
  if(row)(await endAiRun(db,account.owner,conversationId,runId,row.ord,{
    failed:true,files:[],text:'Analiza s-a întrerupt deoarece aplicația nu a putut confirma că execuția este activă. Poți relua cererea.',
  }));
}

export async function expireAiRuns(db:AiChatTransaction) {
  const time=Date.now();
  (await run(db,db.queries.q28,time));
  // Durable messages remain available after short-lived stream fragments are discarded.
  (await run(db,db.queries.q29,time-30*60*1000));
}

export async function beginAiSubmission(db:AiChatTransaction,account:AiAccount,conversationId:string,mode:'turn'|'steer',input:Submit) {
  (await expireAiRuns(db));
  const previous=(await getSubmission(db,conversationId,input.id));
  if(previous) {
    if(previous.digest!==input.digest||previous.mode!==mode) fail(409,'Identificatorul trimiterii este folosit de alt mesaj.');
    const existing=(await one<MessageRow>(db,db.queries.q30,previous.message_id))!;
    return {created:false,message:message(existing),status:submissionStatus(input.id,(await getRun(db,previous.run_id)),previous)};
  }
  if((await one(db,db.queries.q31,input.id)))fail(409,'Identificatorul trimiterii este folosit de alt mesaj.');
  const active=(await one<Run>(db,db.queries.q32,conversationId));
  const last=(await one<{ordinal:number}>(db,db.queries.q33,conversationId))!.ordinal;
  if(last>=maxMessages-1) fail(409,'Conversația a atins limita de mesaje.');
  let runId=active?.id;
  let effectiveEffort=input.effort??'low';
  if(mode==='turn') {
    const model=input.model??defaultManagerAiModel;
    validateRunEffort(model,effectiveEffort);
    if((await one(db,db.queries.q34,account.auth.userId))) fail(409,'O analiză este deja în curs pentru contul tău.');
    if((await one<{total:number}>(db,db.queries.q35))!.total>=maxGlobalRuns) fail(503,'Toate sesiunile AI sunt ocupate.');
    runId=randomUUID();
    (await run(db,db.queries.q36,
      runId,randomUUID(),conversationId,account.auth.userId,input.scopeKey,account.auth.tokenHash,'running',Date.now()+runLeaseMs));
    (await run(db,db.queries.q37,runId,model,effectiveEffort));
  } else {
    if(!active||active.scope_key!==input.scopeKey||active.token_hash!==account.auth.tokenHash) fail(409,'Nu există o analiză activă în această sesiune și selecție.');
    const options=(await getRunOptions(db,active.id));
    if(!options) fail(409,'Această analiză a pornit într-o versiune anterioară. Trimite o analiză nouă pentru a schimba nivelul de analiză.');
    if(input.model&&options.model!==input.model)fail(409,'Păstrează modelul analizei active pentru a trimite o instrucțiune suplimentară.');
    effectiveEffort=input.effort??options.effort;
    validateRunEffort(options.model,effectiveEffort);
    if((await one<{total:number}>(db,db.queries.q38,active.id))!.total>=8) fail(409,'Analiza are prea multe instrucțiuni suplimentare.');
    if(input.files.some(nativeMedia)) {
      const used=(await one<{bytes:number;files:number}>(db,db.queries.q39,active.id))!;
      const media=input.files.filter(nativeMedia);
      if(used.bytes+media.reduce((sum,file)=>sum+file.bytes.byteLength,0)>managerAiAttachmentLimits.maxTotalBytes||
        used.files+media.length>managerAiAttachmentLimits.maxFiles)fail(413,'Fișierele din întreaga analiză depășesc limita admisă.');
    }
    (await run(db,db.queries.q40,effectiveEffort,active.id));
  }
  const userMessage=(await addMessage(db,account.owner,conversationId,'user',input.text,input.files,'complete',input.id));
  (await run(db,db.queries.q41,input.id,conversationId,runId!,userMessage.id,userMessage.ordinal,mode,input.digest,input.context));
  if (last===0) (await run(db,db.queries.q42,input.text.replace(/\s+/g,' ').slice(0,64)||input.files[0]?.filename||'Sesiune nouă',effectiveEffort,conversationId));
  const status=(await aiSubmissionStatus(db,conversationId,input.id));
  (await addEvent(db,runId!,{type:'submission_status',...status}));
  (await addEvent(db,runId!,{type:'user_message',message:userMessage}));
  if(mode==='steer') (await addEvent(db,runId!,{type:'reset'}));
  return {created:true,message:userMessage,status};
}

async function collectSandboxFiles(db:AiChatTransaction,owner:string,conversationId:string,scopeKey:string,messages:ManagerAiChatMessage[]) {
  const {maxFiles,maxTotalBytes}=managerAiAttachmentLimits;
  const artifactIds=new Set<string>(),files:ManagerAiPreparedArtifact[]=[];
  let total=0;
  for(const message of messages.toReversed()){
    if(!message.attachments.length)continue;
    const run=(await one<{scope_key:string}>(db,db.queries.q43,message.id,conversationId,message.id,conversationId));
    if(run?.scope_key!==scopeKey)continue;
    for(const entry of message.attachments){
      if(files.length>=maxFiles)return files;
      if(entry.removed||total+entry.size_bytes>maxTotalBytes||artifactIds.has(entry.id))continue;
      const file=(await getAiArtifact(db,owner,conversationId,entry.id));
      files.push({...file,kind:'input'});
      artifactIds.add(entry.id);
      total+=file.bytes.byteLength;
    }
  }
  return files;
}

export async function aiRunInputs(db:AiChatTransaction,owner:string,conversationId:string,runId:string,includeSandboxFiles=false) {
  const r=(await getRun(db,runId));
  const messages=(await listAiMessages(db,conversationId,24,Number.MAX_SAFE_INTEGER)).items.filter(m=>m.status==='complete');
  const recent:{role:ManagerAiChatMessage['role'];content:string;context:string;ordinal:number;attachments:ManagerAiArtifact[]}[]=[];
  for(const m of messages){
    const input=(await one<{context:string}>(db,db.queries.q15,m.id));
    recent.push({role:m.role,content:m.text,context:input?.context||'',ordinal:m.ordinal,attachments:m.attachments});
  }
  const current=(await one<{ord:number}>(db,db.queries.q44,runId))!.ord;
  const files:{ordinal:number;file:ManagerAiPreparedArtifact}[]=[];
  let bytes=0;
  // Prefer current-turn attachments, then preserve recent image/PDF context
  // for follow-up questions within the same authorized conversation.
  const newestFirst=recent.toReversed();
  const ordered=[...newestFirst.filter(m=>m.ordinal>=current),...newestFirst.filter(m=>m.ordinal<current)];
  for(const m of ordered) for(const attachment of m.attachments) {
    if(attachment.kind!=='input'||attachment.removed||!nativeMedia(attachment)||files.length>=managerAiAttachmentLimits.maxFiles||
      bytes+attachment.size_bytes>managerAiAttachmentLimits.maxTotalBytes)continue;
    bytes+=attachment.size_bytes;
    files.push({ordinal:m.ordinal,file:{...(await getAiArtifact(db,owner,conversationId,attachment.id)),kind:'input'}});
  }
  const order=(await one<{ord:number}>(db,db.queries.q45,runId))!.ord;
  const sandboxFiles=includeSandboxFiles?(await collectSandboxFiles(db,owner,conversationId,r.scope_key,messages)):[];
  return {r,recent,order,files,sandboxFiles,options:(await getRunOptions(db,runId))};
}

export async function aiRunEvent(db:AiChatTransaction,runId:string,order:number,event:ManagerAiChatEvent) {
  const r=(await getRun(db,runId));
  const latest=(await one<{ord:number}>(db,db.queries.q45,runId))!.ord;
  if(r.state!=='running'||latest!==order) return false;
  (await addEvent(db,runId,event));
  return true;
}

export async function endAiRun(db:AiChatTransaction,owner:string,conversationId:string,runId:string,order:number,result:{text:string;files:readonly ManagerAiPreparedArtifact[];failed:boolean;presentation?:ManagerPresentation}) {
  const r=(await getRun(db,runId));
  const latest=(await one<{ord:number}>(db,db.queries.q45,runId))!.ord;
  if(r.state!=='running'||latest!==order) return r.state==='running'?'retry':'closed';
  // No nested savepoint or swallowed failure: the supplied writer transaction
  // rolls back the message, attachments, presentation, run and event together.
  const terminal:ManagerAiChatMessage=await addMessage(db,owner,conversationId,'assistant',result.text,result.files,result.failed?'error':'complete');
  if (result.presentation && !result.failed) {
    (await run(db,db.queries.q46,terminal.id,JSON.stringify(result.presentation)));
    terminal.has_presentation=true;
  }
  (await run(db,db.queries.q47,
    result.failed?'error':'complete',order,terminal.id,runId));
  (await addEvent(db,runId,result.failed?{type:'error',message:terminal.text}:{type:'complete',message:terminal}));
  return 'closed';
}

export async function stopAiRun(db:AiChatTransaction,account:AiAccount,conversationId:string,runId:string,attemptId:string,controlId:string) {
  const r=(await getRun(db,runId));
  if(!(await one(db,db.queries.q48,runId,conversationId))||r.attempt_id!==attemptId||r.account_id!==account.auth.userId) fail(409,'Sesiunea sau analiza s-a modificat.');
  if(r.control_id===controlId) {
    const terminal=r.terminal_message_id&&(await readAiMessage(db,conversationId,r.terminal_message_id));
    return {state:r.state,message:terminal||undefined};
  }
  if(r.state!=='running') fail(409,'Analiza nu mai rulează.');
  const partial=(await many<{text:string}>(db,db.queries.q49,runId,runId)).map(event=>event.text).join('');
  const terminal=(await addMessage(db,account.owner,conversationId,'assistant',partial.trim()?partial:'Analiza a fost oprită.',[],'stopped'));
  (await run(db,db.queries.q50,controlId,terminal.id,runId));
  (await addEvent(db,runId,{type:'stopped',message:terminal}));
  return {state:'stopped' as const,message:terminal};
}

async function readAiMessage(db:AiChatTransaction,conversationId:string,id:string) {
  const row=(await one<MessageRow>(db,db.queries.q51,conversationId,id));
  return row&&message(row);
}

export async function readAiEvents(db:AiChatTransaction,conversationId:string,id:string,after:number) {
  const status=(await aiSubmissionStatus(db,conversationId,id));
  if(!status.run_id) fail(404,'Analiza nu a fost găsită.');
  const events:{sequence:number;event:ManagerAiChatEvent}[]=[];
  for(const {sequence,data} of await many<{sequence:number;data:string}>(db,db.queries.q52,status.run_id,after)){
    const event=JSON.parse(data) as ManagerAiChatEvent;
    if((event.type==='user_message'||event.type==='complete')&&event.message.attachments.length) {
      // Historical deliveries keep their sequence and use the current file availability.
      event.message=(await readAiMessage(db,conversationId,event.message.id))??event.message;
    }
    events.push({sequence,event});
  }
  const terminal=status.terminal_message_id?(await readAiMessage(db,conversationId,status.terminal_message_id)):undefined;
  return {status,events,terminal};
}

function chatQueries(schema:string){
  const s=sqlIdentifier(schema);
  return {
    q0:sqlQuery('read',`SELECT id,title,effort,created_at,updated_at FROM ${s}.manager_ai_conversations WHERE id=? AND owner=?`,
      `SELECT id,title,effort,created_at,updated_at FROM ${s}.manager_ai_conversations WHERE id=$1 AND owner=$2`),
    q1:sqlQuery('read',`SELECT id,title,effort,created_at,updated_at FROM ${s}.manager_ai_conversations WHERE owner=? ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?`,
      `SELECT id,title,effort,created_at,updated_at FROM ${s}.manager_ai_conversations WHERE owner=$1 ORDER BY updated_at DESC,id DESC LIMIT $2 OFFSET $3`),
    q2:sqlQuery('write',`DELETE FROM ${s}.manager_ai_conversations WHERE id IN (
    SELECT c.id FROM ${s}.manager_ai_conversations c WHERE c.updated_at<? AND c.title='Sesiune nouă'
    AND NOT EXISTS (SELECT 1 FROM ${s}.manager_ai_messages m WHERE m.conversation_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM ${s}.manager_ai_runs r WHERE r.conversation_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM ${s}.manager_ai_artifacts a WHERE a.conversation_id=c.id)
    ORDER BY c.updated_at LIMIT 64)`,
      `DELETE FROM ${s}.manager_ai_conversations WHERE id IN (
    SELECT c.id FROM ${s}.manager_ai_conversations c WHERE c.updated_at<$1 AND c.title='Sesiune nouă'
    AND NOT EXISTS (SELECT 1 FROM ${s}.manager_ai_messages m WHERE m.conversation_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM ${s}.manager_ai_runs r WHERE r.conversation_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM ${s}.manager_ai_artifacts a WHERE a.conversation_id=c.id)
    ORDER BY c.updated_at LIMIT 64)`),
    q3:sqlQuery('read',`SELECT count(*) total,
    count(CASE WHEN created_at>=? THEN 1 END) recent FROM ${s}.manager_ai_conversations WHERE owner=?`,
      `SELECT count(*) total,
    count(CASE WHEN created_at>=$1 THEN 1 END) recent FROM ${s}.manager_ai_conversations WHERE owner=$2`),
    q4:sqlQuery('read',`SELECT count(*) total FROM ${s}.manager_ai_conversations`,
      `SELECT count(*) total FROM ${s}.manager_ai_conversations`),
    q5:sqlQuery('write',`INSERT INTO ${s}.manager_ai_conversations VALUES(?,?,?,?,?,?)`,
      `INSERT INTO ${s}.manager_ai_conversations VALUES($1,$2,$3,$4,$5,$6)`),
    q6:sqlQuery('read',`SELECT id,ordinal,role,text,status,created_at,attachments, EXISTS(SELECT 1 FROM ${s}.manager_ai_presentations p WHERE p.message_id=${s}.manager_ai_messages.id) has_presentation FROM ${s}.manager_ai_messages WHERE conversation_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?`,
      `SELECT id,ordinal,role,text,status,created_at,attachments, EXISTS(SELECT 1 FROM ${s}.manager_ai_presentations p WHERE p.message_id=${s}.manager_ai_messages.id) has_presentation FROM ${s}.manager_ai_messages WHERE conversation_id=$1 AND ordinal<$2 ORDER BY ordinal DESC LIMIT $3`),
    q7:sqlQuery('write',`INSERT INTO ${s}.manager_ai_events SELECT ?,COALESCE(MAX(sequence),0)+1,? FROM ${s}.manager_ai_events WHERE run_id=?`,
      `INSERT INTO ${s}.manager_ai_events SELECT $1,COALESCE(MAX(sequence),0)+1,$2 FROM ${s}.manager_ai_events WHERE run_id=$3`),
    q8:sqlQuery('read',`SELECT COALESCE(SUM(size_bytes),0) total FROM ${s}.manager_ai_artifacts WHERE owner=?`,
      `SELECT COALESCE(SUM(size_bytes),0) total FROM ${s}.manager_ai_artifacts WHERE owner=$1`),
    q9:sqlQuery('read',`SELECT COALESCE(SUM(size_bytes),0) total FROM ${s}.manager_ai_artifacts`,
      `SELECT COALESCE(SUM(size_bytes),0) total FROM ${s}.manager_ai_artifacts`),
    q10:sqlQuery('write',`INSERT INTO ${s}.manager_ai_artifacts VALUES(?,?,?,?,?,?,?,?,?)`,
      `INSERT INTO ${s}.manager_ai_artifacts VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`),
    q11:sqlQuery('read',`SELECT filename,mime_type,bytes FROM ${s}.manager_ai_artifacts WHERE id=? AND conversation_id=? AND owner=?`,
      `SELECT filename,mime_type,bytes FROM ${s}.manager_ai_artifacts WHERE id=$1 AND conversation_id=$2 AND owner=$3`),
    q12:sqlQuery('read',`SELECT m.id,m.attachments,a.key position
    FROM ${s}.manager_ai_conversations AS c JOIN ${s}.manager_ai_messages AS m ON m.conversation_id=c.id
    JOIN json_each(m.attachments) AS a
    WHERE c.id=? AND c.owner=? AND json_extract(a.value,'$.id')=?`,
      `SELECT m.id,m.attachments,(a.ordinality-1) position
    FROM ${s}.manager_ai_conversations AS c JOIN ${s}.manager_ai_messages AS m ON m.conversation_id=c.id
    CROSS JOIN LATERAL json_array_elements(m.attachments::json) WITH ORDINALITY AS a(value,ordinality)
    WHERE c.id=$1 AND c.owner=$2 AND pg_catalog.json_typeof(${postgresFirstJsonMember('a.value','id')})='string' AND (${postgresFirstJsonMember('a.value','id')})#>>'{}'=$3`),
    q13:sqlQuery('read',`SELECT scope_key FROM ${s}.manager_ai_runs WHERE conversation_id=? AND terminal_message_id=?`,
      `SELECT scope_key FROM ${s}.manager_ai_runs WHERE conversation_id=$1 AND terminal_message_id=$2`),
    q14:sqlQuery('read',`SELECT p.body,r.scope_key
    FROM ${s}.manager_ai_presentations p JOIN ${s}.manager_ai_messages m ON m.id=p.message_id
    JOIN ${s}.manager_ai_conversations c ON c.id=m.conversation_id
    JOIN ${s}.manager_ai_runs r ON r.conversation_id=c.id AND r.terminal_message_id=m.id
    WHERE p.message_id=? AND c.id=? AND c.owner=?`,
      `SELECT p.body,r.scope_key
    FROM ${s}.manager_ai_presentations p JOIN ${s}.manager_ai_messages m ON m.id=p.message_id
    JOIN ${s}.manager_ai_conversations c ON c.id=m.conversation_id
    JOIN ${s}.manager_ai_runs r ON r.conversation_id=c.id AND r.terminal_message_id=m.id
    WHERE p.message_id=$1 AND c.id=$2 AND c.owner=$3`),
    q15:sqlQuery('read',`SELECT context FROM ${s}.manager_ai_submissions WHERE message_id=?`,
      `SELECT context FROM ${s}.manager_ai_submissions WHERE message_id=$1`),
    q16:sqlQuery('write',`UPDATE ${s}.manager_ai_submissions SET context=? WHERE message_id=?`,
      `UPDATE ${s}.manager_ai_submissions SET context=$1 WHERE message_id=$2`),
    q17:sqlQuery('read',`SELECT 1 FROM ${s}.manager_ai_runs WHERE conversation_id=? AND state='running' AND expires_at>?`,
      `SELECT 1 FROM ${s}.manager_ai_runs WHERE conversation_id=$1 AND state='running' AND expires_at>$2`),
    q18:sqlQuery('write',`DELETE FROM ${s}.manager_ai_artifacts WHERE id=? AND conversation_id=? AND owner=?`,
      `DELETE FROM ${s}.manager_ai_artifacts WHERE id=$1 AND conversation_id=$2 AND owner=$3`),
    q19:sqlQuery('write',`UPDATE ${s}.manager_ai_messages SET attachments=? WHERE id=?`,
      `UPDATE ${s}.manager_ai_messages SET attachments=$1 WHERE id=$2`),
    q20:sqlQuery('read',`SELECT COALESCE(MAX(ordinal),0)+1 ordinal FROM ${s}.manager_ai_messages WHERE conversation_id=?`,
      `SELECT COALESCE(MAX(ordinal),0)+1 ordinal FROM ${s}.manager_ai_messages WHERE conversation_id=$1`),
    q21:sqlQuery('write',`INSERT INTO ${s}.manager_ai_messages VALUES(?,?,?,?,?,?,?,?)`,
      `INSERT INTO ${s}.manager_ai_messages VALUES($1,$2,$3,$4,$5,$6,$7,$8)`),
    q22:sqlQuery('write',`UPDATE ${s}.manager_ai_conversations SET updated_at=? WHERE id=?`,
      `UPDATE ${s}.manager_ai_conversations SET updated_at=$1 WHERE id=$2`),
    q23:sqlQuery('read',`SELECT * FROM ${s}.manager_ai_runs WHERE id=?`,
      `SELECT * FROM ${s}.manager_ai_runs WHERE id=$1`),
    q24:sqlQuery('read',`SELECT * FROM ${s}.manager_ai_submissions WHERE conversation_id=? AND id=?`,
      `SELECT * FROM ${s}.manager_ai_submissions WHERE conversation_id=$1 AND id=$2`),
    q25:sqlQuery('read',`SELECT model,effort FROM ${s}.manager_ai_run_options WHERE run_id=?`,
      `SELECT model,effort FROM ${s}.manager_ai_run_options WHERE run_id=$1`),
    q26:sqlQuery('write',`UPDATE ${s}.manager_ai_runs SET expires_at=?
    WHERE conversation_id=? AND id=? AND attempt_id=? AND state='running' AND expires_at>?`,
      `UPDATE ${s}.manager_ai_runs SET expires_at=$1
    WHERE conversation_id=$2 AND id=$3 AND attempt_id=$4 AND state='running' AND expires_at>$5`),
    q27:sqlQuery('read',`SELECT MAX(s.order_key) ord FROM ${s}.manager_ai_runs r JOIN ${s}.manager_ai_submissions s ON s.run_id=r.id
    WHERE r.id=? AND r.attempt_id=? AND r.conversation_id=? AND r.account_id=? AND r.token_hash=?
    AND r.state='running' AND r.expires_at>? GROUP BY r.id`,
      `SELECT MAX(s.order_key) ord FROM ${s}.manager_ai_runs r JOIN ${s}.manager_ai_submissions s ON s.run_id=r.id
    WHERE r.id=$1 AND r.attempt_id=$2 AND r.conversation_id=$3 AND r.account_id=$4 AND r.token_hash=$5
    AND r.state='running' AND r.expires_at>$6 GROUP BY r.id`),
    q28:sqlQuery('write',`UPDATE ${s}.manager_ai_runs SET state='interrupted' WHERE state='running' AND expires_at<=?`,
      `UPDATE ${s}.manager_ai_runs SET state='interrupted' WHERE state='running' AND expires_at<=$1`),
    q29:sqlQuery('write',`DELETE FROM ${s}.manager_ai_events WHERE run_id IN(SELECT id FROM ${s}.manager_ai_runs WHERE expires_at<=?)`,
      `DELETE FROM ${s}.manager_ai_events WHERE run_id IN(SELECT id FROM ${s}.manager_ai_runs WHERE expires_at<=$1)`),
    q30:sqlQuery('read',`SELECT id,ordinal,role,text,status,created_at,attachments, EXISTS(SELECT 1 FROM ${s}.manager_ai_presentations p WHERE p.message_id=${s}.manager_ai_messages.id) has_presentation FROM ${s}.manager_ai_messages WHERE id=?`,
      `SELECT id,ordinal,role,text,status,created_at,attachments, EXISTS(SELECT 1 FROM ${s}.manager_ai_presentations p WHERE p.message_id=${s}.manager_ai_messages.id) has_presentation FROM ${s}.manager_ai_messages WHERE id=$1`),
    q31:sqlQuery('read',`SELECT id FROM ${s}.manager_ai_messages WHERE id=?`,
      `SELECT id FROM ${s}.manager_ai_messages WHERE id=$1`),
    q32:sqlQuery('read',`SELECT * FROM ${s}.manager_ai_runs WHERE conversation_id=? AND state='running'`,
      `SELECT * FROM ${s}.manager_ai_runs WHERE conversation_id=$1 AND state='running'`),
    q33:sqlQuery('read',`SELECT COALESCE(MAX(ordinal),0) ordinal FROM ${s}.manager_ai_messages WHERE conversation_id=?`,
      `SELECT COALESCE(MAX(ordinal),0) ordinal FROM ${s}.manager_ai_messages WHERE conversation_id=$1`),
    q34:sqlQuery('read',`SELECT id FROM ${s}.manager_ai_runs WHERE account_id=? AND state='running'`,
      `SELECT id FROM ${s}.manager_ai_runs WHERE account_id=$1 AND state='running'`),
    q35:sqlQuery('read',`SELECT COUNT(*) total FROM ${s}.manager_ai_runs WHERE state='running'`,
      `SELECT COUNT(*) total FROM ${s}.manager_ai_runs WHERE state='running'`),
    q36:sqlQuery('write',`INSERT INTO ${s}.manager_ai_runs(id,attempt_id,conversation_id,account_id,scope_key,token_hash,state,expires_at) VALUES(?,?,?,?,?,?,?,?)`,
      `INSERT INTO ${s}.manager_ai_runs(id,attempt_id,conversation_id,account_id,scope_key,token_hash,state,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`),
    q37:sqlQuery('write',`INSERT INTO ${s}.manager_ai_run_options(run_id,model,effort) VALUES(?,?,?)`,
      `INSERT INTO ${s}.manager_ai_run_options(run_id,model,effort) VALUES($1,$2,$3)`),
    q38:sqlQuery('read',`SELECT COUNT(*) total FROM ${s}.manager_ai_submissions WHERE run_id=?`,
      `SELECT COUNT(*) total FROM ${s}.manager_ai_submissions WHERE run_id=$1`),
    q39:sqlQuery('read',`SELECT COALESCE(SUM(a.size_bytes),0) bytes,COUNT(*) files
        FROM ${s}.manager_ai_submissions s JOIN ${s}.manager_ai_messages m ON m.id=s.message_id
        JOIN json_each(m.attachments) AS attachment JOIN ${s}.manager_ai_artifacts a ON a.id=json_extract(attachment.value,'$.id')
        WHERE s.run_id=? AND (a.mime_type='application/pdf' OR a.mime_type LIKE 'image/%')`,
      `SELECT COALESCE(SUM(a.size_bytes),0) bytes,COUNT(*) files
        FROM ${s}.manager_ai_submissions s JOIN ${s}.manager_ai_messages m ON m.id=s.message_id
        CROSS JOIN LATERAL json_array_elements(m.attachments::json) AS attachment(value) JOIN ${s}.manager_ai_artifacts a ON a.id=(${postgresFirstJsonMember('attachment.value','id')})#>>'{}'
        WHERE s.run_id=$1 AND (a.mime_type='application/pdf' OR a.mime_type LIKE 'image/%')`),
    q40:sqlQuery('write',`UPDATE ${s}.manager_ai_run_options SET effort=? WHERE run_id=?`,
      `UPDATE ${s}.manager_ai_run_options SET effort=$1 WHERE run_id=$2`),
    q41:sqlQuery('write',`INSERT INTO ${s}.manager_ai_submissions VALUES(?,?,?,?,?,?,?,?)`,
      `INSERT INTO ${s}.manager_ai_submissions VALUES($1,$2,$3,$4,$5,$6,$7,$8)`),
    q42:sqlQuery('write',`UPDATE ${s}.manager_ai_conversations SET title=?,effort=? WHERE id=?`,
      `UPDATE ${s}.manager_ai_conversations SET title=$1,effort=$2 WHERE id=$3`),
    q43:sqlQuery('read',`
      SELECT r.scope_key FROM ${s}.manager_ai_submissions s JOIN ${s}.manager_ai_runs r ON r.id=s.run_id
      WHERE s.message_id=? AND r.conversation_id=?
      UNION ALL
      SELECT scope_key FROM ${s}.manager_ai_runs WHERE terminal_message_id=? AND conversation_id=?
    `,
      `
      SELECT r.scope_key FROM ${s}.manager_ai_submissions s JOIN ${s}.manager_ai_runs r ON r.id=s.run_id
      WHERE s.message_id=$1 AND r.conversation_id=$2
      UNION ALL
      SELECT scope_key FROM ${s}.manager_ai_runs WHERE terminal_message_id=$3 AND conversation_id=$4
    `),
    q44:sqlQuery('read',`SELECT MIN(order_key) ord FROM ${s}.manager_ai_submissions WHERE run_id=?`,
      `SELECT MIN(order_key) ord FROM ${s}.manager_ai_submissions WHERE run_id=$1`),
    q45:sqlQuery('read',`SELECT MAX(order_key) ord FROM ${s}.manager_ai_submissions WHERE run_id=?`,
      `SELECT MAX(order_key) ord FROM ${s}.manager_ai_submissions WHERE run_id=$1`),
    q46:sqlQuery('write',`INSERT INTO ${s}.manager_ai_presentations(message_id,body) VALUES(?,?)`,
      `INSERT INTO ${s}.manager_ai_presentations(message_id,body) VALUES($1,$2)`),
    q47:sqlQuery('write',`UPDATE ${s}.manager_ai_runs SET state=?,processed_order_key=?,terminal_message_id=? WHERE id=?`,
      `UPDATE ${s}.manager_ai_runs SET state=$1,processed_order_key=$2,terminal_message_id=$3 WHERE id=$4`),
    q48:sqlQuery('read',`SELECT id FROM ${s}.manager_ai_runs WHERE id=? AND conversation_id=?`,
      `SELECT id FROM ${s}.manager_ai_runs WHERE id=$1 AND conversation_id=$2`),
    q49:sqlQuery('read',`SELECT json_extract(data,'$.text') text FROM ${s}.manager_ai_events
    WHERE run_id=? AND sequence>(SELECT COALESCE(MAX(sequence),0) FROM ${s}.manager_ai_events WHERE run_id=? AND json_extract(data,'$.type')='reset')
    AND json_extract(data,'$.type')='delta' ORDER BY sequence`,
      `SELECT (${postgresFirstJsonMember('data::json','text')})::text AS text_json FROM ${s}.manager_ai_events
    WHERE run_id=$1 AND sequence>(SELECT COALESCE(MAX(sequence),0) FROM ${s}.manager_ai_events WHERE run_id=$2 AND (${postgresFirstJsonMember('data::json','type')})#>>'{}'='reset')
    AND (${postgresFirstJsonMember('data::json','type')})#>>'{}'='delta' ORDER BY sequence`),
    q50:sqlQuery('write',`UPDATE ${s}.manager_ai_runs SET state='stopped',control_id=?,terminal_message_id=? WHERE id=?`,
      `UPDATE ${s}.manager_ai_runs SET state='stopped',control_id=$1,terminal_message_id=$2 WHERE id=$3`),
    q51:sqlQuery('read',`SELECT id,ordinal,role,text,status,created_at,attachments, EXISTS(SELECT 1 FROM ${s}.manager_ai_presentations p WHERE p.message_id=${s}.manager_ai_messages.id) has_presentation FROM ${s}.manager_ai_messages WHERE conversation_id=? AND id=?`,
      `SELECT id,ordinal,role,text,status,created_at,attachments, EXISTS(SELECT 1 FROM ${s}.manager_ai_presentations p WHERE p.message_id=${s}.manager_ai_messages.id) has_presentation FROM ${s}.manager_ai_messages WHERE conversation_id=$1 AND id=$2`),
    q52:sqlQuery('read',`SELECT sequence,data FROM ${s}.manager_ai_events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 32`,
      `SELECT sequence,data FROM ${s}.manager_ai_events WHERE run_id=$1 AND sequence>$2 ORDER BY sequence LIMIT 32`),
  } as const;
}
