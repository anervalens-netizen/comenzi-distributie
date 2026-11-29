/** Exact per-column conversion for migration pipes. No global pg type parser. */
import { Buffer } from 'node:buffer';

export const MAX_WIRE_LINE = 96 * 1024 ** 2;
export const ROW_BUDGET = Object.freeze({format: 'comenzi-business-row-budget-v1', default_bytes: 32 * 1024 ** 2,
  exceptions: [{schema: 'history', table: 'history_references', max_bytes: 64 * 1024 ** 2}],
  wire_line_bytes: MAX_WIRE_LINE, accounting: 'sum(8+len(native.encode_cell(value)))'});
export const logicalRowLimit = (schema, table) =>
  (schema === 'history' && table === 'history_references' ? 64 : 32) * 1024 ** 2;
export const ACCURACY_CODEC = 'sqlite-real-text-json-v1';
export const ACCURACY_LABELS = Object.freeze(['address', 'address_approximate', 'locality_approximate', 'street_approximate']);
export function validateStorageColumn(column, schema, table) {
  const scoped = schema === 'application' && table === 'partner_profiles' && column.name === 'position_accuracy';
  requireValue(Object.hasOwn(column, 'storageCodec') === scoped &&
    (!('storageCodec' in column) || Object.hasOwn(column, 'storageCodec')), 'Missing or unscoped storage codec');
  if (scoped) requireValue(column.storageCodec === ACCURACY_CODEC && column.affinity === 'real' && column.nullable === true,
    'Invalid accuracy storage codec contract');
  return scoped;
}
export function parseAccuracyJson(text) {
  requireValue(typeof text === 'string', 'Expected native JSON text');
  const value = JSON.parse(text);
  requireValue((typeof value === 'number' && Number.isFinite(value) && value >= 0) ||
    (typeof value === 'string' && ACCURACY_LABELS.includes(value)), 'Invalid accuracy JSON value');
  return value; // SQL NULL bypasses the PostgreSQL parser; JSON literal null is refused here.
}
export const MIN_I64 = -(1n << 63n);
export const MAX_I64 = (1n << 63n) - 1n;
export function requireValue(ok, message) { if (!ok) throw new Error(message); }
export function identifier(value) {
  requireValue(typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value), 'Invalid migration identifier');
  return `"${value}"`;
}
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  requireValue(value === null || ['string', 'boolean', 'number'].includes(typeof value), 'Invalid canonical metadata');
  if (typeof value === 'number') requireValue(Number.isSafeInteger(value), 'Metadata number must be a safe integer');
  return JSON.stringify(value);
}
function i64(value) {
  requireValue(typeof value === 'string' && /^(?:0|-?[1-9][0-9]{0,18})$/.test(value), 'Noncanonical int64');
  const number = BigInt(value);
  requireValue(number >= MIN_I64 && number <= MAX_I64, 'Integer outside int64');
  return value;
}
function decodeBase64(value) {
  requireValue(typeof value === 'string', 'Invalid base64 payload');
  const bytes = Buffer.from(value, 'base64');
  requireValue(bytes.toString('base64') === value, 'Noncanonical base64');
  return bytes;
}
function validText(value) {
  requireValue(typeof value === 'string' && !value.includes('\0') && Buffer.from(value, 'utf8').toString('utf8') === value,
    'Text cannot be preserved by PostgreSQL');
  return value;
}
export function parameter(cell, column, schema, table) {
  const coded = validateStorageColumn(column, schema, table);
  requireValue(Array.isArray(cell), 'Invalid typed cell');
  if (cell.length === 1 && cell[0] === 'n') {
    requireValue(column.nullable === true, 'NULL violates source contract');
    return null;
  }
  requireValue(cell.length === 2 && typeof cell[1] === 'string', 'Invalid typed cell payload');
  const [kind, value] = cell;
  if (column.affinity === 'integer' && kind === 'i') return i64(value);
  if (column.affinity === 'real' && kind === 'r') {
    requireValue(/^[a-f0-9]{16}$/.test(value), 'Invalid IEEE754 payload');
    const number = Buffer.from(value, 'hex').readDoubleBE();
    requireValue(Number.isFinite(number) && (!coded || number >= 0), 'Invalid/non-finite real');
    return Object.is(number, -0) ? '-0' : String(number);
  }
  if (column.affinity === 'blob' && kind === 'b') return decodeBase64(value);
  if ((column.affinity === 'text' || coded) && kind === 't') {
    const bytes = decodeBase64(value);
    const decoded = validText(bytes.toString('utf8'));
    requireValue(Buffer.from(decoded, 'utf8').equals(bytes), 'Invalid UTF8');
    if (coded) {
      requireValue(ACCURACY_LABELS.includes(decoded), 'Unknown accuracy label');
      return JSON.stringify(decoded);
    }
    return decoded;
  }
  throw new Error('Typed cell differs from column contract');
}
export function validatePgFields(fields, columns, schema, table) {
  requireValue(fields.length === columns.length, 'PostgreSQL field count differs');
  const allowed = { integer: new Set([20, 21, 23]), real: new Set([701]), text: new Set([25]), blob: new Set([17]) };
  fields.forEach((field, index) => {
    const coded = validateStorageColumn(columns[index], schema, table);
    requireValue(field.name === columns[index].name && (coded ? field.dataTypeID === 114 : allowed[columns[index].affinity]?.has(field.dataTypeID)),
      'PostgreSQL native field type or order differs');
  });
}
export function pgCell(value, column, oid, schema, table) {
  const coded = validateStorageColumn(column, schema, table);
  if (coded) requireValue(oid === 114, 'Accuracy requires native JSON OID114');
  if (value === null) { requireValue(column.nullable === true, 'Target NULL differs'); return ['n']; }
  if (coded && oid === 114) {
    if (typeof value === 'number') {
      requireValue(Number.isFinite(value) && value >= 0, 'Invalid target accuracy number');
      const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return ['r', bytes.toString('hex')];
    }
    requireValue(typeof value === 'string' && ACCURACY_LABELS.includes(value), 'Invalid target accuracy label');
    return ['t', Buffer.from(value, 'utf8').toString('base64')];
  }
  if (column.affinity === 'integer' && [20, 21, 23].includes(oid)) {
    if (oid === 20) return ['i', i64(value)]; // Qualified pg preserves int8 as strings.
    requireValue(typeof value === 'number' && Number.isSafeInteger(value), 'Target integer parser differs');
    return ['i', i64(String(value))];
  }
  if (column.affinity === 'real' && oid === 701) {
    requireValue(typeof value === 'number' && Number.isFinite(value), 'Target real parser differs');
    const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return ['r', bytes.toString('hex')];
  }
  if (column.affinity === 'text' && oid === 25) return ['t', Buffer.from(validText(value), 'utf8').toString('base64')];
  if (column.affinity === 'blob' && oid === 17) {
    requireValue(Buffer.isBuffer(value), 'Target bytea parser differs'); return ['b', value.toString('base64')];
  }
  throw new Error('Target native type differs from explicit column contract');
}
export async function* events(readable) {
  let pieces = [], bytes = 0;
  for await (const chunk of readable) {
    let offset = 0;
    for (;;) {
      const newline = chunk.indexOf(10, offset);
      const stop = newline === -1 ? chunk.length : newline + 1;
      const piece = chunk.subarray(offset, stop); pieces.push(piece); bytes += piece.length;
      requireValue(bytes <= MAX_WIRE_LINE, 'Typed pipe line exceeded bound');
      if (newline === -1) break;
      let line = Buffer.concat(pieces, bytes);
      pieces = []; bytes = 0; offset = stop;
      let text = line.toString('utf8');
      requireValue(Buffer.from(text, 'utf8').equals(line), 'Invalid UTF8 in pipe');
      const value = JSON.parse(text);
      line = null; text = null;
      requireValue(value && typeof value === 'object' && !Array.isArray(value), 'Invalid typed event');
      yield value;
      if (offset === chunk.length) break;
    }
  }
  requireValue(bytes === 0, 'Truncated typed pipe');
}
