import {existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import assert from 'node:assert/strict';

const prefix = 'export default ';
const manifest = '__vite_rsc_assets_manifest.js';
const distribution = 'app/distribution-app.tsx';

// vite:css-post can remove an empty CSS-only chunk after the RSC plugin has
// collected its preloads. Reconcile only the distribution CSS companion, and
// only if the final Vite graph, shell and emitted files independently agree.
function inspect(root, repair) {
  const client = join(root, 'client');
  const vite = JSON.parse(readFileSync(join(client, '.vite/manifest.json'), 'utf8'));
  const shell = readFileSync(join(client, 'sw.js'), 'utf8');
  const files = [join(root,'server',manifest), join(root,'server/ssr',manifest)];
  const source = readFileSync(files[0], 'utf8');
  assert(source.startsWith(prefix), 'Unexpected RSC manifest format');
  for (const file of files) {
    assert.equal(realpathSync(file), file, 'Unexpected RSC manifest link');
    assert(readFileSync(file, 'utf8') === source, 'RSC server and SSR manifests differ');
  }
  const rsc = JSON.parse(source.slice(prefix.length));
  const checked = new Set();
  function requireAsset(url) {
    if (checked.has(url)) return;
    assert(/^\/_next\/static\/[\w./-]+\.(js|css)$/.test(url) && !url.includes('..'), 'Invalid static URL');
    const file = join(client, url);
    assert(existsSync(file) && realpathSync(file) === file && statSync(file).isFile() &&
      statSync(file).size > 0, 'Missing or invalid static asset: ' + url);
    assert(shell.includes(JSON.stringify(url)), 'Asset absent from offline shell: ' + url);
    checked.add(url);
  }
  const declared = new Set();
  for (const chunk of Object.values(vite)) {
    if (/\.(js|css)$/.test(chunk.file)) declared.add('/' + chunk.file);
    for (const css of chunk.css ?? []) declared.add('/' + css);
  }
  declared.forEach(requireAsset);
  const seen = new Set();
  function requireChunk(key) {
    if (seen.has(key)) return;
    seen.add(key);
    assert(Object.hasOwn(vite, key), 'Missing Vite import');
    const chunk = vite[key];
    requireAsset('/' + chunk.file);
    for (const dep of chunk.imports ?? []) requireChunk(dep);
  }
  requireChunk(distribution);
  const refs = Object.values(rsc.clientReferenceDeps);
  const matches = refs.filter(ref => ref.js.includes('/' + vite[distribution].file));
  assert.equal(matches.length, 1, 'Expected one distribution reference');
  const ref = matches[0];
  const js = new Set([...rsc.clientEntryDeps.js, ...Array.from(seen, key => '/' + vite[key].file)]);
  const css = new Set([...rsc.clientEntryDeps.css, ...[...seen].flatMap(key => (vite[key].css ?? []).map(f => '/' + f))]);
  const absent = ref.js.filter(url => !existsSync(join(client,url)));
  if (repair && absent.length === 1 && /^\/_next\/static\/chunks\/distribution-[\w-]{8}\.js$/.test(absent[0])) {
    const [url] = absent;
    const styles = [...css].filter(f => /^\/_next\/static\/css\/distribution\.[\w-]{8}\.css$/.test(f));
    assert(styles.length === 1 && declared.has(styles[0]), 'CSS companion is not certified');
    assert(!declared.has(url) && !js.has(url) && !shell.includes(JSON.stringify(url)), 'Asset is still required');
    for (const path of readdirSync(join(client, '_next/static'), {recursive:true})) {
      if (path.endsWith('.js')) {
        const output = readFileSync(join(client, '_next/static', path), 'utf8');
        assert(!output.includes(basename(url)), 'Emitted code still references absent JS');
      }
    }
    ref.js = ref.js.filter(item => item !== url);
  }
  requireAsset(rsc.clientEntryUrl);
  for (const group of [rsc.clientEntryDeps, ...refs, ...Object.values(rsc.serverResources)]) {
    group.js.forEach(requireAsset);
    group.css.forEach(requireAsset);
  }
  assert.deepEqual(new Set(ref.js), js, 'RSC distribution JS differs from Vite');
  assert.deepEqual(new Set(ref.css), css, 'RSC distribution CSS differs from Vite');
  return {files, source, updated: absent.length ? prefix + JSON.stringify(rsc,null,2) : source,
    counts:{js:js.size, css:css.size, repaired:absent.length}};
}

export function verifyRscAssets(directory, {repair=false}={}) {
  const root = realpathSync(directory);
  const plans = [root,join(root,'standalone/dist')].map(path => inspect(path, repair));
  assert(plans[0].source === plans[1].source && plans[0].updated === plans[1].updated,
    'Standalone and build RSC manifests differ');
  if (plans[0].counts.repaired) {
    for (const plan of plans) for (const file of plan.files) writeFileSync(file,plan.updated);
    verifyRscAssets(directory);
  }
  return plans[0].counts;
}
