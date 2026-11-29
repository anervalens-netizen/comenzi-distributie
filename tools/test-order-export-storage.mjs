import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createHash, randomUUID } from 'node:crypto';
import { fork, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { authorityFixtureStatements } from './authority-session-contract.mjs';
import { orderDraftFixtureStatements } from './order-draft-contract.mjs';
import { orderFinalizationFixtureStatements } from './order-finalization-contract.mjs';
import { runOrderExportStorageContract, exportFixtureIdentity, exportFixtureId, exportFixtureNow } from './order-export-storage-contract.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const own = fileURLToPath(import.meta.url);
const update = /^UPDATE "main"\.orders SET status='finalized'/;
function proxyDatabase(database, hooks = {}) {
  return {
    read: action => database.read(action), close: () => database.close(),
    async write(action, authority) {
      let changed = false;
      const result = await database.write(tx => action({ dialect: tx.dialect,
        async query(query, values) {
          const value = await tx.query(query, values);
          if (query.kind === 'write' && update.test(query.sqlite)) {
            assert.equal(value.changes, 1); changed = true; await hooks.afterUpdate?.();
          }
          return value;
        },
      }), authority);
      await hooks.afterWrite?.(result, changed); return result;
    },
  };
}
function sourceInputs() {
  const seed = JSON.parse(readFileSync('resources/seed.json', 'utf8')),
    base64 = JSON.parse(readFileSync('resources/templates.json', 'utf8')),
    hashes = JSON.parse(readFileSync('resources/template-hashes.json', 'utf8'));
  const products = seed.products.map((p, index) => ({ id: 'export-product-' + index, code: 'SYNTHETIC-' + index,
    name: 'Fictional product ' + index, brand: 'Synthetic', category: p.kind === 'stands' ? 'Standuri' : 'Synthetic accessories',
    kind: p.kind, price: 2.5, netPrice: 2, sourceRow: p.sourceRow, image: null }));
  const templates = Object.fromEntries(['accesorii', 'standuri'].map(name => {
    const bytes = Buffer.from(base64[name], 'base64'); assert.equal(sha(bytes), hashes[name]);
    return [name, { bytes, sha256: hashes[name] }];
  }));
  return { products, templates };
}
function connect(api, folder) {
  const native = new DatabaseSync(join(folder, 'application.sqlite'));
  native.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL');
  native.prepare('ATTACH DATABASE ? AS ledger').run(join(folder, 'ledger.sqlite'));
  native.prepare('ATTACH DATABASE ? AS sales').run(join(folder, 'sales.sqlite'));
  return { native, database: new api.SqliteDatabase(native) };
}
function storage(api, database, products, templates, root, extra = {}) {
  const { database: selected = database, ...options } = extra;
  return new api.NodeOrderExportStorage(selected, { applicationSchema: 'main', salesSchema: 'sales',
    seedProducts: products, pilotManagerIds: [], clock: () => exportFixtureNow }, {
    root, renderer: api.createOrderExportRenderer({ seedProducts: products, templates }), minimumFreeBytes: 0, ...options,
  });
}

async function child(configFile) {
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(config.kind, 'fictional-order-export-child-v1');
  const folder = realpathSync(config.folder);
  for (const path of [configFile, config.bundle, config.root]) assert(realpathSync(path).startsWith(folder + '/'));
  assert.equal(sha(readFileSync(config.bundle)), config.bundleSha256);
  const api = await import(pathToFileURL(config.bundle)), { products, templates } = sourceInputs(),
    connection = connect(api, folder);
  let operationId, tripped = false;
  const point = step => {
    if (config.point !== step || tripped) return;
    tripped = true; assert(operationId);
    if (config.action === 'kill') process.kill(process.pid, 'SIGKILL');
    assert.equal(config.action, 'pause');
    process.send({ kind: 'paused', operationId });
    const until = Date.now() + 20000, gate = join(folder, 'resume-' + config.id), memory = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(gate) && Date.now() < until) Atomics.wait(memory, 0, 0, 10);
    assert(existsSync(gate), 'Parent did not release the controlled pause');
  };
  const proxy = proxyDatabase(connection.database, { afterUpdate() { point('inside-update'); },
    afterWrite(result, changed) { if (changed && result?.finalized === true) point('after-commit'); } });
  try {
    const target = storage(api, proxy, products, templates, config.root, { observeDurableStep(step, id) {
      operationId = id; point(step);
    } });
    const actor = await new api.AuthorityRepository(connection.database, 'main', () => exportFixtureNow)
      .captureRequestActor(exportFixtureIdentity);
    try {
      const result = await target.finalize(actor, exportFixtureId, { revision: 2 });
      assert.equal(config.expectedFailure, false);
      process.send?.({ kind: 'result', finalized: result.finalized, operationId });
    } catch (error) {
      if (!config.expectedFailure || error?.code !== 'request_authority_changed') throw error;
      process.send?.({ kind: 'expected-failure', code: error.code, operationId });
    }
    assert(tripped, 'Fault point was not reached');
  } finally { await connection.database.close(); }
}

