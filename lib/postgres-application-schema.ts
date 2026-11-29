import {sqlIdentifier} from './sql-database';
import {postgresAuthoritySchema,type PostgresAuthoritySchemaOptions} from './postgres-authority-schema';
import {BUSINESS_DATABASE_KEYS} from './business-runtime';
import {applicationJsonStatements,APPLICATION_JSON_FUNCTIONS} from './postgres-application-json';

const TABLES=Object.freeze(['partner_requests','push_subscriptions','partner_visits','partner_day_plans',
 'portfolio_read_rows','portfolio_model_state','employee_profiles','leave_requests','leave_documents','leave_events','notifications']);
const MAX='9007199254740990';
/** Pure additive plan. Copy all rows before FK activation; install triggers last. */
export function postgresApplicationSchema(options:PostgresAuthoritySchemaOptions){
 const authority=postgresAuthoritySchema(options),{schema,ownerRole,readerRole,writerRole}=options;
 const s=sqlIdentifier(schema),owner=sqlIdentifier(ownerRole),reader=sqlIdentifier(readerRole),writer=sqlIdentifier(writerRole);
 const t=(name:string)=>s+'.'+sqlIdentifier(name),f=(name:string)=>{if(!/^[_a-z][_a-z0-9]{0,62}$/.test(name))throw new Error('Invalid fixed application function');return s+'."'+name+'"';};
 const create:string[]=[authority.createStatements[0],
  `CREATE TABLE ${t('partner_requests')} (
 id text COLLATE "C" PRIMARY KEY,agent_id text COLLATE "C" NOT NULL,warehouse_id text COLLATE "C" NOT NULL,
 cui_key text COLLATE "C" NOT NULL,status text COLLATE "C" NOT NULL DEFAULT 'requested',payload text COLLATE "C" NOT NULL,
 created_at text COLLATE "C" NOT NULL,updated_at text COLLATE "C" NOT NULL,confirmed_at text COLLATE "C",
 confirmed_by text COLLATE "C",customer_id text COLLATE "C",revision bigint NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND ${MAX}))`,
  `CREATE TABLE ${t('push_subscriptions')} (endpoint text COLLATE "C" PRIMARY KEY,user_id text COLLATE "C" NOT NULL,
 p256dh text COLLATE "C" NOT NULL,auth text COLLATE "C" NOT NULL,created_at text COLLATE "C" NOT NULL,updated_at text COLLATE "C" NOT NULL)`,
  `CREATE TABLE ${t('partner_visits')} (id text COLLATE "C" PRIMARY KEY,customer_id text COLLATE "C" NOT NULL,
 agent_id text COLLATE "C" NOT NULL,agent_name text COLLATE "C" NOT NULL,visited_at text COLLATE "C" NOT NULL,
 notes text COLLATE "C" NOT NULL DEFAULT '',created_at text COLLATE "C" NOT NULL,next_step text COLLATE "C" NOT NULL DEFAULT '',follow_up_date text COLLATE "C")`,
  `CREATE TABLE ${t('partner_day_plans')} (agent_id text COLLATE "C" NOT NULL,plan_date text COLLATE "C" NOT NULL CHECK(length(plan_date)=10),
 stops text COLLATE "C" NOT NULL DEFAULT '[]' CHECK(pg_input_is_valid(stops,'json') AND json_typeof(stops::json)='array'),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND ${MAX}),updated_at text COLLATE "C" NOT NULL,PRIMARY KEY(agent_id,plan_date))`,
  `CREATE TABLE ${t('portfolio_read_rows')} (id text COLLATE "C" PRIMARY KEY,summary text COLLATE "C" NOT NULL,
 name text COLLATE "C",search text COLLATE "C" NOT NULL,city_search text COLLATE "C" NOT NULL,county text COLLATE "C",city text COLLATE "C",
 route text COLLATE "C",latitude double precision,longitude double precision,position_source text COLLATE "C",last_visited_at text COLLATE "C")`,
  `CREATE TABLE ${t('portfolio_model_state')} (id integer PRIMARY KEY CHECK(id=1),version bigint NOT NULL CHECK(version BETWEEN 0 AND ${MAX}))`,
  `CREATE TABLE ${t('employee_profiles')} (user_id text COLLATE "C" PRIMARY KEY,legal_name text COLLATE "C" NOT NULL,
 employer text COLLATE "C" NOT NULL DEFAULT '',approvers text COLLATE "C" NOT NULL DEFAULT '[]',email text COLLATE "C" NOT NULL DEFAULT '',
 approver_id text COLLATE "C",approver_email text COLLATE "C" NOT NULL DEFAULT '',
 holiday_calendar text COLLATE "C" NOT NULL DEFAULT 'orthodox' CHECK(holiday_calendar IN ('orthodox','western')),
 extra_holidays text COLLATE "C" NOT NULL DEFAULT '[]',verified bigint NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND ${MAX}),updated_at text COLLATE "C" NOT NULL)`,
  `CREATE TABLE ${t('leave_requests')} (id text COLLATE "C" PRIMARY KEY,agent_id text COLLATE "C" NOT NULL,approver_id text COLLATE "C" NOT NULL,
 start_date text COLLATE "C" NOT NULL,end_date text COLLATE "C" NOT NULL,days bigint NOT NULL CHECK(days BETWEEN 1 AND ${MAX}),
 status text COLLATE "C" NOT NULL CHECK(status IN ('draft','submitted','approved','rejected','cancelled')),
 snapshot text COLLATE "C" NOT NULL,signature text COLLATE "C",signed_at text COLLATE "C",submitted_at text COLLATE "C",
 decision_note text COLLATE "C" NOT NULL DEFAULT '',created_at text COLLATE "C" NOT NULL,updated_at text COLLATE "C" NOT NULL,
 revision bigint NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND ${MAX}))`,
  `CREATE TABLE ${t('leave_documents')} (request_id text COLLATE "C" NOT NULL,version bigint NOT NULL CHECK(version BETWEEN 0 AND ${MAX}),
 kind text COLLATE "C" NOT NULL,content text COLLATE "C" NOT NULL,mime text COLLATE "C" NOT NULL,digest text COLLATE "C" NOT NULL,
 created_at text COLLATE "C" NOT NULL,PRIMARY KEY(request_id,version,kind))`,
  `CREATE TABLE ${t('leave_events')} (id text COLLATE "C" PRIMARY KEY,request_id text COLLATE "C" NOT NULL,actor_id text COLLATE "C" NOT NULL,
 action text COLLATE "C" NOT NULL,note text COLLATE "C" NOT NULL DEFAULT '',created_at text COLLATE "C" NOT NULL)`,
  `CREATE TABLE ${t('notifications')} (id text COLLATE "C" PRIMARY KEY,recipient_id text COLLATE "C" NOT NULL,event_key text COLLATE "C" NOT NULL,
 category text COLLATE "C" NOT NULL,title text COLLATE "C" NOT NULL,body text COLLATE "C" NOT NULL,target_type text COLLATE "C" NOT NULL,
 target_id text COLLATE "C" NOT NULL,created_at text COLLATE "C" NOT NULL,read_at text COLLATE "C")`,
  `CREATE TABLE ${t('business_runtime_contract')} (id smallint PRIMARY KEY CHECK(id=1),contract_version text COLLATE "C" NOT NULL CHECK(contract_version='comenzi-business-pg-v1'),
 state text COLLATE "C" NOT NULL CHECK(state IN ('loading','ready','retired')),
 schema_names text COLLATE "C" NOT NULL CHECK(schema_names='${BUSINESS_DATABASE_KEYS.join(',')}'),
 data_generation uuid NOT NULL CHECK(data_generation<>'00000000-0000-0000-0000-000000000000'::uuid))`,
 ];
 const indexes:[string,string,string,boolean?][]=[
 ['idx_partner_requests_agent_created','partner_requests','agent_id,created_at'],['idx_partner_requests_status_created','partner_requests','status,created_at'],
 ['idx_partner_requests_cui','partner_requests','cui_key'],['idx_partner_requests_customer_confirmed','partner_requests','customer_id,confirmed_at DESC'],
 ['idx_push_subscriptions_user','push_subscriptions','user_id'],['idx_partner_visits_customer_date','partner_visits','customer_id,visited_at DESC,id DESC'],
 ['idx_partner_visits_agent_date','partner_visits','agent_id,visited_at DESC'],['idx_partner_visits_follow_up','partner_visits','follow_up_date,agent_id,customer_id'],['idx_portfolio_read_name','portfolio_read_rows','name,id'],
 ['idx_portfolio_read_county','portfolio_read_rows','county,city,route'],['idx_portfolio_read_coordinates','portfolio_read_rows','latitude,longitude'],
 ['idx_portfolio_read_visits','portfolio_read_rows','last_visited_at'],['leave_agent_dates','leave_requests','agent_id,start_date,end_date,status'],
 ['leave_approver_status','leave_requests','approver_id,status,created_at'],['leave_events_request','leave_events','request_id,created_at'],
 ['notifications_recipient_event','notifications','recipient_id,event_key',true],['notifications_recipient_date','notifications','recipient_id,created_at DESC,id DESC'],
 ['notifications_unread','notifications','recipient_id,read_at'],
 ];
 for(const [name,table,columns,unique] of indexes)create.push(`CREATE ${unique?'UNIQUE ':''}INDEX ${sqlIdentifier(name)} ON ${t(table)}(${columns})`);
 for(const name of [...TABLES,'business_runtime_contract'])create.push(`ALTER TABLE ${t(name)} OWNER TO ${owner}`,`REVOKE ALL ON TABLE ${t(name)} FROM PUBLIC,${reader},${writer}`);
 create.push(...applicationJsonStatements(schema));
 for(const fn of APPLICATION_JSON_FUNCTIONS)create.push(`ALTER FUNCTION ${f(fn.name)}(${fn.args}) OWNER TO ${owner}`,`REVOKE ALL ON FUNCTION ${f(fn.name)}(${fn.args}) FROM PUBLIC,${reader},${writer}`);
 const foreignKeys:[string,string,string,string][]=[
 ['partner_requests','agent_id','users','id'],['partner_requests','confirmed_by','users','id'],['push_subscriptions','user_id','users','id'],
 ['partner_visits','customer_id','customers','id'],['partner_visits','agent_id','users','id'],['partner_day_plans','agent_id','users','id'],
 ['employee_profiles','user_id','users','id'],['employee_profiles','approver_id','users','id'],['leave_requests','agent_id','users','id'],
 ['leave_requests','approver_id','users','id'],['leave_documents','request_id','leave_requests','id'],['leave_events','request_id','leave_requests','id'],
 ['leave_events','actor_id','users','id'],['notifications','recipient_id','users','id'],
 ];
 const activate:string[]=[];
 for(const [table,column,target,key] of foreignKeys){const name=sqlIdentifier(`${table}_${column}_fk`);
  activate.push(`ALTER TABLE ${t(table)} ADD CONSTRAINT ${name} FOREIGN KEY(${sqlIdentifier(column)}) REFERENCES ${t(target)}(${sqlIdentifier(key)}) ON UPDATE NO ACTION ON DELETE NO ACTION DEFERRABLE INITIALLY IMMEDIATE NOT VALID`,
   `ALTER TABLE ${t(table)} VALIDATE CONSTRAINT ${name}`);
 }
 const triggers:string[]=[
  `CREATE FUNCTION ${f('business_visit_dirty')}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
BEGIN
 IF TG_OP<>'INSERT' THEN INSERT INTO ${t('portfolio_dirty')}(id) VALUES(OLD.customer_id) ON CONFLICT(id) DO NOTHING;END IF;
 IF TG_OP<>'DELETE' THEN INSERT INTO ${t('portfolio_dirty')}(id) VALUES(NEW.customer_id) ON CONFLICT(id) DO NOTHING;END IF;
 UPDATE ${t('portfolio_revision')} SET data_revision=data_revision+1 WHERE id=1;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Missing portfolio generation';END IF;
 RETURN NULL;
END $body$`,
  `CREATE FUNCTION ${f('business_employee_profile')}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
BEGIN
 IF NEW.role='agent' THEN INSERT INTO ${t('employee_profiles')}(user_id,legal_name,updated_at)
  VALUES(NEW.id,NEW.name,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ON CONFLICT(user_id) DO NOTHING;END IF;
 RETURN NULL;
END $body$`,
 ];
 for(const fn of ['business_visit_dirty','business_employee_profile'])triggers.push(`ALTER FUNCTION ${f(fn)}() OWNER TO ${owner}`,`REVOKE ALL ON FUNCTION ${f(fn)}() FROM PUBLIC,${reader},${writer}`);
 for(const event of ['INSERT','UPDATE','DELETE'])triggers.push(`CREATE TRIGGER ${sqlIdentifier('portfolio_dirty_partner_visits_'+event.toLowerCase())} AFTER ${event} ON ${t('partner_visits')} FOR EACH ROW EXECUTE FUNCTION ${f('business_visit_dirty')}()`);
 triggers.push(`CREATE TRIGGER employee_profile_on_user_insert AFTER INSERT ON ${t('users')} FOR EACH ROW EXECUTE FUNCTION ${f('business_employee_profile')}()`);
 const grants:string[]=[];
 for(const name of TABLES)grants.push(`GRANT SELECT ON TABLE ${t(name)} TO ${reader},${writer}`,`GRANT INSERT,UPDATE,DELETE ON TABLE ${t(name)} TO ${writer}`);
 grants.push(`GRANT SELECT ON TABLE ${t('business_runtime_contract')} TO ${reader},${writer}`);
 for(const fn of APPLICATION_JSON_FUNCTIONS.filter(fn=>fn.public))grants.push(`GRANT EXECUTE ON FUNCTION ${f(fn.name)}(${fn.args}) TO ${fn.name==='business_add_warehouse'?writer:reader+','+writer}`);
 return Object.freeze({version:'postgres-application-schema-v1' as const,schema,roles:authority.roles,
  tables:TABLES,controlTables:Object.freeze(['business_runtime_contract']),
  createStatements:Object.freeze(create),activateStatements:Object.freeze(activate),triggerStatements:Object.freeze(triggers),grantStatements:Object.freeze(grants)});
}
