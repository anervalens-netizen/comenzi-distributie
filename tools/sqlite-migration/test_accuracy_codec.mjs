import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parameter,pgCell,validatePgFields,parseAccuracyJson,validateStorageColumn,ACCURACY_CODEC,ACCURACY_LABELS} from './business_pg_wire.mjs';

import {loadRows,profileTables,SCHEMAS} from './business_pg_transfer.mjs';

const column={name:'position_accuracy',affinity:'real',nullable:true,storageCodec:ACCURACY_CODEC};
const schema='application',table='partner_profiles';
await test('native SQLite cells round-trip through JSON without changing typed bytes',()=>{
  const cwd=dirname(fileURLToPath(import.meta.url));
  const cells=JSON.parse(execFileSync('python3',['-B','-c',`import sqlite3,json,business_wire as w
c=sqlite3.connect(':memory:');c.execute('CREATE TABLE p(v REAL)')
values=[None,0.0,0.1,5e-324,1.7976931348623157e308,'address','address_approximate','locality_approximate','street_approximate']
c.executemany('INSERT INTO p VALUES (?)',[(v,) for v in values])
print(json.dumps([w.cell_to_wire(row[0]) for row in c.execute('SELECT v FROM p')]))`],{cwd,encoding:'utf8'}));
  for(const cell of cells){const value=parameter(cell,column,schema,table);const actual=value===null?null:parseAccuracyJson(value);
    assert.deepEqual(pgCell(actual,column,114,schema,table),cell);}
  assert.equal(parameter(['r','8000000000000000'],column,schema,table),'-0');
  assert.deepEqual(pgCell(parseAccuracyJson('-0'),column,114,schema,table),['r','8000000000000000']);
  validatePgFields([{name:column.name,dataTypeID:114}],[column],schema,table);
});
await test('JSON literal null and non-domain values refuse while SQL NULL is distinct',()=>{
  assert.equal(parameter(['n'],column,schema,table),null);
  assert.deepEqual(pgCell(null,column,114,schema,table),['n']);
  for(const raw of ['null','true','false','{}','[]','-1','1e999','"NaN"','"Infinity"','"-Infinity"','"1"','"unknown"'])
    assert.throws(()=>parseAccuracyJson(raw));
  for(const label of ACCURACY_LABELS)assert.equal(parseAccuracyJson(JSON.stringify(label)),label);
  for(const oid of [25,701,3802])assert.throws(()=>pgCell('address',column,oid,schema,table));
  assert.throws(()=>parameter(['t',Buffer.from('unknown').toString('base64')],column,schema,table));
  assert.throws(()=>parameter(['i','1'],column,schema,table));
});
await test('the codec cannot widen any other column or accept inherited metadata',()=>{
  for(const [s,t] of [['sales',table],[schema,'other']])assert.throws(()=>validateStorageColumn(column,s,t));
  for(const changed of [{...column,storageCodec:'other'},{...column,affinity:'text'},{...column,nullable:false}])
    assert.throws(()=>validateStorageColumn(changed,schema,table));
  const plain={name:'ratio',affinity:'real',nullable:true};
  assert.throws(()=>parameter(['t',Buffer.from('address').toString('base64')],plain));
  const inherited=Object.assign(Object.create({storageCodec:ACCURACY_CODEC}),{name:column.name,affinity:'real',nullable:true});
  assert.throws(()=>validateStorageColumn(inherited,schema,table));
});

await test('loader sends explicit JSON parameters while retaining SQL NULL and labels',async()=>{
  const tables={};
  const schemas=SCHEMAS.map(key=>{
    const coded=key==='application',name=coded?'partner_profiles':'sample';
    const cols=coded?[column]:[{name:'id',affinity:'integer',nullable:false}];
    const classes=coded?{null:1,integer:0,real:0,text:1,blob:0}:{null:0,integer:1,real:0,text:0,blob:0};
    tables[key]={[name]:{columns:cols.map(c=>c.name),rows:coded?2:1,max_encoded_row_bytes:100,
      storage_classes:{[cols[0].name]:classes},...(coded?{codec_domains:{position_accuracy:{storageCodec:ACCURACY_CODEC,invalid:0,
      labels:Object.fromEntries(ACCURACY_LABELS.map(x=>[x,x==='address'?1:0]))}}}: {})}};
    return {key,tables:[{name,columns:cols,primaryKey:[]}]};
  });
  const profile={format:'comenzi-business-typed-source-v1',type_eligible:true,blockers:[],encoding:'typed-length-sha256-sorted-v1',
    table_count:10,manifest:{schemas},tables};
  const order=profileTables(profile),hash='a'.repeat(64);
  async function* source(){
    yield {kind:'begin',format:'comenzi-business-typed-pipe-v1',profile_sha256:hash,tables:10};
    for(const t of order){
      yield {kind:'table',schema:t.schema,table:t.table,columns:t.columns};
      if(t.schema==='application') {yield {kind:'row',cells:[['t','YWRkcmVzcw==']]};yield {kind:'row',cells:[['n']]};}
      else yield {kind:'row',cells:[['i','1']]};
      yield {kind:'end_table',schema:t.schema,table:t.table,rows:t.expected.rows};
    }
    yield {kind:'end',tables:10,profile_sha256:hash};
  }
  const calls=[];
  const client={async query(sql,parameters){calls.push({sql,parameters});return {rowCount:parameters.length};}};
  await loadRows(client,source(),profile,hash,order);
  assert.match(calls[0].sql,/\(\$1::json\),\(\$2::json\)/);
  assert.deepEqual(calls[0].parameters,['"address"',null]);
  assert.ok(calls.slice(1).every(call=>!call.sql.includes('::json')));
  const invalid=structuredClone(profile);invalid.tables.application.partner_profiles.codec_domains.position_accuracy.invalid=1;
  assert.throws(()=>profileTables(invalid));
});
