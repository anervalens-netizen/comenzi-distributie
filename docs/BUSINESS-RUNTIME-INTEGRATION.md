# Business runtime integration

`business-runtime.ts` is the shared composition boundary. It retains the existing
qualified `AsyncSqlDatabase`, PostgreSQL and SQLite drivers. Importing the module
does not open a database, initialize schema, seed data or start workers.

The configuration keys are `MOBIUP_DATABASE_ENGINE` (`sqlite` by default, or
explicit `postgresql`), `MOBIUP_POSTGRES_URL`, and `MOBIUP_POSTGRES_DATABASE`.
PostgreSQL requires both connection and database identity. Credentials belong in
private deployment configuration. This factory alone does not activate a runtime
selector; the complete production call graph must be ported before deployment.

`BusinessRuntime` exposes `engine`, `database`, `schemas`, and `close()`. PostgreSQL
uses one application database and the ten schema names in
`POSTGRES_BUSINESS_SCHEMAS`. SQLite requires an initialized adapter and complete
schema map supplied by the caller; the factory does not open or ATTACH files.
Existing production SQLite initialization and consumers remain unchanged.

`withBusinessRead(runtime, action)` passes `(tx: SqlReader, schemas)`.
`withBusinessWrite(runtime, action, authority?)` passes `(tx: SqlWriter, schemas)`
through the qualified writer transaction and its authority callback. Related
operations receive that same transaction. They must not nest transactions or
open independent connections. Each statement supplies both dialects explicitly
with `sqlQuery`; no SQL translation or synchronous PostgreSQL facade is provided.

The Node accessor is in `business-runtime-node.ts`, without imports from the
application server or legacy runtime. `postgresBusinessEnabled()` is the dispatch
check. `getBusinessRuntime()` returns one application capability per process;
it refuses SQLite, whose existing runtime remains active. Every first read/write
waits for one read-only admission. A failed admission stays failed until process
restart. `closeBusinessRuntime()` closes that capability. Tests can instantiate
`createBusinessRuntimeAccessor` with an injected transport and admission callback.

Admission requires all ten schemas and the operator-owned table
`application.business_runtime_contract`. Its singleton row has `id=1`,
`contract_version='comenzi-business-pg-v1'`, `state='ready'`, and `schema_names`
equal to `BUSINESS_DATABASE_KEYS.join(',')`. Runtime has SELECT permission only
and cannot create objects in the application schema. The migration operator
creates and marks this row ready only after complete schema/data qualification.
Startup never creates or repairs it. Import workers can own a separate bounded
runtime with their restricted importer credential; they share the same physical
database and qualified database-local writer lock, without SET ROLE or nested
transactions. The application writer's existing sales read grants stay intact.

The row also has a nonzero `data_generation UUID`. The migration operator mints
it for the installed data generation. Restored-instance activation rotates it
and rebuilds derived metadata before marking the database ready. Application
caches combine it with the module's source epoch/revision; filesystem inode/WAL
identity is not a PostgreSQL generation. Runtime cannot change this value.

The control DDL contract, executed only by the migration owner, is:

```sql
CREATE TABLE application.business_runtime_contract (
  id smallint PRIMARY KEY CHECK (id = 1),
  contract_version text NOT NULL CHECK (contract_version = 'comenzi-business-pg-v1'),
  state text NOT NULL CHECK (state IN ('loading', 'ready', 'retired')),
  schema_names text NOT NULL CHECK (schema_names = 'application,sales,usage,history,vodafone_ledger,vodafone_report,digi_ledger,digi_report,partner_activity,vodafone_focus'),
  data_generation uuid NOT NULL CHECK (data_generation <> '00000000-0000-0000-0000-000000000000')
);
```

The table belongs to the independently controlled application schema owner.
Revoke PUBLIC and runtime mutation privileges; grant only SELECT to the
application and importer roles. The owner inserts the row in `loading` state
with a new generation, then changes it to `ready` after qualification. This is
not an idempotent startup migration. Existing control rows require an explicit
owner recovery/upgrade operation. A running process caches its initial
admission, so activation/restore includes a process restart; module cache keys
must still read the logical generation in their own transaction.

Runtime wiring, complete schemas and ACLs, importer authority, generation
publication, full data transfer, integrated HTTP behavior, backup/recovery and
production cutover remain separate implementation and verification steps.

Run the focused, database-free contract with
`node tools/test-business-runtime.mjs`. It checks configuration refusal, explicit
SQLite ownership and one injected PostgreSQL transport with caller transaction
and authority preservation. It does not count as a PostgreSQL engine test.
