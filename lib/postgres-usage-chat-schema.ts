import {sqlIdentifier} from './sql-database';
import {postgresAuthoritySchema,type PostgresAuthoritySchemaOptions} from './postgres-authority-schema';

export type UsageChatSchemaPlan=Readonly<{
  version:'postgres-usage-schema-v1'|'postgres-manager-chat-schema-v1';
  schema:string;tables:readonly string[];sequences:readonly string[];
  createStatements:readonly string[];triggerStatements:readonly string[];activateStatements:readonly string[];
}>;
const TEXT='text COLLATE "C"';
const integer=(name:string,nullable=false)=>`${name} bigint${nullable?'':' NOT NULL'} CHECK (${name} BETWEEN -9007199254740991 AND 9007199254740991)`;

type ForeignKey=readonly [table:string,column:string,target:string,targetColumn:string,onDelete?:'CASCADE'];
function plan(options:PostgresAuthoritySchemaOptions,kind:'usage'|'chat',definitions:Record<string,string>,indexes:readonly string[],foreignKeys:readonly ForeignKey[]=[]):UsageChatSchemaPlan{
  const authority=postgresAuthoritySchema(options),s=sqlIdentifier(options.schema);
  const owner=sqlIdentifier(options.ownerRole),reader=sqlIdentifier(options.readerRole),writer=sqlIdentifier(options.writerRole);
  const tables=Object.freeze(Object.keys(definitions)),table=(name:string)=>s+'.'+sqlIdentifier(name);
  const create=[authority.createStatements[0]];
  if(kind==='usage')create.push(`CREATE SCHEMA ${s} AUTHORIZATION ${owner}`,
    `REVOKE ALL ON SCHEMA ${s} FROM PUBLIC, ${reader}, ${writer}`,`GRANT USAGE ON SCHEMA ${s} TO ${reader}, ${writer}`);
  else create.push(`DO $chat_authority$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid=n.nspowner WHERE n.nspname='${options.schema}' AND r.rolname='${options.ownerRole}')
 OR pg_catalog.to_regclass('${options.schema}.users') IS NULL OR pg_catalog.to_regclass('${options.schema}.sessions') IS NULL
 OR pg_catalog.to_regclass('${options.schema}.portfolio_revision') IS NULL
 OR pg_catalog.has_schema_privilege('${options.readerRole}','${options.schema}','CREATE')
 OR pg_catalog.has_schema_privilege('${options.writerRole}','${options.schema}','CREATE') THEN
  RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Chat tables require the prepared authority schema';
 END IF;
END $chat_authority$`);
  for(const [name,body] of Object.entries(definitions))create.push(`CREATE TABLE ${table(name)} (${body})`);
  create.push(...indexes);
  // Copy uses owner-only empty tables. Install and validate each native FK
  // explicitly after the copy; no disabled triggers or replication-role bypass.
  const activate:string[]=[];
  for(const [name,column,target,targetColumn,onDelete] of foreignKeys){
    const constraint=sqlIdentifier(name+'_'+column+'_fk');
    activate.push(`ALTER TABLE ${table(name)} ADD CONSTRAINT ${constraint} FOREIGN KEY (${sqlIdentifier(column)}) REFERENCES ${table(target)}(${sqlIdentifier(targetColumn)})${onDelete?' ON DELETE '+onDelete:''} NOT VALID`,
      `ALTER TABLE ${table(name)} VALIDATE CONSTRAINT ${constraint}`);
  }
  for(const name of tables){
    activate.push(`ALTER TABLE ${table(name)} OWNER TO ${owner}`,
      `REVOKE ALL ON TABLE ${table(name)} FROM PUBLIC, ${reader}, ${writer}`,
      `GRANT SELECT ON TABLE ${table(name)} TO ${reader}, ${writer}`);
    // The original "since" is a migration input, never a runtime re-seed.
    if(name!=='usage_meta')activate.push(`GRANT INSERT, UPDATE, DELETE ON TABLE ${table(name)} TO ${writer}`);
  }
  if(kind==='usage')activate.push(`DO $usage_copy$ BEGIN
 IF (SELECT count(*) FROM ${s}.usage_meta WHERE id=1)<>1 THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Copy the original usage generation before activation';
 END IF;
 IF EXISTS(SELECT 1 FROM ${s}.usage_days WHERE json_typeof(visible::json) IS DISTINCT FROM 'array' OR json_typeof(active::json) IS DISTINCT FROM 'array') THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Usage intervals require array JSON';
 END IF;
END $usage_copy$`);
  else activate.push(`DO $chat_copy$ BEGIN
 IF EXISTS(SELECT 1 FROM ${s}.manager_ai_messages WHERE json_typeof(attachments::json) IS DISTINCT FROM 'array')
 OR EXISTS(SELECT 1 FROM ${s}.manager_ai_events WHERE json_typeof(data::json) IS DISTINCT FROM 'object') THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat attachments/events require their native JSON shape';
 END IF;
END $chat_copy$`);
  const names=tables.map(name=>"'"+name+"'").join(',');
  activate.push(`DO $usage_chat_acl$ DECLARE owner_id oid;reader_id oid;writer_id oid;BEGIN
 SELECT oid INTO STRICT owner_id FROM pg_catalog.pg_roles WHERE rolname='${options.ownerRole}';
 SELECT oid INTO STRICT reader_id FROM pg_catalog.pg_roles WHERE rolname='${options.readerRole}';
 SELECT oid INTO STRICT writer_id FROM pg_catalog.pg_roles WHERE rolname='${options.writerRole}';
 IF (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='${options.schema}' AND c.relname IN (${names}) AND c.relkind='r' AND c.relowner=owner_id)<>${tables.length}
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
   CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
   WHERE n.nspname='${options.schema}' AND c.relname IN (${names}) AND a.grantee<>owner_id
   AND (a.grantor<>owner_id OR a.is_grantable OR a.grantee NOT IN(reader_id,writer_id)
     OR a.privilege_type NOT IN('SELECT','INSERT','UPDATE','DELETE')
     OR (a.grantee=reader_id AND a.privilege_type<>'SELECT')
     OR (c.relname='usage_meta' AND a.privilege_type<>'SELECT')))
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
   JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='${options.schema}' AND c.relname IN (${names}) AND a.attacl IS NOT NULL) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Unexpected usage/chat owner or grants';
 END IF;
END $usage_chat_acl$`);
  return Object.freeze({version:kind==='usage'?'postgres-usage-schema-v1':'postgres-manager-chat-schema-v1',schema:options.schema,
    tables,sequences:Object.freeze([]),createStatements:Object.freeze(create),triggerStatements:Object.freeze([]),activateStatements:Object.freeze(activate)});
}

