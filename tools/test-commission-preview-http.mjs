import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import {browserFixture, waitFor} from './offline-browser-fixture.mjs';
import {retentionCommission} from '../lib/commission-preview.ts';

assert.deepEqual([900_000, 900_001, 1_100_000, 1_100_001, 1_300_000, 1_300_001].map(retentionCommission),
  [36_000, 36_000, 44_000, 44_000, 52_000, 52_000], 'pilot retains the 4% commission without sales-tier bonuses');

const folder = mkdtempSync(join(tmpdir(), 'commission-preview-'));
// This process and its server must use the same isolated fixture, not inherited application configuration.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('MOBIUP_')) delete process.env[key];
}
Object.assign(process.env, {
  MOBIUP_DATABASE_ENGINE: 'sqlite',
  MOBIUP_DATA_DIR: folder,
  MOBIUP_ACTIVATIONS_DIR: folder,
});
const socket = createServer();
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const origin = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['dist/standalone/server.js'], {
  env: {...process.env, HOST: '127.0.0.1', PORT: String(port), MOBIUP_USAGE_DISABLED: '1',
    MOBIUP_COMMISSION_PREVIEW_OWNER_ID: 'owner', MOBIUP_COMMISSION_PREVIEW_MANAGER_IDS: 'manager-a,manager-b',
    MOBIUP_COMMISSION_PREVIEW_AGENT_IDS: 'agent-a,agent-b'},
  stdio: ['ignore', 'ignore', 'inherit'],
});
const exited = new Promise(resolve => child.once('exit', resolve));
let browser;
const tokens = new Map();
async function request(path, id) {
  const request = await fetch(origin + '/api/' + path,
    {headers: id ? {Cookie: 'mobiup_session=' + tokens.get(id)} : {}});
  return {status: request.status, body: await request.json(), cache: request.headers.get('cache-control')};
}

