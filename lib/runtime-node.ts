import activationMembershipSchema from '@/drizzle/0015_activation_portfolio_memberships.sql?raw';
import orderLimitApprovalsSchema from '@/drizzle/0013_order_limit_approvals.sql?raw';
import managerAiPresentationSchema from '@/drizzle/0017_manager_ai_presentations.sql?raw';
import managerAiSchema from '@/drizzle/0014_manager_ai_conversations.sql?raw';
import leaveNotificationsSchema from '@/drizzle/0012_leave_notifications.sql?raw';
import portfolioReadModelSchema from '@/drizzle/0009_portfolio_read_model.sql?raw';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {writeAuthority} from './request-write-context';
import type {ApplicationDatabase, ApplicationStatement} from './application-database';
import type {SqlQuery} from './sql-database';
import {postgresApplicationDatabase} from './application-database-node';
import {getBusinessRuntime, postgresBusinessEnabled} from './business-runtime-node';
import { mkdirSync, renameSync } from 'node:fs';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import initialSchema from '@/drizzle/0000_rare_hardball.sql?raw';
import partnerPortfolioSchema from '@/drizzle/0006_partner_portfolio.sql?raw';

import partnerDayPlansSchema from '@/drizzle/0007_partner_day_plans.sql?raw';
import consumerCandidateIndex from '@/drizzle/0016_consumer_candidate_index.sql?raw';
import partnerMapIndex from '@/drizzle/0008_partner_map_index.sql?raw';
import orderListRevisionSchema from '@/drizzle/0010_order_list_revision.sql?raw';

export const runtimeKind = 'node';
import {operationalStatus as sqliteOperationalStatus} from './operational-status-node';
import {postgresOperationalStatus} from './operational-status-postgres';
export const operationalStatus=()=>postgresBusinessEnabled()?postgresOperationalStatus():sqliteOperationalStatus();
const dataDirectory = resolve(process.env.MOBIUP_DATA_DIR || './work/server-data');
let connection: DatabaseSync | undefined;
function verifyDatabase(candidate:DatabaseSync){
  const rows=candidate.prepare('PRAGMA quick_check(1)').all();
  if(rows.length!==1||rows[0].quick_check!=='ok')throw new Error('Database structural check failed.');
  if(candidate.prepare('PRAGMA foreign_key_check').get())throw new Error('Database foreign key check failed.');
}
// SQLite stores each CREATE TRIGGER without its final semicolon. Keep a canonical
// trigger installed; missing or changed definitions still run the versioned SQL.
function applyRevisionTriggers(db:DatabaseSync) {
  let migration=orderListRevisionSchema+'\n'+portfolioReadModelSchema;
  for (const trigger of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all()) {
    const installed='DROP TRIGGER IF EXISTS '+trigger.name+';\n'+trigger.sql+';\n';
    migration=migration.replace(installed,'');
  }
  db.exec(migration);
}

