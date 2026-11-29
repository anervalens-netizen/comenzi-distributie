import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
const {outputFiles}=await build({stdin:{contents:"export * from './lib/postgres-reporting-schema';",resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',write:false});
const {postgresReportingSchema,reportingDomains,reportingTableDefinitions}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
const options={ownerRole:'synthetic_owner',readerRole:'synthetic_reader',writerRole:'synthetic_importer'};
const plans=reportingDomains.map(domain=>postgresReportingSchema({...options,domain,schema:domain}));
assert.equal(plans.reduce((n,p)=>n+p.tables.length,0),56);
assert.equal(plans.reduce((n,p)=>n+p.definitions.reduce((m,t)=>m+t.columns.length,0),0),387);
for(const plan of plans){
 assert.deepEqual(plan.sequences,[]);
 assert(plan.createStatements.filter(sql=>sql.startsWith('CREATE TABLE')).every(sql=>!sql.includes('REFERENCES')));
 const foreignKeys=plan.definitions.flatMap(table=>table.foreignKeys);
 const adds=plan.activateStatements.filter(sql=>sql.includes('ADD CONSTRAINT'));
 assert.equal(adds.length,foreignKeys.length);
 assert(adds.every(sql=>sql.endsWith('DEFERRABLE INITIALLY DEFERRED NOT VALID')));
 assert.equal(plan.activateStatements.filter(sql=>sql.includes('VALIDATE CONSTRAINT')).length,foreignKeys.length);
 assert(!plan.triggerStatements.some(sql=>sql.includes('business_source_change')),'global counters are owned by the common schema');
 assert(Object.isFrozen(plan.definitions[0].columns[0]));
 assert.throws(()=>{plan.definitions[0].columns[0].name='changed';},TypeError);
}
const history=plans.find(plan=>plan.domain==='history');
assert.deepEqual(history.historyRevisionTriggers,{preservedNative:18,addedProjection:3});
assert.equal(history.triggerStatements.filter(sql=>sql.startsWith('CREATE TRIGGER')).length,21);
assert.equal(history.triggerStatements.filter(sql=>sql.startsWith('CREATE TRIGGER')&&sql.includes(' ON "history"."history_import_projections" ')).length,3);
assert(history.triggerStatements[0].includes('revision<9223372036854775807'));
assert(history.triggerStatements[0].includes('affected<>1'));
assert(!history.activateStatements.some(sql=>sql.startsWith('GRANT INSERT')&&sql.includes('"history_revision"')));
assert(history.createStatements.some(sql=>sql.includes('WITH (security_invoker=true)')));
assert.throws(()=>postgresReportingSchema({...options,domain:'unknown',schema:'history'}));
assert.throws(()=>postgresReportingSchema({...options,domain:'history',schema:'public'}));
assert.throws(()=>postgresReportingSchema({...options,domain:'history',schema:'history',writerRole:options.ownerRole}));
assert.throws(()=>postgresReportingSchema({...options,domain:'history',schema:'history',additionalReaderRoles:[options.writerRole]}),/distinct/);
assert.throws(()=>postgresReportingSchema({...options,domain:'history',schema:'history',additionalReaderRoles:['unsafe-role']}));
const secondary=postgresReportingSchema({...options,domain:'history',schema:'history',additionalReaderRoles:['synthetic_readonly']});
assert(secondary.activateStatements.includes('GRANT USAGE ON SCHEMA "history" TO "synthetic_reader", "synthetic_readonly", "synthetic_importer"'));
assert(secondary.activateStatements.some(sql=>sql.includes('a.grantee=ANY(reader_ids)')&&sql.includes("a.privilege_type<>'SELECT'")));

// Optional metadata-only fixture, captured from actual SQLite catalogs. It has
// no business rows. Its independent CREATE statements are executed only in
// disposable in-memory SQLite databases; this does not qualify PostgreSQL SQL.
const fixturePath=process.env.COMENZI_REPORTING_CATALOG_FIXTURE;
let nativeTables=0,nativeColumns=0;
if(fixturePath){
 const fixtures=JSON.parse(readFileSync(fixturePath,'utf8'));
 for(const domain of reportingDomains){
  const native=fixtures[domain],db=new DatabaseSync(':memory:');
  try{
   for(const kind of ['table','index','view','trigger'])for(const [type,,,sql] of native.catalog.objects)if(type===kind)db.exec(sql);
   const expected=reportingTableDefinitions(domain);
   assert.deepEqual(expected.map(table=>table.name).sort(),native.catalog.tables.map(table=>table.name).sort());
   for(const table of expected){
    nativeTables++;
    const actual=db.prepare('PRAGMA table_xinfo('+table.name+')').all();
    assert.deepEqual(table.columns.map(column=>[column.name,column.sourceDeclaredType,column.sourceNotNull,column.sourcePrimaryKeyOrdinal,column.defaultSql??null]),actual.map(column=>[column.name,column.type,Boolean(column.notnull),column.pk,column.dflt_value]));
    nativeColumns+=actual.length;
    assert.deepEqual(table.primaryKey,actual.filter(column=>column.pk).sort((a,b)=>a.pk-b.pk).map(column=>column.name));
    const unique=db.prepare('PRAGMA index_list('+table.name+')').all().filter(index=>index.origin==='u').map(index=>db.prepare('PRAGMA index_info('+index.name+')').all().map(column=>column.name));
    assert.deepEqual(table.uniqueKeys.map(key=>key.join('|')).sort(),unique.map(key=>key.join('|')).sort());
    const fk=db.prepare('PRAGMA foreign_key_list('+table.name+')').all();
    assert.deepEqual(table.foreignKeys.flatMap(key=>key.columns.map((column,i)=>[column,key.target,key.targetColumns[i],key.onUpdate,key.onDelete].join('|'))).sort(),fk.map(key=>[key.from,key.table,key.to,key.on_update,key.on_delete].join('|')).sort());
    const indexes=native.catalog.objects.filter(([type,,owner])=>type==='index'&&owner===table.name).map(([,name])=>name);
    assert.deepEqual(table.indexes.map(index=>index.name).sort(),indexes.sort());
   }
  }finally{db.close();}
 }
 assert.equal(nativeTables,56);assert.equal(nativeColumns,387);
}
console.log(JSON.stringify({status:'PASS',checks:['56 explicit tables/387 columns','deferred FK validation after copy','21 scoped history invalidations','owner-only revision/no implicit sequences','immutable contract and bad configuration refusal'],nativeCatalogTablesCompared:nativeTables,nativeCatalogColumnsCompared:nativeColumns,postgresqlExecuted:false}));
