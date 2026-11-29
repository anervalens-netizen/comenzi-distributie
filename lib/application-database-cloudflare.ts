import type {ApplicationDatabase,ApplicationStatement} from './application-database';
/** Retain the Cloudflare binding's own transaction and SQLite statement behavior. */
export function cloudflareApplicationDatabase(database:D1Database):ApplicationDatabase {
  class Statement implements ApplicationStatement {
    constructor(readonly native:D1PreparedStatement){}
    bind(...values:unknown[]){return new Statement(this.native.bind(...values));}
    all<T=Record<string,unknown>>(){return this.native.all<T>();}
    first<T=Record<string,unknown>>(column?:string){return column===undefined?this.native.first<T>():this.native.first<T>(column);}
    run<T=Record<string,unknown>>(){return this.native.run<T>();}
    // Its explicit SQLite SQL retains changes(); D1 owns the entire batch.
    whenPreviousChanged(){return this;}
  }
  return {prepare:query=>new Statement(database.prepare(typeof query==='string'?query:query.sqlite)),
    batch:async<T=Record<string,unknown>>(statements:ApplicationStatement[])=>{
      if(statements.some(statement=>!(statement instanceof Statement)))throw new Error('Foreign application statement');
      return database.batch<T>((statements as Statement[]).map(statement=>statement.native));
    }};
}
