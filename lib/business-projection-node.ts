import { DatabaseSync } from 'node:sqlite';
import { constants, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync,
  statfsSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn, setTimeout as pause } from 'node:timers/promises';
import { getBusinessRuntime } from './business-runtime-node';
import { safeSqlInteger, sqlQuery, type SqlReader, type SqlValue } from './sql-database';
import { businessStatement } from './business-sql';
import { businessRowByteLimit } from './business-resource-bounds';
import { readHistoryGeneration } from './business-history';
import { readBusinessSourceState, sourceDigest, sourceSchemaVersion, type BusinessSourceState } from './business-source-state';
import { BUSINESS_PROJECTION_VERSION, PROJECTION_PATHS, REPORT_SCHEMA_KEYS, REPORT_SETTING_KEYS, REPORT_SETTING_PREFIXES, projectedTable, storageIdentifier,
  type StorageColumn, type StorageSchema, type StorageTable } from './business-projection-contract';
import { historyFileGeneration, historyLogicalRevision } from './history-source-generation';
import { BusinessProjectionPreparing, prepareProjectionTransaction } from './business-projection-budget';
import { ProjectionChecks, prepareProjectionComponent, readVerifiedProjectionComponent, type ProjectionComponent } from './business-projection-verification';

const GIB = 1024 ** 3;
const reserveBytes = 40 * GIB;
const byteLimit = 64 * GIB;
const batchRows = 512;
const batchBytes = 2 * 1024 ** 2;
type Component = ProjectionComponent;
export type BusinessProjection = Readonly<{directory: string; version: string; state: BusinessSourceState;
  components: readonly Component[]; historyGeneration: string}>;

// Report-only readers never receive import state. SIM preparation shares the
// checked files, but gets its own snapshot and cannot satisfy a pinned report.
type ActivationProjection = Readonly<{directory: string; version: string; publicationDirectory: string}>;
type SalesProjection = Readonly<{directory: string; version: string; salesOnly: true}>;
type SimStageProjection = Pick<BusinessProjection, 'directory' | 'state' | 'components'> &
  Readonly<{publicationDirectory: string}>;
type Projection = BusinessProjection | ActivationProjection | SimStageProjection;
type Profile = 'full' | 'activations' | 'sim-stage';
const activationKeys = ['application', 'vodafone_ledger', 'vodafone_report', 'digi_ledger', 'digi_report', 'vodafone_focus'] as const;
const activationProfile = 'activations-v1';

/** Explicit typed conversion, without a global PostgreSQL parser or JSON coercion. */
export function projectionValue(column: StorageColumn, value: unknown): SqlValue {
  if (value === null) { if (!column.nullable) throw new Error('Unexpected projection NULL'); return null; }
  if (column.affinity === 'text' && typeof value === 'string') return value;
  if (column.affinity === 'blob' && value instanceof Uint8Array) {
    // Node 22 can return a zero-length SQLite BLOB with a null backing pointer.
    // Rebinding that view stores SQL NULL. A fresh empty buffer preserves BLOB.
    return value.byteLength === 0 ? new Uint8Array(0) : value;
  }
  if (column.affinity === 'real' && typeof value === 'number' && Number.isFinite(value)) return value;
  if (column.affinity === 'integer') {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === 'bigint' || typeof value === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value)) {
      const integer = BigInt(value);
      if (integer >= -BigInt('9223372036854775808') && integer < BigInt('9223372036854775808')) return integer;
    }
  }
  throw new Error('Projection value does not match its qualified storage contract');
}

