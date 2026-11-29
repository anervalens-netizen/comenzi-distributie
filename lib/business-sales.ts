import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { getBusinessRuntime, postgresBusinessEnabled } from './business-runtime-node';
import { getBusinessImportRuntime, withBusinessImport } from './business-import-runtime';
import { businessStatement, businessTable } from './business-sql';
import { SalesRepository } from './sales-repository-async';
import { CommitOutcomeUnknownError } from './sql-postgres';
import { sqlQuery, type SqlReader } from './sql-database';
import type { ImportAuthorization } from './import-write-authorization';
import * as legacy from './sales-store';
import type { SalesRow } from './sales-types';

async function read<T>(action: (repository: SalesRepository, transaction: SqlReader) => Promise<T>): Promise<T> {
  const runtime = getBusinessRuntime();
  return runtime.database.read(transaction => action(new SalesRepository(runtime.schemas.sales), transaction));
}
export const salesRevision = () => postgresBusinessEnabled() ? read((repo, tx) => repo.revision(tx)) : Promise.resolve(legacy.salesRevision());
export const currentSalesImport = (month: string) => postgresBusinessEnabled() ? read((repo, tx) => repo.current(tx, month)) : Promise.resolve(legacy.currentSalesImport(month));
export const latestSalesImport = () => postgresBusinessEnabled() ? read((repo, tx) => repo.latest(tx)) : Promise.resolve(legacy.latestSalesImport());
export const latestSalesMonth = () => postgresBusinessEnabled() ? read((repo, tx) => repo.latestMonth(tx)) : Promise.resolve(legacy.latestSalesMonth());
export const salesCoverageChange = (month: string, rows: readonly SalesRow[]) => postgresBusinessEnabled()
  ? read((repo, tx) => repo.coverageChange(tx, month, rows)) : Promise.resolve(legacy.salesCoverageChange(month, [...rows]));

function publishOriginal(path: string, bytes: Uint8Array, digest: string): boolean {
  const verify = () => {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== bytes.byteLength
      || createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) throw new Error('Sales source archive differs');
  };
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  if (existsSync(path)) { verify(); return false; }
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const file=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{writeFileSync(file,bytes);fsyncSync(file);}finally{closeSync(file);}
    try { linkSync(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; verify(); return false; }
    const descriptor = openSync(dirname(path), 'r');
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    return true;
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

export async function postgresSalesMappingSource(transaction: SqlReader, applicationSchema: string): Promise<string> {
  const actors = await transaction.query(sqlQuery('read', 'SELECT 0 WHERE 0',
    `SELECT id,name,role,site_code,warehouse_name FROM ${businessTable(applicationSchema, 'business_import_actor_rows')}() ORDER BY name COLLATE "C",id COLLATE "C"`));
  const aliases = await transaction.query(sqlQuery('read', 'SELECT 0 WHERE 0',
    `SELECT ${businessTable(applicationSchema, 'business_import_sales_aliases')}() AS value`));
  // Explicit object construction preserves the native mapping stamp's field order.
  const rows = actors.rows.map(row => ({id: row.id, name: row.name, role: row.role, site_code: row.site_code, warehouse_name: row.warehouse_name}));
  return JSON.stringify([rows, aliases.rows[0]?.value ?? null]);
}

type ImportInput = Omit<Parameters<SalesRepository['writeRows']>[1], 'originalPath'> & {
  sourceBytes: Uint8Array; authorization: ImportAuthorization; expectedMappingSource: string; onMutationStart?: () => void;
};
/** Commit files only after validation; an unknown COMMIT preserves its recovery source. */
export async function importPostgresSales(args: ImportInput): Promise<Record<string, unknown>> {
  if (createHash('sha256').update(args.sourceBytes).digest('hex') !== args.fileHash) throw new Error('Sales source digest differs');
  if (!process.env.MOBIUP_DATA_DIR) throw new Error('Explicit archive directory is required');
  const runtime = getBusinessImportRuntime(), repository = new SalesRepository(runtime.schemas.sales);
  let originalPath = legacy.salesOriginalPath(args.fileHash, args.filename), newlyPublished: string | undefined;
  try {
    return await withBusinessImport(runtime, args.authorization, async (transaction, check) => {
      if (await postgresSalesMappingSource(transaction, runtime.schemas.application) !== args.expectedMappingSource) throw new Error('STALE_MAPPING');
      const existing = await repository.current(transaction, args.month);
      if (existing?.file_hash === args.fileHash) {
        const query = businessStatement('read', (_, bind) => `SELECT original_path FROM ${repository.imports} WHERE id=${bind(String(existing.import_id))}`);
        const audited = (await transaction.query(query.query, query.values)).rows[0]?.original_path;
        if (audited !== legacy.salesOriginalPath(args.fileHash, 'report.xls') && audited !== legacy.salesOriginalPath(args.fileHash, 'report.xlsx')) throw new Error('Invalid audited sales archive');
        originalPath = String(audited);
      }
      args.onMutationStart?.();
      const result = await repository.writeRows(transaction, {...args, originalPath});
      await check();
      const path = resolve(process.env.MOBIUP_DATA_DIR!, originalPath);
      if (publishOriginal(path, args.sourceBytes, args.fileHash)) newlyPublished = path;
      await check();
      return result;
    });
  } catch (error) {
    if (!(error instanceof CommitOutcomeUnknownError) && newlyPublished) {
      // Reacquire the same writer lock before deleting an unreferenced archive.
      // Another publisher cannot establish a reference between this check/delete.
      await runtime.database.write(async transaction => {
        const query = businessStatement('read', (_, bind) => `SELECT 1 AS referenced FROM ${repository.imports} WHERE original_path=${bind(originalPath)} LIMIT 1`);
        if (!(await transaction.query(query.query, query.values)).rows.length && existsSync(newlyPublished!)) unlinkSync(newlyPublished!);
      }).catch(() => {}); // A retained orphan is recoverable; never mask the original failure.
    }
    throw error;
  }
}
