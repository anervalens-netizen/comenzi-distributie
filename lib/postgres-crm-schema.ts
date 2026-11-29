import {sqlIdentifier} from './sql-database';
import {postgresAuthoritySchema,type PostgresAuthoritySchemaOptions} from './postgres-authority-schema';

/** Explicit CRM catalog contract. No runtime schema translation or startup DDL. */
export function postgresCrmSchema(options:PostgresAuthoritySchemaOptions){
 const authority=postgresAuthoritySchema(options),s=sqlIdentifier(options.schema),owner=sqlIdentifier(options.ownerRole),reader=sqlIdentifier(options.readerRole),writer=sqlIdentifier(options.writerRole);
 const tables=Object.freeze(['crm_imports','crm_companies','crm_locations','crm_customer_links','crm_reconciliation_runs','partner_address_curation']);
 const t=(name:string)=>s+'.'+sqlIdentifier(name);
 const createStatements:string[]=[authority.createStatements[0],
  `CREATE TABLE ${t('crm_imports')} (
 source_hash text COLLATE "C",
 source_path text COLLATE "C" NOT NULL,
 imported_at text COLLATE "C" NOT NULL,
 row_count bigint NOT NULL,
 PRIMARY KEY(source_hash))`,
  `CREATE TABLE ${t('crm_companies')} (
 partner_id text COLLATE "C",
 partner_code text COLLATE "C" NOT NULL,
 name text COLLATE "C" NOT NULL,
 cif text COLLATE "C" NOT NULL,
 registration text COLLATE "C" NOT NULL,
 source_json text COLLATE "C" NOT NULL,
 source_hash text COLLATE "C" NOT NULL,
 PRIMARY KEY(partner_id))`,
  `CREATE TABLE ${t('crm_locations')} (
 address_id text COLLATE "C",
 partner_id text COLLATE "C" NOT NULL,
 franchise_code text COLLATE "C" NOT NULL,
 synthetic_name text COLLATE "C" NOT NULL,
 street text COLLATE "C" NOT NULL,
 local_number text COLLATE "C" NOT NULL,
 building_number text COLLATE "C" NOT NULL,
 flat_number text COLLATE "C" NOT NULL,
 city text COLLATE "C" NOT NULL,
 county text COLLATE "C" NOT NULL,
 source_json text COLLATE "C" NOT NULL,
 source_hash text COLLATE "C" NOT NULL,
 PRIMARY KEY(address_id),
 UNIQUE(franchise_code))`,
  `CREATE TABLE ${t('crm_customer_links')} (
 customer_id text COLLATE "C" NOT NULL,
 address_id text COLLATE "C" NOT NULL,
 method text COLLATE "C" NOT NULL,
 PRIMARY KEY(customer_id,address_id))`,
  `CREATE TABLE ${t('crm_reconciliation_runs')} (
 source_hash text COLLATE "C",
 before_hash text COLLATE "C" NOT NULL,
 after_hash text COLLATE "C" NOT NULL,
 receipt_json text COLLATE "C" NOT NULL,
 PRIMARY KEY(source_hash))`,
  `CREATE TABLE ${t('partner_address_curation')} (
 customer_id text COLLATE "C",
 source_row_id bigint NOT NULL,
 county_raw text COLLATE "C" NOT NULL,
 locality_raw text COLLATE "C" NOT NULL,
 address_raw text COLLATE "C" NOT NULL,
 county text COLLATE "C" NOT NULL,
 locality text COLLATE "C" NOT NULL,
 sector bigint,
 commune text COLLATE "C",
 street_type text COLLATE "C",
 street text COLLATE "C",
 house_number text COLLATE "C",
 block text COLLATE "C",
 staircase text COLLATE "C",
 floor text COLLATE "C",
 apartment text COLLATE "C",
 postal_code text COLLATE "C",
 other text COLLATE "C",
 status text COLLATE "C" NOT NULL,
 issues_json text COLLATE "C" NOT NULL,
 source_snapshot_sha256 text COLLATE "C" NOT NULL,
 normalization_version text COLLATE "C" NOT NULL,
 normalized_fingerprint text COLLATE "C" NOT NULL,
 updated_at text COLLATE "C" NOT NULL,
 PRIMARY KEY(customer_id),
 CHECK(status IN ('prepared','needs_review','insufficient')))`,
  `CREATE INDEX crm_customer_links_address ON ${t('crm_customer_links')}(address_id)`,
  `CREATE INDEX crm_locations_partner ON ${t('crm_locations')}(partner_id)`,
  `CREATE INDEX idx_partner_address_curation_source_row ON ${t('partner_address_curation')}(source_row_id)`,
  `CREATE INDEX idx_partner_address_curation_status ON ${t('partner_address_curation')}(status)`,
 ];
 for(const name of tables)createStatements.push(`ALTER TABLE ${t(name)} OWNER TO ${owner}`,`REVOKE ALL ON TABLE ${t(name)} FROM PUBLIC,${reader},${writer}`);
 const activateStatements:string[]=[];
 const foreignKeys=[['crm_companies','source_hash','crm_imports','source_hash'],['crm_locations','source_hash','crm_imports','source_hash'],
  ['crm_locations','partner_id','crm_companies','partner_id'],['crm_customer_links','customer_id','customers','id'],
  ['crm_customer_links','address_id','crm_locations','address_id'],['crm_reconciliation_runs','source_hash','crm_imports','source_hash']];
 for(const [table,column,parent,key] of foreignKeys){const name=sqlIdentifier(table+'_'+column+'_fk');
  activateStatements.push(`ALTER TABLE ${t(table)} ADD CONSTRAINT ${name} FOREIGN KEY(${sqlIdentifier(column)}) REFERENCES ${t(parent)}(${sqlIdentifier(key)}) ON UPDATE NO ACTION ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID`,
   `ALTER TABLE ${t(table)} VALIDATE CONSTRAINT ${name}`);
 }
 const repair=t('business_crm_county_repair');
 const triggerStatements=[`CREATE FUNCTION ${repair}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
 DECLARE repaired text;
 BEGIN SELECT county INTO repaired FROM ${t('location_county_overrides')} WHERE kind='crm' AND id=NEW.address_id;
 IF FOUND THEN NEW.county:=repaired;END IF;RETURN NEW;END $body$`,
 `ALTER FUNCTION ${repair}() OWNER TO ${owner}`,`REVOKE ALL ON FUNCTION ${repair}() FROM PUBLIC,${reader},${writer}`,
 `CREATE TRIGGER repair_crm_insert BEFORE INSERT ON ${t('crm_locations')} FOR EACH ROW EXECUTE FUNCTION ${repair}()`,
 `CREATE TRIGGER repair_crm_update BEFORE UPDATE ON ${t('crm_locations')} FOR EACH ROW EXECUTE FUNCTION ${repair}()`];
 const grantStatements=tables.map(name=>`GRANT SELECT ON TABLE ${t(name)} TO ${reader},${writer}`);
 return Object.freeze({version:'postgres-crm-schema-v1',schema:options.schema,tables,createStatements,activateStatements,triggerStatements,grantStatements});
}
