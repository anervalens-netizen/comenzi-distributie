import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// NFT uses the native binding locator. It never needs the tar 7 CLI paths.
const require = createRequire(import.meta.url);
const nft = createRequire(require.resolve('@vercel/nft'));
const locator = createRequire(nft.resolve('@mapbox/node-pre-gyp'));
const tar = locator.resolve('tar');
assert.equal(tar, require.resolve('tar'), 'Unexpected private tar dependency in the build tools');
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const packages = Object.keys(lock.packages).filter(name => name.endsWith('node_modules/tar'));
assert.deepEqual(packages, ['node_modules/tar']);
const version = lock.packages[packages[0]].version;
assert.equal(version, JSON.parse(readFileSync('package.json', 'utf8')).overrides.tar);
assert.match(version, /^8\.\d+\.\d+$/, 'Requalify the build tools before changing the archive API');
const [, minor, patch] = version.split('.').map(Number);
assert(minor > 0 || patch >= 2, 'The build tools require tar 8.0.2 or newer');

const root = mkdtempSync(join(tmpdir(), 'binding-locator-'));
try {
  const manifest = join(root, 'package.json');
  writeFileSync(manifest, JSON.stringify({
    name: 'synthetic-addon', version: '1.0.0', main: 'index.js',
    binary: {module_name: 'fixture', module_path: './prebuild/{platform}/{arch}', host: 'https://example.invalid/'},
  }));
  const binding = nft('@mapbox/node-pre-gyp').find(manifest);
  assert.equal(binding, join(root, 'prebuild', process.platform, process.arch, 'fixture.node'));
  assert.equal(require.cache[tar], undefined, 'Binding lookup unexpectedly loaded the archive API');
  console.log('PASS: native binding lookup without archive operations, one locked tar version');
} finally {
  rmSync(root, {recursive: true, force: true});
}
