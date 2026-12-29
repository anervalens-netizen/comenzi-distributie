import {historicalSalesView} from './historical-sales';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, unlinkSync, linkSync, writeFileSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { SalesAggregate, SalesCardsSim, SalesDaily, SalesMonthly, SalesProduct, SalesRow, SalesSegment, SalesSegments, SalesSite, SalesView, SalesCoverageChange } from './sales-types';
import { salesProductPresentation, createSalesProductClassifier, type SalesCatalogEntry } from './sales-classification';
import seed from '../resources/seed.json';
import { salesLocationKey, salesSiteKey, type SalesScope } from './sales-location';

const dataDirectory = resolve(process.env.MOBIUP_DATA_DIR || './work/server-data');
export const salesDatabasePath = resolve(dataDirectory, 'sales.sqlite');
export const salesOriginalsDirectory = resolve(dataDirectory, 'sales-imports');
let connection: DatabaseSync | undefined;

function database() {
  if (connection) return connection;
  const projection = process.env.MOBIUP_REPORT_PROJECTION==='1';
  const component = projection && process.env.MOBIUP_REPORT_SALES_ONLY==='1';
  if (!component) mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  if(process.env.MOBIUP_DATABASE_ENGINE==='postgresql')throw new Error('Authoritative sales storage is PostgreSQL');
  connection = new DatabaseSync(component ? resolve(dataDirectory, 'data.sqlite') : salesDatabasePath, {readOnly: projection});
  connection.function('sales_location_key', { deterministic: true }, value => salesLocationKey(String(value || '')));
  if(process.env.MOBIUP_REPORT_PROJECTION==='1'){connection.exec('PRAGMA query_only=ON');return connection;}
  connection.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  connection.exec(`
    CREATE TABLE IF NOT EXISTS sales_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sales_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, file_hash TEXT NOT NULL,
      filename TEXT NOT NULL, imported_at TEXT NOT NULL, imported_by TEXT NOT NULL,
      row_count INTEGER NOT NULL, original_path TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sales_imports_month ON sales_imports(month, id DESC);
    CREATE TABLE IF NOT EXISTS sales_months (
      month TEXT PRIMARY KEY, import_id INTEGER NOT NULL REFERENCES sales_imports(id),
      imported_at TEXT NOT NULL, filename TEXT NOT NULL, file_hash TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sales_rows (
      import_id INTEGER NOT NULL REFERENCES sales_imports(id), row_number INTEGER NOT NULL,
      date TEXT NOT NULL, month TEXT NOT NULL, site_code TEXT NOT NULL, item_code TEXT NOT NULL,
      item_name TEXT NOT NULL, quantity REAL NOT NULL, brand TEXT NOT NULL, price_cents INTEGER NOT NULL,
      value_cents INTEGER NOT NULL, location TEXT NOT NULL, company TEXT NOT NULL, asm TEXT NOT NULL,
      regional TEXT NOT NULL, order_number TEXT NOT NULL, category TEXT NOT NULL, sub_category TEXT NOT NULL,
      agent TEXT NOT NULL, PRIMARY KEY(import_id, row_number)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_rows_month ON sales_rows(month);
    CREATE INDEX IF NOT EXISTS idx_sales_rows_month_site ON sales_rows(month, site_code);
    CREATE INDEX IF NOT EXISTS idx_sales_rows_import_site_normalized ON sales_rows(import_id, UPPER(TRIM(site_code)), date);
    CREATE INDEX IF NOT EXISTS idx_sales_rows_site_month_normalized ON sales_rows(UPPER(TRIM(site_code)), month, import_id);
    CREATE INDEX IF NOT EXISTS idx_sales_rows_location_import ON sales_rows(location, import_id);
    INSERT OR IGNORE INTO sales_meta(key,value) VALUES ('revision','0');
  `);
  return connection;
}

