import { sqlIdentifier, sqlQuery, type SqlDialect, type SqlQuery, type SqlValue } from './sql-database';

export type BoundSql = Readonly<{ query: SqlQuery; values: readonly SqlValue[] }>;
export type SqlBinder = (value: SqlValue) => string;

/** Build both dialects explicitly, with one checked ordering of bound values. */
export function businessStatement(kind: SqlQuery['kind'],
  build: (dialect: SqlDialect, bind: SqlBinder) => string): BoundSql {
  const buildOne = (dialect: SqlDialect) => {
    const values: SqlValue[] = [];
    const text = build(dialect, value => {
      values.push(value);
      return dialect === 'sqlite' ? '?' : '$' + values.length;
    });
    return { text, values };
  };
  const sqlite = buildOne('sqlite'), postgresql = buildOne('postgresql');
  const identity = (values: SqlValue[]) => JSON.stringify(values.map(value =>
    typeof value === 'bigint' ? ['integer', String(value)]
      : value instanceof Uint8Array ? ['bytes', Array.from(value)] : [typeof value, value]));
  if (identity(sqlite.values) !== identity(postgresql.values)) {
    throw new Error('Business SQL dialect parameter order differs');
  }
  return Object.freeze({ query: sqlQuery(kind, sqlite.text, postgresql.text),
    values: Object.freeze(postgresql.values) });
}

export const businessTable = (schema: string, table: string) =>
  sqlIdentifier(schema) + '.' + sqlIdentifier(table);

/** SQLite UPPER/TRIM use ASCII case and trim U+0020, not Unicode whitespace. */
export function businessAsciiCode(expression: string, dialect: SqlDialect): string {
  return dialect === 'sqlite' ? 'UPPER(TRIM(' + expression + '))'
    : "translate(btrim(" + expression + ", ' '),'abcdefghijklmnopqrstuvwxyz','ABCDEFGHIJKLMNOPQRSTUVWXYZ')";
}

export function businessTextMembers(expression: string, values: readonly string[],
  dialect: SqlDialect, bind: SqlBinder, excluded = false): string {
  const parameter = bind(JSON.stringify(values));
  return expression + (excluded ? ' NOT IN ' : ' IN ') + (dialect === 'sqlite'
    ? '(SELECT value FROM json_each(' + parameter + '))'
    : '(SELECT value FROM json_array_elements_text(' + parameter + '::json) AS members(value))');
}
