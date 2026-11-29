import { sqlIdentifier } from './sql-database';
import {
  postgresAuthoritySchema,
  type PostgresAuthoritySchemaOptions,
} from './postgres-authority-schema';
import {
  customerJsonFunctions,
  customerJsonStatements,
} from './postgres-customer-json';

export type PostgresCustomerSchemaOptions = PostgresAuthoritySchemaOptions &
  Readonly<{
    /** Existing non-application roles, such as the sales importer, which must not reach private control. */
    excludedRoles?: readonly string[];
  }>;

export type PostgresCustomerSchemaPlan = Readonly<{
  version: 'postgres-customer-schema-v1';
  schema: string;
  tables: readonly string[];
  internalTables: readonly string[];
  views: readonly string[];
  functions: readonly Readonly<{ name: string; args: string }>[];
  excludedRoles: readonly string[];
  createStatements: readonly string[];
  activateStatements: readonly string[];
}>;

const CREATE = String.raw`CREATE TABLE @schema@."customers" (
 id pg_catalog.text COLLATE "C" PRIMARY KEY,
 warehouse_id pg_catalog.text COLLATE "C" NOT NULL,
 data pg_catalog.text COLLATE "C" NOT NULL,
 active pg_catalog.int8 NOT NULL DEFAULT 1 CHECK (active BETWEEN -9007199254740991 AND 9007199254740991)
);
-- customer-statement --
CREATE INDEX idx_customers_warehouse ON @schema@."customers"(warehouse_id);
-- customer-statement --
CREATE TABLE @schema@."partner_profiles" (
 customer_id pg_catalog.text COLLATE "C" PRIMARY KEY REFERENCES @schema@."customers"(id) ON UPDATE NO ACTION ON DELETE NO ACTION,
 contact pg_catalog.text COLLATE "C" NOT NULL DEFAULT '',
 phone pg_catalog.text COLLATE "C" NOT NULL DEFAULT '',
 email pg_catalog.text COLLATE "C" NOT NULL DEFAULT '',
 latitude pg_catalog.float8, longitude pg_catalog.float8, position_source pg_catalog.text COLLATE "C",
 position_accuracy pg_catalog.json, position_provider pg_catalog.text COLLATE "C", position_metadata pg_catalog.text COLLATE "C",
 address_fingerprint pg_catalog.text COLLATE "C" NOT NULL DEFAULT '',
 revision pg_catalog.int8 NOT NULL DEFAULT 1 CHECK (revision BETWEEN -9007199254740991 AND 9007199254740990),
 updated_at pg_catalog.text COLLATE "C" NOT NULL,
 updated_by pg_catalog.text COLLATE "C" REFERENCES @schema@."users"(id) ON UPDATE NO ACTION ON DELETE NO ACTION,
 CHECK ((latitude IS NULL AND longitude IS NULL AND position_source IS NULL AND position_accuracy IS NULL)
  OR (latitude IS NOT NULL AND longitude IS NOT NULL AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
   AND position_source IS NOT NULL AND position_source IN ('manual','gps','geocoding'))),
 -- One typed legacy boundary: SQL NULL, finite nonnegative REAL, or four recorded quality labels.
 -- JSON null and other JSON kinds are not SQLite storage NULL.
 CHECK (position_accuracy IS NULL OR CASE pg_catalog.json_typeof(position_accuracy)
  WHEN 'number' THEN CASE WHEN pg_catalog.pg_input_is_valid(position_accuracy::pg_catalog.text,'pg_catalog.float8')
   THEN position_accuracy::pg_catalog.text::pg_catalog.float8 >= 0
    AND position_accuracy::pg_catalog.text::pg_catalog.float8 < 'Infinity'::pg_catalog.float8
   ELSE false END
  WHEN 'string' THEN (position_accuracy #>> '{}') IN ('address','address_approximate','locality_approximate','street_approximate')
  ELSE false END),
 CHECK (position_source IS DISTINCT FROM 'geocoding' OR (position_provider IS NOT NULL AND position_metadata IS NOT NULL))
);
-- customer-statement --
CREATE INDEX idx_partner_profiles_coordinates ON @schema@."partner_profiles"(latitude,longitude,customer_id);
-- customer-statement --
CREATE TABLE @schema@."portfolio_dirty" (id pg_catalog.text COLLATE "C" PRIMARY KEY);
-- customer-statement --
CREATE TABLE @schema@."location_county_overrides" (
 kind pg_catalog.text COLLATE "C" NOT NULL CHECK (kind IN ('customer','crm')),
 id pg_catalog.text COLLATE "C" NOT NULL, county pg_catalog.text COLLATE "C" NOT NULL, PRIMARY KEY(kind,id)
);
-- customer-statement --
CREATE TABLE @schema@."customer_identity_aliases" (
 alias_id pg_catalog.text COLLATE "C" UNIQUE REFERENCES @schema@."customers"(id) ON UPDATE NO ACTION ON DELETE NO ACTION,
 canonical_id pg_catalog.text COLLATE "C" NOT NULL REFERENCES @schema@."customers"(id) ON UPDATE NO ACTION ON DELETE NO ACTION,
 original_data pg_catalog.text COLLATE "C" NOT NULL
);
-- customer-statement --
CREATE TABLE @schema@."crm_directory_revision" (
 id pg_catalog.int4 PRIMARY KEY CHECK (id=1),
 revision pg_catalog.int8 NOT NULL CHECK (revision BETWEEN -9007199254740991 AND 9007199254740990)
);
-- customer-statement --
CREATE TABLE @schema@."activation_portfolio_memberships" (
 warehouse_id pg_catalog.text COLLATE "C" NOT NULL,
 customer_id pg_catalog.text COLLATE "C" NOT NULL,
 PRIMARY KEY(warehouse_id,customer_id)
);
-- customer-statement --
CREATE INDEX activation_memberships_customer ON @schema@."activation_portfolio_memberships"(customer_id);
-- customer-statement --
CREATE TABLE @schema@."_customer_trigger_guard" (
 backend_pid pg_catalog.int4 NOT NULL,
 transaction_id pg_catalog.xid8 NOT NULL,
 trigger_name pg_catalog.text COLLATE "C" NOT NULL CHECK (trigger_name='repair_customer_update'),
 PRIMARY KEY(backend_pid,transaction_id,trigger_name)
);`;

