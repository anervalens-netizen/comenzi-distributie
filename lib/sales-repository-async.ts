import { safeSqlInteger, type SqlDialect, type SqlReader, type SqlRow, type SqlWriter } from './sql-database';
import { businessAsciiCode, businessStatement, businessTable, type SqlBinder } from './business-sql';
import { compareSalesCoverage, type CoverageLine, type SalesCoverage } from './sales-coverage-compare';
import type { SalesRow } from './sales-types';

const text = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
/** All reads and writes use the supplied snapshot/transaction. This repository opens no connection. */
export class SalesRepository {
  readonly rows: string;
  readonly monthsTable: string;
  readonly imports: string;
  readonly meta: string;
  constructor(schema: string) {
    this.rows = businessTable(schema, 'sales_rows'); this.monthsTable = businessTable(schema, 'sales_months');
    this.imports = businessTable(schema, 'sales_imports'); this.meta = businessTable(schema, 'sales_meta');
  }
  private async select(tx: SqlReader, build: (dialect: SqlDialect, bind: SqlBinder) => string): Promise<SqlRow[]> {
    const statement = businessStatement('read', build);
    return (await tx.query(statement.query, statement.values)).rows;
  }
  async revision(tx: SqlReader): Promise<number> {
    const row = (await this.select(tx, () => `SELECT value FROM ${this.meta} WHERE key='revision'`))[0];
    if (!row) throw new Error('Sales revision is missing');
    return safeSqlInteger(row.value);
  }
  async current(tx: SqlReader, month: string): Promise<SqlRow | undefined> {
    const row=(await this.select(tx, (_, bind) => `SELECT m.*,i.imported_by FROM ${this.monthsTable} m
      JOIN ${this.imports} i ON i.id=m.import_id WHERE m.month=${bind(month)}`))[0];
    return row?{...row,import_id:safeSqlInteger(row.import_id),revision:safeSqlInteger(row.revision)}:undefined;
  }
  async latest(tx: SqlReader): Promise<SqlRow | undefined> {
    const row=(await this.select(tx, () => `SELECT month,filename,imported_at AS "importedAt",row_count AS rows
      FROM ${this.imports} ORDER BY id DESC LIMIT 1`))[0];
    return row?{...row,rows:safeSqlInteger(row.rows)}:undefined;
  }
  async latestMonth(tx: SqlReader): Promise<string | undefined> {
    const row = (await this.select(tx, () => `SELECT month FROM ${this.monthsTable} ORDER BY month DESC LIMIT 1`))[0];
    return row ? String(row.month) : undefined;
  }
  async coverage(tx: SqlReader, month: string): Promise<SalesCoverage> {
    const summary = (await this.select(tx, (_, bind) => `SELECT COUNT(*) AS "rowCount",MIN(date) AS "firstDate",
      MAX(date) AS "lastDate" FROM ${this.rows} WHERE month=${bind(month)}`))[0];
    const sites = await this.select(tx, (dialect, bind) => `SELECT DISTINCT ${businessAsciiCode('site_code', dialect)}
      AS "siteCode" FROM ${this.rows} WHERE month=${bind(month)} AND TRIM(site_code)<>'' ORDER BY "siteCode"`);
    return { rowCount: safeSqlInteger(summary.rowCount), firstDate: text(summary.firstDate) || null,
      lastDate: text(summary.lastDate) || null, siteCodes: sites.map(row => String(row.siteCode)) };
  }
  async coverageChange(tx: SqlReader, month: string, incoming: readonly SalesRow[]) {
    const previous = await this.coverage(tx, month);
    const rows = await this.select(tx, (_, bind) => `SELECT site_code AS "siteCode",location,company,date,
      order_number AS "orderNumber",item_code AS "itemCode",item_name AS "itemName",brand,quantity,
      price_cents AS "priceCents",value_cents AS "valueCents" FROM ${this.rows} WHERE month=${bind(month)}`);
    const typed = rows.map(row => ({ ...row, priceCents: safeSqlInteger(row.priceCents),
      valueCents: safeSqlInteger(row.valueCents), quantity: Number(row.quantity) })) as CoverageLine[];
    return compareSalesCoverage(previous, typed, incoming);
  }
  async writeRows(tx: SqlWriter, args: {
    rows: readonly SalesRow[]; month: string; fileHash: string; filename: string; importedBy: string;
    expectedRevision: number; expectedMappingHash: string; currentMappingHash: string;
    historicalAcknowledged: boolean; regressionAcknowledged?: boolean; originalPath: string;
    action?: { id: string; actor: unknown; period: unknown };
  }): Promise<Record<string, unknown>> {
    const write = async (build: (dialect: SqlDialect, bind: SqlBinder) => string) => {
      const statement = businessStatement('write', build);
      return tx.query(statement.query, statement.values);
    };
    const receipt = async (effect: 'published' | 'no_change', result: Record<string, unknown>) => {
      if (!args.action) return undefined;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(args.action.id)) throw new Error('INVALID_ACTION');
      const value = { verified: true, effect, action_id: args.action.id, source_sha256: args.fileHash,
        actor: args.action.actor, declared_period: args.action.period, result };
      await write((_, bind) => `INSERT INTO ${this.meta}(key,value) VALUES(${bind('import_action_receipt:' + args.action!.id)},${bind(JSON.stringify(value))})`);
      return value;
    };
    const existing = await this.current(tx, args.month);
    if (existing?.file_hash === args.fileHash) {
      const result = { ok: true, idempotent: true, month: args.month, importedAt: String(existing.imported_at),
        importedBy: String(existing.imported_by), revision: safeSqlInteger(existing.revision), rows: args.rows.length, fileHash: args.fileHash };
      const proof = await receipt('no_change', result);
      return { ...result, ...(proof ? { receipt: proof } : {}) };
    }
    const revision = await this.revision(tx);
    if (revision !== args.expectedRevision) throw new Error('STALE_REVISION');
    if (args.expectedMappingHash !== args.currentMappingHash) throw new Error('STALE_MAPPING');
    const latest = await this.latestMonth(tx);
    if (latest && args.month < latest && !args.historicalAcknowledged) throw new Error('HISTORICAL_ACK');
    if ((await this.coverageChange(tx, args.month, args.rows)).requiresRegressionAcknowledgement && !args.regressionAcknowledged) throw new Error('REGRESSION_ACK');
    const next = revision + 1;
    if (!Number.isSafeInteger(next)) throw new Error('Sales revision exceeds safe integer range');
    const importedAt = new Date().toISOString();
    const inserted = await write((_, bind) => `INSERT INTO ${this.imports}(month,file_hash,filename,imported_at,imported_by,row_count,original_path,revision)
      VALUES(${[args.month, args.fileHash, args.filename, importedAt, args.importedBy, args.rows.length, args.originalPath, next].map(bind).join(',')}) RETURNING id`);
    const importId = safeSqlInteger(inserted.rows[0]?.id);
    await write((_, bind) => `DELETE FROM ${this.rows} WHERE month=${bind(args.month)}`);
    for (let offset = 0; offset < args.rows.length; offset += 250) {
      const batch = args.rows.slice(offset, offset + 250);
      await write((_, bind) => `INSERT INTO ${this.rows}(import_id,row_number,date,month,site_code,item_code,item_name,quantity,brand,price_cents,value_cents,location,company,asm,regional,order_number,category,sub_category,agent) VALUES`
        + batch.map(row => '(' + [importId, row.rowNumber, row.date, row.month, row.siteCode, row.itemCode, row.itemName,
          row.quantity, row.brand, row.priceCents, row.valueCents, row.location, row.company, row.asm, row.regional,
          row.orderNumber, row.category, row.subCategory, row.agent].map(bind).join(',') + ')').join(','));
    }
    await write((_, bind) => `INSERT INTO ${this.monthsTable}(month,import_id,imported_at,filename,file_hash,revision)
      VALUES(${[args.month, importId, importedAt, args.filename, args.fileHash, next].map(bind).join(',')})
      ON CONFLICT(month) DO UPDATE SET import_id=excluded.import_id,imported_at=excluded.imported_at,
      filename=excluded.filename,file_hash=excluded.file_hash,revision=excluded.revision`);
    await write((_, bind) => `UPDATE ${this.meta} SET value=${bind(String(next))} WHERE key='revision'`);
    const result = { ok: true, month: args.month, importedAt, revision: next, rows: args.rows.length, fileHash: args.fileHash };
    const proof = await receipt('published', result);
    return { ...result, ...(proof ? { receipt: proof } : {}) };
  }
}
