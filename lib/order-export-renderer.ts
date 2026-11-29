import { createHash } from 'node:crypto';
import { combinedExport, simExport, templateExport } from './exports';
import type { FinalizationCatalog } from './order-finalization-state-async';
import type { Order, Product } from './types';

export type OrderExportTemplate = Readonly<{ bytes: Uint8Array; sha256: string }>;
export type OrderExportRenderer = Readonly<{
  templateHashes: Readonly<{ accesorii: string; standuri: string }>;
  render(order: Readonly<Order>, catalog: FinalizationCatalog): Uint8Array;
}>;

/** The caller supplies the same verified installed-or-bundled templates as the HTTP route. */
export function createOrderExportRenderer(options: Readonly<{
  seedProducts: readonly Product[];
  templates: Readonly<{ accesorii: OrderExportTemplate; standuri: OrderExportTemplate }>;
}>): OrderExportRenderer {
  const products = structuredClone(options.seedProducts);
  const copies = Object.fromEntries((['accesorii', 'standuri'] as const).map(name => {
    const source = options.templates[name], bytes = new Uint8Array(source.bytes);
    if (!/^[a-f0-9]{64}$/.test(source.sha256)
      || createHash('sha256').update(bytes).digest('hex') !== source.sha256) {
      throw new Error('Order export template identity differs');
    }
    return [name, { bytes, sha256: source.sha256 }];
  })) as Record<'accesorii' | 'standuri', { bytes: Uint8Array; sha256: string }>;
  const templateHashes = Object.freeze({ accesorii: copies.accesorii.sha256, standuri: copies.standuri.sha256 });
  return Object.freeze({
    templateHashes,
    render(input: Readonly<Order>, snapshot: FinalizationCatalog): Uint8Array {
      const order = structuredClone(input), catalog = structuredClone(snapshot);
      if (order.status !== 'finalized') throw new Error('Only a finalized snapshot can be rendered');
      if (order.kind === 'stand_client') throw new Error('A customer stand order has no Excel object');
      if (order.kind === 'sim') return simExport(order);
      if (order.kind === 'combined') return combinedExport(new Uint8Array(copies.accesorii.bytes), order,
        products.filter(p => p.kind === 'accessories').map(p => p.sourceRow),
        catalog.products.filter(p => p.kind === 'accessories'));
      if (order.kind !== 'accessories' && order.kind !== 'stands') throw new Error('Unknown order export kind');
      const template = order.kind === 'accessories' ? copies.accesorii : copies.standuri;
      return templateExport(new Uint8Array(template.bytes), order,
        products.filter(p => p.kind === order.kind).map(p => p.sourceRow),
        catalog.products.filter(p => p.kind === order.kind));
    },
  });
}