const PREPARED = String.raw`DO $customer_authority$
BEGIN
 IF NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid=n.nspowner
  WHERE n.nspname='@schemaName@' AND r.rolname='@ownerName@'
 ) OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  JOIN pg_catalog.pg_roles r ON r.oid=c.relowner WHERE n.nspname='@schemaName@' AND c.relkind='r'
  AND c.relname IN ('users','sessions','login_attempts','manager_agents','settings','portfolio_revision')
  AND r.rolname='@ownerName@') <> 6 THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer storage requires the prepared authority schema';
 END IF;
END
$customer_authority$`;

const COPY_GUARD = String.raw`DO $customer_copy$
DECLARE snapshot_row pg_catalog.record; tokens pg_catalog.text[]; field pg_catalog.text;
BEGIN
 IF (SELECT pg_catalog.count(*) FROM @schema@."portfolio_revision" WHERE id=1) <> 1
  OR (SELECT pg_catalog.count(*) FROM @schema@."crm_directory_revision" WHERE id=1) <> 1 THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Copy exact customer and CRM generations before activation';
 END IF;
 IF EXISTS (SELECT 1 FROM @schema@."_customer_trigger_guard") THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer recursion guard must be empty before activation';
 END IF;
 -- Every copied row is inspected, including inactive and unrelated portfolios.
 -- The source qualifier also checks SQLite column storage classes before COPY.
 FOR snapshot_row IN SELECT id,data FROM @schema@."customers" LOOP
  tokens:=@schema@."_customer_json_tokens"(snapshot_row.data);
  IF tokens IS NULL THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer snapshot requires strict JSON eligibility';
  END IF;
  PERFORM @schema@."_customer_check_membership"(tokens);
  FOREACH field IN ARRAY ARRAY['address','city','county'] LOOP
   PERFORM @schema@."_customer_json_scalar"(@schema@."_customer_json_member"(tokens,field));
  END LOOP;
  IF EXISTS (SELECT 1 FROM @schema@."location_county_overrides" WHERE kind='customer' AND id=snapshot_row.id)
   AND (@schema@."_customer_json_scalar"(@schema@."_customer_json_member"(tokens,'county')))[1]='real' THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer county REAL text comparison requires snapshot eligibility';
  END IF;
 END LOOP;
 IF EXISTS (
  (SELECT warehouse_id,customer_id FROM @schema@."activation_portfolio_memberships"
   EXCEPT ALL SELECT warehouse_id,customer_id FROM @schema@."activation_customer_warehouse_rows")
  UNION ALL
  (SELECT warehouse_id,customer_id FROM @schema@."activation_customer_warehouse_rows"
   EXCEPT ALL SELECT warehouse_id,customer_id FROM @schema@."activation_portfolio_memberships")
 ) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Copied customer memberships differ from the native projection';
 END IF;
END
$customer_copy$`;

