import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {getBusinessRuntime,postgresBusinessEnabled} from './business-runtime-node';
import {SqliteDatabase} from './sql-sqlite';
import {safeSqlInteger,sqlIdentifier,sqlQuery,type AsyncSqlDatabase,type SqlReader} from './sql-database';
import {managerImportAuthority,ImportAuthorizationChangedError} from './import-write-authorization-async';
import {AiChatStoreError,aiChatTransaction,type AiAccount,type AiChatTransaction} from './manager-ai-chat-repository-async';
import {AppError,fail} from './server';

export * from './manager-ai-chat-repository-async';

/** Authorization and all chat changes share one awaited transaction. */
export async function withAiAccount<T>(account:AiAccount,write:boolean,action:(connection:AiChatTransaction)=>T|Promise<T>):Promise<T>{
  let database:AsyncSqlDatabase,schema:string,owned=false;
  if(postgresBusinessEnabled()){
    const runtime=getBusinessRuntime();database=runtime.database;schema=runtime.schemas.application;
  }else{
    const connection=new DatabaseSync(resolve(process.env.MOBIUP_DATA_DIR||'./work/server-data','mobiup.sqlite'));
    try{connection.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');database=new SqliteDatabase(connection);}
    catch(error){connection.close();throw error;}
    schema='main';owned=true;
  }
  const manager=managerImportAuthority(schema,account.auth),s=sqlIdentifier(schema),revision=account.scopeRevision;
  const authority=async(tx:SqlReader)=>{
    await manager(tx);
    const rows=(await tx.query(sqlQuery('read',`SELECT scope_revision FROM ${s}.portfolio_revision WHERE id=1`,
      `SELECT scope_revision FROM ${s}.portfolio_revision WHERE id=1`))).rows;
    if(rows.length!==1||safeSqlInteger(rows[0].scope_revision)!==revision)fail(409,'Portofoliul s-a modificat. Reîncearcă.');
  };
  const invoke=async(tx:SqlReader)=>{
    const value=await action(aiChatTransaction(tx,schema));
    return value instanceof AiChatStoreError?new AppError(value.status,value.message) as T:value;
  };
  try{
    return write?await database.write(invoke,authority):await database.read(async tx=>{
      await authority(tx);const value=await invoke(tx);await authority(tx);return value;
    });
  }catch(error){
    if(error instanceof AiChatStoreError||error instanceof ImportAuthorizationChangedError)throw new AppError(error.status,error.message);
    throw error;
  }finally{if(owned)await database.close();}
}
