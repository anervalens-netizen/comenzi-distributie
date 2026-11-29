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

Runtime wiring, complete schemas and ACLs, importer authority, generation
publication, full data transfer, integrated HTTP behavior, backup/recovery and
production cutover remain separate implementation and verification steps.

Run the focused, database-free contract with
`node tools/test-business-runtime.mjs`. It checks configuration refusal, explicit
SQLite ownership and one injected PostgreSQL transport with caller transaction
and authority preservation. It does not count as a PostgreSQL engine test.
