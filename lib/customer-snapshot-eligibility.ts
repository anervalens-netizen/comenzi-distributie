import {
  customerWarehouseCountKeys,
  CustomerMembershipEligibilityError,
} from './customer-membership-json';

/** Values and SQLite storage classes read from one consistent source snapshot. */
export type CustomerSourceRow = Readonly<{
  id: unknown;
  warehouse_id: unknown;
  data: unknown;
  active: unknown;
  id_type: unknown;
  warehouse_id_type: unknown;
  data_type: unknown;
  active_type: unknown;
}>;

export type CustomerSourceIneligibility =
  | 'source_column_type'
  | 'source_text_unicode'
  | 'source_integer_range'
  | 'source_json_not_strict'
  | 'decoded_json_unicode'
  | 'nesting_limit'
  | 'json_numeric_range'
  | 'county_real_text_affinity'
  | `membership_${string}`;

const integerMin = BigInt('-9223372036854775808');
const integerMax = BigInt('9223372036854775807');
const safeMin = BigInt(Number.MIN_SAFE_INTEGER);
const safeMax = BigInt(Number.MAX_SAFE_INTEGER);
const integerZero = BigInt(0),
  integerOne = BigInt(1);
const white = (c: string) =>
  c === ' ' || c === '\n' || c === '\r' || c === '\t';

