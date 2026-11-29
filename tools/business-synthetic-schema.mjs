// Only a disposable, operator-marked laboratory database may use this helper.
// The caller owns the connected installer client and its enclosing transaction.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

const schemas = Object.freeze(['application','sales','usage','history','vodafone_ledger',
  'vodafone_report','digi_ledger','digi_report','partner_activity','vodafone_focus']);
const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const markerPrefix = 'comenzi-business-disposable-fixture-v1:';
const compareText = (a,b) => a<b ? -1 : a>b ? 1 : 0;

/**
 * Executes the native composer's arrays unchanged, with only empty-fixture
 * generation rows inserted between create and post-copy validation. No users,
 * sessions, orders, report facts, role provisioning or READY transition.
 * The caller must roll back its transaction if any step fails.
 */
export async function applySyntheticBusinessSchema({owner,schemaPlan,manifest,dataGeneration,expectedDatabase}) {
  assert.ok(typeof expectedDatabase==='string'&&expectedDatabase.trim()===expectedDatabase&&expectedDatabase);
  assert.ok(uuid.test(dataGeneration)&&dataGeneration!=='00000000-0000-0000-0000-000000000000');
  assert.ok(Number.isSafeInteger(owner?.processID)&&owner.processID>0,
    'Supply a connected pg.Client, never a pool or a production runtime');
  assert.equal(schemaPlan.format,'comenzi-business-schema-plan-v1');
  assert.deepEqual(schemaPlan.schemas,schemas);
  assert.equal(schemaPlan.sourceImportSequence,0,'Synthetic Sales starts with an empty native sequence');
  assert.equal(Object.values(schemaPlan.tables).flat().length,106);
  assert.equal(new Set(Object.values(schemaPlan.roles)).size,5);
  assert.equal(manifest.version,'comenzi-business-storage-v1');
  assert.deepEqual(manifest.schemas.map(value=>value.key).sort(compareText),[...schemas].sort(compareText));
  for(const item of manifest.schemas)assert.deepEqual(item.tables.map(table=>table.name).sort(compareText),[...schemaPlan.tables[item.key]].sort(compareText));
  const manifestJson=JSON.stringify(manifest),manifestSha256=sha(manifestJson);
  const readMarker=async()=>{
    const value=await owner.query(`SELECT current_database() AS database,pg_backend_pid() AS backend_pid,
      shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()`);
    assert.deepEqual(value.rows,[{database:expectedDatabase,backend_pid:owner.processID,marker:markerPrefix+dataGeneration}],
      'The caller must mark the exact disposable database before any schema mutation');
  };
  await readMarker();
  const existing=await owner.query('SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[]) ORDER BY nspname',[schemas]);
  assert.deepEqual(existing.rows,[],'Synthetic bootstrap never adopts or replaces an existing business schema');
  const completed=[];
  const apply=async step=>{
    assert.ok(typeof step.name==='string'&&Array.isArray(step.statements)&&step.statements.length);
    try{for(const statement of step.statements)await owner.query(statement);}
    catch(error){error.syntheticSchemaStep=step.name;throw error;}
    completed.push({name:step.name,statements:step.statements.length,sha256:sha(JSON.stringify(step.statements))});
  };
  for(const step of schemaPlan.createSteps)await apply(step);
  // Native authority/order/customer require their existing single revision row.
  const seeds=[
    ['INSERT INTO application.portfolio_revision(id,data_revision,scope_revision) VALUES(1,1,1)',[]],
    ['INSERT INTO application.crm_directory_revision(id,revision) VALUES(1,1)',[]],
    ['INSERT INTO application.order_list_revision(id,revision) VALUES(1,1)',[]],
    ["INSERT INTO sales.sales_meta(key,value) VALUES('revision','0')",[]],
    ['INSERT INTO usage.usage_meta(id,since) VALUES(1,0)',[]],
    ['INSERT INTO history.history_revision(id,epoch,revision) VALUES(1,$1,0)',[dataGeneration.replaceAll('-','')]],
    ["INSERT INTO application.business_runtime_contract(id,contract_version,state,schema_names,data_generation) VALUES(1,'comenzi-business-pg-v1','loading',$1,$2::uuid)",[schemas.join(','),dataGeneration]],
    ['INSERT INTO application.business_storage_manifest(id,manifest_json,manifest_sha256) VALUES(1,$1,$2)',[manifestJson,manifestSha256]],
  ];
  for(const [statement,values] of seeds)await owner.query(statement,values);
  for(const step of schemaPlan.postCopySteps)await apply(step);
  await readMarker();
  const admission=await owner.query('SELECT state,data_generation::text AS data_generation FROM application.business_runtime_contract WHERE id=1');
  assert.deepEqual(admission.rows,[{state:'loading',data_generation:dataGeneration}]);
  return {format:'comenzi-business-synthetic-schema-v1',database:expectedDatabase,dataGeneration,
    manifestSha256,sourceTableCount:106,seedRows:seeds.length,steps:completed,
    admissionState:'loading',readyPublished:false,transactionOwnedByCaller:true};
}
