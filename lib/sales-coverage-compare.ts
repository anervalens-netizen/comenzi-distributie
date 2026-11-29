import { salesLocationKey } from './sales-location';
import type { SalesCoverageChange, SalesRow } from './sales-types';

export type CoverageLine = Pick<SalesRow, 'siteCode' | 'location' | 'company' | 'date'
  | 'orderNumber' | 'itemCode' | 'itemName' | 'brand' | 'quantity' | 'priceCents' | 'valueCents'>;
export type SalesCoverage = { rowCount: number; firstDate: string | null; lastDate: string | null; siteCodes: string[] };

/** Preserve duplicate lines and distinguish removed/corrected rows from a reordered file. */
export function compareSalesCoverage(previous: SalesCoverage, oldRows: readonly CoverageLine[],
  incoming: readonly CoverageLine[]): SalesCoverageChange {
  const normalize = (value: string) => value.trim().toUpperCase();
  const documentKey = (row: CoverageLine) => JSON.stringify([normalize(row.siteCode),
    salesLocationKey(row.location), normalize(row.company), row.date, normalize(row.orderNumber)]);
  const lineKey = (row: CoverageLine) => JSON.stringify([normalize(row.itemCode), normalize(row.itemName),
    normalize(row.brand), row.quantity, row.priceCents, row.valueCents]);
  function group(rows: readonly CoverageLine[]) {
    const sites = new Map<string, number>();
    const documents = new Map<string, { row: CoverageLine; count: number; lines: Map<string, number> }>();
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
    if (reducedDocuments.length < 50) reducedDocuments.push({ siteCode: normalize(doc.row.siteCode),
      location: doc.row.location, company: doc.row.company, date: doc.row.date, orderNumber: doc.row.orderNumber,
      previousRows: doc.count, incomingRows: next?.count || 0, removedLines: removed });
  }
  return { previousRowCount: previous.rowCount, rowDelta: incoming.length - previous.rowCount,
    previousFirstDate: previous.firstDate, previousLastDate: previous.lastDate,
    missingSiteCodes: [...before.sites.keys()].filter(site => site && !after.sites.has(site)).sort(),
    reducedSites, reducedDocuments, affectedDocumentCount, removedLineCount,
    requiresRegressionAcknowledgement: removedLineCount > 0 };
}
