# Business schema composition

`postgresBusinessSchemaPlan(options)` is a pure SQL-plan builder. It composes the
existing Authority, Customer, Order, Notification, Sales, Usage, Chat, application,
CRM, reporting, projection-control and import-authority builders without changing
their SQL strings. It does not execute SQL, provision roles or publish READY.

The input has `application` role/schema options, separate `sales` owner/importer
options, `sourceImportSequence` from the captured Sales SQLite sequence, and the
complete `BusinessStorageManifest`. Schema names are the ten fixed runtime keys.
All five roles must be distinct. Reporting reads use the application writer role;
reporting writes use the isolated importer. Application access to Sales remains
the existing read-only policy.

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
