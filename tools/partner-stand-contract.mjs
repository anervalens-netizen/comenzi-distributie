import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';

/** Synthetic payloads only. The native query is the existing SQLite oracle. */
export function standFixtureOrders(prefix,customerId){
 const client=JSON.stringify({id:customerId,cui:'RO100001'}),item=(extra='')=>'"code":"S1","name":"Stand","quantity":2'+extra;
 const payloads=[
  `{"client":${client},"items":[{${item()}},{"code":"S2","name":"Second","quantity":3}]}`,
  `{"client":${client},"client":{"id":"foreign"},"items":[{${item()}}],"items":[]}`,
  `{"client":${client},"items":{"2":{${item()}},"10":{${item()}},"2":{"code":"tail","name":"Tail","quantity":9}}}`,
  `{"client":${client},"items":["{\\"code\\":\\"encoded\\",\\"name\\":\\"Encoded\\",\\"quantity\\":4}"]}`,
  `{"client":${client},"items":[{"code":"first","code":"last","name":"first","name":"last","quantity":5,"quantity":6}]}`,
  `{"client":${client},"items":[${[true,false,1,'2',0,-1,null].map(quantity=>JSON.stringify({code:'mixed',name:'Mixed',quantity})).join(',')},`+
   '{"code":"real","name":"Real","quantity":1.0},{"code":"real-exp","name":"Real","quantity":1e2},{"code":"huge-exp","name":"Real","quantity":1e1000000}]}',
  '{"client":{"id":42,"cui":"RO100001"},"items":[{'+item()+'}]}',
  `{"client":{"id":"foreign"},"items":[{${item()}}]}`,
  `{"client":${client},"items":null}`,
  `{"client":${client},"items":"{\\"code\\":\\"scalar\\",\\"name\\":\\"Scalar\\",\\"quantity\\":7}"}`,
 ];
 return payloads.map((payload,i)=>({id:prefix+'_stand_'+i,number:prefix+'_ST'+String(i).padStart(2,'0'),
  kind:'stand_client',status:'finalized',created_at:'2030-01-01T12:00:00.000Z',finalized_at:'2030-01-02T12:00:00.000Z',payload}));
}

export function nativeStandRows(query,orders,ids){
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE orders(id TEXT,number TEXT,kind TEXT,status TEXT,created_at TEXT,finalized_at TEXT,payload TEXT)');
  const insert=db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?)');
  for(const row of orders)insert.run(...['id','number','kind','status','created_at','finalized_at','payload'].map(key=>row[key]));
  return db.prepare(query.sqlite).all(JSON.stringify(ids)).map(row=>({...row}));
 }finally{db.close();}
}

export function checkNativeStandCases(query){
 const rows=nativeStandRows(query,standFixtureOrders('stand_fixture','point'),['point','42']);
 assert.equal(rows.length,10);
 assert.deepEqual(rows.filter(row=>row.orderId.endsWith('_stand_2')).map(row=>row.lineId),['10','2','2']);
 assert.deepEqual(rows.filter(row=>row.orderId.endsWith('_stand_2')).map(row=>row.quantity),[2,2,9]);
 const first=rows.find(row=>row.orderId.endsWith('_stand_4'));
 assert.equal(first.code,'first');assert.equal(first.type,'first');assert.equal(first.quantity,5);
 assert.equal(rows.find(row=>row.orderId.endsWith('_stand_3')).code,'encoded');
 assert.equal(rows.find(row=>row.orderId.endsWith('_stand_9')).lineId,null);
 assert.ok(!rows.some(row=>row.orderId.endsWith('_stand_6')||row.orderId.endsWith('_stand_7')));
 return rows;
}
