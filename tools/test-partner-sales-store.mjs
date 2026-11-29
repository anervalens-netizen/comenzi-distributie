import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {build} from './test-node-bundle.mjs';
const root=mkdtempSync(join(tmpdir(),'partner-sales-'));
try{
 const bundle=join(root,'store.mjs');
 await build({entryPoints:['lib/partner-sales-store.ts'],outfile:bundle,bundle:true,platform:'node',format:'esm',logLevel:'silent'});
 const {readPartnerSales,PartnerSalesInputError}=await import(pathToFileURL(bundle).href);
 assert.equal(readPartnerSales('p','123',new URLSearchParams(),root).state,'unavailable');
 mkdirSync(join(root,'client-history'));
 const path=join(root,'client-history','client-sales-history.sqlite'),c=new DatabaseSync(path);
 c.exec(`
 CREATE TABLE history_meta(key TEXT,value TEXT);
 INSERT INTO history_meta VALUES('current_reference','ref');
 CREATE TABLE history_references(id TEXT,master_json TEXT);
 INSERT INTO history_references VALUES('ref','[]');
 CREATE TABLE history_imports(id INTEGER,state TEXT,period_start TEXT,period_end TEXT,value_cents INTEGER,quantity_micros INTEGER,row_count INTEGER);
 INSERT INTO history_imports VALUES(1,'active','2026-01-01','2026-09-30',560000,8000000,10);
 CREATE TABLE history_identities(id INTEGER,client_code TEXT);
 INSERT INTO history_identities VALUES(1,'123'),(2,'999');
 CREATE TABLE history_allocations(identity_id INTEGER,reference_id TEXT,status TEXT,partner_ids_json TEXT,candidates_json TEXT);
 INSERT INTO history_allocations VALUES(1,'ref','direct_code','["p1","p2"]','[]'),(2,'ref','direct_code','["other"]','[]');
 CREATE TABLE history_rows(import_id INTEGER,identity_id INTEGER,source_row INTEGER,date TEXT,site_id TEXT,document_number TEXT,value_cents INTEGER,quantity_micros INTEGER,item_code TEXT,item_name TEXT,tr TEXT);
 `);
 const insert=c.prepare('INSERT INTO history_rows VALUES(1,?,?,?,?,?,?,?,\'item\',\'Example product\',\'Original seller\')');
 for(const [i,date] of ['2026-06-01','2026-06-08','2026-06-15','2026-06-22','2026-06-29','2026-07-06'].entries())insert.run(1,i,date,'site',String(i),10000,1000000);
 insert.run(1,7,'2026-09-15','site','cancel',500,1000000);
 insert.run(1,8,'2026-09-15','site','cancel',-500,-1000000);
 insert.run(1,9,'2026-09-25','site','free',0,1000000);
 insert.run(2,10,'2026-09-25','site','other',500000,1000000);
 c.close();
 const before=readFileSync(path);
 const result=readPartnerSales('p1','RO123',new URLSearchParams(),root);
 assert.equal(result.state,'ready');assert.equal(result.totals.rows,9);assert.equal(result.totals.valueCents,60000);
 assert.equal(result.from,'2026-01-01','default summary spans all imported history');
 assert.deepEqual({...result.documents},{count:6,lastBilling:'2026-07-06'});
 assert.equal(result.latestDocuments.length,5);assert.equal(result.latestDocuments[0].document,'5');assert.equal(result.latestDocuments.at(-1).document,'1');
 assert.equal(result.latestDocuments[0].products[0].valueCents,10000);assert.deepEqual(result.latestDocuments[0].sellers,['Original seller']);
 assert.equal(result.activity.lastBilling,'2026-07-06');assert.equal(result.activity.billingDays,6);
 assert.equal(result.sellers[0].seller,'Original seller');assert.equal(result.coverageComplete,true);
 assert.equal(readPartnerSales('p2','123',new URLSearchParams(),root).totals.valueCents,60000,'shared portfolio sees the same facts once');
 const company=readPartnerSales('missing','123',new URLSearchParams(),root);
 assert.equal(company.state,'ready');assert.equal(company.scope,'company');assert.equal(company.totals.valueCents,60000);
 assert.equal(company.pointHistoryAvailable,false);assert.equal(company.companyHistoryAvailable,true);
 assert.equal(readPartnerSales('missing','unmatched',new URLSearchParams(),root).state,'unlinked');
 assert.equal(readPartnerSales('missing','123',new URLSearchParams({scope:'point'}),root).state,'unlinked');
 assert.equal(readPartnerSales('p1','123',new URLSearchParams(),root).scope,'company');
 assert.equal(readPartnerSales('p1','123',new URLSearchParams({scope:'point'}),root).scope,'point');
 assert.equal(readPartnerSales('p1','123',new URLSearchParams({scope:'company'}),root).scope,'company');
 assert.throws(()=>readPartnerSales('p1','123',new URLSearchParams({scope:'bad'}),root),PartnerSalesInputError);
 const month=readPartnerSales('p1','123',new URLSearchParams({from:'2026-07-01',to:'2026-07-31'}),root);
 assert.equal(month.totals.valueCents,10000);assert.equal(month.documents.count,1);assert.equal(month.latestDocuments.length,1);
 const empty=readPartnerSales('p1','123',new URLSearchParams({from:'2025-01-01',to:'2025-12-31'}),root);
 assert.equal(empty.documents.count,0);assert.equal(empty.documents.lastBilling,null);assert.deepEqual(empty.latestDocuments,[]);
 assert.throws(()=>readPartnerSales('p1','123',new URLSearchParams({from:'2026-02-30'}),root),PartnerSalesInputError);
 assert.throws(()=>readPartnerSales('p1','123',new URLSearchParams({page:'-1'}),root),PartnerSalesInputError);
 assert.deepEqual(readFileSync(path),before,'read-only API never modifies history');
 const docs=new DatabaseSync(path);
 docs.exec("UPDATE history_imports SET period_start='2023-01-01'; INSERT INTO history_rows VALUES(1,1,20,'2023-02-01','old-site','5',7000,1000000,'old-item','Old product','Old seller'),(1,1,21,'2026-07-06','site','5',2000,2000000,'item','Example product','Original seller'),(1,1,22,'2026-07-06','other-site','5',3000,1000000,'different','Other product','Other seller'),(1,1,23,'2026-09-28','site','return',-1000,-1000000,'item','Example product','Original seller');");
 docs.close();
 // 22:05 UTC on Oct 31 is already November 1 in Bucharest.
 const reportingNow=new Date('2026-10-31T22:05:00Z');
 const grouped=readPartnerSales('p1','123',new URLSearchParams(),root,reportingNow);
 assert.equal(grouped.from,'2023-01-01');assert.equal(grouped.totals.valueCents,71000);
 assert.deepEqual(grouped.billingLifetime,{firstBilling:'2023-02-01',documentCount:8,calendarMonths:46,monthlyAverage:8/46});
 const noInvoicesInPeriod=readPartnerSales('p1','123',new URLSearchParams({from:'2025-01-01',to:'2025-12-31',page:'2'}),root,reportingNow);
 assert.equal(noInvoicesInPeriod.documents.count,0);
 assert.deepEqual(noInvoicesInPeriod.billingLifetime,grouped.billingLifetime,'lifetime metrics ignore report dates and pagination');
 assert.equal(grouped.documents.count,8,'old bill and identical document number at another site remain separate');
 const sameNumber=grouped.latestDocuments.filter(d=>d.date==='2026-07-06'&&d.document==='5');
 assert.equal(sameNumber.length,2);const combined=sameNumber.find(d=>d.site==='site');
 assert.equal(combined.valueCents,12000);assert.equal(combined.products.length,1);assert.equal(combined.products[0].quantityMicros,3000000);
 assert.equal(grouped.latestDocuments.some(d=>d.document==='return'),false,'returns do not become recent positive bills');
 const d=new DatabaseSync(path);
 d.exec("INSERT INTO history_identities VALUES(3,'123'); INSERT INTO history_allocations VALUES(3,'ref','reconcile','[]','[]')");
 d.close();
 const incomplete=readPartnerSales('p1','123',new URLSearchParams({scope:'point'}),root);
 assert.equal(readPartnerSales('p1','123',new URLSearchParams(),root).coverageComplete,true,'pending point allocation does not make company history partial');
 assert.equal(incomplete.coverageComplete,false);assert.equal(incomplete.activity.alertEligible,false);
 const aliases=new DatabaseSync(path);
 aliases.exec("DELETE FROM history_identities WHERE id=3; INSERT INTO history_identities VALUES(3,'legacy-code');");
 aliases.prepare('UPDATE history_references SET master_json=?').run(JSON.stringify([{CIF:'123',PartnerCode:'legacy-code'}]));
 aliases.exec("UPDATE history_allocations SET status='direct_code' WHERE identity_id=3");
 aliases.close();
 const aliasIncomplete=readPartnerSales('p1','123',new URLSearchParams({scope:'point'}),root);
 assert.equal(aliasIncomplete.coverageComplete,false,'unlinked direct codes and CRM aliases suppress false inactivity');

 // Default client history includes another work point plus the no-point CRM alias,
 // including old sellers. Source rows must appear once, not once per catalog card.
 const multiPoint=new DatabaseSync(path);
 multiPoint.exec(`INSERT INTO history_identities VALUES(7,'123'); INSERT INTO history_allocations VALUES(7,'ref','direct_code','["p-other-store"]','[]'); INSERT INTO history_rows VALUES(1,7,24,'2026-09-29','another-site','second-store',5000,1000000,'another','Another store product','Departed seller'),(1,3,25,'2026-09-30','site','no-point',2000,1000000,'alias','No point product','Legacy seller');`);
 multiPoint.close();
 const allClient=readPartnerSales('p1','123',new URLSearchParams(),root);
 assert.equal(allClient.scope,'company');assert.equal(allClient.coverageComplete,true);
 assert.equal(allClient.totals.valueCents,78000);assert.equal(allClient.documents.count,10);
 assert.equal(allClient.documents.lastBilling,'2026-09-30');
 assert.deepEqual(allClient.transactions.map(t=>t.document).filter(d=>d==='no-point'||d==='second-store').sort(),['no-point','second-store']);
 assert.equal(readPartnerSales('p1','123',new URLSearchParams({scope:'point'}),root).totals.valueCents,71000,'explicit point filter retains exact store sales');
 assert.equal(readPartnerSales('p-other-store','123',new URLSearchParams(),root).totals.valueCents,78000,'same client total from either store');
 const otherPoint=readPartnerSales('p-other-store','123',new URLSearchParams({scope:'point'}),root,reportingNow);
 assert.deepEqual(otherPoint.billingLifetime,{firstBilling:'2026-09-29',documentCount:1,calendarMonths:3,monthlyAverage:1/3},'the first invoice and average follow the selected work point');
 assert.equal(readPartnerSales('p1','unmatched',new URLSearchParams(),root).scope,'point','known point still works without a company key');
 const companyData=new DatabaseSync(path);
 companyData.exec("INSERT INTO history_identities VALUES(4,'company-alias'),(5,'shared-alias'),(6,'CLIENTGEN'); INSERT INTO history_allocations VALUES(4,'ref','reconcile','[]','[]'),(5,'ref','reconcile','[]','[]'),(6,'ref','direct_code','[\"p1\"]','[]'); INSERT INTO history_rows VALUES(1,4,30,'2026-09-30','site','company-bill',8000,1000000,'company-item','Company product','Former seller'),(1,5,31,'2026-09-29','site','ambiguous',900000,1000000,'foreign','Ambiguous product','Other seller'),(1,6,32,'2026-09-29','site','consumer',500,1000000,'generic','Consumer product','Other seller');");
 companyData.prepare('UPDATE history_references SET master_json=?').run(JSON.stringify([{CIF:'123',PartnerCode:'company-alias'},{CIF:'123',PartnerCode:'Client Gen'},{CIF:'123',PartnerCode:'shared-alias'},{CIF:'999',PartnerCode:'shared-alias'}]));
 companyData.close();
 assert.equal(readPartnerSales('p1','123',new URLSearchParams({scope:'point'}),root).totals.valueCents,71000,'a consumer receipt with stale point allocation is excluded');
 const firm=readPartnerSales('new-company-card','123',new URLSearchParams(),root);
 assert.equal(firm.scope,'company');assert.equal(firm.coverageComplete,false,'ambiguous excluded aliases cannot appear as complete company coverage');assert.equal(firm.totals.valueCents,84000,'company history includes unresolved point sales but excludes ambiguous aliases and other firms');
 assert(firm.sellers.some(s=>s.seller==='Former seller'),'historical seller never restricts visible current portfolio history');
 assert.equal(firm.latestDocuments[0].document,'company-bill');
 assert.equal(readPartnerSales('consumer','CLIENTGEN',new URLSearchParams(),root).state,'unlinked');
 assert.equal(readPartnerSales('ambiguous','shared-alias',new URLSearchParams(),root).state,'unlinked');
 const historyVersions=new DatabaseSync(path);
 historyVersions.exec(`
   INSERT INTO history_imports VALUES(2,'superseded','2023-01-01','2023-02-28',123,1000000,1),(3,'active','2026-10-01','2026-11-30',123,1000000,1);
   INSERT INTO history_identities VALUES(8,'888');
   INSERT INTO history_allocations VALUES(8,'ref','direct_code','["no-billing"]','[]');
   INSERT INTO history_rows VALUES
     (2,1,1,'2023-01-03','site','superseded',123,1000000,'item','Old version','Seller'),
     (3,1,1,'2026-11-02','site','future',123,1000000,'item','Future transaction','Seller'),
     (1,8,33,'2023-01-03','site','return',-100,-1000000,'item','Returns only','Seller'),
     (1,8,34,'2023-01-04','site','missing',NULL,1000000,'item','Missing value','Seller'),
     (1,8,35,'2023-01-05','site','',100,1000000,'item','Unnamed movement','Seller');
 `);
 historyVersions.close();
 const verifiedPoint=readPartnerSales('p1','123',new URLSearchParams({scope:'point'}),root,reportingNow);
 assert.deepEqual(verifiedPoint.billingLifetime,grouped.billingLifetime,'future documents and superseded imports are excluded');
 const noBilling=readPartnerSales('no-billing','888',new URLSearchParams({scope:'point'}),root,reportingNow);
 assert.equal(noBilling.state,'ready');
 assert.deepEqual(noBilling.billingLifetime,{firstBilling:null,documentCount:0,calendarMonths:0,monthlyAverage:null});
 console.log('PASS: read-only store, exact partner scope, date filters, document deduplication and lifetime first/average in Bucharest.');
}finally{rmSync(root,{recursive:true,force:true});}
