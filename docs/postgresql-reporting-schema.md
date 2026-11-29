# Explicit reporting schemas

`postgresReportingSchema` is a pure empty-target DDL builder. It accepts the
domain, schema, owner, reader, and import-writer roles. It creates no connection,
role, seed data, runtime selector, or production change.

| Domain | Tables | Columns without a native declaration |
| --- | ---: | --- |
| history | 8 | none |
| vodafone_ledger | 7 | none |
| vodafone_report | 7 | dimension_monthly.count BIGINT; last_date TEXT |
| digi_ledger | 7 | none |
| digi_report | 7 | dimension_monthly.count BIGINT; last_date TEXT |
| partner_activity | 14 | none |
| vodafone_focus | 6 | effective-movement quantity BIGINT; seven import labels/dates TEXT |

The 56 tables contain 387 columns. Definitions preserve column order, nullability,
unique keys, foreign keys, checks, expression/partial indexes, and tables that
permit duplicate rows. Text uses C collation. Integer fields use the full signed
64-bit PostgreSQL bigint range. JSON remains text. The loader must check storage
classes and actual values; inferred native types are not evidence that every
existing row fits. Null primary keys, mixed incompatible values, invalid UTF-8,
and NUL require an explicit refusal, not silent conversion.

Run `createStatements`, copy the typed snapshot, install `triggerStatements`,
and execute `activateStatements` while the shared control row remains loading.
Foreign keys are added after data copy with explicit validation. They are
`DEFERRABLE INITIALLY DEFERRED` so a single authorized publication transaction can
apply related changes atomically. No trigger disabling or replication-role
change is required. Indexes and unique keys exist before the copy.

All reporting identifiers are supplied explicitly by the publisher. These
source databases do not use AUTOINCREMENT or sqlite_sequence. Their native
staging algorithms allocate identifiers before the generation-checked typed
publication. No PostgreSQL identity/sequence default is introduced.

Only the owner can create objects or modify `history_revision` directly. The
reader receives SELECT. The separately configured import writer receives
SELECT/INSERT/UPDATE/DELETE, except on the revision row and view. Roles and their
database-wide memberships must be provisioned and qualified explicitly. The
builder rejects administrative capabilities, owner/importer impersonation,
unexpected ACLs, and column grants. It does not create memberships or grant DDL.

The history epoch and revision are copied exactly. Eighteen row triggers preserve
the native behavior of six source tables. Three additional PostgreSQL triggers
cover `history_import_projections`; that is an explicit invalidation change.
Their owner-only function increments revision or refuses a missing/exhausted
counter. The rebuildable SQLite projection retains its original 18 triggers.
Common `business_source_revisions` statement triggers are installed by the
separate projection schema; this builder does not duplicate them.

`history_current` keeps its native query and uses `security_invoker=true`.
Activation validates the copied history revision and every foreign key before
granting runtime access. The loader's independent full-row fingerprints, source
generation checks, table/column OIDs, role tests, and PostgreSQL behavior tests
remain required. The included source test can compare all definitions with a
metadata-only native catalog fixture. It executes only disposable in-memory
SQLite DDL and does not claim PostgreSQL execution.
