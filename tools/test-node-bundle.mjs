import {build as esbuild,buildSync as esbuildSync} from 'esbuild';

// Node dependencies can contain CommonJS even when a fixture is emitted as
// ESM. An explicit require also works for the in-memory data: modules used by
// these tests. Module resolution is bound to this checkout's dependencies;
// production relocation is verified separately by test-runtime-packaging.
const requireBanner = "import {createRequire as __fixtureCreateRequire} from 'node:module';"
  + 'const require=__fixtureCreateRequire(' + JSON.stringify(new URL('../package.json',import.meta.url).href) + ');';

function nodeOptions(options) {
  if(options.platform!=='node'||options.format!=='esm')return options;
  return {...options,banner:{...options.banner,js:requireBanner+'\n'+(options.banner?.js??'')}};
}
export const build = options => esbuild(nodeOptions(options));
export const buildSync = options => esbuildSync(nodeOptions(options));
