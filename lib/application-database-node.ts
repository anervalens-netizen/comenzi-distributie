import type {ApplicationDatabase, ApplicationResult, ApplicationStatement} from './application-database';
import type {BusinessRuntime} from './business-runtime';
import {sqlIdentifier, sqlQuery, sqlValues, type SqlQuery, type SqlReader, type SqlValue} from './sql-database';
import {writeAuthority} from './request-write-context';

/** No SQL rewriting, sync facade, initialization or implicit connection. */
export function postgresApplicationDatabase(runtime: () => BusinessRuntime): ApplicationDatabase {
  const capturedAuthority=()=>{const captured=writeAuthority.getStore();if(captured&&!captured.postgresql)throw new Error('Missing PostgreSQL request authority');return captured?.postgresql;};
  class Statement implements ApplicationStatement {
    constructor(readonly query: SqlQuery, readonly values: readonly SqlValue[] = [], readonly conditional = false) {}
    bind(...values: unknown[]) { return new Statement(this.query, sqlValues(values as SqlValue[]), this.conditional); }
    whenPreviousChanged() { return new Statement(this.query, this.values, true); }
    async execute<T>(tx: SqlReader): Promise<ApplicationResult<T>> {
      const result = await tx.query(this.query, this.values);
      return {success:true, results:result.rows as T[], meta:{changes:result.changes}};
    }
    async all<T = Record<string, unknown>>(): Promise<ApplicationResult<T>> {
      if (this.conditional) throw new Error('A conditional statement requires a batch');
      const database = runtime().database;
      return this.query.kind === 'read' ? database.read(tx => this.execute<T>(tx))
        : database.write(tx => this.execute<T>(tx), capturedAuthority());
    }
    async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
      const result = await this.all<Record<string, unknown>>(), row = result.results[0];
      return (row ? column === undefined ? row : row[column] : null) as T | null;
    }
    run<T = Record<string, unknown>>() { return this.all<T>(); }
  }
  return {
    prepare(query) {
      if (typeof query === 'string') throw new Error('PostgreSQL application SQL requires an explicit dialect pair');
      return new Statement(sqlQuery(query.kind, query.sqlite, query.postgresql));
    },
    async batch<T = Record<string, unknown>>(statements: ApplicationStatement[]) {
      if (statements.some(statement => !(statement instanceof Statement))) throw new Error('Foreign application statement');
      return runtime().database.write(async tx => {
        const results: ApplicationResult<T>[] = [];
        for (const statement of statements as Statement[]) {
          if (statement.conditional && results.length === 0) throw new Error('Missing batch dependency');
          results.push(statement.conditional && results.at(-1)!.meta.changes !== 1
            ? {success:true,results:[],meta:{changes:0}} : await statement.execute<T>(tx));
        }
        return results;
      }, capturedAuthority());
    },
    async readVersion() {
      const current = runtime(), schema = sqlIdentifier(current.schemas.application);
      return current.database.read(async tx => {
        const result = await tx.query(sqlQuery('read', 'SELECT 1',
          `SELECT data_generation::text AS generation,pg_current_snapshot()::text AS snapshot FROM ${schema}.business_runtime_contract WHERE id=1 AND state='ready'`));
        if (result.rows.length !== 1) throw new Error('Missing business runtime generation');
        return JSON.stringify(result.rows[0]);
      });
    },
    async portfolioReadVersion() {
      const current = runtime(), schema = sqlIdentifier(current.schemas.application);
      return current.database.read(async tx => {
        const result = await tx.query(sqlQuery('read', 'SELECT 1',
          `SELECT p.data_revision::text AS data_revision,p.scope_revision::text AS scope_revision,c.data_generation::text AS generation FROM ${schema}.portfolio_revision p CROSS JOIN ${schema}.business_runtime_contract c WHERE p.id=1 AND c.id=1 AND c.state='ready'`));
        if (result.rows.length !== 1) throw new Error('Missing portfolio revision');
        return JSON.stringify(result.rows[0]);
      });
    },
  };
}