const TRIGGER_FUNCTION_SQL = String.raw`CREATE FUNCTION @schema@."_customer_bump_dirty"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 IF TG_OP<>'INSERT' THEN
  INSERT INTO @schema@."portfolio_dirty"(id) VALUES(OLD.id) ON CONFLICT(id) DO NOTHING;
 END IF;
 IF TG_OP<>'DELETE' THEN
  INSERT INTO @schema@."portfolio_dirty"(id) VALUES(NEW.id) ON CONFLICT(id) DO NOTHING;
 END IF;
 UPDATE @schema@."portfolio_revision" SET data_revision=data_revision+1 WHERE id=1;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Missing customer data generation'; END IF;
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_profile_bump_dirty"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 IF TG_OP<>'INSERT' THEN
  INSERT INTO @schema@."portfolio_dirty"(id) VALUES(OLD.customer_id) ON CONFLICT(id) DO NOTHING;
 END IF;
 IF TG_OP<>'DELETE' THEN
  INSERT INTO @schema@."portfolio_dirty"(id) VALUES(NEW.customer_id) ON CONFLICT(id) DO NOTHING;
 END IF;
 UPDATE @schema@."portfolio_revision" SET data_revision=data_revision+1 WHERE id=1;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Missing customer data generation'; END IF;
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_bump_crm"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 UPDATE @schema@."crm_directory_revision" SET revision=revision+1 WHERE id=1;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Missing customer CRM generation'; END IF;
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_refresh_membership"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 IF TG_OP<>'INSERT' THEN DELETE FROM @schema@."activation_portfolio_memberships" WHERE customer_id=OLD.id; END IF;
 IF TG_OP<>'DELETE' THEN
  DELETE FROM @schema@."activation_portfolio_memberships" WHERE customer_id=NEW.id;
  INSERT INTO @schema@."activation_portfolio_memberships"(warehouse_id,customer_id)
   SELECT warehouse_id,customer_id FROM @schema@."activation_customer_warehouse_rows" WHERE customer_id=NEW.id;
 END IF;
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_clear_profile_address"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 IF @schema@."_customer_address_changed"(OLD.data,NEW.data) THEN
  UPDATE @schema@."partner_profiles"
  SET latitude=NULL,longitude=NULL,position_source=NULL,position_accuracy=NULL,
   position_provider=NULL,position_metadata=NULL,address_fingerprint='',revision=revision+1,
   updated_at=pg_catalog.to_char(pg_catalog.statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),updated_by=NULL
  WHERE customer_id=NEW.id;
 END IF;
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_repair_alias"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 IF NEW.active<>0 AND EXISTS (SELECT 1 FROM @schema@."customer_identity_aliases" WHERE alias_id=NEW.id) THEN
  UPDATE @schema@."customers" SET active=0 WHERE id=NEW.id;
 END IF;
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_repair_county_insert"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
BEGIN
 UPDATE @schema@."customers" c SET data=@schema@."_customer_set_county"(c.data,o.county)
 FROM @schema@."location_county_overrides" o
 WHERE c.id=NEW.id AND o.kind='customer' AND o.id=NEW.id
  AND @schema@."_customer_county_distinct"(c.data,o.county);
 RETURN NULL;
END
$customer_trigger$;
-- customer-statement --
CREATE FUNCTION @schema@."_customer_repair_county_update"()
RETURNS pg_catalog.trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $customer_trigger$
DECLARE own_pid pg_catalog.int4:=pg_catalog.pg_backend_pid();
 own_xid pg_catalog.xid8:=pg_catalog.pg_current_xact_id();
BEGIN
 -- This check is deliberately before any JSON or trigger-WHEN evaluation.
 IF EXISTS (SELECT 1 FROM @schema@."_customer_trigger_guard"
  WHERE backend_pid=own_pid AND transaction_id=own_xid AND trigger_name='repair_customer_update') THEN RETURN NULL; END IF;
 IF EXISTS (SELECT 1 FROM @schema@."location_county_overrides" WHERE kind='customer' AND id=NEW.id) THEN
  INSERT INTO @schema@."_customer_trigger_guard"(backend_pid,transaction_id,trigger_name)
   VALUES(own_pid,own_xid,'repair_customer_update');
  UPDATE @schema@."customers" c SET data=@schema@."_customer_set_county"(c.data,o.county)
  FROM @schema@."location_county_overrides" o
  WHERE c.id=NEW.id AND o.kind='customer' AND o.id=NEW.id
   AND @schema@."_customer_county_distinct"(c.data,o.county);
  DELETE FROM @schema@."_customer_trigger_guard"
   WHERE backend_pid=own_pid AND transaction_id=own_xid AND trigger_name='repair_customer_update';
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Customer recursion guard ownership changed'; END IF;
 END IF;
 -- An error propagates. The surrounding statement/savepoint rolls back its
 -- guard insertion and all nested effects; no exception handler hides failure.
 RETURN NULL;
END
$customer_trigger$;`;