function capacity(directory: string, extra = 0) {
  const disk = statfsSync(directory, {bigint: true});
  if (disk.bavail * disk.bsize < BigInt(reserveBytes + extra)) throw new Error('Reporting projection disk reserve would be exceeded');
}
function managedBytes(root:string){
  let total=0,entries=0;const inodes=new Set<string>();
  const scan=(path:string,depth:number)=>{
    if(!existsSync(path))return;
    for(const name of readdirSync(path)){
      if(++entries>100_000)throw Error('Reporting cache inventory exceeded bound');
      const file=join(path,name),s=lstatSync(file);if(s.isSymbolicLink())continue;
      if(s.isDirectory()){if(depth>0)scan(file,depth-1);continue;}
      const identity=s.dev+':'+s.ino;if(!inodes.has(identity)){inodes.add(identity);total+=s.size;}
    }
  };
  for(const folder of ['components','collections','building'])scan(join(root,folder),4);
  return total;
}
const activationPaths = activationKeys.map(key => PROJECTION_PATHS[key]);
const digiFiles = activationPaths.filter(path => path.startsWith('digi/')).length;
// Check the complete link set before using a restored subset or relying on it
// for retention. This does not substitute for verifying the component files.
function checkActivationLayout(root:string, folder:string, name:string,
  ready:{format:string; profile:string; version:string; components:Component[]}) {
  const digi = join(folder, 'digi');
  if (ready.format !== BUSINESS_PROJECTION_VERSION || ready.profile !== activationProfile ||
      name !== activationProfile + '-' + ready.version || !lstatSync(digi).isDirectory() ||
      !Array.isArray(ready.components) || ready.components.length !== activationKeys.length) {
    throw Error('Invalid activation collection');
  }
  for (const [i,key] of activationKeys.entries()) {
    const item = ready.components[i];
    if (item?.key !== key || !/^[a-f0-9]{64}$/.test(item.version) ||
        item.path !== join(root, 'components', key + '-' + item.version, 'data.sqlite') ||
        readlinkSync(join(folder, activationPaths[i])) !== item.path) throw Error('Invalid activation collection');
  }
  // In addition to those links the root contains only ready.json and digi/.
  if (readdirSync(folder).length !== activationPaths.length - digiFiles + 2 ||
      readdirSync(digi).length !== digiFiles) throw Error('Invalid activation collection');
}

