// Compile the original synchronous route/import implementation for native SQLite comparison.
// Both qualification drivers use this exact extraction, including source hashes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { build, transformSync } from 'esbuild';
import { parse } from 'acorn';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function buildCustomerOriginalOracle(folder, sourceHashes = {}) {
  const parsedSource = (file) => {
    const raw = readFileSync(file, 'utf8');
    sourceHashes[file] = createHash('sha256').update(raw).digest('hex');
    const code = transformSync(raw, {
      loader: 'ts',
      format: 'esm',
      target: 'node24',
    }).code;
    const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
    return { code, ast };
  };
  const declarations = (file, names) => {
    const { code, ast } = parsedSource(file);
    const nodes = ast.body
      .map((node) =>
        node.type === 'ExportNamedDeclaration' ? node.declaration : node,
      )
      .filter(Boolean);
    return names
      .map((name) => {
        const matching = nodes.filter(
          (node) =>
            node.id?.name === name ||
            (node.type === 'VariableDeclaration' &&
              node.declarations.some((item) => item.id.name === name)),
        );
        if (matching.length !== 1)
          throw new Error(
            'Original customer declaration missing or duplicated: ' + name,
          );
        return code.slice(matching[0].start, matching[0].end);
      })
      .join('\n');
  };
  const editBranch = () => {
    const { code, ast } = parsedSource('app/api/[...path]/route.ts'),
      found = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'IfStatement') {
        const test = code.slice(node.test.start, node.test.end);
        if (test === 'path[1] === "clients" && path[2] && req.method === "PUT"')
          found.push(node);
      }
      for (const [key, child] of Object.entries(node)) {
        if (key === 'start' || key === 'end') continue;
        if (Array.isArray(child)) for (const item of child) visit(item);
        else visit(child);
      }
    };
    visit(ast);
    assert.equal(
      found.length,
      1,
      'Original client edit branch must be uniquely identified',
    );
    assert.equal(found[0].consequent.type, 'BlockStatement');
    return code.slice(
      found[0].consequent.start + 1,
      found[0].consequent.end - 1,
    );
  };
  const oracleFile = join(folder, 'original.mjs');
  const shared = declarations('lib/server.ts', [
    'AppError',
    'fail',
    'sha256',
    'textField',
    'requireManager',
    'isGlobalManager',
    'canAccessAgent',
    'requireAgentAccess',
    'canAccessWarehouse',
    'requireWarehouseAccess',
  ]);
  const imported = declarations('lib/client-import-server.ts', [
    'identity',
    'editInstruction',
    'importClients',
  ]);
  const branch = editBranch();
  await build({
    stdin: {
      contents:
        "import {createHash} from 'node:crypto'; import {normalizeCui,partnerPointKey} from './lib/partner-identity'; import {sqlQuery} from './lib/sql-database'; import {matchesClientImport} from './lib/client-import-current';\nexport function makeOracle(sourceDb,warehouses){\n" +
        "const db=()=>{const native=sourceDb();return {...native,prepare:query=>native.prepare(typeof query==='string'?query:query.sqlite)};};\n" +
        shared +
        '\n' +
        imported +
        '\nconst response=value=>value; const getUsers=async()=>[];\n' +
        '\nreturn {async edit(user,id,inputBody){requireManager(user);const req={method:"PUT"};const path=["admin","clients",id];const jsonBody=async()=>inputBody;\n' +
        branch +
        '\n},async applyImport(user,body){requireManager(user);const warehouseId=textField(body.warehouseId);' +
        'if(!warehouses.some(g=>g.id===warehouseId))fail(400,"Gestiune invalidă.");await requireWarehouseAccess(user,warehouseId);return importClients(warehouseId,body);}};\n}',
      loader: 'ts',
      resolveDir: resolve('.'),
    },
    outfile: oracleFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logLevel: 'silent',
  });
  const { makeOracle } = await import(pathToFileURL(oracleFile));
  return { makeOracle, sourceHashes };
}