const aggregate = (row: Record<string, unknown>): SalesAggregate => ({ rows: Number(row.rows || 0), quantity: Number(row.quantity || 0), value: Number(row.value_cents || 0) / 100 });
const currency = (value: number) => Math.round((value + (value >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
const safeText = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
export const salesScopeFilter = (siteCodes?: SalesScope, sales: () => DatabaseSync = database) => {
  if (siteCodes && typeof siteCodes === 'object' && !Array.isArray(siteCodes)) {
    const { warehouseNames, excludedWarehouseNames, siteCode } = siteCodes;
    const args: string[] = [], clauses: string[] = [];
    const placeholders = (values: string[]) => { args.push(...values); return values.map(() => '?').join(','); };
    // Normalize each distinct raw location once, not every historical sale row.
    // A plain column index keeps external SQLite writers/restore tools compatible:
    // no stored expression or trigger depends on the process-local JS function.
    const locations = new Map<string, string[]>();
    if (warehouseNames.length || siteCodes.warehouseSites?.length || (siteCodes.siteCodes.length && excludedWarehouseNames.length)) {
      for (const row of sales().prepare('SELECT DISTINCT location FROM sales_rows').all()) {
        const raw = String(row.location), key = salesLocationKey(raw);
        const values = locations.get(key) || []; values.push(raw); locations.set(key, values);
      }
    }
    const locationFilter = (names: string[], exclude = false) => {
      const normalized = [...new Set(names.map(salesLocationKey))];
      const aliases = normalized.flatMap(name => locations.get(name) || []);
      if (!aliases.length) return exclude ? '1' : '0';
      // Extremely fragmented historical spellings retain the exact old predicate
      // instead of risking SQLite's parameter limit with an unbounded alias list.
      if (aliases.length > 500) return `sales_location_key(location) ${exclude ? 'NOT ' : ''}IN (${placeholders(normalized)})`;
      return `location ${exclude ? 'NOT ' : ''}IN (${placeholders(aliases)})`;
    };
    if (warehouseNames.length) clauses.push(locationFilter(warehouseNames));
    for (const pair of siteCodes.warehouseSites || []) {
      clauses.push(`(${locationFilter([pair.warehouseName])} AND UPPER(TRIM(site_code))=?)`);
      args.push(salesSiteKey(pair.siteCode));
    }
    if (siteCodes.siteCodes.length) {
      let fallback = `UPPER(TRIM(site_code)) IN (${placeholders(siteCodes.siteCodes)})`;
      // A site-only seller cannot take rows owned by a unique current warehouse.
      if (excludedWarehouseNames.length) fallback += ` AND ${locationFilter(excludedWarehouseNames, true)}`;
      clauses.push(`(${fallback})`);
    }
    let sql = ` AND (${clauses.join(' OR ') || '0'})`;
    if (siteCode) { sql += ' AND UPPER(TRIM(site_code))=UPPER(TRIM(?))'; args.push(siteCode); }
    return { sql, args };
  }
  if (Array.isArray(siteCodes)) { const values=siteCodes.map(value=>value.trim()).filter(Boolean); return values.length?{sql:` AND UPPER(TRIM(site_code)) IN (${values.map(()=> 'UPPER(TRIM(?))').join(',')})`,args:values}:{sql:' AND 0',args:[] as string[]}; }
  return siteCodes?.trim()?{sql:' AND UPPER(TRIM(site_code))=UPPER(TRIM(?))',args:[siteCodes.trim()]}:{sql:'',args:[] as string[]};
};
const seedSalesCatalog = seed.products.map(product => ({ code: product.code, name: product.name, category: product.category, kind: product.kind }));

type SalesProductClassifier = ReturnType<typeof createSalesProductClassifier>;
function classify(row: Record<string, unknown>, classifySalesProduct: SalesProductClassifier) {
  const itemCode = safeText(row.itemCode ?? row.item_code); const itemName = safeText(row.itemName ?? row.item_name);
  return salesProductPresentation({ itemCode, itemName, quantity: Number(row.quantity || 0), valueCents: Number(row.valueCents ?? row.value_cents ?? 0), category: safeText(row.category), subCategory: safeText(row.subCategory ?? row.sub_category) },classifySalesProduct);
}
function emptySegments(): SalesSegments {
  const empty = (): SalesSegment => ({ summary: { rows: 0, quantity: 0, value: 0 }, products: [] });
  const cardsSim: SalesCardsSim = { ...empty(), subsegments: { cards: { rows: 0, quantity: 0, value: 0 }, sim: { rows: 0, quantity: 0, value: 0 }, vouchers: { rows: 0, quantity: 0, value: 0 }, valueVouchers: { rows: 0, quantity: 0, value: 0 } } };
  return { accessories: empty(), cardsSim, phones: empty(), unclassified: empty() };
}

export function salesRevision() { return Number(database().prepare("SELECT value FROM sales_meta WHERE key='revision'").get()?.value || 0); }

export function salesMonths(siteCode?: SalesScope) {
  const filter = salesScopeFilter(siteCode);
  return database().prepare(`SELECT month, imported_at AS importedAt, filename, file_hash AS fileHash, revision, (SELECT COUNT(*) FROM sales_rows r WHERE r.import_id=m.import_id${filter.sql.replaceAll('site_code', 'r.site_code')}) AS rowCount FROM sales_months m ORDER BY month DESC`).all(...filter.args) as Record<string, unknown>[];
}

/** Only closed-month inputs can invalidate an order approval; the current import does not. */
export function orderLimitSalesVersion(from: string, to: string) {
  const versions = database().prepare(
    'SELECT month, import_id FROM sales_months WHERE month BETWEEN ? AND ? ORDER BY month'
  ).all(from, to);
  return JSON.stringify([from, to, versions.map(row => [row.month, row.import_id])]);
}

/** Net sold units from the selected, active import for each completed month. */
export function orderLimitSalesTotals(scope: SalesScope, from: string, to: string, itemCodes: readonly string[]) {
  const totals = new Map<string, number>();
  if (!itemCodes.length) return { totals, coveredMonths: 0 };
  const filter = salesScopeFilter(scope);
  const source = " FROM sales_rows r JOIN sales_months active ON active.import_id=r.import_id AND active.month=r.month " +
    "WHERE r.month BETWEEN ? AND ?" + filter.sql.replaceAll('site_code', 'r.site_code');
  const rows = database().prepare("SELECT UPPER(TRIM(r.item_code)) code, SUM(r.quantity) quantity" + source +
    " AND UPPER(TRIM(r.item_code)) IN (SELECT value FROM json_each(?)) GROUP BY UPPER(TRIM(r.item_code))"
  ).all(from, to, ...filter.args, JSON.stringify(itemCodes));
  for (const row of rows) {
    const quantity = Number(row.quantity);
    if (Number.isFinite(quantity)) totals.set(String(row.code), quantity);
  }
  const coveredMonths = Number(database().prepare('SELECT COUNT(*) count FROM sales_months WHERE month BETWEEN ? AND ?')
    .get(from, to)?.count ?? 0);
  return { totals, coveredMonths };
}

export function currentSalesImport(month: string) {
  return database().prepare('SELECT m.*,i.imported_by AS imported_by FROM sales_months m JOIN sales_imports i ON i.id=m.import_id WHERE m.month=?').get(month) as Record<string, unknown> | undefined;
}

export function latestSalesImport() {
  return database().prepare('SELECT month,filename,imported_at AS importedAt,row_count AS rows FROM sales_imports ORDER BY id DESC LIMIT 1').get() as Record<string, unknown> | undefined;
}

export function latestSalesMonth() {
  return database().prepare('SELECT month FROM sales_months ORDER BY month DESC LIMIT 1').get()?.month as string | undefined;
}

export function salesLastDate(month: string) {
  return database().prepare('SELECT MAX(date) lastDate FROM sales_rows WHERE month=?').get(month)?.lastDate as string | undefined;
}

export function salesCoverage(month: string) {
  const summary=database().prepare('SELECT COUNT(*) rowCount, MIN(date) firstDate, MAX(date) lastDate FROM sales_rows WHERE month=?').get(month) as Record<string,unknown>;
  const siteCodes=(database().prepare("SELECT DISTINCT UPPER(TRIM(site_code)) siteCode FROM sales_rows WHERE month=? AND TRIM(site_code)<>'' ORDER BY siteCode").all(month) as Record<string,unknown>[]).map(row=>String(row.siteCode));
  return {rowCount:Number(summary.rowCount||0),firstDate:safeText(summary.firstDate)||null,lastDate:safeText(summary.lastDate)||null,siteCodes};
}

/** Compare multisets, never source positions or deduplicated business data.
 * Value/quantity corrections are allowed through the existing explicit acknowledgement.
 */
export function salesCoverageChange(month: string, incoming: readonly SalesRow[]): SalesCoverageChange {
  const previous = salesCoverage(month);
  const normalize = (value: string) => value.trim().toUpperCase();
  type Line = Pick<SalesRow, 'siteCode'|'location'|'company'|'date'|'orderNumber'|'itemCode'|'itemName'|'brand'|'quantity'|'priceCents'|'valueCents'>;
  const oldRows = database().prepare(`SELECT site_code siteCode, location, company, date, order_number orderNumber,
    item_code itemCode, item_name itemName, brand, quantity, price_cents priceCents, value_cents valueCents
    FROM sales_rows WHERE month=?`).all(month) as Line[];
  const documentKey = (row: Line) => JSON.stringify([normalize(row.siteCode), salesLocationKey(row.location), normalize(row.company), row.date, normalize(row.orderNumber)]);
  const lineKey = (row: Line) => JSON.stringify([normalize(row.itemCode), normalize(row.itemName), normalize(row.brand), row.quantity, row.priceCents, row.valueCents]);
  function group(rows: readonly Line[]) {
    const sites = new Map<string, number>();
    const documents = new Map<string, { row: Line; count: number; lines: Map<string, number> }>();
    for (const row of rows) {
      const site = normalize(row.siteCode);
      sites.set(site, (sites.get(site) || 0) + 1);
      const key = documentKey(row), line = lineKey(row);
      const doc = documents.get(key) || { row, count: 0, lines: new Map<string, number>() };
      doc.count++; doc.lines.set(line, (doc.lines.get(line) || 0) + 1); documents.set(key, doc);
    }
    return { sites, documents };
  }
  const before = group(oldRows), after = group(incoming);
  const reducedSites = [...before.sites].filter(([site, count]) => (after.sites.get(site) || 0) < count)
    .map(([siteCode, previousRows]) => ({ siteCode, previousRows, incomingRows: after.sites.get(siteCode) || 0 }));
  const reducedDocuments: SalesCoverageChange['reducedDocuments'] = [];
  let affectedDocumentCount = 0, removedLineCount = 0;
  for (const [key, doc] of before.documents) {
    const next = after.documents.get(key);
    let removed = 0;
    for (const [line, count] of doc.lines) removed += Math.max(0, count - (next?.lines.get(line) || 0));
    if (!removed) continue;
    affectedDocumentCount++; removedLineCount += removed;
    // Bound preview payload while retaining exact totals and concrete examples.
    if (reducedDocuments.length < 50) reducedDocuments.push({ siteCode: normalize(doc.row.siteCode), location: doc.row.location, company: doc.row.company,
      date: doc.row.date, orderNumber: doc.row.orderNumber, previousRows: doc.count, incomingRows: next?.count || 0, removedLines: removed });
  }
  return { previousRowCount: previous.rowCount, rowDelta: incoming.length - previous.rowCount,
    previousFirstDate: previous.firstDate, previousLastDate: previous.lastDate,
    missingSiteCodes: [...before.sites.keys()].filter(site => site && !after.sites.has(site)).sort(), reducedSites,
    reducedDocuments, affectedDocumentCount, removedLineCount, requiresRegressionAcknowledgement: removedLineCount > 0 };
}

export function getSalesView(month: string, siteCode?: SalesScope, fromMonth = month, toMonth = month, catalog: readonly SalesCatalogEntry[] = seedSalesCatalog): SalesView {
  const classifySalesProduct = createSalesProductClassifier(catalog);
  const current = currentSalesImport(month);
  if (!current && process.env.MOBIUP_REPORT_PROJECTION==='1' && process.env.MOBIUP_REPORT_SALES_ONLY==='1') throw Error('Imported sales month missing from verified projection');
  const revision = salesRevision();
  const filter = salesScopeFilter(siteCode);
  const months = salesMonths(siteCode).map(item => ({ month: String(item.month), importedAt: String(item.importedAt), filename: String(item.filename), fileHash: String(item.fileHash), revision: Number(item.revision), rowCount: Number(item.rowCount || 0) }));
  const monthlyRows = database().prepare(`SELECT r.month, r.item_code itemCode, r.item_name itemName, r.category, r.sub_category subCategory, COUNT(*) rows, COALESCE(SUM(r.quantity),0) quantity, COALESCE(SUM(r.value_cents),0) value_cents FROM sales_rows r JOIN sales_months m ON m.import_id=r.import_id AND m.month=r.month WHERE r.month>=? AND r.month<=?${filter.sql.replaceAll('site_code', 'r.site_code')} GROUP BY r.month, r.item_code, r.item_name, r.category, r.sub_category ORDER BY r.month`).all(fromMonth, toMonth, ...filter.args) as Record<string, unknown>[];
  const monthlyMap = new Map<string, SalesMonthly>();
  for (const row of monthlyRows) {
    const key = safeText(row.month); const point = monthlyMap.get(key) || { month: key, rows: 0, quantity: 0, value: 0, segments: { accessories: { rows: 0, quantity: 0, value: 0 }, cardsSim: { rows: 0, quantity: 0, value: 0 }, phones: { rows: 0, quantity: 0, value: 0 }, unclassified: { rows: 0, quantity: 0, value: 0 } } };
    const part = aggregate(row); point.rows += part.rows; point.quantity += part.quantity; point.value = currency(point.value + part.value);
    const segment = classify(row, classifySalesProduct).segment;
    point.segments[segment].rows += part.rows; point.segments[segment].quantity += part.quantity; point.segments[segment].value = currency(point.segments[segment].value + part.value);
    monthlyMap.set(key, point);
  }
  const monthly = [...monthlyMap.values()].sort((a, b) => a.month.localeCompare(b.month));
  const blankSegments = emptySegments();
  if (!current) {const empty:SalesView={ month, importedAt: null, filename: null, fileHash: null, revision, summary: { rows: 0, quantity: 0, value: 0 }, sites: [], daily: [], products: [], months, segments: blankSegments, monthly };return historicalSalesView(empty,siteCode,catalog,database())||empty;}
  const db = database();
  const args: (string | number)[] = [Number(current.import_id), ...filter.args];
  const summary = aggregate(db.prepare(`SELECT COUNT(*) rows, COALESCE(SUM(quantity),0) quantity, COALESCE(SUM(value_cents),0) value_cents FROM sales_rows WHERE import_id=?${filter.sql}`).get(...args) as Record<string, unknown>);
  const sites = db.prepare(`SELECT MIN(site_code) siteCode, MIN(location) location, MIN(agent) agent, COUNT(*) rows, COALESCE(SUM(quantity),0) quantity, COALESCE(SUM(value_cents),0) value_cents FROM sales_rows WHERE import_id=?${filter.sql} GROUP BY UPPER(TRIM(site_code)), location ORDER BY value_cents DESC, siteCode, location`).all(...args).map(row => ({ ...aggregate(row as Record<string, unknown>), siteCode: safeText((row as Record<string, unknown>).siteCode), location: safeText((row as Record<string, unknown>).location), agent: safeText((row as Record<string, unknown>).agent) })) as SalesSite[];
  const daily = db.prepare(`SELECT date, COUNT(*) rows, COALESCE(SUM(quantity),0) quantity, COALESCE(SUM(value_cents),0) value_cents FROM sales_rows WHERE import_id=?${filter.sql} GROUP BY date ORDER BY date`).all(...args).map(row => ({ ...aggregate(row as Record<string, unknown>), date: String((row as Record<string, unknown>).date) })) as SalesDaily[];
  const productRows = db.prepare(`SELECT item_code itemCode, item_name itemName, brand, category, sub_category subCategory, COUNT(*) rows, COALESCE(SUM(quantity),0) quantity, COALESCE(SUM(value_cents),0) value_cents FROM sales_rows WHERE import_id=?${filter.sql} GROUP BY item_code, item_name, brand, category, sub_category ORDER BY value_cents DESC, item_code`).all(...args) as Record<string, unknown>[];
  const products = productRows.map(row => { const bucket = classify(row, classifySalesProduct); return { ...aggregate(row), itemCode: safeText(row.itemCode), itemName: safeText(row.itemName), brand: safeText(row.brand), category: safeText(row.category), subCategory: safeText(row.subCategory), segment: bucket.segment, ...(bucket.subsegment ? { subsegment: bucket.subsegment } : {}) }; }) as SalesProduct[];
  const segments = emptySegments();
  for (const row of productRows) {
    const bucket = classify(row, classifySalesProduct);
    const product = { ...aggregate(row), itemCode: safeText(row.itemCode), itemName: safeText(row.itemName), brand: safeText(row.brand), category: safeText(row.category), subCategory: safeText(row.subCategory), segment: bucket.segment, ...(bucket.subsegment ? { subsegment: bucket.subsegment } : {}) } as SalesProduct;
    const segment = bucket.segment;
    segments[segment].products.push(product);
    segments[segment].summary.rows += product.rows; segments[segment].summary.quantity += product.quantity; segments[segment].summary.value = currency(segments[segment].summary.value + product.value);
    if (segment === 'cardsSim') { const subsegment = bucket.subsegment || 'cards'; const target = segments.cardsSim.subsegments[subsegment]; target.rows += product.rows; target.quantity += product.quantity; target.value = currency(target.value + product.value); if (subsegment === 'vouchers') { const valueVouchers = segments.cardsSim.subsegments.valueVouchers; valueVouchers.rows += product.rows; valueVouchers.quantity += product.quantity; valueVouchers.value = currency(valueVouchers.value + product.value); } }
  }
  return { month, importedAt: String(current.imported_at), filename: String(current.filename), fileHash: String(current.file_hash), revision: Number(current.revision), summary, sites, daily, products, months, segments, monthly };
}


export function getSalesViewSnapshot(month: string, siteCode?: SalesScope, fromMonth = month, toMonth = month, catalog: readonly SalesCatalogEntry[] = seedSalesCatalog): SalesView {
  const db=database();
  db.exec('BEGIN;');
  try {
    const view=getSalesView(month,siteCode,fromMonth,toMonth,catalog);
    db.exec('COMMIT;');
    return view;
  } catch(error) {
    try { db.exec('ROLLBACK;'); } catch { /* transaction already closed */ }
    throw error;
  }
}

export function salesOriginalPath(fileHash: string, filename: string) {
  if (!/^[a-f0-9]{64}$/.test(fileHash)) throw new Error('Invalid source digest');
  return `sales-imports/${fileHash}${/\.xlsx$/i.test(filename) ? '.xlsx' : '.xls'}`;
}

function publishOriginal(path: string, bytes: Uint8Array) {
  mkdirSync(salesOriginalsDirectory, { recursive: true, mode: 0o700 });
  if (existsSync(path)) return false;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true });
    try { linkSync(temporary, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try {
      const directory = openSync(salesOriginalsDirectory, 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } catch (error) {
      unlinkSync(path);
      throw error;
    }
    return true;
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function importSalesRows(args: { rows: SalesRow[]; month: string; fileHash: string; filename: string; importedBy: string; expectedRevision: number; expectedMappingHash: string; currentMappingHash: string; historicalAcknowledged: boolean; regressionAcknowledged?: boolean; authorizeCommit?: () => void; action?:{id:string;actor:unknown;period:unknown}; } & ({ originalPath: string } | { sourceBytes: Uint8Array })) {
  const db = database();
  const originalPath = 'sourceBytes' in args ? salesOriginalPath(args.fileHash, args.filename) : args.originalPath;
  let newlyPublished: string | undefined;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const revision = salesRevision();
    const receipt=(effect:'published'|'no_change',result:Record<string,unknown>)=>{
      if(!args.action)return undefined;
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(args.action.id))throw new Error('INVALID_ACTION');
      const value={verified:true,effect,action_id:args.action.id,source_sha256:args.fileHash,actor:args.action.actor,declared_period:args.action.period,result};
      db.prepare('INSERT INTO sales_meta(key,value) VALUES(?,?)').run('import_action_receipt:'+args.action.id,JSON.stringify(value));
      return value;
    };
    const existing = db.prepare('SELECT m.month,m.imported_at AS importedAt,m.revision,i.imported_by AS importedBy,i.original_path AS originalPath FROM sales_months m JOIN sales_imports i ON i.id=m.import_id WHERE m.month=? AND m.file_hash=?').get(args.month, args.fileHash) as Record<string, unknown> | undefined;
    if (existing) {
      const result={ ok: true, idempotent: true, month: args.month, importedAt: String(existing.importedAt), importedBy: String(existing.importedBy), revision: Number(existing.revision), rows: args.rows.length, fileHash: args.fileHash };
      const proof=receipt('no_change',result);
      args.authorizeCommit?.();
      if ('sourceBytes' in args) {
        // Retry can restore a missing original. Use the already audited extension.
        const archive = existing.originalPath;
        if (archive === salesOriginalPath(args.fileHash, 'report.xls') || archive === salesOriginalPath(args.fileHash, 'report.xlsx')) {
          publishOriginal(resolve(dataDirectory, archive), args.sourceBytes);
        }
      }
      db.exec('COMMIT;');
      return {...result,...(proof?{receipt:proof}:{})};
    }
    if (revision !== args.expectedRevision) throw new Error('STALE_REVISION');
    if (args.expectedMappingHash !== args.currentMappingHash) throw new Error('STALE_MAPPING');
    const historical = latestSalesMonth();
    if (historical && args.month < historical && !args.historicalAcknowledged) throw new Error('HISTORICAL_ACK');
    if (salesCoverageChange(args.month, args.rows).requiresRegressionAcknowledgement && !args.regressionAcknowledged) throw new Error('REGRESSION_ACK');
    const nextRevision = revision + 1;
    const importedAt = new Date().toISOString();
    const insert = db.prepare('INSERT INTO sales_imports(month,file_hash,filename,imported_at,imported_by,row_count,original_path,revision) VALUES(?,?,?,?,?,?,?,?)');
    insert.run(args.month, args.fileHash, args.filename, importedAt, args.importedBy, args.rows.length, originalPath, nextRevision);
    const importId = Number(db.prepare('SELECT last_insert_rowid() id').get()?.id);
    db.prepare('DELETE FROM sales_rows WHERE month=?').run(args.month);
    const add = db.prepare('INSERT INTO sales_rows(import_id,row_number,date,month,site_code,item_code,item_name,quantity,brand,price_cents,value_cents,location,company,asm,regional,order_number,category,sub_category,agent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const row of args.rows) add.run(importId, row.rowNumber, row.date, row.month, row.siteCode, row.itemCode, row.itemName, row.quantity, row.brand, row.priceCents, row.valueCents, row.location, row.company, row.asm, row.regional, row.orderNumber, row.category, row.subCategory, row.agent);
    db.prepare('INSERT INTO sales_months(month,import_id,imported_at,filename,file_hash,revision) VALUES(?,?,?,?,?,?) ON CONFLICT(month) DO UPDATE SET import_id=excluded.import_id,imported_at=excluded.imported_at,filename=excluded.filename,file_hash=excluded.file_hash,revision=excluded.revision').run(args.month, importId, importedAt, args.filename, args.fileHash, nextRevision);
    db.prepare("UPDATE sales_meta SET value=? WHERE key='revision'").run(String(nextRevision));
    const result={ ok: true, month: args.month, importedAt, revision: nextRevision, rows: args.rows.length, fileHash: args.fileHash };
    const proof=receipt('published',result);
    args.authorizeCommit?.();
    if ('sourceBytes' in args) {
      // Publish after every validation, while the sales writer lock is held.
      const path = resolve(dataDirectory, originalPath);
      if (publishOriginal(path, args.sourceBytes)) newlyPublished = path;
      args.authorizeCommit?.();
    }
    db.exec('COMMIT;');
    return {...result,...(proof?{receipt:proof}:{})};
  } catch (error) {
    if (db.isTransaction) {
      try {
        if (newlyPublished) {
          // Preserve a repaired historical archive if an earlier import uses this hash.
          const prior = db.prepare('SELECT 1 FROM sales_imports WHERE original_path=? AND revision<=? LIMIT 1').get(originalPath, args.expectedRevision);
          if (!prior) unlinkSync(newlyPublished);
        }
      } finally { db.exec('ROLLBACK;'); }
    }
    throw error;
  }
}

export function salesAudit(month?: string) {
  const query = month ? 'SELECT * FROM sales_imports WHERE month=? ORDER BY id DESC' : 'SELECT * FROM sales_imports ORDER BY id DESC';
  return (month ? database().prepare(query).all(month) : database().prepare(query).all()) as Record<string, unknown>[];
}