const ACL = String.raw`DO $customer_acl$
DECLARE relation pg_catalog.record; entry pg_catalog.record; fn pg_catalog.regprocedure; role_name pg_catalog.text;
BEGIN
 IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='@schemaName@' AND c.relkind IN ('r','v') AND c.relname IN (@relationNames@)) <> 9
  OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='@schemaName@' AND c.relname IN (@relationNames@)
   AND c.relowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='@ownerName@')) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer object ownership differs';
 END IF;
 IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='@schemaName@' AND p.proname IN (@functionNames@)) <> 19 THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer function inventory differs';
 END IF;
 FOR entry IN SELECT * FROM (VALUES @functionIdentities@) e(name,args) LOOP
  fn:=pg_catalog.to_regprocedure('@schema@.' || pg_catalog.quote_ident(entry.name) || '(' || entry.args || ')');
  IF fn IS NULL OR NOT EXISTS (
   SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
   WHERE p.oid=fn AND r.rolname='@ownerName@' AND p.prosecdef
    AND p.prokind='f' AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog']
  ) THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer function identity or execution context differs';
  END IF;
 END LOOP;
 IF EXISTS (
  WITH role_oids AS (
   SELECT oid,rolname FROM pg_catalog.pg_roles WHERE rolname IN ('@ownerName@','@readerName@','@writerName@')
  ), grants AS (
   SELECT 'table'::pg_catalog.text AS kind,c.relname::pg_catalog.text AS object_name,''::pg_catalog.text AS column_name,
    x.grantee,x.grantor,x.privilege_type,x.is_grantable
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) x
    WHERE n.nspname='@schemaName@' AND c.relkind IN ('r','v') AND c.relname IN (@relationNames@)
   UNION ALL
   SELECT 'column',c.relname::pg_catalog.text,a.attname::pg_catalog.text,x.grantee,x.grantor,x.privilege_type,x.is_grantable
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
    WHERE n.nspname='@schemaName@' AND c.relkind IN ('r','v') AND c.relname IN (@relationNames@)
   UNION ALL
   SELECT 'function',p.proname::pg_catalog.text,'',x.grantee,x.grantor,x.privilege_type,x.is_grantable
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) x
    WHERE n.nspname='@schemaName@' AND p.proname IN (@functionNames@)
  ), application_grants AS (
   SELECT * FROM grants WHERE grantee<>(SELECT oid FROM role_oids WHERE rolname='@ownerName@')
  ), expected AS (
   SELECT e.kind,e.object_name,e.column_name,r.oid AS grantee,o.oid AS grantor,e.privilege_type,false AS is_grantable
   FROM (VALUES @expectedAcl@) e(kind,object_name,column_name,role_name,privilege_type)
   JOIN role_oids r ON r.rolname=e.role_name
   CROSS JOIN role_oids o WHERE o.rolname='@ownerName@'
  ) SELECT 1 FROM (
   (SELECT * FROM application_grants EXCEPT ALL SELECT * FROM expected)
   UNION ALL
   (SELECT * FROM expected EXCEPT ALL SELECT * FROM application_grants)
  ) differences
 ) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Unexpected default or object customer grant';
 END IF;
 FOR role_name IN SELECT x FROM pg_catalog.unnest(ARRAY[@restrictedRoles@]::pg_catalog.text[]) x LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name AND NOT rolsuper
    AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls)
   OR pg_catalog.pg_has_role(role_name,'@ownerName@','MEMBER')
   OR pg_catalog.has_schema_privilege(role_name,'@schemaName@','CREATE')
   OR pg_catalog.has_table_privilege(role_name,'@schema@."_customer_trigger_guard"','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
   OR pg_catalog.has_any_column_privilege(role_name,'@schema@."_customer_trigger_guard"','SELECT,INSERT,UPDATE,REFERENCES') THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer internal control is accessible outside its owner';
  END IF;
  FOR entry IN SELECT * FROM (VALUES @functionIdentities@) e(name,args) LOOP
   fn:=pg_catalog.to_regprocedure('@schema@.' || pg_catalog.quote_ident(entry.name) || '(' || entry.args || ')');
   IF pg_catalog.has_function_privilege(role_name,fn,'EXECUTE') IS DISTINCT FROM
    (role_name IN ('@readerName@','@writerName@') AND entry.name IN ('_customer_warehouses','_customer_consumer_key')) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Effective customer function authority differs';
   END IF;
  END LOOP;
 END LOOP;
 FOR relation IN SELECT c.oid,c.relname FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='@schemaName@' AND c.relname IN (@dataRelationNames@) AND c.relkind IN ('r','v') LOOP
  IF NOT pg_catalog.has_table_privilege('@readerName@',relation.oid,'SELECT')
   OR NOT pg_catalog.has_table_privilege('@writerName@',relation.oid,'SELECT')
   OR pg_catalog.has_table_privilege('@readerName@',relation.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
   OR pg_catalog.has_any_column_privilege('@readerName@',relation.oid,'INSERT,UPDATE,REFERENCES')
   OR pg_catalog.has_table_privilege('@writerName@',relation.oid,'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
   OR pg_catalog.has_any_column_privilege('@writerName@',relation.oid,'REFERENCES')
   OR pg_catalog.has_table_privilege('@writerName@',relation.oid,'INSERT') IS DISTINCT FROM
    (relation.relname IN ('customers','partner_profiles','portfolio_dirty'))
   OR pg_catalog.has_table_privilege('@writerName@',relation.oid,'UPDATE') IS DISTINCT FROM
    (relation.relname IN ('customers','partner_profiles'))
   OR pg_catalog.has_table_privilege('@writerName@',relation.oid,'DELETE') IS DISTINCT FROM
    (relation.relname='portfolio_dirty') THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Effective customer table authority differs';
  END IF;
 END LOOP;
END
$customer_acl$`;

