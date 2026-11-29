/** Historical reference snapshots contain aggregated JSON. Only that exact
 * table has the larger envelope; ordinary business rows keep their own bound. */
export function businessRowByteLimit(schema: string, table: string): number {
  return (schema === 'history' && table === 'history_references' ? 64 : 32) * 1024 ** 2;
}
