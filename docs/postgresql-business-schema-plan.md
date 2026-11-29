# Business schema composition

`postgresBusinessSchemaPlan(options)` is a pure SQL-plan builder. It composes the
existing Authority, Customer, Order, Notification, Sales, Usage, Chat, application,
CRM, reporting, projection-control and import-authority builders without changing
their SQL strings. It does not execute SQL, provision roles or publish READY.

The input has `application` role/schema options, separate `sales` owner/importer
options, `sourceImportSequence` from the captured Sales SQLite sequence, and the
complete `BusinessStorageManifest`. Schema names are the ten fixed runtime keys.
All five roles must be distinct. Reporting reads grant `USAGE` and `SELECT` to
both the application writer and the dedicated application reader. The latter
supports reporting projections and backup checks without a write capability.
Reporting writes use the isolated importer. Application access to Sales remains
the existing read-only policy. The reporting qualifier checks every reader for
membership, schema creation, table writes and history-function execution.

The output contains `createSteps` and `postCopySteps` with stable names and exact
native statement arrays, `tables` for all 106 captured source tables,
`auxiliaryTables` for five PostgreSQL control tables, `roles`, `schemas`, and the
captured `sourceImportSequence`. A missing, additional or duplicated source table
is refused. Tables are not invented from report projection allowlists.

## Installer order

1. Provision the isolated roles and use the separately admitted owner installer.
2. Execute `createSteps` in order in the install transaction.
3. Copy the captured rows. Preserve the source generations and enforce the native
   inline foreign keys, using the loader's explicit dependency order.
4. Execute `postCopySteps` in order. Authority and Customer qualification precede
   added statement triggers and importer schema privileges. History revision
   triggers precede the history qualifier. New deferred foreign keys are added
   and validated explicitly.
5. Qualify data, catalog, ACL and runtime behavior through the separate loader and
   laboratory workflow. The owner-controlled runtime row stays `loading` until
   that workflow publishes the intended data generation as `ready`.

No global `SET ROLE`, disabled triggers, replication-role bypass, connection,
application startup DDL or automatic activation is part of this plan.

## Verification

`node tools/test-postgres-business-schema.mjs` verifies the complete table map,
native statement identity, phase dependencies and refusal of foreign inventories,
role collisions and untyped sequence values. It uses a synthetic metadata fixture
and forbids creating a PostgreSQL pool. These are source-composition checks;
execution of the assembled schema remains a separate integrated PostgreSQL gate.

`node tools/test-manager-ai-report-reads.mjs` exercises reachable HTTP-process
report readers through SQLite and the PostgreSQL application adapter, which
rejects raw SQL. The optional `COMENZI_REPORT_READS_NATIVE_CONFIG` points to an
operator-owned disposable PG19 fixture named `report_reads_fixture` with an
absolute Unix socket directory, bootstrap user `report_fixture_admin`, and scope
`synthetic-report-reads-v1`. That mode executes the same report cases natively and
compares complete results. It also provisions the reporting schemas and checks
the additional reader's real access to all 57 tables/views, rejects writes and
detects injected write privileges. It refuses a nonempty application schema.