const TRIGGER_GUARD = String.raw`DO $customer_triggers$
DECLARE entry pg_catalog.record; actual pg_catalog.record;
BEGIN
 IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='@schemaName@' AND c.relname IN ('customers','partner_profiles') AND NOT t.tgisinternal) <> 16 THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer trigger inventory differs';
 END IF;
 FOR entry IN SELECT * FROM (VALUES @triggerIdentities@) e(name,relation_name,function_name,event_bits,columns) LOOP
  SELECT t.*,c.relname,
   ARRAY(SELECT a.attname::pg_catalog.text FROM pg_catalog.unnest(t.tgattr) WITH ORDINALITY AS x(attnum,n)
    JOIN pg_catalog.pg_attribute a ON a.attrelid=t.tgrelid AND a.attnum=x.attnum ORDER BY x.n) AS columns
  INTO actual
  FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='@schemaName@' AND t.tgname=entry.name AND c.relname=entry.relation_name AND NOT t.tgisinternal;
  IF NOT FOUND OR actual.tgtype<>entry.event_bits OR actual.tgenabled<>'O'
   OR actual.tgnargs<>0 OR actual.tgqual IS NOT NULL OR actual.columns IS DISTINCT FROM entry.columns
   OR actual.tgfoid<>pg_catalog.to_regprocedure('@schema@.' || pg_catalog.quote_ident(entry.function_name) || '()') THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Customer trigger identity or column event differs';
  END IF;
 END LOOP;
END
$customer_triggers$`;

