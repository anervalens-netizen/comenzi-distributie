import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
mkdirSync('work',{recursive:true});
const temp=mkdtempSync(resolve('work/application-schema-'));
try {
 const target=join(temp,'schema.mjs');
 await build({entryPoints:['lib/postgres-application-schema.ts'],outfile:target,bundle:true,platform:'node',format:'esm',logLevel:'silent',plugins:[{name:'no-transport',setup(b){
  b.onResolve({filter:/^pg$/},()=>({path:'pg',namespace:'forbidden'}));b.onLoad({filter:/.*/,namespace:'forbidden'},()=>({contents:'export class Pool {constructor(){throw new Error("No database transport in schema test");}}',loader:'js'}));
 }}]});
 const {postgresApplicationSchema}=await import(pathToFileURL(target));
 const options={schema:'application',ownerRole:'fixture_owner',readerRole:'fixture_reader',writerRole:'fixture_writer'};
 const plan=postgresApplicationSchema(options);
 assert.equal(new Set(plan.tables).size,11);assert(!plan.tables.includes('warehouses'));assert.deepEqual(plan.controlTables,['business_runtime_contract']);
 assert.equal(plan.createStatements.filter(s=>/^CREATE TABLE /.test(s)).length,12);
 const visits=plan.createStatements.find(s=>s.startsWith('CREATE TABLE "application"."partner_visits"'));
 assert.match(visits,/created_at text COLLATE "C" NOT NULL,next_step text COLLATE "C" NOT NULL DEFAULT '',follow_up_date text COLLATE "C"/);
 assert(plan.createStatements.some(s=>s.includes('idx_partner_visits_follow_up')&&s.includes('(follow_up_date,agent_id,customer_id)')));
 assert(!plan.createStatements.some(s=>/\bREFERENCES\b|^CREATE TRIGGER|^INSERT INTO/.test(s)));
 assert.equal(plan.activateStatements.filter(s=>s.includes(' ADD CONSTRAINT ')).length,14);
 assert.equal(plan.activateStatements.filter(s=>s.includes(' VALIDATE CONSTRAINT ')).length,14);
 assert(plan.activateStatements.filter(s=>s.includes(' ADD CONSTRAINT ')).every(s=>s.endsWith('DEFERRABLE INITIALLY IMMEDIATE NOT VALID')));
 assert.equal(plan.triggerStatements.filter(s=>s.startsWith('CREATE TRIGGER')).length,4);
 assert(!plan.triggerStatements.some(s=>/^CREATE TRIGGER.* ON "application"\."(?:customers|partner_profiles)"/.test(s)));
 assert(plan.grantStatements.filter(s=>s.includes('business_runtime_contract')).every(s=>s.startsWith('GRANT SELECT ')));
 console.log(JSON.stringify({case:'copy-before-fk-and-trigger-activation-with-owner-only-admission',passed:true}));
 for(const extra of [{schema:'application;DROP'},{schema:'public'},{ownerRole:'fixture_writer'},{readerRole:'x";GRANT'}])assert.throws(()=>postgresApplicationSchema({...options,...extra}));
 const json=plan.createStatements.filter(s=>s.startsWith('CREATE FUNCTION')).join('\n');
 assert(json.includes('_customer_json_member'));assert(!json.includes('::jsonb'));assert(json.includes('RETURNS json'));
 assert(json.includes('integer exceeds the native JavaScript safe range'));assert(json.includes('REAL text conversion requires eligibility'));
 assert(!plan.grantStatements.some(s=>s.includes('_business_json_path')||s.includes('_customer_json_')));
 assert(Object.isFrozen(plan)&&Object.isFrozen(plan.createStatements));
 console.log(JSON.stringify({case:'identifier-closure-private-parser-and-explicit-json-type-contract',passed:true,database_execution:false}));
} finally {rmSync(temp,{recursive:true,force:true});}