/** Owner-only, empty target builder. Copy all four original tables, including since. */
export function postgresUsageSchema(options:PostgresAuthoritySchemaOptions):UsageChatSchemaPlan{
  const s=sqlIdentifier(options.schema),t=(name:string)=>s+'.'+sqlIdentifier(name);
  return plan(options,'usage',{
    usage_meta:`id integer PRIMARY KEY CHECK(id=1),${integer('since')}`,
    usage_days:`user_id ${TEXT} NOT NULL,day ${TEXT} NOT NULL,visible ${TEXT} NOT NULL,active ${TEXT} NOT NULL,
      ${integer('visible_ms')},${integer('active_ms')},${integer('opens')},${integer('last_seen')},PRIMARY KEY(day,user_id)`,
    usage_visits:`user_id ${TEXT} NOT NULL,id ${TEXT} NOT NULL,auth_id ${TEXT} NOT NULL,
      ${integer('started_at')},${integer('last_seen')},${integer('seq')},ip ${TEXT} NOT NULL,device ${TEXT} NOT NULL,screen ${TEXT} NOT NULL,
      ${integer('visible_ms')},${integer('active_ms')},${integer('closed_at',true)},PRIMARY KEY(user_id,id)`,
    usage_auth:`id ${TEXT} PRIMARY KEY,user_id ${TEXT} NOT NULL,auth_id ${TEXT} NOT NULL,event ${TEXT} NOT NULL,
      ${integer('at')},ip ${TEXT} NOT NULL,device ${TEXT} NOT NULL`,
  },[
    `CREATE INDEX usage_visits_seen ON ${t('usage_visits')}(last_seen)`,
    `CREATE INDEX usage_visits_auth ON ${t('usage_visits')}(auth_id)`,
    `CREATE INDEX usage_auth_at ON ${t('usage_auth')}(at)`,
    `CREATE INDEX usage_auth_user ON ${t('usage_auth')}(user_id,at)`,
  ]);
}

