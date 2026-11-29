import {sqlIdentifier,type SqlDialect} from './sql-database';

/** Fixed application namespace. Callers supply the SQL for each dialect explicitly. */
export const applicationTable=(name:string,dialect:SqlDialect)=>
  dialect==='sqlite'?sqlIdentifier(name):'"application".'+sqlIdentifier(name);
export const applicationParameter=(index:number,dialect:SqlDialect)=>{
  if(!Number.isSafeInteger(index)||index<1)throw new Error('Invalid application parameter index');
  return dialect==='sqlite'?'?':'$'+index;
};

/** First-member JSON path, backed by the qualified raw-token parser on PostgreSQL. */
export function applicationJsonText(expression:string,path:readonly string[],dialect:SqlDialect):string {
  if(!path.length||path.some(key=>!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(key)))throw new Error('Invalid application JSON path');
  return dialect==='sqlite'?`json_extract(${expression},'$.${path.join('.')}')`
    :`"application"."business_json_text"(${expression},ARRAY[${path.map(key=>"'"+key+"'").join(',')}])`;
}

/** SELECT value only: PostgreSQL JSON transport preserves SQLite's scalar type. */
export function applicationJsonValue(expression:string,path:readonly string[],dialect:SqlDialect):string {
  if(!path.length||path.some(key=>!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(key)))throw new Error('Invalid application JSON path');
  return dialect==='sqlite'?`json_extract(${expression},'$.${path.join('.')}')`
    :`"application"."business_json_value"(${expression},ARRAY[${path.map(key=>"'"+key+"'").join(',')}])`;
}

export type ApplicationPredicate=Readonly<{
  sql:string;
  args:readonly (string|number|null)[];
  postgresql:(offset?:number)=>string;
}>;
