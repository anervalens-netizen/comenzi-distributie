import { normalize } from './client-api';
import type { Product } from './types';

export function indexCatalogSearch(products: readonly Product[]) {
  return products.map(product => ({
    product,
    searchText: normalize([product.name, product.code, product.brand].join(' ')),
  }));
}

export function catalogSearchPredicate(query: string) {
  const tokens = normalize(query).trim().split(/\s+/).filter(Boolean);
  return (entry: { searchText: string }) =>
    tokens.every(token => entry.searchText.includes(token));
}
