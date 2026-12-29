import assert from 'node:assert/strict';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {verifyRscAssets} from './rsc-assets.mjs';

const actual = verifyRscAssets('dist');
assert.equal(actual.repaired, 0, 'Published build output must already be consistent');
const tmp = mkdtempSync(join(tmpdir(), 'rsc-preloads-'));
try {
  const roots = [tmp, join(tmp, 'standalone/dist')];
  const paths = [];
  const file = '__vite_rsc_assets_manifest.js';
  let original = readFileSync(join('dist/server',file),'utf8');
  const vite = JSON.parse(readFileSync('dist/client/.vite/manifest.json','utf8'));
  const entry = '/' + vite['app/distribution-app.tsx'].file;
  const orphan = '/_next/static/chunks/distribution-Ab12cD_3.js';
  for (const root of roots) {
    for (const name of ['.vite/manifest.json','sw.js','_next/static']) {
      const target = join(root,'client',name);
      cpSync(join('dist/client',name), target, {recursive:true});
    }
    for (const directory of ['server','server/ssr']) {
      mkdirSync(join(root,directory),{recursive:true});
      paths.push(join(root,directory,file));
    }
  }
  // The shared period picker can move distribution.css to a shared chunk.
  // Exercise that actual layout first, including its missing-file failure.
  // Recreate the legacy companion layout only in the two disposable copies
  // so the narrow production repair remains unchanged and is still tested.
  const direct = vite['app/distribution-app.tsx'].css.find(p=>p.includes('/distribution.'));
  let sheet = direct;
  if (!direct) {
    const shared = Object.values(vite).filter(chunk=>chunk.name==='report-period')
      .flatMap(chunk=>chunk.css ?? []).filter(p=>/\/report-period\.[\w-]{8}\.css$/.test(p));
    assert.equal(shared.length, 1, 'Expected one shared period stylesheet');
    const [period] = shared;
    const css = join(roots[1], 'client', period);
    const bytes = readFileSync(css);
    assert.match(bytes.toString(), /\.distribution-filters\b/);
    for (const path of paths) writeFileSync(path, original);
    assert.deepEqual(verifyRscAssets(tmp), actual);
    inject(orphan);
    reject(/CSS companion is not certified/);
    for (const path of paths) writeFileSync(path, original);
    rmSync(css);
    assert.throws(()=>verifyRscAssets(tmp,{repair:true}), /Missing or invalid static asset/);
    writeFileSync(css, bytes);
    sheet = period.replace('/report-period.', '/distribution.');
    original = original.replaceAll(period, sheet);
    for (const root of roots) {
      const client = join(root, 'client');
      cpSync(join(client,period), join(client,sheet), {errorOnExist:true, force:false});
      for (const name of ['.vite/manifest.json','sw.js']) {
        const path = join(client, name);
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(period, sheet));
      }
    }
  }
  function inject(url) {
    const data = JSON.parse(original.slice('export default '.length));
    const ref = Object.values(data.clientReferenceDeps).find(r=>r.js.includes(entry));
    ref.js.push(url);
    const changed = 'export default ' + JSON.stringify(data,null,2);
    for (const path of paths) writeFileSync(path,changed);
    return changed;
  }
  function reject(pattern) {
    const before = paths.map(p=>readFileSync(p,'utf8'));
    assert.throws(()=>verifyRscAssets(tmp,{repair:true}),pattern);
    assert.deepEqual(paths.map(p=>readFileSync(p,'utf8')),before,'Unexpected partial rewrite');
  }
  inject(orphan);
  assert.throws(()=>verifyRscAssets(tmp),/Missing or invalid static asset/);
  assert.deepEqual(verifyRscAssets(tmp,{repair:true}),{...actual,repaired:1});
  assert.deepEqual(verifyRscAssets(tmp,{repair:true}),actual);
  for (const path of paths) assert.equal(readFileSync(path,'utf8'),original);
  inject('/_next/static/chunks/not-distribution-Ab12cD_3.js');
  reject(/Missing or invalid static asset/);
  const stale = inject(orphan);
  writeFileSync(paths.at(-1), original);
  reject(/RSC server and SSR manifests differ/);
  writeFileSync(paths.at(-1), stale);
  const real = join(roots[1], 'client',entry);
  const bytes = readFileSync(real);
  writeFileSync(real, Buffer.concat([bytes,Buffer.from(' import("' + orphan + '");')]));
  reject(/Emitted code still references absent JS/);
  // A missing real script must always fail, even alongside the known phantom.
  rmSync(real);
  reject(/Missing or invalid static asset/);
  writeFileSync(real,bytes);
  rmSync(join(roots[1],'client',sheet));
  reject(/Missing or invalid static asset/);
  console.log('PASS: Vite and both RSC manifests, isolated repair, no hidden JS or CSS losses',actual);
} finally {
  rmSync(tmp,{recursive:true,force:true});
}
