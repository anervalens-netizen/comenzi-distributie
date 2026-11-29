import type {SqlQuery} from './sql-database';

/** The HTTP application's awaited statement API. PostgreSQL accepts explicit dialect pairs only. */
export type ApplicationResult<T = Record<string, unknown>> = {
  success: boolean; results: T[]; meta: {changes: number};
};
export interface ApplicationStatement {
  bind(...values: unknown[]): ApplicationStatement;
  all<T = Record<string, unknown>>(): Promise<ApplicationResult<T>>;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<ApplicationResult<T>>;
  /** An explicit batch dependency, evaluated on the actual preceding result. */
  whenPreviousChanged(): ApplicationStatement;
}
export interface ApplicationDatabase {
  prepare(query: string | SqlQuery): ApplicationStatement;
  batch<T = Record<string, unknown>>(statements: ApplicationStatement[]): Promise<ApplicationResult<T>[]>;
  readVersion?(): Promise<string>;
  portfolioReadVersion?(): Promise<string>;
}