if (process.argv[2] === '--child') {
  await child(process.argv[3]);
} else {
  assert.equal(process.platform, 'linux');
  mkdirSync('work', { recursive: true });
  const folder = mkdtempSync(resolve('work/order-export-storage-')),
    children = new Set(), childResults = [], primaryInputs = Object.fromEntries([
      'lib/order-finalization-repository-async.ts', 'lib/exports.ts', 'lib/order-workbook.ts', 'lib/export-cleanup.ts',
      'resources/seed.json', 'resources/templates.json', 'resources/template-hashes.json',
    ].map(path => [path, sha(readFileSync(path))]));
  let database, passed = false;
  try {
    const output = join(folder, 'export.mjs');
    await build({ stdin: { contents: [
      'sql-database', 'sql-sqlite', 'sql-postgres', 'session-repository-async', 'authority-repository-async',
      'order-draft-repository-async', 'order-finalization-repository-async', 'order-export-renderer', 'order-export-storage-node',
    ].map(name => `export * from './lib/${name}';`).join('\n') + "\nexport * from './lib/exports';",
    loader: 'ts', resolveDir: resolve('.') }, outfile: output, bundle: true, platform: 'node', format: 'esm',
    packages: 'external', logLevel: 'silent' });
    const api = await import(pathToFileURL(output)), connection = connect(api, folder);
    database = connection.database;
    for (const statement of [...authorityFixtureStatements(api, 'main', 'ledger', 'sqlite'),
      ...orderDraftFixtureStatements(api, 'main', 'sqlite'), ...orderFinalizationFixtureStatements(api, 'main', 'sales', 'sqlite')])
      connection.native.exec(statement);
    const { products, templates } = sourceInputs(), bundleSha256 = sha(readFileSync(output));
    const start = input => {
      const id = randomUUID(), configFile = join(folder, 'child-' + id + '.json'),
        config = { kind: 'fictional-order-export-child-v1', folder, bundle: output, bundleSha256,
          id, expectedFailure: false, ...input };
      writeFileSync(configFile, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
      const process = fork(own, ['--child', configFile], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...globalThis.process.env, NODE_OPTIONS: '' } });
      children.add(process);
      let stdout = '', stderr = '', paused, exited;
      process.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 65536) process.kill('SIGKILL'); });
      process.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 65536) process.kill('SIGKILL'); });
      const pause = new Promise((resolvePause, reject) => {
        paused = { resolve: resolvePause, reject };
      });
      // kill-mode cases do not await pause; still observe an early exit rejection.
      void pause.catch(() => {});
      process.on('message', message => { if (message.kind === 'paused') paused.resolve(message); });
      const done = new Promise((resolveDone, reject) => {
        const timer = setTimeout(() => { process.kill('SIGKILL'); }, 25000);
        process.on('error', error => { clearTimeout(timer); reject(error); });
        process.on('exit', (code, signal) => {
          clearTimeout(timer); children.delete(process);
          exited = { code, signal, stdout, stderr, point: config.point, action: config.action };
          childResults.push(exited); paused.reject(new Error('Child exited before pause: ' + stderr)); resolveDone(exited);
        });
      });
      return { process, done, pause, async resume() {
        if (!exited) writeFileSync(join(folder, 'resume-' + id), 'resume\n', { mode: 0o600 });
        const result = await done;
        assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null); return result;
      } };
    };
    const fixture = { folder, database, products, templates,
      freshRoot() { return mkdtempSync(join(folder, 'private-')); },
      outsideFile() { const path = join(folder, 'outside-' + randomUUID()); writeFileSync(path, 'Fictional unrelated file', { mode: 0o600 }); return path; },
      storage(root, extra) { return storage(api, database, products, templates, root, extra); },
      proxyDatabase(hooks) { return proxyDatabase(database, hooks); },
      workbookEntries(bytes) { return Object.entries(unzipSync(bytes)).map(([name, value]) => ({ name, sha256: sha(value), bytes: value.length })); },
      legacyRender(order) {
        if (order.kind === 'sim') return api.simExport(order);
        if (order.kind === 'combined') return api.combinedExport(templates.accesorii.bytes, order,
          products.filter(p => p.kind === 'accessories').map(p => p.sourceRow), products.filter(p => p.kind === 'accessories'));
        const name = order.kind === 'accessories' ? 'accesorii' : 'standuri';
        return api.templateExport(templates[name].bytes, order, products.filter(p => p.kind === order.kind).map(p => p.sourceRow),
          products.filter(p => p.kind === order.kind));
      },
      async child(input) { return await start(input).done; },
      async pausedChild(input) {
        const child = start({ ...input, action: 'pause' }), message = await child.pause;
        return { operationId: message.operationId, resume: () => child.resume() };
      },
      flockFd(fd) { return spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'pipe', 'pipe', fd] }).status; },
      flockPath(path) { return spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', path, '/usr/bin/true']).status; },
    };
    const cases = await runOrderExportStorageContract(api, fixture);
    assert.equal(new Set(cases).size, cases.length);
    assert.equal(children.size, 0);
    for (const [path, expected] of Object.entries(primaryInputs)) assert.equal(sha(readFileSync(path)), expected);
    passed = true;
    console.log(JSON.stringify({ kind: 'native-order-export-storage-contract', passed, case_count: cases.length, case_ids: cases,
      sqlite_and_filesystem_executed: true, postgresql_executed: false, runtime_wired: false,
      native_children: childResults.map(({ point, action, code, signal }) => ({ point, action, code, signal })),
      renderer_oracle: 'Exact ordered uncompressed XLSX members; ZIP wall-clock metadata is not a business equality assertion',
      primary_inputs: primaryInputs, customer_writers_qualified: false }));
  } finally {
    for (const child of children) child.kill('SIGKILL');
    if (children.size) await Promise.all([...children].map(child => new Promise(resolveChild => child.once('exit', resolveChild))));
    await database?.close();
    if (children.size === 0) rmSync(folder, { recursive: true, force: true });
    if (!passed) process.stderr.write('Native export fixture failed; synthetic resources settled and cleaned when ownership was confirmed.\n');
  }
}
