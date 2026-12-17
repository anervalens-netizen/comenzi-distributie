// A2UI uses v3 schema introspection. Keep the official renderer and route its
// runtime and declarations to the compatibility API shipped in patched Zod.
// Revisit these pinned transformations on every catalog or Zod upgrade.
import { readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import process from 'node:process';

function replaceFile(path, transform) {
  const input = readFileSync(path, 'utf8');
  const output = transform(input);
  if (input === output) return;
  const temp = path + '.' + process.pid + '.tmp';
  writeFileSync(temp, output, {flag: 'wx'});
  renameSync(temp, path);
}
for (const [pkg, version] of Object.entries({
  zod: '4.6.7', '@a2ui/react': '0.17.1', '@a2ui/web_core': '0.18.0',
})) {
  const dir = join('node_modules', pkg);
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, version);
  if (pkg === 'zod') continue;
  for (const file of readdirSync(dir, {recursive: true})) {
    if (!/\.(js|d\.ts)$/.test(file) || file.startsWith('node_modules/')) continue;
    replaceFile(join(dir, file), text => text.replace(/(['"])zod\1/g, "'zod/v3'"));
  }
}

// The legacy subpath still traverses invalid collections after reporting a
// size issue. Reject before allocating per-item work, even for async schemas.
// The outer catalog limits are much smaller than this defensive ceiling.
for (const ext of ['js', 'cjs']) {
  const issue = ext === 'js' ? 'addIssueToContext' : 'parseUtil_js_1.addIssueToContext';
  const invalid = ext === 'js' ? 'INVALID' : 'parseUtil_js_1.INVALID';
  replaceFile('node_modules/zod/v3/types.' + ext, text => {
    for (const [kind, bound] of Object.entries({
      Array: 'this._def.maxLength?.value ?? 4096, this._def.exactLength?.value ?? 4096',
      Tuple: 'this._def.rest ? 4096 : this._def.items.length',
      Set: 'this._def.maxSize?.value ?? 4096',
      Map: '4096',
    })) {
      const start = text.indexOf('class Zod' + kind + ' extends ZodType');
      const pos = text.indexOf('    _parse(input) {', start);
      assert(start >= 0 && pos > start && pos - start < 200);
      const size = kind === 'Array' || kind === 'Tuple' ? 'length' : 'size';
      const type = kind === 'Tuple' ? 'array' : kind.toLowerCase();
      const guard = kind === 'Array' || kind === 'Tuple' ? 'Array.isArray(input.data)' : 'input.data instanceof ' + kind;
      const code = [
        '    _parse(input) {',
        '        const ceiling = Math.min(4096, ' + bound + ');',
        '        if (' + guard + ' && input.data.' + size + ' > ceiling) {',
        '            const context = this._getOrReturnCtx(input);',
        '            ' + issue + '(context, {code:"too_big", maximum:ceiling, type:"' + type + '", inclusive:true, exact:false});',
        '            return ' + invalid + ';',
        '        }',
      ].join('\n');
      if (!text.startsWith(code, pos)) text = text.slice(0, pos) + code + text.slice(pos + '    _parse(input) {'.length);
    }
    return text;
  });
}

const {z} = await import('zod/v3');
let visited = 0;
const item = z.any().refine(() => { visited++; return true; });
for (const [schema, value] of [
  [z.array(item).max(1), [1, 2]], [z.array(item).length(1), [1, 2]],
  [z.tuple([item]), [1, 2]], [z.set(item).max(1), new Set([1, 2])],
  [z.array(item), Array.from({length:4097})],
]) {
  assert.equal(schema.safeParse(value).success, false);
  assert.equal((await schema.safeParseAsync(value)).success, false);
}
assert.equal(visited, 0);
assert.deepEqual(z.array(z.number()).parse([1, 2]), [1, 2]);