try {
  await waitFor(async () => {try {return (await fetch(origin + '/api/bootstrap')).ok;} catch {return false;}}, 'preview server');
  const db = new DatabaseSync(join(folder, 'mobiup.sqlite'));
  const insertUser = db.prepare(`INSERT INTO users(id,username,name,role,manager_scope,password_hash,must_change_password,active,site_code,warehouse_name)
    VALUES(?,?,?,?,?,'synthetic-invalid',0,1,?,?)`);
  for (const [id, role, scope, site, location] of [
    ['owner', 'manager', 'global', '', ''], ['manager-a', 'manager', 'assigned', '', ''],
    ['manager-b', 'manager', 'assigned', '', ''], ['other-manager', 'manager', 'global', '', ''],
    ['agent-a', 'agent', 'assigned', 'A', 'TR Alpha'], ['agent-b', 'agent', 'assigned', 'B', 'TR Beta'],
    ['other-agent', 'agent', 'assigned', 'C', 'TR Gamma'],
  ]) {
    insertUser.run(id, id, id, role, scope, site, location);
    const token = randomBytes(24).toString('hex');
    tokens.set(id, token);
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(createHash('sha256').update(token).digest('hex'), id, Date.now() + 3600000);
  }
  db.exec(`INSERT INTO manager_agents(manager_id,agent_id) VALUES('manager-a','agent-a'),('manager-b','agent-b'),('manager-a','other-agent')`);
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run('distribution-rules-v1', JSON.stringify({
    version: 1, revision: 'synthetic', history: 'all', products: {ACC: 'accessories', BAT: 'varta', SCENT: 'scent'},
    assignments: [
      {userId: 'agent-a', siteCode: 'A', projectId: 'vodafone_nord', territoryId: 'nord_a', counties: ['CV']},
      {userId: 'agent-b', siteCode: 'B', projectId: 'non_exclusiv', territoryId: null, counties: ['TM']},
    ],
  }));

  const {outputFiles} = await build({entryPoints: ['lib/sales-store.ts'], bundle: true, platform: 'node', format: 'esm', write: false});
  const sales = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
  for (const [revision, month] of ['2025-10', '2025-11'].entries()) {
    const rows = [['ACC', 1_210_000], ['BAT', 24_200], ['SCENT', 12_100], ['ACC', -12_100]].map(([itemCode, valueCents], i) => ({
      rowNumber: i + 1, date: month + '-05', month, siteCode: 'A', itemCode, itemName: itemCode,
      quantity: Math.sign(valueCents), valueCents, priceCents: Math.abs(valueCents), brand: 'Synthetic',
      location: 'TR Alpha', company: 'Example', asm: '', regional: '', orderNumber: 'EXAMPLE', category: 'Accesorii',
      subCategory: '', agent: 'agent-a',
    }));
    sales.importSalesRows({rows, month, fileHash: month, filename: 'synthetic.xlsx', importedBy: 'owner',
      originalPath: 'synthetic.xlsx', expectedRevision: revision, expectedMappingHash: 'same', currentMappingHash: 'same',
      historicalAcknowledged: true});
  }

  assert.equal((await request('commission-grid')).status, 401);
  for (const id of ['other-manager', 'agent-a', 'other-agent']) {
    assert.equal((await request('commission-grid', id)).status, 403);
    assert.equal((await request('auth/session', id)).body.user.canPreviewCommissionGrid, undefined);
  }
  for (const [manager, ids] of [['owner', ['agent-a', 'agent-b']], ['manager-a', ['agent-a']], ['manager-b', ['agent-b']]]) {
    const roster = await request('commission-grid', manager);
    assert.equal(roster.status, 200);
    assert.equal(roster.cache, 'no-store');
    assert.deepEqual(roster.body.agents.map(agent => agent.id), ids);
    assert.equal((await request('auth/session', manager)).body.user.canPreviewCommissionGrid, true);
  }
  assert.equal((await request('commission-grid?agentId=agent-b&month=2025-10', 'manager-a')).status, 404);
  assert.equal((await request('commission-grid?agentId=other-agent&month=2025-10', 'owner')).status, 404);
  const review = await request('commission-grid?agentId=agent-a&month=2025-10', 'manager-a');
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.deepEqual(review.body.retention, {salesCents: 1_020_000, commissionCents: 40_800});
  assert.deepEqual(review.body.quarter, {number: 4, salesCents: 2_040_000, imported: 2, months: 3});
  assert.equal(review.body.digi, null);
  const missing = await request('commission-grid?agentId=agent-a&month=2025-12', 'manager-a');
  assert.equal(missing.body.retention, null);
  assert.deepEqual(missing.body.quarter, review.body.quarter);

  browser = await browserFixture(origin);
  await browser.send('Network.setCookie', {name: 'mobiup_session', value: tokens.get('manager-a'), url: origin});
  await browser.send('Page.navigate', {url: origin});
  const tab = '[...document.querySelectorAll(".main-nav [role=tab]")].find(tab=>tab.textContent==="Grilă")';
  await waitFor(() => browser.evaluate('!!' + tab), 'manager sees Grilă');
  await browser.evaluate(tab + '.click()');
  await waitFor(() => browser.evaluate('document.querySelector("select option")?.textContent==="agent-a"'), 'scoped agent selector');
  await waitFor(() => browser.evaluate('[...document.querySelectorAll("th")].some(node=>node.textContent==="Accesorii · Retenție")'), 'preview renders');
  assert.equal(await browser.evaluate('[...document.querySelectorAll("select option")].map(node=>node.textContent).join(",")'), 'agent-a');
  assert.equal(await browser.evaluate('document.body.textContent.includes("Salariu de bază")'), false);
  await browser.send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
  assert(await browser.evaluate('document.documentElement.scrollWidth <= innerWidth'));
  db.exec("DELETE FROM manager_agents WHERE manager_id='manager-a' AND agent_id='agent-a'");
  assert.equal((await request('commission-grid?agentId=agent-a&month=2025-10', 'manager-a')).status, 404);
  db.close();
  console.log('PASS: manager preview, API authorization, global exclusion, returns, monthly and quarterly totals, mobile layout and reassignment.');
} finally {
  await browser?.close();
  child.kill();
  await exited;
  rmSync(folder, {recursive: true, force: true});
}
