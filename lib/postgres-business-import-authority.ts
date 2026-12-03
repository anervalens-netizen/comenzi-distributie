import { sqlIdentifier } from './sql-database';
import { postgresFirstJsonMember } from './business-json-read';

function businessImportIdentifier(name: string): string {
  const quoted = sqlIdentifier(name);
  if (name.startsWith('pg_') || ['public', 'information_schema'].includes(name)) {
    throw new Error('Reserved business import identifier');
  }
  return quoted;
}

/** One definition for fresh installs and an in-place replacement by the existing function owner. */
export function postgresBusinessImportHistoryCatalogFingerprint(applicationSchema: string): string {
  const schema = businessImportIdentifier(applicationSchema);
  const firstCui = postgresFirstJsonMember('data::json', 'cui');
  return `CREATE OR REPLACE FUNCTION ${schema}.business_import_history_catalog_fingerprint()
 RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $body$
 -- SQLite selects the first matching member. Objects/arrays are returned as
 -- compact raw JSON text, with key order, duplicate keys and escapes intact.
 WITH inputs AS MATERIALIZED (SELECT id,${firstCui} AS cui FROM ${schema}.customers),
 parts AS (
   SELECT id,json_typeof(cui) AS kind,CASE json_typeof(cui)
      WHEN 'string' THEN cui#>>'{}'
      WHEN 'object' THEN array_to_string(${schema}._customer_json_tokens(cui::text),'')
      WHEN 'array' THEN array_to_string(${schema}._customer_json_tokens(cui::text),'')
   END AS value
   FROM inputs
 )
 SELECT CASE WHEN count(*) FILTER (WHERE kind<>'null' AND value IS NULL)=0
  THEN encode(sha256(convert_to(coalesce(string_agg(encode(convert_to(id,'UTF8'),'hex')||':'||
    coalesce(encode(convert_to(value,'UTF8'),'hex'),'-')||chr(10),'' ORDER BY id COLLATE "C"),''),'UTF8')),'hex') END
 FROM parts $body$`;
}

/** Install only through the migration owner; never as an application startup side effect. */
export function postgresBusinessImportAuthority(options: Readonly<{
  applicationSchema: string; applicationOwnerRole: string; importerRole: string;
}>): Readonly<{ createStatements: readonly string[]; functions: readonly string[] }> {
  const { applicationSchema, applicationOwnerRole, importerRole } = options;
  const schema = businessImportIdentifier(applicationSchema), owner = businessImportIdentifier(applicationOwnerRole);
  const importer = businessImportIdentifier(importerRole);
  if (applicationOwnerRole === importerRole) throw new Error('Import owner and runtime must be separate');
  const predicate = schema + '.authorize_business_import(text,bigint,text,text)';
  const actors = schema + '.business_import_actor_rows()';
  const aliases = schema + '.business_import_sales_aliases()';
  const rules = schema + '.business_import_distribution_rules()';
  const catalog = schema + '.business_import_history_catalog_fingerprint()';
  const createStatements = [
    `CREATE FUNCTION ${schema}.authorize_business_import(actor text, profile bigint, scope text, token text)
 RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
 SELECT EXISTS (SELECT 1 FROM ${schema}.users u JOIN ${schema}.sessions s ON s.user_id=u.id
 WHERE u.id=actor AND u.profile_revision=profile AND u.manager_scope=scope AND s.token_hash=token
 AND u.active=1 AND u.role='manager' AND u.must_change_password=0
 AND s.expires_at > floor(extract(epoch FROM pg_catalog.clock_timestamp())*1000))
 $body$`,
    `CREATE FUNCTION ${schema}.business_import_actor_rows()
 RETURNS TABLE(id text,name text,role text,site_code text,warehouse_name text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $body$
 SELECT u.id,u.name,u.role,u.site_code,u.warehouse_name FROM ${schema}.users u
 WHERE u.active=1 AND (u.role='agent' OR (u.role='manager' AND btrim(u.site_code,' ')<>''))
 ORDER BY u.name COLLATE "C",u.id COLLATE "C" $body$`,
    `CREATE FUNCTION ${schema}.business_import_sales_aliases()
 RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $body$
 SELECT value FROM ${schema}.settings WHERE key='sales-agent-aliases-v1' $body$`,
    `CREATE FUNCTION ${schema}.business_import_distribution_rules()
 RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $body$
 SELECT value FROM ${schema}.settings WHERE key='distribution-rules-v1' $body$`,
    postgresBusinessImportHistoryCatalogFingerprint(applicationSchema),
  ];
  for (const name of [predicate, actors, aliases, rules, catalog]) createStatements.push(
    `ALTER FUNCTION ${name} OWNER TO ${owner}`,
    `REVOKE ALL ON FUNCTION ${name} FROM PUBLIC`,
    `GRANT EXECUTE ON FUNCTION ${name} TO ${importer}`,
  );
  createStatements.push(`GRANT USAGE ON SCHEMA ${schema} TO ${importer}`,
    `GRANT SELECT ON TABLE ${schema}.business_runtime_contract TO ${importer}`);
  return Object.freeze({ createStatements: Object.freeze(createStatements),
    functions: Object.freeze([predicate, actors, aliases, rules, catalog]) });
}