const TABLES = Object.freeze([
  'customers',
  'partner_profiles',
  'portfolio_dirty',
  'location_county_overrides',
  'customer_identity_aliases',
  'crm_directory_revision',
  'activation_portfolio_memberships',
]);
const INTERNAL = '_customer_trigger_guard';
const VIEW = 'activation_customer_warehouse_rows';
const WRITE_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  {
    customers: Object.freeze(['INSERT', 'UPDATE']),
    partner_profiles: Object.freeze(['INSERT', 'UPDATE']),
    portfolio_dirty: Object.freeze(['INSERT', 'DELETE']),
  },
);
const TRIGGER_FUNCTIONS = Object.freeze([
  '_customer_bump_dirty',
  '_customer_profile_bump_dirty',
  '_customer_bump_crm',
  '_customer_refresh_membership',
  '_customer_clear_profile_address',
  '_customer_repair_alias',
  '_customer_repair_county_insert',
  '_customer_repair_county_update',
]);
type Trigger = Readonly<{
  name: string;
  relation: string;
  functionName: string;
  event: string;
  bits: number;
  columns: readonly string[];
}>;
const TRIGGERS: readonly Trigger[] = Object.freeze(
  [
    {
      name: 'customer_10_dirty_insert',
      relation: 'customers',
      functionName: '_customer_bump_dirty',
      event: 'INSERT',
      bits: 5,
      columns: [],
    },
    {
      name: 'customer_20_membership_insert',
      relation: 'customers',
      functionName: '_customer_refresh_membership',
      event: 'INSERT',
      bits: 5,
      columns: [],
    },
    {
      name: 'customer_40_crm_insert',
      relation: 'customers',
      functionName: '_customer_bump_crm',
      event: 'INSERT',
      bits: 5,
      columns: [],
    },
    {
      name: 'customer_60_county_insert',
      relation: 'customers',
      functionName: '_customer_repair_county_insert',
      event: 'INSERT',
      bits: 5,
      columns: [],
    },
    {
      name: 'customer_10_dirty_update',
      relation: 'customers',
      functionName: '_customer_bump_dirty',
      event: 'UPDATE',
      bits: 17,
      columns: [],
    },
    {
      name: 'customer_20_membership_update',
      relation: 'customers',
      functionName: '_customer_refresh_membership',
      event: 'UPDATE OF id,warehouse_id,data,active',
      bits: 17,
      columns: ['id', 'warehouse_id', 'data', 'active'],
    },
    {
      name: 'customer_30_profile_address_update',
      relation: 'customers',
      functionName: '_customer_clear_profile_address',
      event: 'UPDATE OF data',
      bits: 17,
      columns: ['data'],
    },
    {
      name: 'customer_40_crm_update',
      relation: 'customers',
      functionName: '_customer_bump_crm',
      event: 'UPDATE',
      bits: 17,
      columns: [],
    },
    {
      name: 'customer_50_alias_update',
      relation: 'customers',
      functionName: '_customer_repair_alias',
      event: 'UPDATE OF active',
      bits: 17,
      columns: ['active'],
    },
    {
      name: 'customer_60_county_update',
      relation: 'customers',
      functionName: '_customer_repair_county_update',
      event: 'UPDATE',
      bits: 17,
      columns: [],
    },
    {
      name: 'customer_10_dirty_delete',
      relation: 'customers',
      functionName: '_customer_bump_dirty',
      event: 'DELETE',
      bits: 9,
      columns: [],
    },
    {
      name: 'customer_20_membership_delete',
      relation: 'customers',
      functionName: '_customer_refresh_membership',
      event: 'DELETE',
      bits: 9,
      columns: [],
    },
    {
      name: 'customer_40_crm_delete',
      relation: 'customers',
      functionName: '_customer_bump_crm',
      event: 'DELETE',
      bits: 9,
      columns: [],
    },
    {
      name: 'profile_10_dirty_insert',
      relation: 'partner_profiles',
      functionName: '_customer_profile_bump_dirty',
      event: 'INSERT',
      bits: 5,
      columns: [],
    },
    {
      name: 'profile_10_dirty_update',
      relation: 'partner_profiles',
      functionName: '_customer_profile_bump_dirty',
      event: 'UPDATE',
      bits: 17,
      columns: [],
    },
    {
      name: 'profile_10_dirty_delete',
      relation: 'partner_profiles',
      functionName: '_customer_profile_bump_dirty',
      event: 'DELETE',
      bits: 9,
      columns: [],
    },
  ].map((value) =>
    Object.freeze({ ...value, columns: Object.freeze(value.columns) }),
  ),
);

function identifier(value: string): string {
  const quoted = sqlIdentifier(value);
  if (
    value.startsWith('pg_') ||
    value === 'public' ||
    value === 'information_schema'
  )
    throw new Error('Reserved customer identifier');
  return quoted;
}
function literal(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}
function literals(values: readonly string[]): string {
  return values.map(literal).join(',');
}