function textEligible(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

/** This scanner retains duplicate keys and numeric/compound lexemes. */
function tokens(raw: string): string[] {
  const result: string[] = [];
  for (let at = 0; at < raw.length;) {
    if (white(raw[at])) {
      at++;
      continue;
    }
    const start = at;
    if (raw[at] === '"') {
      at++;
      while (at < raw.length) {
        if (raw[at] === '\\') {
          at += 2;
          continue;
        }
        if (raw[at++] === '"') break;
      }
    } else if ('{}[],:'.includes(raw[at])) at++;
    else
      while (at < raw.length && !white(raw[at]) && !'{}[],:"'.includes(raw[at]))
        at++;
    result.push(raw.slice(start, at));
  }
  return result;
}

function end(values: readonly string[], start: number): number {
  if (values[start] !== '{' && values[start] !== '[') return start;
  let depth = 0;
  for (let at = start; at < values.length; at++) {
    if (values[at] === '{' || values[at] === '[') depth++;
    else if ((values[at] === '}' || values[at] === ']') && --depth === 0)
      return at;
  }
  throw new Error('Invalid validated customer JSON boundary');
}

function firstMember(
  values: readonly string[],
  name: string,
): string | undefined {
  if (values[0] !== '{') return undefined;
  for (let at = 1; at < values.length - 1;) {
    if (JSON.parse(values[at]) === name) return values[at + 2];
    at = end(values, at + 2) + 2;
  }
  return undefined;
}

function real(token: string): boolean {
  if (
    /^-?(?:0|[1-9][0-9]*)$/.test(token) &&
    token.replace(/^-/, '').length <= 19
  ) {
    const value = BigInt(token);
    if (value >= integerMin && value <= integerMax) return false;
  }
  return true;
}

/**
 * Source eligibility, not a rewrite or a PostgreSQL parity claim. The caller
 * supplies whether this exact row has a customer-kind county override from the
 * SAME source snapshot. Every row must be assessed, including inactive rows.
 */
export function customerSourceEligibility(
  row: CustomerSourceRow,
  hasCountyOverride: boolean,
):
  | { eligible: true; reason: null }
  | { eligible: false; reason: CustomerSourceIneligibility } {
  const reject = (reason: CustomerSourceIneligibility) => ({
    eligible: false as const,
    reason,
  });
  if (
    row.id_type !== 'text' ||
    row.warehouse_id_type !== 'text' ||
    row.data_type !== 'text' ||
    row.active_type !== 'integer' ||
    typeof row.id !== 'string' ||
    typeof row.warehouse_id !== 'string' ||
    typeof row.data !== 'string'
  )
    return reject('source_column_type');
  if (![row.id, row.warehouse_id, row.data].every(textEligible))
    return reject('source_text_unicode');
  if (typeof row.active !== 'bigint' && !Number.isSafeInteger(row.active))
    return reject('source_integer_range');
  const active = BigInt(row.active as number | bigint);
  if (active < safeMin || active > safeMax)
    return reject('source_integer_range');
  try {
    JSON.parse(row.data);
  } catch {
    return reject('source_json_not_strict');
  }
  const parts = tokens(row.data);
  let depth = 0;
  for (const token of parts) {
    if (token === '{' || token === '[') {
      if (++depth > 1000) return reject('nesting_limit');
    } else if (token === '}' || token === ']') depth--;
    else if (token[0] === '"' && !textEligible(JSON.parse(token)))
      return reject('decoded_json_unicode');
  }
  for (const field of ['address', 'city', 'county']) {
    const token = firstMember(parts, field);
    if (token === undefined || !/^-?[0-9]/.test(token) || !real(token))
      continue;
    const value = Number(token);
    // PostgreSQL float input rejects overflow and nonzero values below its
    // supported range. Never substitute JS Infinity or a rounded zero.
    if (
      !Number.isFinite(value) ||
      (value === 0 && /[1-9]/.test(token.split(/[eE]/)[0]))
    )
      return reject('json_numeric_range');
    if (field === 'county' && hasCountyOverride)
      return reject('county_real_text_affinity');
  }
  try {
    // The same enumeration validates list and count eligibility. Count adds the
    // stricter REAL-to-TEXT boundary while preserving exact integer lexemes.
    const keys = customerWarehouseCountKeys(row.data, row.warehouse_id);
    const selected = firstMember(parts, 'warehouseIds');
    if (selected?.startsWith('"')) {
      // Count validation above already established this embedded JSON's strict
      // grammar and depth. PostgreSQL decodes every quoted token, including
      // compound descendants and object keys that enumeration does not return.
      // Decode only this first selected membership document, never arbitrary
      // strings or later duplicate warehouseIds members.
      for (const token of tokens(JSON.parse(selected) as string))
        if (token[0] === '"' && !textEligible(JSON.parse(token)))
          return reject('decoded_json_unicode');
    }
    if (keys.some((value) => value !== null && !textEligible(value)))
      return reject('decoded_json_unicode');
  } catch (error) {
    if (error instanceof CustomerMembershipEligibilityError)
      return reject(`membership_${error.reason}`);
    throw error;
  }
  return { eligible: true, reason: null };
}

/**
 * Consume the complete snapshot exactly once. The iterator must be scoped to a
 * caller-owned read transaction and include a native EXISTS county lookup per
 * row. There is no active or portfolio filter and no implicit source connection.
 */
export async function inspectCustomerSourceSnapshot(
  rows:
    | AsyncIterable<CustomerSourceRow & { has_county_override: unknown }>
    | Iterable<CustomerSourceRow & { has_county_override: unknown }>,
): Promise<
  Readonly<{
    eligible: boolean;
    rowCount: number;
    inactiveRowCount: number;
    failures: readonly Readonly<{
      ordinal: number;
      reason: CustomerSourceIneligibility;
    }>[];
  }>
> {
  let rowCount = 0,
    inactiveRowCount = 0;
  const failures: { ordinal: number; reason: CustomerSourceIneligibility }[] =
    [];
  for await (const row of rows) {
    rowCount++;
    if (row.active !== 1 && row.active !== integerOne) inactiveRowCount++;
    if (
      ![0, 1, integerZero, integerOne].includes(
        row.has_county_override as number | bigint,
      )
    )
      throw new Error('Missing native customer override eligibility');
    const checked = customerSourceEligibility(
      row,
      row.has_county_override === 1 || row.has_county_override === integerOne,
    );
    if (!checked.eligible)
      failures.push({ ordinal: rowCount, reason: checked.reason });
  }
  return Object.freeze({
    eligible: failures.length === 0,
    rowCount,
    inactiveRowCount,
    failures: Object.freeze(failures.map((value) => Object.freeze(value))),
  });
}
