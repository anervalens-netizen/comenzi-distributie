import { sqlIdentifier } from './sql-database';
import { BUSINESS_DATABASE_KEYS } from './business-runtime';
import { REPORT_APPLICATION_TABLES, validateStorageManifest, storageIdentifier, type BusinessStorageManifest } from './business-projection-contract';

/** Operator-only DDL. Install triggers after the consistent initial data load. */
export function postgresBusinessProjectionSchema(options: {
  ownerRole: string; readerRole: string; writerRole: string; importerRole: string;
  manifest: BusinessStorageManifest;
}) {
  const manifest = validateStorageManifest(options.manifest);
  const roles = [options.ownerRole, options.readerRole, options.writerRole, options.importerRole];
  if (new Set(roles).size !== 4) throw new Error('Distinct projection control roles required');
  for (const role of roles) {
    if (role.startsWith('pg_') || role === 'public') throw new Error('Reserved projection role');
    sqlIdentifier(role);
  }
  const [owner, reader, writer, importer] = roles.map(sqlIdentifier);
  const control = '"application"."business_source_revisions"';
  const storage = '"application"."business_storage_manifest"';
  const receipts = '"application"."business_import_receipts"';
  const fn = '"application"."bump_business_source_revision"';
  const roleGuard = `DO $projection_roles$ BEGIN
    IF (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN (${roles.map(role => "'" + role + "'").join(',')}))<>4
      OR EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN (${roles.map(role => "'" + role + "'").join(',')})
        AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
      OR EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='${options.ownerRole}' AND rolcanlogin)
      THEN RAISE EXCEPTION 'Invalid business projection roles'; END IF;
  END $projection_roles$`;
  const createStatements = [roleGuard,
    `CREATE TABLE ${control}(source_key text COLLATE "C" PRIMARY KEY CHECK(source_key IN (${BUSINESS_DATABASE_KEYS.map(key => "'" + key + "'").join(',')})),revision bigint NOT NULL CHECK(revision>=0))`,
    `INSERT INTO ${control}(source_key,revision) VALUES ${BUSINESS_DATABASE_KEYS.map(key => "('" + key + "',0)").join(',')}`,
    `CREATE TABLE ${storage}(id integer PRIMARY KEY CHECK(id=1),manifest_json text COLLATE "C" NOT NULL,manifest_sha256 text COLLATE "C" NOT NULL CHECK(manifest_sha256 ~ '^[a-f0-9]{64}$'))`,
    `CREATE TABLE ${receipts}(id text COLLATE "C" PRIMARY KEY,kind text COLLATE "C" NOT NULL,actor_id text COLLATE "C" NOT NULL,input_sha256 text COLLATE "C" NOT NULL,source_version text COLLATE "C" NOT NULL,result_json text COLLATE "C" NOT NULL,committed_at text COLLATE "C" NOT NULL)`,
    ...[control, storage, receipts].flatMap(table => [`ALTER TABLE ${table} OWNER TO ${owner}`,
      `REVOKE ALL ON TABLE ${table} FROM PUBLIC,${reader},${writer},${importer}`,
      `GRANT SELECT ON TABLE ${table} TO ${reader},${writer},${importer}`]),
    `GRANT INSERT ON TABLE ${receipts} TO ${importer}`,
    `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $business_revision$
      BEGIN UPDATE ${control} SET revision=revision+1 WHERE source_key=TG_ARGV[0];
      IF NOT FOUND THEN RAISE EXCEPTION 'Missing business source revision'; END IF;
      RETURN NULL; END $business_revision$`,
    `ALTER FUNCTION ${fn}() OWNER TO ${owner}`,
    `REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC,${reader},${writer},${importer}`,
  ];
  const triggerStatements: string[] = [];
  for (const schema of manifest.schemas) for (const table of schema.tables) {
    if (schema.key === 'application' && !REPORT_APPLICATION_TABLES.includes(table.name)) continue;
    triggerStatements.push(`CREATE TRIGGER business_source_change AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${sqlIdentifier(schema.key)}.${storageIdentifier(table.name)} FOR EACH STATEMENT EXECUTE FUNCTION ${fn}('${schema.key}')`);
  }
  return Object.freeze({version: 'comenzi-business-projection-schema-v1', createStatements, triggerStatements});
}