/**
 * New customer storage only. Use the existing authority owner and application
 * roles; no role, connection, seed, data repair or runtime selector is created.
 * In one explicit owner transaction: prepare authority, create these objects,
 * copy the exact eligible source rows and generations, activate authority, then
 * activate this plan. Never rebuild dirty IDs or repair copied JSON implicitly.
 *
 * The grant matrix covers the closed customer writer and the identified
 * profile/read-model primitives. Those latter runtime flows remain separate
 * integration gates. County/alias administration stays with the owner.
 */
export function postgresCustomerSchema(
  options: PostgresCustomerSchemaOptions,
): PostgresCustomerSchemaPlan {
  const { schema, ownerRole, readerRole, writerRole } = options;
  const s = identifier(schema),
    owner = identifier(ownerRole),
    reader = identifier(readerRole),
    writer = identifier(writerRole);
  const authority = postgresAuthoritySchema(options);
  if (
    options.excludedRoles !== undefined &&
    !Array.isArray(options.excludedRoles)
  ) {
    throw new Error('Excluded customer roles must be an explicit array');
  }
  const excluded = [...(options.excludedRoles ?? [])];
  for (const name of excluded) identifier(name);
  if (
    new Set([ownerRole, readerRole, writerRole, ...excluded]).size !==
    3 + excluded.length
  ) {
    throw new Error(
      'Excluded customer roles must be distinct from application roles',
    );
  }
  const roleGuard = authority.createStatements[0],
    authorityAcl = authority.activateStatements.at(-1);
  if (
    authority.version !== 'postgres-authority-schema-v1' ||
    !roleGuard.startsWith('DO $authority_roles$ BEGIN') ||
    !authorityAcl?.startsWith('DO $authority_acl$')
  )
    throw new Error('Unsupported customer authority precondition');
  // Internal object names are a fixed source inventory and may begin with an
  // underscore. The shared schema/role validator deliberately rejects that form.
  const relation = (name: string) => {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name))
      throw new Error('Invalid internal customer object identifier');
    return s + '."' + name + '"';
  };
  const functions = Object.freeze([
    ...customerJsonFunctions,
    ...TRIGGER_FUNCTIONS.map((name) => Object.freeze({ name, args: '' })),
  ]);
  const functionIdentity = (value: Readonly<{ name: string; args: string }>) =>
    relation(value.name) + '(' + value.args + ')';
  const dataRelations = [...TABLES, VIEW],
    relations = [...dataRelations, INTERNAL];
  const expectedAcl: string[][] = [];
  for (const name of dataRelations) {
    expectedAcl.push(
      ['table', name, '', readerRole, 'SELECT'],
      ['table', name, '', writerRole, 'SELECT'],
    );
    for (const privilege of WRITE_GRANTS[name] ?? [])
      expectedAcl.push(['table', name, '', writerRole, privilege]);
  }
  for (const name of ['_customer_warehouses', '_customer_consumer_key']) {
    expectedAcl.push(
      ['function', name, '', readerRole, 'EXECUTE'],
      ['function', name, '', writerRole, 'EXECUTE'],
    );
  }
  const bindings: Readonly<Record<string, string>> = {
    schema: s,
    schemaName: schema,
    ownerName: ownerRole,
    readerName: readerRole,
    writerName: writerRole,
    relationNames: literals(relations),
    dataRelationNames: literals(dataRelations),
    functionNames: literals(functions.map((value) => value.name)),
    functionIdentities: functions
      .map(
        (value) => '(' + literal(value.name) + ',' + literal(value.args) + ')',
      )
      .join(','),
    restrictedRoles: literals([readerRole, writerRole, ...excluded]),
    expectedAcl: expectedAcl
      .map((row) => '(' + row.map(literal).join(',') + ')')
      .join(',\n'),
    triggerIdentities: TRIGGERS.map(
      (value) =>
        '(' +
        literal(value.name) +
        ',' +
        literal(value.relation) +
        ',' +
        literal(value.functionName) +
        ',' +
        value.bits +
        ',ARRAY[' +
        literals(value.columns) +
        ']::pg_catalog.text[])',
    ).join(',\n'),
  };
  const bind = (sql: string): string =>
    sql.replace(/@([A-Za-z]+)@/g, (_match, key: string) => {
      const value = bindings[key];
      if (value === undefined) throw new Error('Unknown customer SQL binding');
      return value;
    });
  const split = (sql: string): string[] =>
    sql.split('\n-- customer-statement --\n').map(bind);
  const create = [roleGuard, bind(PREPARED), ...split(CREATE)];
  for (const name of [...TABLES, INTERNAL]) {
    create.push('ALTER TABLE ' + relation(name) + ' OWNER TO ' + owner);
    create.push(
      'REVOKE ALL ON TABLE ' +
        relation(name) +
        ' FROM PUBLIC,' +
        reader +
        ',' +
        writer,
    );
    if (name !== INTERNAL) {
      create.push(
        'GRANT SELECT ON TABLE ' +
          relation(name) +
          ' TO ' +
          reader +
          ',' +
          writer,
      );
      if (WRITE_GRANTS[name]?.length)
        create.push(
          'GRANT ' +
            WRITE_GRANTS[name].join(',') +
            ' ON TABLE ' +
            relation(name) +
            ' TO ' +
            writer,
        );
    }
  }
  create.push(...customerJsonStatements(schema));
  for (const value of customerJsonFunctions) {
    create.push(
      'ALTER FUNCTION ' + functionIdentity(value) + ' OWNER TO ' + owner,
    );
    create.push(
      'REVOKE ALL ON FUNCTION ' +
        functionIdentity(value) +
        ' FROM PUBLIC,' +
        reader +
        ',' +
        writer,
    );
    if (
      value.name === '_customer_warehouses' ||
      value.name === '_customer_consumer_key'
    ) {
      create.push(
        'GRANT EXECUTE ON FUNCTION ' +
          functionIdentity(value) +
          ' TO ' +
          reader +
          ',' +
          writer,
      );
    }
  }
  create.push(
    'CREATE VIEW ' +
      relation(VIEW) +
      ' AS SELECT DISTINCT c.id AS customer_id,w.warehouse_id COLLATE "C" AS warehouse_id FROM ' +
      relation('customers') +
      ' c CROSS JOIN LATERAL ' +
      relation('_customer_warehouses') +
      '(c.data,c.warehouse_id) AS w(warehouse_id) WHERE c.active=1',
  );
  create.push('ALTER VIEW ' + relation(VIEW) + ' OWNER TO ' + owner);
  create.push(
    'REVOKE ALL ON TABLE ' +
      relation(VIEW) +
      ' FROM PUBLIC,' +
      reader +
      ',' +
      writer,
  );
  create.push(
    'GRANT SELECT ON TABLE ' + relation(VIEW) + ' TO ' + reader + ',' + writer,
  );
  create.push(
    'CREATE INDEX idx_customers_consumer_candidates ON ' +
      relation('customers') +
      '((' +
      relation('_customer_consumer_key') +
      '(data)) COLLATE "C",id) WHERE ' +
      relation('_customer_consumer_key') +
      '(data) IS NOT NULL',
  );
  const activate = [
    roleGuard,
    authorityAcl,
    bind(COPY_GUARD),
    ...split(TRIGGER_FUNCTION_SQL),
  ];
  for (const name of TRIGGER_FUNCTIONS) {
    activate.push('ALTER FUNCTION ' + relation(name) + '() OWNER TO ' + owner);
    activate.push(
      'REVOKE ALL ON FUNCTION ' +
        relation(name) +
        '() FROM PUBLIC,' +
        reader +
        ',' +
        writer,
    );
  }
  // PostgreSQL fires same-kind triggers in name order. These prefixes reproduce
  // the native reverse-creation order. UPDATE OF is retained even for no-ops.
  for (const value of TRIGGERS)
    activate.push(
      'CREATE TRIGGER ' +
        sqlIdentifier(value.name) +
        ' AFTER ' +
        value.event +
        ' ON ' +
        relation(value.relation) +
        ' FOR EACH ROW EXECUTE FUNCTION ' +
        relation(value.functionName) +
        '()',
    );
  activate.push(bind(ACL), bind(TRIGGER_GUARD));
  return Object.freeze({
    version: 'postgres-customer-schema-v1',
    schema,
    tables: TABLES,
    internalTables: Object.freeze([INTERNAL]),
    views: Object.freeze([VIEW]),
    functions,
    excludedRoles: Object.freeze(excluded),
    createStatements: Object.freeze(create),
    activateStatements: Object.freeze(activate),
  });
}
