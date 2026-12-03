import { sqlIdentifier } from './sql-database';

/** Install only through the migration owner; never as an application startup side effect. */
export function postgresBusinessImportAuthority(options: Readonly<{
  applicationSchema: string; applicationOwnerRole: string; importerRole: string;
}>): Readonly<{ createStatements: readonly string[]; functions: readonly string[] }> {
  const { applicationSchema, applicationOwnerRole, importerRole } = options;
  for (const name of [applicationSchema, applicationOwnerRole, importerRole]) {
    sqlIdentifier(name);
    if (name.startsWith('pg_') || ['public', 'information_schema'].includes(name)) {
      throw new Error('Reserved business import identifier');
    }
  }
  if (applicationOwnerRole === importerRole) throw new Error('Import owner and runtime must be separate');
  const schema = sqlIdentifier(applicationSchema), owner = sqlIdentifier(applicationOwnerRole);
  const importer = sqlIdentifier(importerRole);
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
    `CREATE FUNCTION ${schema}.business_import_history_catalog_fingerprint()
 RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $body$
 WITH inputs AS (SELECT id,data::jsonb->'cui' AS cui FROM ${schema}.customers)
 SELECT CASE WHEN count(*) FILTER (WHERE cui IS NOT NULL AND jsonb_typeof(cui) NOT IN ('string','null'))=0
   THEN encode(sha256(convert_to(coalesce(string_agg(encode(convert_to(id,'UTF8'),'hex')||':'||
     coalesce(encode(convert_to(cui#>>'{}','UTF8'),'hex'),'-')||chr(10),'' ORDER BY id COLLATE "C"),''),'UTF8')),'hex') END
 FROM inputs $body$`,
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