/** Exact conversation graph from 0014/0017. UUID IDs and locked MAX+1 have no sequences. */
export function postgresManagerChatSchema(options:PostgresAuthoritySchemaOptions):UsageChatSchemaPlan{
  const s=sqlIdentifier(options.schema),t=(name:string)=>s+'.'+sqlIdentifier(name);
  return plan(options,'chat',{
    manager_ai_conversations:`id ${TEXT} PRIMARY KEY,owner ${TEXT} NOT NULL,title ${TEXT} NOT NULL,effort ${TEXT} NOT NULL,created_at ${TEXT} NOT NULL,updated_at ${TEXT} NOT NULL`,
    manager_ai_messages:`id ${TEXT} PRIMARY KEY,conversation_id ${TEXT} NOT NULL,
      ${integer('ordinal')},role ${TEXT} NOT NULL,text ${TEXT} NOT NULL,status ${TEXT} NOT NULL,created_at ${TEXT} NOT NULL,attachments ${TEXT} NOT NULL,UNIQUE(conversation_id,ordinal)`,
    manager_ai_runs:`id ${TEXT} PRIMARY KEY,attempt_id ${TEXT} NOT NULL,conversation_id ${TEXT} NOT NULL,
      account_id ${TEXT} NOT NULL,scope_key ${TEXT} NOT NULL,token_hash ${TEXT} NOT NULL,state ${TEXT} NOT NULL,${integer('expires_at')},
      ${integer('processed_order_key',true)},terminal_message_id ${TEXT},control_id ${TEXT}`,
    manager_ai_run_options:`run_id ${TEXT} PRIMARY KEY,model ${TEXT} NOT NULL,effort ${TEXT} NOT NULL`,
    manager_ai_submissions:`id ${TEXT} NOT NULL,conversation_id ${TEXT} NOT NULL,
      run_id ${TEXT} NOT NULL,message_id ${TEXT} NOT NULL,
      ${integer('order_key')},mode ${TEXT} NOT NULL,digest ${TEXT} NOT NULL,context ${TEXT} NOT NULL,PRIMARY KEY(conversation_id,id)`,
    manager_ai_events:`run_id ${TEXT} NOT NULL,${integer('sequence')},data ${TEXT} NOT NULL,PRIMARY KEY(run_id,sequence)`,
    manager_ai_artifacts:`id ${TEXT} PRIMARY KEY,conversation_id ${TEXT} NOT NULL,
      owner ${TEXT} NOT NULL,filename ${TEXT} NOT NULL,mime_type ${TEXT} NOT NULL,kind ${TEXT} NOT NULL,${integer('size_bytes')},bytes bytea NOT NULL,created_at ${TEXT} NOT NULL`,
    manager_ai_presentations:`message_id ${TEXT} PRIMARY KEY,body ${TEXT} NOT NULL`,
  },[
    `CREATE INDEX manager_ai_conversation_owner ON ${t('manager_ai_conversations')}(owner,updated_at DESC,id DESC)`,
    `CREATE INDEX manager_ai_conversation_updated ON ${t('manager_ai_conversations')}(updated_at)`,
    `CREATE UNIQUE INDEX manager_ai_run_active_conversation ON ${t('manager_ai_runs')}(conversation_id) WHERE state='running'`,
    `CREATE UNIQUE INDEX manager_ai_run_active_account ON ${t('manager_ai_runs')}(account_id) WHERE state='running'`,
    `CREATE INDEX manager_ai_run_submissions ON ${t('manager_ai_submissions')}(run_id,order_key)`,
    `CREATE UNIQUE INDEX manager_ai_message_submission ON ${t('manager_ai_submissions')}(message_id)`,
    `CREATE INDEX manager_ai_artifact_owner ON ${t('manager_ai_artifacts')}(owner)`,
    `CREATE INDEX manager_ai_run_conversation ON ${t('manager_ai_runs')}(conversation_id)`,
    `CREATE INDEX manager_ai_artifact_conversation ON ${t('manager_ai_artifacts')}(conversation_id)`,
  ],[
    ['manager_ai_messages','conversation_id','manager_ai_conversations','id'],
    ['manager_ai_runs','conversation_id','manager_ai_conversations','id'],
    ['manager_ai_runs','terminal_message_id','manager_ai_messages','id'],
    ['manager_ai_run_options','run_id','manager_ai_runs','id'],
    ['manager_ai_submissions','conversation_id','manager_ai_conversations','id'],
    ['manager_ai_submissions','run_id','manager_ai_runs','id'],
    ['manager_ai_submissions','message_id','manager_ai_messages','id'],
    ['manager_ai_events','run_id','manager_ai_runs','id'],
    ['manager_ai_artifacts','conversation_id','manager_ai_conversations','id'],
    ['manager_ai_presentations','message_id','manager_ai_messages','id','CASCADE'],
  ]);
}
