import type { Client } from './types';

type StoredRow = { id: string; warehouse_id: string; active: number };

export function matchesClientImport(
  records: readonly Client[],
  rows: readonly StoredRow[],
  parsed: ReadonlyMap<string, Client>,
  warehouseId: string,
  preview: { added: unknown[]; removed: unknown[]; blocked: string[] },
): boolean {
  if (preview.added.length || preview.removed.length || preview.blocked.length) return false;
  const activeOwned = new Set(
    rows.filter(row => row.active === 1 && row.warehouse_id === warehouseId).map(row => row.id),
  );
  return records.every(record =>
    activeOwned.has(record.id) && JSON.stringify(parsed.get(record.id)) === JSON.stringify(record),
  );
}
