/** SQLite json_extract SQL values, after selecting the FIRST matching JSON key. */
export function sqliteJsonValue(raw:string|null):unknown {
  if(raw===null)return null;
  const parsed:unknown=JSON.parse(raw);
  if(typeof parsed==='boolean')return Number(parsed);
  const token=raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g,'');
  if(typeof parsed==='number'&&/^-?(?:0|[1-9][0-9]*)$/.test(token)){
    const integer=BigInt(token);
    if(integer>=BigInt('-9223372036854775808')&&integer<=BigInt('9223372036854775807')){
      if(!Number.isSafeInteger(parsed))throw new RangeError('JSON integer exceeds the native JavaScript result range');
      return parsed===0?0:parsed;
    }
  }
  if(parsed===null||typeof parsed!=='object')return parsed;
  // Nested values are compact raw JSON in SQLite: keep duplicate keys, escapes
  // and number lexemes. This is intentionally not JSONB or JSON.stringify.
  let text='',quoted=false,escaped=false;
  for(const char of raw){
    if(!quoted&&[' ','\t','\n','\r'].includes(char))continue;
    text+=char;
    if(quoted&&escaped)escaped=false;
    else if(quoted&&char==='\\')escaped=true;
    else if(char==='"')quoted=!quoted;
  }
  return text;
}
export function postgresFirstJsonMember(expression:string,key:string):string {
  if(!/^[A-Za-z_][A-Za-z_0-9]*$/.test(key))throw new Error('Invalid fixed JSON field');
  // All keys and expressions below are fixed source literals, never request SQL.
  return `(SELECT part.value FROM pg_catalog.json_each(CASE WHEN pg_catalog.json_typeof(${expression})='object' THEN ${expression} ELSE '{}'::json END) WITH ORDINALITY AS part(key,value,position) WHERE part.key='${key}' ORDER BY part.position LIMIT 1)`;
}
