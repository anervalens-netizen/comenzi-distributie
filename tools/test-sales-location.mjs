import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createHash,randomUUID } from 'node:crypto';

// Entirely fictional identities and places; reproduce a shared source code without private data.
const root = process.cwd(), directory = mkdtempSync(resolve(tmpdir(), 'sales-location-'));
symlinkSync(resolve('node_modules'),resolve(directory,'node_modules'),'dir');
process.env.MOBIUP_DATA_DIR = directory;
const app = new DatabaseSync(resolve(directory, 'mobiup.sqlite'));
app.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT,active INTEGER,site_code TEXT,warehouse_name TEXT,warehouse_id TEXT,manager_scope TEXT,must_change_password INTEGER NOT NULL DEFAULT 0,profile_revision INTEGER NOT NULL DEFAULT 1);
CREATE TABLE manager_agents(manager_id TEXT,agent_id TEXT);
CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,expires_at INTEGER);`);
const add = (id, role, site, warehouse, scope = 'assigned', active = 1) => app.prepare('INSERT INTO users(id,name,role,active,site_code,warehouse_name,warehouse_id,manager_scope) VALUES(?,?,?,?,?,?,?,?)').run(id, `Synthetic ${id}`, role, active, site, warehouse, warehouse ? `warehouse-${id}` : null, scope);
add('north', 'agent', 'OLD-NORTH', 'TR Oraș Nord 01');
add('south', 'agent', 'SHARED', 'TR Oras Sud 01');
add('stable', 'agent', 'STABLE', 'TR Oras Est 04');
add('seller', 'manager', 'SELLER', null);
add('peer', 'manager', '', null);
add('different', 'manager', 'DIFFERENT', null);
add('inactive-manager', 'manager', 'INACTIVE-MANAGER', null, 'assigned', 0);
add('global', 'manager', '', null, 'global');
add('site-only', 'agent', 'ONLY', null);
add('inactive', 'agent', 'DISABLED', 'TR Inactive', 'assigned', 0);
for (const manager of ['seller', 'peer']) for (const agent of ['north', 'stable']) app.prepare('INSERT INTO manager_agents VALUES(?,?)').run(manager, agent);
for (const agent of ['north', 'stable', 'south']) app.prepare('INSERT INTO manager_agents VALUES(?,?)').run('different', agent);
for (const agent of ['north', 'stable']) app.prepare('INSERT INTO manager_agents VALUES(?,?)').run('inactive-manager', agent);
const token='synthetic-sales-location-session';
app.prepare('INSERT INTO sessions VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'),'global',Date.now()+3600000);
const user = id => { const row = app.prepare('SELECT * FROM users WHERE id=?').get(id); return { id, role: row.role, managerScope: row.manager_scope, profileVersion: String(row.profile_revision), siteCode: row.site_code, warehouseName: row.warehouse_name }; };
const stubs = {
  './server': `import {DatabaseSync} from 'node:sqlite';import {resolve} from 'node:path';import {createHash} from 'node:crypto';
    export const sha256=value=>createHash('sha256').update(value).digest('hex');
    export const sessionToken=req=>req.headers.get('Cookie')?.match(/(?:^|;\\s*)mobiup_session=([^;]+)/)?.[1]||'';
    const connection=new DatabaseSync(resolve(process.env.MOBIUP_DATA_DIR,'mobiup.sqlite'));
    export const db=()=>({prepare(sql){sql=typeof sql==='string'?sql:sql.sqlite;let args=[];return {bind(...values){args=values;return this},async all(){return {results:connection.prepare(sql).all(...args)}},async first(){return connection.prepare(sql).get(...args)||null}}}});
    export class AppError extends Error { constructor(status,message){ super(message); this.status=status; } }; export const catalog=[];export const fail=(code,message)=>{throw new Error(code+': '+message)};
    export const isGlobalManager=user=>user.role==='manager'&&user.managerScope==='global';
    export const requireManager=user=>{if(user.role!=='manager')fail(403,'manager required')};
    export const readLimited=async req=>new Uint8Array(await req.arrayBuffer());export const response=value=>Response.json(value);`,
  './catalog': 'export const readCatalog=async()=>({products:[]});',
  './sales-parser-runtime': 'export const parseSalesFileRuntime=async bytes=>JSON.parse(new TextDecoder().decode(bytes));',
  './sales-file': `import {createHash} from 'node:crypto';export const SALES_FILE_LIMIT=8*1024*1024;export const salesHash=value=>createHash('sha256').update(value).digest('hex');`,
};
try {
  const { salesLocationKey } = await import('../lib/sales-location.ts');
  assert.equal(salesLocationKey('TR Oras-Sud 01'), salesLocationKey(' tr ORAȘ sud  01 '));
  assert.notEqual(salesLocationKey('TR AB'), salesLocationKey('TR A-B'), 'Normalization must not merge distinct alphanumeric tokens');
  for (const name of ['sales-server', 'sales-store', 'sales-view-worker']) await build({ entryPoints: [resolve(root, `lib/${name}.ts`)], outfile: resolve(directory, `${name}.mjs`), bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [{ name: 'synthetic', setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, args => {
      if (args.path in stubs) return { path: args.path, namespace: 'synthetic' };
      if (args.path === './sales-view-runtime') return { path: resolve(root, 'lib/sales-view-node.ts') };
      if (args.path.endsWith('resources/seed.json')) return { path: 'seed', namespace: 'synthetic' };
    });
    plugin.onLoad({ filter: /.*/, namespace: 'synthetic' }, args => ({ contents: args.path === 'seed' ? 'export default {products:[]}' : stubs[args.path], loader: 'js' }));
  } }] });
  process.chdir(directory);
  const { salesView, salesUpload } = await import(pathToFileURL(resolve(directory, 'sales-server.mjs')));
  const store = await import(pathToFileURL(resolve(directory, 'sales-store.mjs')));
  const month = '2026-09';
  const row = (siteCode, location, extra = {}) => ({ rowNumber: 0, date: `${month}-01`, month, siteCode, location, itemCode: 'P1', itemName: 'Synthetic accessory', quantity: 1, brand: 'Synthetic', priceCents: 999, valueCents: 119, company: 'Synthetic', asm: '', regional: '', orderNumber: 'SAME', category: 'Accesorii', subCategory: '', agent: 'Untrusted source label', ...extra });
  const rows = [row('SHARED', 'tr ORAS-NORD 01'), row('SHARED', 'tr ORAS-NORD 01'), row('SHARED', 'tr ORAS-NORD 01', { quantity: -1, valueCents: -117 }), row('SHARED', 'TR Oras Sud 01'), row('STABLE', 'TR Oras Est 04'), row('SELLER', 'TR Seller Location'), row('OLD-NORTH', 'TR Historical Place'), row('ONLY', 'TR Site Only'), row('DISABLED', 'TR Inactive'), row('SELLER', 'TR Oras Sud 01')].map((r, i) => ({ ...r, rowNumber: i + 2 }));
  const preview = async (incoming = rows) => (await salesUpload(new Request('https://example.invalid/api/sales/preview', { method: 'POST', headers: { 'X-Sales-Filename': 'synthetic.xlsx' }, body: JSON.stringify(incoming) }), user('global'), false)).json();
  const read = async (id, query = '') => (await salesView(new Request(`https://example.invalid/api/sales?month=${month}${query}`), user(id))).json();
  const p = await preview();
  assert.equal(p.sites.filter(site => site.siteCode === 'SHARED').length, 2);
  assert.equal(p.mappings.find(m => m.location === 'tr ORAS-NORD 01').userId, 'north');
  assert.equal(p.mappings.find(m => m.siteCode === 'SHARED' && m.location === 'TR Oras Sud 01').userId, 'south');
  assert.equal(p.mappings.find(m => m.siteCode === 'SELLER' && m.location === 'TR Oras Sud 01').userId, 'south', 'Unique warehouse overrides a manager seller code too');
  assert.equal(p.mappings.find(m => m.siteCode === 'STABLE').userId, 'stable');
  assert.equal(p.mappings.find(m => m.location === 'TR Seller Location').userId, 'seller');
  for (const code of ['OLD-NORTH', 'DISABLED']) assert.equal(p.mappings.find(m => m.siteCode === code).status, 'missing');
  const apply = async (incoming, prior) => salesUpload(new Request('https://example.invalid/api/sales/import', { method: 'POST', headers: { Cookie: 'mobiup_session='+token, 'X-Sales-Filename': 'synthetic.xlsx', 'X-Sales-Hash': prior.fileHash, 'X-Sales-Revision': String(prior.revision), 'X-Sales-Mapping-Hash': prior.mappingHash }, body: JSON.stringify(incoming) }), user('global'), true);
  const sessionHash=createHash('sha256').update(token).digest('hex');
  app.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash);
  await assert.rejects(apply(rows, p), /401/, 'Revoked synthetic session cannot import');
  assert.equal(store.salesRevision(),0,'Denied import leaves the sales ledger unchanged');
  app.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sessionHash,'global',Date.now()+3600000);
  await apply(rows, p);
  const actionId=randomUUID(),authorization={userId:'global',profileVersion:1,managerScope:'global',tokenHash:sessionHash};
  const internal={authorization,action:{id:actionId,actor:{id:'global',label:'Synthetic global',type:'human'},period:{start:'2026-09-01',end:'2026-09-30'}}};
  const repeat=await salesUpload(new Request('https://example.invalid/internal',{method:'POST',headers:{'X-Sales-Filename':'synthetic.xlsx','X-Sales-Hash':p.fileHash,'X-Sales-Revision':String(p.revision),'X-Sales-Mapping-Hash':p.mappingHash},body:JSON.stringify(rows)}),user('global'),true,internal);
  const proof=(await repeat.json()).receipt;assert.equal(proof.effect,'no_change');assert.equal(proof.action_id,actionId);assert.equal(proof.verified,true);
  const salesDb=new DatabaseSync(resolve(directory,'sales.sqlite'),{readOnly:true});
  assert.deepEqual(JSON.parse(salesDb.prepare('SELECT value FROM sales_meta WHERE key=?').get('import_action_receipt:'+actionId).value),proof);salesDb.close();
  const national = await read('global');
  assert.deepEqual(national.summary, { rows: 10, quantity: 8, value: 9.54 });
  assert.deepEqual(national.summary, p.summary);
  assert.deepEqual([...national.sites].sort((a, b) => JSON.stringify([a.siteCode, a.location]).localeCompare(JSON.stringify([b.siteCode, b.location]))), [...p.sites].sort((a, b) => JSON.stringify([a.siteCode, a.location]).localeCompare(JSON.stringify([b.siteCode, b.location]))));
  const north = await read('north', '&siteCode=SHARED');
  assert.deepEqual(north.summary, { rows: 3, quantity: 1, value: 1.21 });
  assert.equal(north.products[0].value, 1.21);
  assert.equal(north.daily[0].rows, 3);
  assert.equal(north.months[0].rowCount, 3);
  assert.equal(north.monthly[0].rows, 3);
  assert.deepEqual((await read('global', '&agentId=north')).summary, north.summary);
  assert.equal((await read('south')).summary.rows, 2);
  assert.equal((await read('global', '&agentId=south')).summary.rows, 2);
  assert.equal((await read('stable')).summary.rows, 1);
  assert.equal((await read('site-only')).summary.rows, 1);
  assert.equal((await read('seller')).summary.rows, 5, 'Own scope contains assigned warehouses plus manager seller');
  assert.equal((await read('global', '&managerId=seller')).summary.rows, 5);
  assert.equal((await read('peer')).summary.rows, 4, 'Direct regional default retains only its own seller identity');
  for (const manager of ['seller', 'peer']) {
    const region = await read('global', `&managerId=${manager}`);
    assert.equal(region.summary.rows, 5, 'Equal active assignments include the co-manager seller for either selector ID');
    assert.ok(region.sites.some(site => site.agent === 'Synthetic seller'));
    assert.deepEqual((await read('global', `&managerId=${manager}&agentId=north`)).summary, north.summary);
  }
  app.prepare("INSERT INTO manager_agents VALUES('peer','inactive')").run();
  assert.equal((await read('global', '&managerId=peer')).summary.rows, 4, 'Inactive assignment differences keep UI regions distinct');
  app.prepare("DELETE FROM manager_agents WHERE manager_id='peer' AND agent_id='inactive'").run();
  assert.equal((await read('global', '&managerId=peer')).summary.rows, 5, 'Exactly equal assignment sets restore grouped seller identity');
  // Both co-managers can be sellers; agent selections must exclude both identities.
  app.prepare("UPDATE users SET site_code='' WHERE id='site-only'").run();
  app.prepare("UPDATE users SET site_code='ONLY' WHERE id='peer'").run();
  for (const manager of ['seller', 'peer']) {
    assert.equal((await read('global', `&managerId=${manager}`)).summary.rows, 6);
    assert.deepEqual((await read('global', `&managerId=${manager}&agentId=north`)).summary, north.summary);
  }
  assert.equal((await read('seller')).summary.rows, 5);
  assert.equal((await read('peer')).summary.rows, 5);
  await assert.rejects(read('seller', '&managerId=peer'), /404/);
  app.prepare("UPDATE users SET site_code='' WHERE id='peer'").run();
  app.prepare("UPDATE users SET site_code='ONLY' WHERE id='site-only'").run();
  // A non-equal assignment must not contribute its seller, even when it overlaps the whole region.
  app.prepare("UPDATE users SET site_code='SELLER' WHERE id='different'").run();
  app.prepare("UPDATE users SET site_code='' WHERE id='seller'").run();
  assert.equal((await read('global', '&managerId=peer')).summary.rows, 4);
  app.prepare("UPDATE users SET site_code='DIFFERENT' WHERE id='different'").run();
  app.prepare("UPDATE users SET site_code='SELLER' WHERE id='seller'").run();
  // Inactive and global managers with identical assignments cannot contribute sellers.
  app.prepare("UPDATE users SET site_code='SELLER' WHERE id='inactive-manager'").run();
  app.prepare("UPDATE users SET site_code='' WHERE id='seller'").run();
  assert.equal((await read('global', '&managerId=peer')).summary.rows, 4);
  app.prepare("UPDATE users SET site_code='SELLER' WHERE id='global'").run();
  for (const agent of ['north', 'stable']) app.prepare('INSERT INTO manager_agents VALUES(?,?)').run('global', agent);
  assert.equal((await read('global', '&managerId=peer')).summary.rows, 4);
  app.prepare("UPDATE users SET site_code='' WHERE id='global'").run();
  app.prepare("UPDATE users SET site_code='SELLER' WHERE id='seller'").run();
  assert.equal((await read('seller', '&managerId=seller&agentId=north')).summary.rows, 3);
  assert.equal((await read('global', '&managerId=seller&siteCode=SHARED')).summary.rows, 3, 'Requested colliding code cannot broaden region');
  assert.equal((await read('global', '&managerId=seller')).sites.some(s => s.location === 'TR Oras Sud 01'), false);
  assert.equal((await read('global', '&managerId=__unassigned')).sites.some(s => s.agent === 'Synthetic seller'), false);
  // The public handler's legacy raw-code selector still means all locations with that code.
  assert.equal((await read('global', '&siteCode=SHARED')).summary.rows, 4);
  // Same source document and line at another location cannot compensate for lost multiplicity.
  const replacement = [...rows.map(r => r.rowNumber === 2 ? { ...r, location: 'TR Oras Sud 01' } : r), { ...rows[3], rowNumber: 99 }];
  const loss = store.salesCoverageChange(month, replacement);
  assert.equal(loss.rowDelta, 1); assert.equal(loss.reducedSites.length, 0);
  assert.equal(loss.requiresRegressionAcknowledgement, true); assert.equal(loss.removedLineCount, 1);
  assert.equal(loss.reducedDocuments[0].location, 'tr ORAS-NORD 01');
  const lossPreview = await preview(replacement);
  assert.deepEqual(lossPreview.coverageChange, loss);
  await assert.rejects(apply(replacement, lossPreview), /409/);
  assert.deepEqual((await read('global')).summary, national.summary);
  // Warehouse-only actors work; collisions never invalidate a unique location owner.
  app.prepare("UPDATE users SET site_code='SHARED' WHERE id='north'").run();
  assert.equal((await read('north')).summary.rows, 3);
  assert.equal((await preview()).mappings.find(m => m.location === 'tr ORAS-NORD 01').userId, 'north');
  app.prepare("UPDATE users SET site_code='' WHERE id='north'").run();
  assert.equal((await read('north')).summary.rows, 3);
  // No fuzzy place inference, and changing the warehouse invalidates the worker scope/cache.
  const beforeMove = await preview(replacement);
  app.prepare("UPDATE users SET warehouse_name='TR Oras Nord 02' WHERE id='north'").run();
  assert.equal((await read('north')).summary.rows, 0);
  assert.equal((await preview()).mappings.find(m => m.location === 'tr ORAS-NORD 01').status, 'missing');
  await assert.rejects(apply(replacement, beforeMove), /Maparea/);
  // Active manager seller codes also participate in preview freshness and site uniqueness.
  const beforeSellerChange = await preview(replacement);
  app.prepare("UPDATE users SET site_code='SELLER-NEW' WHERE id='seller'").run();
  await assert.rejects(apply(replacement, beforeSellerChange), /Maparea/);
  assert.equal((await read('seller')).summary.rows, 1);
  assert.equal((await preview()).mappings.find(m => m.location === 'TR Seller Location').status, 'missing');
  add('seller-collision', 'manager', 'ONLY', null);
  assert.equal((await preview()).mappings.find(m => m.siteCode === 'ONLY').status, 'duplicate');
  await assert.rejects(read('site-only'), /409/);
  app.prepare("UPDATE users SET active=0 WHERE id='seller-collision'").run();
  assert.equal((await preview()).mappings.find(m => m.siteCode === 'ONLY').userId, 'site-only');
  // A/B share a normalized warehouse: each unique site is constrained to that location.
  add('shared-a', 'agent', ' a ', 'TR Oraș Comun');
  add('shared-b', 'agent', 'B', 'tr oras-comun');
  add('shared-region', 'manager', '', null);
  for (const agent of ['shared-a', 'shared-b']) app.prepare('INSERT INTO manager_agents VALUES(?,?)').run('shared-region', agent);
  const sharedRows = [...rows, row(' A ', 'tr ORAS comun'), row('b', 'TR Oraș Comun'), row('A', 'TR Historical A'), row('B', 'TR Historical B'), row('OTHER', 'TR Oras Comun')].map((r, i) => ({ ...r, rowNumber: i + 2 }));
  const sharedPreview = await preview(sharedRows);
  assert.equal(sharedPreview.mappings.find(m => m.siteCode.trim() === 'A' && m.location === 'tr ORAS comun').userId, 'shared-a');
  assert.equal(sharedPreview.mappings.find(m => m.siteCode === 'b' && m.location === 'TR Oraș Comun').userId, 'shared-b');
  await apply(sharedRows, sharedPreview);
  for (const [id, code] of [['shared-a', 'A'], ['shared-b', 'B']]) {
    const own = await read(id);
    assert.deepEqual(own.summary, { rows: 1, quantity: 1, value: 1.19 });
    assert.equal(own.sites[0].siteCode.trim().toUpperCase(), code);
    assert.equal(own.sites[0].agent, `Synthetic ${id}`);
    for (const aggregate of [own.products[0], own.daily[0], own.monthly[0]]) assert.equal(aggregate.rows, 1);
    assert.equal(own.months[0].rowCount, 1);
    assert.deepEqual((await read('global', `&agentId=${id}`)).summary, own.summary);
  }
  assert.equal((await read('global', '&managerId=shared-region')).summary.rows, 2);
  assert.equal((await read('shared-region')).summary.rows, 2);
  assert.equal((await read('global', '&managerId=shared-region&siteCode=A')).summary.rows, 1);
  assert.equal((await read('global', '&managerId=shared-region&agentId=shared-a&siteCode=B')).summary.rows, 0);
  // Site-only changes must change the worker/cache scope even with the same warehouse.
  app.prepare("UPDATE users SET site_code='C' WHERE id='shared-a'").run();
  assert.equal((await read('shared-a')).summary.rows, 0);
  app.prepare("UPDATE users SET site_code='A' WHERE id='shared-a'").run();
  assert.equal((await read('shared-a')).summary.rows, 1);
  app.prepare("UPDATE users SET site_code=' a ' WHERE id='shared-b'").run();
  for (const id of ['shared-a', 'shared-b', 'shared-region']) await assert.rejects(read(id), /409/);
  await assert.rejects(read('global', '&managerId=shared-region'), /409/);
  assert.equal((await preview(sharedRows)).mappings.find(m => m.siteCode.trim() === 'A' && m.location === 'tr ORAS comun').status, 'duplicate');
  app.prepare("UPDATE users SET site_code=' ' WHERE id='shared-b'").run();
  await assert.rejects(read('shared-b'), /409/);
  await assert.rejects(read('global', '&managerId=shared-region'), /409/);
  // An owner-approved identity alias restores history without rewriting imported rows.
  add('renamed', 'agent', 'CURRENT', 'TR Current Place');
  const renamedRows = [...sharedRows, row('LEGACY', 'TR Former Place'), row('CURRENT', 'TR Current Place')].map((r,i)=>({...r,rowNumber:i+2}));
  await apply(renamedRows, await preview(renamedRows));
  assert.equal((await read('renamed')).summary.rows, 1);
  const beforeAlias = await preview(renamedRows);
  assert.equal(beforeAlias.mappings.find(m=>m.siteCode==='LEGACY').status,'missing');
  const aliases = [{userId:'renamed',siteCode:'LEGACY',warehouseName:'TR Former Place'}];
  const setAliases = value => app.prepare("INSERT INTO settings VALUES('sales-agent-aliases-v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(value));
  setAliases([...aliases,...aliases]);
  const renamed = await read('renamed');
  assert.equal(renamed.summary.rows,2,'Explicit alias must include old and current sales for the same account');
  assert.equal(renamed.summary.value,2.38);
  assert.ok(renamed.sites.every(s=>s.agent==='Synthetic renamed'));
  assert.deepEqual((await read('global','&agentId=renamed')).summary,renamed.summary);
  assert.equal((await preview(renamedRows)).mappings.find(m=>m.siteCode==='LEGACY').userId,'renamed');
  await assert.rejects(apply(renamedRows,beforeAlias),/Maparea/);
  assert.equal((await read('global')).summary.rows,renamedRows.length,'Aliases cannot duplicate national totals');
  // A duplicate identity claim must fail closed, never broaden another account.
  setAliases([...aliases,{...aliases[0],userId:'south'}]);
  assert.equal((await preview(renamedRows)).mappings.find(m=>m.siteCode==='LEGACY').status,'duplicate');
  await assert.rejects(read('renamed'),/409/);
  setAliases(aliases);
  app.prepare("UPDATE users SET active=0 WHERE id='renamed'").run();
  assert.equal((await preview(renamedRows)).mappings.find(m=>m.siteCode==='LEGACY').status,'missing');
  app.prepare("UPDATE users SET active=1 WHERE id='renamed'").run();
  app.prepare("UPDATE settings SET value='invalid' WHERE key='sales-agent-aliases-v1'").run();
  await assert.rejects(read('renamed'),/503/);
  setAliases(aliases);
  assert.equal((await read('renamed')).summary.rows,2);
  console.log('PASS: exact location attribution, grouped co-manager sellers, constrained duplicate warehouse/site scopes, collision rejection, worker cache, historical/inactive isolation, preview freshness, authoritative totals and location replacement protection.');
} finally {
  process.chdir(root); app.close(); rmSync(directory, { recursive: true, force: true });
}
