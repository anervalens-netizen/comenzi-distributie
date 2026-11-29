import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:"export * from './lib/postgres-usage-chat-schema';"},bundle:true,platform:'node',format:'esm',write:false});
const {postgresUsageSchema,postgresManagerChatSchema}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
const options={schema:'application',ownerRole:'synthetic_owner',readerRole:'synthetic_reader',writerRole:'synthetic_writer'};
const chat=postgresManagerChatSchema(options),usage=postgresUsageSchema({...options,schema:'usage'});
const source=new DatabaseSync(':memory:');
try{
 source.exec(readFileSync('drizzle/0014_manager_ai_conversations.sql','utf8'));
 source.exec(readFileSync('drizzle/0017_manager_ai_presentations.sql','utf8'));
 const native=chat.tables.flatMap(table=>source.prepare('PRAGMA foreign_key_list('+table+')').all().map(row=>[table,row.from,row.table,row.to,row.on_delete].join('|'))).sort();
 const copied=chat.activateStatements.filter(sql=>sql.includes('ADD CONSTRAINT')).map(sql=>{const match=/ALTER TABLE "application"\."([a-z_]+)" ADD CONSTRAINT "[a-z_]+" FOREIGN KEY \("([a-z_]+)"\) REFERENCES "application"\."([a-z_]+)"\("([a-z_]+)"\)( ON DELETE CASCADE)? NOT VALID$/.exec(sql);assert(match,sql);return [...match.slice(1,5),match[5]?'CASCADE':'NO ACTION'].join('|');}).sort();
 assert.deepEqual(copied,native,'all native FK edges and delete behavior, installed after copy');
 assert.equal(native.length,10);
 assert(chat.createStatements.filter(sql=>sql.startsWith('CREATE TABLE')).every(sql=>!sql.includes('REFERENCES')));
 const lastValidation=chat.activateStatements.findLastIndex(sql=>sql.includes('VALIDATE CONSTRAINT'));
 assert(lastValidation>=0&&lastValidation<chat.activateStatements.findIndex(sql=>sql.startsWith('GRANT ')));
 assert.equal(chat.tables.length,8);assert.equal(usage.tables.length,4);
 assert.deepEqual(chat.sequences,[]);assert.deepEqual(usage.sequences,[]);
 assert.deepEqual(chat.triggerStatements,[]);assert.deepEqual(usage.triggerStatements,[]);
 assert(usage.activateStatements.some(sql=>sql.includes('Copy the original usage generation')));
 assert(!usage.activateStatements.some(sql=>sql.startsWith('GRANT INSERT')&&sql.includes('"usage_meta"')));
 assert.throws(()=>postgresUsageSchema({...options,schema:'bad;schema'}));
 console.log(JSON.stringify({status:'PASS',checks:['native 10-FK graph and delete behavior','owner copy before validation and grants','original usage generation required','12 tables/no sequences/no trigger bypass']}));
}finally{source.close();}