/** Only disposable cache entries are removed. In-flight reads are bounded to 11 minutes. */
function pruneCache(root:string,current:string,activationCollection:string,state:BusinessSourceState){
  const cutoff=Date.now()-30*60_000;
  // The pending collection has no receipt yet. Its unchanged components can
  // outlive every earlier collection. Retain only exact snapshot identities
  // here and let component() perform the usual file and receipt verification.
  const used=new Set(REPORT_SCHEMA_KEYS.map(key=>key+'-'+sourceSchemaVersion(state,key)));
  const collections=join(root,'collections');
  let incompleteSubset=false;
  if(existsSync(collections))for(const name of readdirSync(collections)){
    if(/^\.building-[a-f0-9-]{36}$/.test(name)){
      const path=join(collections,name),s=lstatSync(path);if(s.isDirectory()&&!s.isSymbolicLink()&&s.mtimeMs<cutoff)rmSync(path,{recursive:true});continue;
    }
    const subset=name.startsWith(activationProfile+'-');
    if(!/^[a-f0-9]{64}$/.test(subset?name.slice(activationProfile.length+1):name))continue;
    const folder=join(collections,name),entry=lstatSync(folder);if(!entry.isDirectory()||entry.isSymbolicLink())continue;
    // The full set above already pins every current activation component.
    // A missing partial receipt must not block publication of the full profile.
    if(name===activationCollection)continue;
    if(name!==current&&entry.mtimeMs<cutoff){rmSync(folder,{recursive:true});continue;}
    try {
      const ready=JSON.parse(readFileSync(join(folder,'ready.json'),'utf8'));
      if(subset)checkActivationLayout(root,folder,name,ready);
      if(!Array.isArray(ready.components))throw Error('Invalid reporting cache receipt');
      for(const item of ready.components)used.add(item.key+'-'+item.version);
    } catch (error) {
      // An older partially restored subset cannot authorize any deletion.
      // Retain components until the incomplete directory ages out.
      if(!subset)throw error;
      incompleteSubset=true;
    }
  }
  const components=join(root,'components');
  if(!incompleteSubset&&existsSync(components))for(const name of readdirSync(components)){
    if(!/^[a-z_]+-[a-f0-9]{64}$/.test(name)||used.has(name))continue;
    const folder=join(components,name),entry=lstatSync(folder);
    if(entry.isDirectory()&&!entry.isSymbolicLink()&&entry.mtimeMs<cutoff)rmSync(folder,{recursive:true});
  }
  const building=join(root,'building');
  if(existsSync(building))for(const name of readdirSync(building)){
    if(!/^[a-f0-9-]{36}$/.test(name))continue;
    const path=join(building,name),s=lstatSync(path);if(s.isDirectory()&&!s.isSymbolicLink()&&s.mtimeMs<cutoff)rmSync(path,{recursive:true});
  }
}
function rootPath() {
  const configured = process.env.MOBIUP_PG_PROJECTION_DIR;
  if (!configured || !isAbsolute(configured)) throw new Error('Explicit private PostgreSQL projection directory required');
  const root = resolve(configured);
  if (root === resolve(process.env.MOBIUP_DATA_DIR || './work/server-data') || root === '/') {
    throw new Error('Reporting projections must be separate from authoritative files');
  }
  mkdirSync(root, {recursive: true, mode: 0o700});
  const info = lstatSync(root);
  if (!info.isDirectory()||info.isSymbolicLink()||(info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error('Reporting projection directory must be private');
  capacity(root);
  return root;
}
function schemaTable(schema: StorageSchema, table: StorageTable) {
  return storageIdentifier(schema.key) + '.' + storageIdentifier(table.name);
}

/** Streaming keyset batches stay inside the caller's REPEATABLE READ snapshot. */
export async function exportProjectionTable(transaction: SqlReader, schema: StorageSchema,
  table: StorageTable, target: DatabaseSync, checkCapacity: () => void = () => {}) {
  const columns = table.columns.map(column => storageIdentifier(column.name));
  const names = columns.join(',');
  const filter=schema.key==='application'&&table.name==='settings'?
    '(key IN ('+REPORT_SETTING_KEYS.map(key=>"'"+key+"'").join(',')+') OR '+REPORT_SETTING_PREFIXES.map(prefix=>"key LIKE '"+prefix+"%'").join(' OR ')+')':'';
  // Measure logical field lengths on the server BEFORE fetching values. TOAST
  // pointers and row-count-only limits cannot bound the driver's decoded batch.
  // The measurement and every fetch share the caller's immutable RR snapshot.
  const rowSize=table.columns.map(column=>column.affinity==='text'||column.affinity==='blob'
    ?`COALESCE(pg_catalog.octet_length(${storageIdentifier(column.name)})::bigint,0)+32`
    :'64').join('+');
  const bound=await transaction.query(sqlQuery('read','SELECT 0 WHERE 0',
    `SELECT COALESCE(MAX(${rowSize}),0)::text AS maximum_row_bytes FROM ${schemaTable(schema,table)}${filter?' WHERE '+filter:''}`));
  const maximum=safeSqlInteger(bound.rows[0]?.maximum_row_bytes);
  if(maximum<0||maximum>businessRowByteLimit(schema.key,table.name))throw Error('Reporting row exceeded its byte bound');
  const perFetch=Math.max(1,Math.min(batchRows,Math.floor(batchBytes/Math.max(1,maximum))));
  const insert = target.prepare(`INSERT INTO ${storageIdentifier(table.name)}(${names}) VALUES(${columns.map(() => '?').join(',')})`);
  const hasKey = table.primaryKey.length > 0 && table.primaryKey.every(key => !table.columns.find(column => column.name === key)!.nullable);
  if(!hasKey){
    // Heap locations are used ONLY as an iteration cursor inside this pinned
    // snapshot. They never become a business key, cache version or receipt.
    // Bounded page ranges preserve all duplicate/NULL rows without OFFSET scans.
    const alias='__comenzi_projection_ctid';if(table.columns.some(c=>c.name===alias))throw Error('Reserved projection cursor name');
    await transaction.query(sqlQuery('read','SELECT 0 WHERE 0',`SELECT ${names} FROM ${schemaTable(schema,table)} WHERE FALSE`));
    const size=await transaction.query(sqlQuery('read','SELECT 0 WHERE 0',
      "SELECT ((pg_catalog.pg_relation_size($1::pg_catalog.regclass)+pg_catalog.current_setting('block_size')::bigint-1)/pg_catalog.current_setting('block_size')::bigint)::text AS pages"),[schemaTable(schema,table)]);
    const pages=safeSqlInteger(size.rows[0]?.pages);if(pages<0)throw Error('Invalid reporting table size');
    let count=0;
    for(let block=0;block<pages;block+=128){
      let after='('+block+',0)';const upper=''+(block+128);
      for(;;){
        const result=await transaction.query(sqlQuery('read','SELECT 0 WHERE 0',
          `SELECT ${names},ctid::text AS ${storageIdentifier(alias)} FROM ${schemaTable(schema,table)} WHERE ctid>$1::tid AND ctid<$2::tid${filter?' AND '+filter:''} ORDER BY ctid LIMIT ${perFetch}`),[after,'('+upper+',0)']);
        for(const row of result.rows)insert.run(...table.columns.map(column=>projectionValue(column,row[column.name])));
        count+=result.rows.length;checkCapacity();
        if(result.rows.length<perFetch)break;
        const next=result.rows.at(-1)![alias];if(typeof next!=='string'||!/^\([0-9]+,[0-9]+\)$/.test(next)||next===after)throw Error('Invalid transient reporting cursor');
        after=next;await yieldTurn();
      }
      await yieldTurn();
    }
    return count;
  }
  const keys = hasKey ? table.primaryKey : [];
  let last: SqlValue[] | undefined, count = 0;
  for (;;) {
    const statement = businessStatement('read', (_dialect, bind) => {
      const predicates=[...(last?[`(${keys.map(storageIdentifier).join(',')}) > (${last.map(bind).join(',')})`]:[]),...(filter?[filter]:[])];
      const after=predicates.length?' WHERE '+predicates.join(' AND '):'';
      const order = (hasKey ? keys.map(storageIdentifier) : columns).join(',');
      // The bounded OFFSET path is only for small projection tables without an identity.
      return `SELECT ${names} FROM ${schemaTable(schema, table)}${after} ORDER BY ${order} LIMIT ${perFetch}`
        + (!hasKey ? ' OFFSET ' + count : '');
    });
    const result = await transaction.query(statement.query, statement.values);
    for (const row of result.rows) insert.run(...table.columns.map(column => projectionValue(column, row[column.name])));
    count += result.rows.length;
    if (!hasKey && count > 100_000) throw new Error('Large projection table requires an approved streaming identity');
    checkCapacity();
    if (result.rows.length < perFetch) break;
    if (hasKey) last = keys.map(key => projectionValue(table.columns.find(column => column.name === key)!, result.rows.at(-1)![key]));
    await yieldTurn();
  }
  return count;
}

async function component(transaction: SqlReader, root: string, state: BusinessSourceState, schema: StorageSchema, checks: ProjectionChecks, signal: AbortSignal): Promise<Component> {
  const version = sourceSchemaVersion(state, schema.key);
  const finalDirectory = join(root, 'components', schema.key + '-' + version);
  const finalPath = join(finalDirectory, 'data.sqlite');
  const existing = await readVerifiedProjectionComponent(finalPath, schema.key, version, checks);
  signal.throwIfAborted();
  if (existing) return existing;
  const directory = join(root, 'building', randomUUID());
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const path = join(directory, 'data.sqlite');
  const database = new DatabaseSync(path);
  const tables = schema.tables.map(table => projectedTable(schema, table)).filter((table): table is StorageTable => !!table);
  const tableNames = new Set(tables.map(table => table.name));
  let published = false;
  try {
    database.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA foreign_keys=OFF; PRAGMA cache_size=-4096; BEGIN');
    for (const table of tables) {
      if (schema.key === 'application' && table.name === 'users') {
        database.exec(`CREATE TABLE users(${table.columns.map(column => storageIdentifier(column.name) + ' ' + column.affinity.toUpperCase()).join(',')})`);
      } else {
        const definition = schema.objects.find(object => object.type === 'table' && object.name === table.name);
        if (!definition) throw new Error('Missing reporting table definition');
        database.exec(definition.sql);
      }
      await exportProjectionTable(transaction, schema, table, database, () => {
        signal.throwIfAborted();
        const bytes = statSync(path).size;
        if (bytes > byteLimit || managedBytes(root)>byteLimit) throw new Error('Reporting cache exceeds its size limit');
        capacity(root);
      });
    }
    for (const object of schema.objects) {
      if (object.type === 'table' || !tableNames.has(object.table) && object.type !== 'view') continue;
      if (schema.key === 'application' && (object.type !== 'index' || object.table === 'users')) continue;
      database.exec(object.sql);
      // Keep consecutive synchronous index builds from monopolizing one HTTP turn.
      if (object.type === 'index') { await yieldTurn(); signal.throwIfAborted(); }
    }
    database.exec('COMMIT');
    database.close();
    chmodSync(path, 0o400);
    const verified = await prepareProjectionComponent(path, {key: schema.key, version, path: finalPath}, checks);
    signal.throwIfAborted();
    mkdirSync(dirname(finalDirectory), {recursive: true, mode: 0o700});
    try { renameSync(directory, finalDirectory); published = true; }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
      const raced = await readVerifiedProjectionComponent(finalPath, schema.key, version, checks);
      if (!raced) throw error;
      return raced;
    }
    verified.publishVerification();
    return verified.component;
  } finally {
    try { database.close(); } catch { /* already closed before atomic publication */ }
    if (!published) rmSync(directory, {recursive: true, force: true});
  }
}

/** Only freshness metadata is adapted for the disposable SQLite read model. */
function adaptHistoryMetadata(directory: string, expectedLogicalGeneration: string) {
  const history = join(directory, PROJECTION_PATHS.history);
  const activity = join(directory, PROJECTION_PATHS.partner_activity);
  const source = new DatabaseSync(history, {readOnly: true});
  const snapshot = new DatabaseSync(activity);
  try {
    const row = snapshot.prepare("SELECT value FROM meta WHERE key='snapshot'").get();
    if (!row || typeof row.value !== 'string') throw new Error('Missing activity projection metadata');
    const metadata = JSON.parse(row.value);
    if (metadata.sourceLogicalRevision !== expectedLogicalGeneration) throw new Error('PostgreSQL activity projection is stale');
    source.exec('BEGIN');
    const logical = historyLogicalRevision(source), generation = historyFileGeneration(history);
    if (!logical || !generation) throw new Error('Disposable history revision is unavailable');
    metadata.sourceLogicalRevision = logical;
    metadata.sourceGeneration = generation;
    snapshot.prepare("UPDATE meta SET value=? WHERE key='snapshot'").run(JSON.stringify(metadata));
  } finally { source.close(); snapshot.close(); }
  chmodSync(activity, 0o400);
}

// Two ready collections may reference the same component after a reboot.
// Let the first reader publish its proof. The follower independently reopens
// the pair and checks its receipt and identity before accepting the memo.
const verifying = new Map<string, Promise<Component | undefined>>();
function readComponent(path:string, key:StorageSchema['key'], version:string, checks:ProjectionChecks): Promise<Component | undefined> {
  const prior = verifying.get(path);
  if (prior) return prior.then(() => readComponent(path, key, version, checks));
  const read = readVerifiedProjectionComponent(path, key, version, checks);
  verifying.set(path, read);
  const clear = () => { verifying.delete(path); };
  void read.then(clear, clear);
  return read;
}

function reportingVersion(state: BusinessSourceState) {
  return sourceDigest(JSON.stringify([BUSINESS_PROJECTION_VERSION, REPORT_SCHEMA_KEYS.map(key => sourceSchemaVersion(state, key))]));
}

// Imported months require only sales.sqlite. A publisher can be rebuilding
// unrelated operator ledgers while this exact immutable component is ready.
// This path never exports data or accepts a stale sales revision. The caller
// still checks the full publication version after the worker finishes.
async function importedSalesProjection(month: string): Promise<SalesProjection | undefined> {
  const root = rootPath();
  const state = await getBusinessRuntime().database.read(readBusinessSourceState);
  const expected = sourceSchemaVersion(state, 'sales');
  const directory = join(root, 'components', 'sales-' + expected);
  const path = join(directory, 'data.sqlite');
  const checks = new ProjectionChecks();
  try {
    const item = await readComponent(path, 'sales', expected, checks);
    if (!item) return;
    // Keep a directly used component inside the same retention window as
    // a ready collection, even if a newer generation appears during the read.
    const now = new Date();
    utimesSync(directory, now, now);
    const db = new DatabaseSync(path, {readOnly: true});
    try {
      // Match currentSalesImport. A missing import needs the history fallback
      // from a full projection and must never turn into an empty sales report.
      const current = db.prepare('SELECT 1 FROM sales_months m JOIN sales_imports i ON i.id=m.import_id WHERE m.month=?').get(month);
      if (!current) return;
    } finally { db.close(); }
    return {directory, version: reportingVersion(state), salesOnly: true};
  } finally { await checks.close(); }
}

const flights = new Map<Profile, Promise<Projection>>();
/** All ten source versions and every exported row come from one database snapshot. */
export function getBusinessProjection(deadline:undefined, profile:'sim-stage'): Promise<SimStageProjection>;
export function getBusinessProjection(deadline?:number): Promise<BusinessProjection>;
export function getBusinessProjection(deadline:undefined, profile:'activations'): Promise<ActivationProjection>;
export function getBusinessProjection(deadline:undefined, profile:'sales', month:string): Promise<SalesProjection | BusinessProjection>;
export function getBusinessProjection(deadline?:number, profile:Profile|'sales'='full', month?:string): Promise<Projection | SalesProjection> {
  if (profile === 'sales' && month !== undefined) {
    return importedSalesProjection(month).then<SalesProjection | BusinessProjection>(ready => ready ?? getBusinessProjection());
  }
  if (profile === 'sales') throw Error('A sales projection requires a month');
  // The initiating caller owns the transaction budget. Followers share its work
  // and a bounded follower can stop waiting without changing that transaction.
  const current = flights.get(profile);
  if (current) return current;
  const flight = awaitPublisher(profile, deadline).finally(() => { flights.delete(profile); });
  flights.set(profile, flight);
  return flight;
}
// A competing process may be publishing the very collection we need.
// Retry outside the transaction so each pass sees a fresh snapshot. Share
// the wait with local followers and never hold a DB connection while asleep.
async function awaitPublisher(profile:Profile, deadline?: number): Promise<Projection> {
  const waitUntil = Math.min(deadline ?? Infinity, performance.now() + 15_000);
  let delay = 100;
  for (;;) {
    try { return await buildProjection(profile, deadline); }
    catch (error) {
      if (!(error instanceof BusinessProjectionPreparing) || performance.now() + delay >= waitUntil) throw error;
      await pause(delay);
      if (performance.now() >= waitUntil) throw error;
      delay = Math.min(1000, delay * 2);
    }
  }
}

async function buildProjection(profile:Profile, deadline?:number): Promise<Projection> {
  const checks = new ProjectionChecks();
  try { return await buildWithChecks(checks, profile, deadline); }
  finally { await checks.close(); }
}

async function buildWithChecks(checks: ProjectionChecks, profile:Profile, deadline?:number): Promise<Projection> {
  const root = rootPath(), runtime = getBusinessRuntime();
  return runtime.database.read(async transaction => {
    await prepareProjectionTransaction(transaction,deadline);
    const state = await readBusinessSourceState(transaction);
    const historyGeneration = await readHistoryGeneration(transaction, runtime.schemas);
    const version = reportingVersion(state);
    // Keep the full source fence and the logical path used by Focus revisions.
    // Only the materialized files and the cache identity differ.
    const partial = profile === 'activations' || profile === 'sim-stage';
    const keys = partial ? activationKeys : REPORT_SCHEMA_KEYS;
    const activationCollection = activationProfile + '-' + version;
    const collection = partial ? activationCollection : version;
    const final = join(root, 'collections', collection);
    const components: Component[] = [];
    const publicationDirectory = join(root, 'collections', version);
    const result = profile === 'sim-stage' ? {directory: final, state, components, publicationDirectory}
      : profile === 'activations' ? {directory: final, version, publicationDirectory}
      : {directory: final, version, state, components, historyGeneration};
    const receipt = join(final, 'ready.json');
    const folder = partial ? lstatSync(final,{throwIfNoEntry:false}) : undefined;
    if (folder && (!folder.isDirectory() || !lstatSync(receipt,{throwIfNoEntry:false})?.isFile())) {
      throw Error('Incomplete activation collection');
    }
    if (existsSync(receipt)) {
      const ready = JSON.parse(readFileSync(receipt, 'utf8'));
      if (ready.version !== version || ready.historyGeneration !== historyGeneration||!Array.isArray(ready.components)||ready.components.length!==keys.length ||
          ready.profile !== (partial ? activationProfile : undefined)) throw new Error('Invalid reporting collection');
      if (partial) checkActivationLayout(root, final, collection, ready);
      for(const key of keys){
        const expected=sourceSchemaVersion(state,key),path=join(root,'components',key+'-'+expected,'data.sqlite');
        const item=await readComponent(path,key,expected,checks);
        if(!item||item.key!==key)throw new Error('Reporting collection component missing');
        if (partial) {
          const saved = ready.components[components.length];
          if (saved.version !== expected || saved.sha256 !== item.sha256 || saved.bytes !== item.bytes) {
            throw Error('Invalid activation collection');
          }
        }
        components.push(item);
      }
      const now=new Date();utimesSync(final,now,now);return result;
    }
    // A database-local builder lock bounds aggregate work across HTTP/import
    // processes. It is independent from the mandatory business WRITE lock.
    // Connection loss releases it; no stale PID files or unsafe lock takeover.
    const admission = await transaction.query(sqlQuery('read', 'SELECT 0 AS admitted',
      'SELECT pg_catalog.pg_try_advisory_xact_lock(1129270605,2) AS admitted'));
    if (admission.rows[0]?.admitted !== true) throw new BusinessProjectionPreparing('Reporting projection is being prepared');
    // A report and a SIM preview may target the same subset. If the other
    // publisher won while we waited, reopen and validate its entire receipt.
    if (partial && lstatSync(final,{throwIfNoEntry:false})) {
      throw new BusinessProjectionPreparing('Reporting projection just published');
    }
    pruneCache(root,version,activationCollection,state);
    if(managedBytes(root)>byteLimit)throw new Error('Reporting cache exceeds its size limit');
    // Only one lane may export from the pinned SQL transaction. Independently
    // verify reusable components in another lane, e.g. after an import + reboot.
    // Existence only schedules work. Both lanes still verify every component.
    const reuse = new ProjectionChecks(), stop = new AbortController();
    const plan = keys.map((key, index) => {
      const expected = sourceSchemaVersion(state, key);
      const path = join(root, 'components', key + '-' + expected, 'data.sqlite');
      return {key, index, expected, path, existing: existsSync(path)};
    });
    async function collect(existing: boolean) {
      try {
        for (const item of plan) {
          if (stop.signal.aborted || item.existing !== existing) continue;
          const {key, index, expected, path} = item;
          const value = existing
            ? await readComponent(path, key, expected, reuse)
            : await component(transaction, root, state, state.manifest.schemas.find(schema => schema.key === key)!, checks, stop.signal);
          if (!value || value.key !== key) throw Error('Reporting collection component missing');
          components[index] = value;
        }
      } catch (error) { stop.abort(error); }
    }
    // Drain both lanes before releasing the transaction and its publisher lock.
    try { await Promise.all([collect(true), collect(false)]); }
    finally { await reuse.close(); }
    stop.signal.throwIfAborted();
    const directory = join(root, 'collections', '.building-' + randomUUID());
    mkdirSync(directory, {recursive: true, mode: 0o700});
    let published = false;
    try {
      for (const item of components) {
        const output = join(directory, PROJECTION_PATHS[item.key]);
        mkdirSync(dirname(output), {recursive: true, mode: 0o700});
        if (item.key === 'partner_activity') {
          copyFileSync(item.path, output, constants.COPYFILE_FICLONE);
          chmodSync(output, 0o600);
        } else symlinkSync(item.path, output);
      }
      if (!partial) adaptHistoryMetadata(directory, historyGeneration);
      writeFileSync(join(directory, 'ready.json'), JSON.stringify({format: BUSINESS_PROJECTION_VERSION, version, historyGeneration,components,
        profile: partial ? activationProfile : undefined}), {mode: 0o400, flag: 'wx'});
      try { renameSync(directory, final); published = true; }
      catch (error) {
        // Do not hand a worker an unverified pre-existing partial directory.
        if (partial || !['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
      }
      return result;
    } finally { if (!published) rmSync(directory, {recursive: true, force: true}); }
  });
}

export async function businessReportingVersion(): Promise<string> {
  return getBusinessRuntime().database.read(async transaction => {
    const state = await readBusinessSourceState(transaction);
    return reportingVersion(state);
  });
}