function sqlite() {
  if (postgresBusinessEnabled()) throw new Error('SQLite application storage is disabled by the explicit PostgreSQL selector');
  if (connection) return connection;
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const candidate = new DatabaseSync(resolve(dataDirectory, 'mobiup.sqlite'));
  try {
    // Verify before journal-mode changes, migrations or user normalization.
    candidate.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    // Observe writes from this connection, commits by other connections and DDL.
    const revision=candidate.prepare('SELECT total_changes() AS writes,schema_version,data_version FROM pragma_schema_version,pragma_data_version');
    const beforeVerification=JSON.stringify(revision.get());
    verifyDatabase(candidate);
    candidate.exec('PRAGMA journal_mode=WAL;');
    if (!candidate.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get()) {
      candidate.exec('BEGIN IMMEDIATE;');
      try { candidate.exec(initialSchema); candidate.exec('COMMIT;'); }
      catch (error) { candidate.exec('ROLLBACK;'); throw error; }
    }
    const userColumns=candidate.prepare('PRAGMA table_info(users)').all().map(row=>row.name);
    if(!userColumns.includes('warehouse_name'))candidate.exec('ALTER TABLE users ADD COLUMN warehouse_name TEXT');
    if(!userColumns.includes('site_code'))candidate.exec("ALTER TABLE users ADD COLUMN site_code TEXT NOT NULL DEFAULT ''");
    if(!userColumns.includes('manager_scope'))candidate.exec("ALTER TABLE users ADD COLUMN manager_scope TEXT NOT NULL DEFAULT 'assigned'");
    if(!userColumns.includes('profile_revision'))candidate.exec("ALTER TABLE users ADD COLUMN profile_revision INTEGER NOT NULL DEFAULT 1");
    candidate.exec("UPDATE users SET manager_scope='global' WHERE id='manager' AND role='manager' AND manager_scope IS NOT 'global'");
    const hasManagerAgents=!!candidate.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='manager_agents'").get();
    candidate.exec("CREATE TABLE IF NOT EXISTS manager_agents (manager_id TEXT NOT NULL REFERENCES users(id), agent_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(manager_id,agent_id)); CREATE INDEX IF NOT EXISTS idx_manager_agents_agent ON manager_agents(agent_id);");
    if(!hasManagerAgents)candidate.exec("INSERT OR IGNORE INTO manager_agents(manager_id,agent_id) SELECT m.id,a.id FROM users m CROSS JOIN users a WHERE m.role='manager' AND m.manager_scope='assigned' AND m.active=1 AND a.role='agent' AND a.active=1");
    const duplicateSite=candidate.prepare("SELECT UPPER(TRIM(site_code)) siteCode,COUNT(*) count FROM users WHERE role='agent' AND active=1 AND TRIM(site_code)<>'' GROUP BY UPPER(TRIM(site_code)) HAVING COUNT(*)>1 LIMIT 1").get();
    if(duplicateSite)throw new Error(`Duplicate active SiteCode ${String(duplicateSite.siteCode)}; resolve data before startup.`);
    candidate.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_active_site_code_unique ON users(UPPER(TRIM(site_code))) WHERE role='agent' AND active=1 AND TRIM(site_code)<>''");
    candidate.exec("CREATE TABLE IF NOT EXISTS partner_requests (id TEXT PRIMARY KEY NOT NULL,agent_id TEXT NOT NULL REFERENCES users(id),warehouse_id TEXT NOT NULL,cui_key TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'requested',payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,confirmed_at TEXT,confirmed_by TEXT REFERENCES users(id),customer_id TEXT,revision INTEGER NOT NULL DEFAULT 1); CREATE INDEX IF NOT EXISTS idx_partner_requests_agent_created ON partner_requests(agent_id,created_at); CREATE INDEX IF NOT EXISTS idx_partner_requests_status_created ON partner_requests(status,created_at); CREATE INDEX IF NOT EXISTS idx_partner_requests_cui ON partner_requests(cui_key);");
    candidate.exec("CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),p256dh TEXT NOT NULL,auth TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);");
    candidate.exec('BEGIN IMMEDIATE;');
    try { candidate.exec(leaveNotificationsSchema);
    candidate.exec(orderLimitApprovalsSchema);
    candidate.exec(managerAiSchema); candidate.exec(managerAiPresentationSchema); candidate.exec('COMMIT;'); } catch(error) { candidate.exec('ROLLBACK;'); throw error; }
    candidate.exec(partnerPortfolioSchema);
    candidate.exec(partnerDayPlansSchema);
    const visitColumns=candidate.prepare('PRAGMA table_info(partner_visits)').all().map(row=>row.name);
    if(!visitColumns.includes('next_step'))candidate.exec("ALTER TABLE partner_visits ADD COLUMN next_step TEXT NOT NULL DEFAULT ''");
    if(!visitColumns.includes('follow_up_date'))candidate.exec('ALTER TABLE partner_visits ADD COLUMN follow_up_date TEXT');
    candidate.exec('CREATE INDEX IF NOT EXISTS idx_partner_visits_follow_up ON partner_visits(follow_up_date,agent_id,customer_id)');
    candidate.exec(partnerMapIndex);
    candidate.exec(consumerCandidateIndex);
    candidate.exec('BEGIN IMMEDIATE;');
    try{
      applyRevisionTriggers(candidate);
      const membershipObjects=candidate.prepare(`SELECT sql FROM sqlite_schema WHERE name IN (
        'activation_portfolio_memberships','activation_memberships_customer','activation_customer_warehouse_rows',
        'activation_membership_insert','activation_membership_update','activation_membership_delete')`).all();
      // sqlite_schema keeps these CREATE statements without the final semicolon.
      // A lost or obsolete definition can imply stale rows from past writes.
      if (membershipObjects.length!==6 || membershipObjects.some(row=>!activationMembershipSchema.includes('\n'+row.sql+';'))) {
        candidate.exec(activationMembershipSchema);
        // Other open workers can still hold pages from the incomplete index.
        candidate.exec('UPDATE crm_directory_revision SET revision=revision+1 WHERE id=1');
      }
      candidate.exec('COMMIT;');
    }catch(error){candidate.exec('ROLLBACK;');throw error;}
    // When initialization made no changes, the preflight already checked this revision.
    if (JSON.stringify(revision.get())!==beforeVerification) verifyDatabase(candidate);
    connection=candidate;
    return candidate;
  } catch(error) {
    try { candidate.close(); } catch {}
    throw error;
  }
}
/** Serialize authorization and publication with revocations on the same SQLite writer lock. */
function writeTransaction<T>(action:()=>T):T {
  const db=sqlite();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const authority=writeAuthority.getStore();
    if(authority&&!db.prepare(authority.sql).get(...authority.args))authority.denied();
    const result=action();
    db.exec('COMMIT;');
    return result;
  } catch(error) {
    if(db.isTransaction)db.exec('ROLLBACK;');
    throw error;
  }
}
class Statement {
  constructor(readonly sql: string, readonly parameters: SQLInputValue[] = [], readonly conditional=false) {}
  bind(...parameters: SQLInputValue[]) { return new Statement(this.sql, parameters, this.conditional); }
  whenPreviousChanged() { return new Statement(this.sql, this.parameters, true); }
  execute() {
    const db = sqlite();
    const results = db.prepare(this.sql).all(...this.parameters);
    const changes = db.prepare('SELECT changes() AS changes').get()!.changes;
    return { success: true, results, meta: { changes: Number(changes) } };
  }
  async all<T = Record<string, unknown>>() { return this.execute() as { success: boolean; results: T[]; meta: { changes: number } }; }
  async first<T = Record<string, unknown>>(column?: string) {
    const row = sqlite().prepare(this.sql).get(...this.parameters);
    return (row ? (column ? row[column] : row) : null) as T | null;
  }
  async run() { return writeAuthority.getStore()?writeTransaction(()=>this.execute()):this.execute(); }
}
const sqliteDatabase = {
  // data_version observes commits by other connections; total_changes observes all
  // writes through this connection (including batches/triggers). No guessed TTL.
  async readVersion() {
    const connection = sqlite();
    return JSON.stringify([connection.prepare('PRAGMA data_version').get()!.data_version, connection.prepare('SELECT total_changes() n').get()!.n]);
  },
  async portfolioReadVersion(){return JSON.stringify(sqlite().prepare('SELECT data_revision,scope_revision FROM portfolio_revision WHERE id=1').get());},
  prepare: (sql: string | SqlQuery) => new Statement(typeof sql==='string'?sql:sql.sqlite),
  async batch(statements: Statement[]) {
    return writeTransaction(()=>{
      const results:ReturnType<Statement['execute']>[]=[];
      for(const statement of statements){
        if(statement.conditional&&!results.length)throw new Error('Missing batch dependency');
        results.push(statement.conditional&&results.at(-1)!.meta.changes!==1?{success:true,results:[],meta:{changes:0}}:statement.execute());
      }
      return results;
    });
  },
};
const pgDatabase=postgresApplicationDatabase(getBusinessRuntime);
const selectedDatabase=()=>postgresBusinessEnabled()?pgDatabase:sqliteDatabase as unknown as ApplicationDatabase;
const database:ApplicationDatabase={
  prepare:query=>selectedDatabase().prepare(query),
  batch:<T=Record<string,unknown>>(statements:ApplicationStatement[])=>selectedDatabase().batch<T>(statements),
  readVersion:()=>selectedDatabase().readVersion!(),
  portfolioReadVersion:()=>selectedDatabase().portfolioReadVersion!(),
};
const excelMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function objectPath(key: string) {
  const root = resolve(dataDirectory, 'files');
  const result = resolve(root, key);
  if (!result.startsWith(root + sep) || key.includes('\\')) throw new Error('Invalid export key');
  return result;
}
const files = {
  async get(key: string) {
    try {
      const bytes = await readFile(objectPath(key));
      return { size: bytes.byteLength, body: new Response(bytes).body!, httpMetadata: { contentType: excelMime },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        writeHttpMetadata: (headers: Headers) => headers.set('Content-Type', excelMime) };
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  },
  async put(key: string, value: Uint8Array | ArrayBuffer) {
    const path = objectPath(key), temporary = path + '.' + randomUUID() + '.tmp';
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, new Uint8Array(value), { mode: 0o600 });
    try {
      if(postgresBusinessEnabled()){
        if(!/^templates\/(accesorii|standuri)\.xlsx$/.test(key))throw new Error('PostgreSQL order exports require the durable export lifecycle');
        const authority=writeAuthority.getStore()?.postgresql;
        if(!authority)throw new Error('Missing PostgreSQL file publication authority');
        await getBusinessRuntime().database.write(async()=>{renameSync(temporary,path);},authority);
      }
      else if(writeAuthority.getStore())writeTransaction(()=>renameSync(temporary,path));
      else renameSync(temporary,path);
    } finally { await rm(temporary,{force:true}); }
  },
  async delete(key: string) { await rm(objectPath(key), { force: true }); },
};
// The application uses only prepare/batch and get/put/delete from these bindings.
export const env = { DB: database, FILES: files as unknown as R2Bucket };
