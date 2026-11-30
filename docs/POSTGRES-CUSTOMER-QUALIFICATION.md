# Customer PostgreSQL preparation and qualification

The customer builder and qualifier are source preparation. They do not select a
backend, open an application database, create a production connection or deploy
the application. A successful component run does not qualify the remaining
business databases, registration composition, profile CAS, read-model workers,
seeding, repair utilities, export templates or migration/rollback procedure.

## Storage contract

Customer JSON remains `TEXT`. The PostgreSQL helpers tokenize validated JSON,
retain duplicate members and numeric/compound lexemes, and use the first matching
member. Direct assignment preserves the original bytes. Only the original county
mutation compacts the document and replaces its first county member. No JSONB or
JavaScript object rewrite is used for stored data or comparison.

The builder composes with the existing authority schema. Its seven public data
tables, activation view, consumer index, private recursion table and helper
functions use the existing owner, reader and writer roles. The nullable UNIQUE
alias key retains SQLite's multiple-NULL behavior. Thirteen customer triggers
and three profile triggers retain UPDATE OF events, no-op increments, old/new
dirty identities, county/alias ordering, address resets and statement timestamps.

PostgreSQL fires triggers of the same kind in name order. Numbered names preserve
the order measured by the native fixture. The county UPDATE guard is keyed by
`pg_backend_pid()`, `pg_current_xact_id()` (`xid8`) and its fixed trigger identity.
The owner-only table is checked before JSON work. It is transactional: errors
propagate and rollback removes the guard together with nested effects. Application
roles cannot read or mutate this table, invoke its private functions, disable
triggers or administer county overrides/aliases. SECURITY DEFINER functions have
the fixed `pg_catalog` search path and fully qualified application objects.

Relevant PostgreSQL documentation is [CREATE TRIGGER](https://www.postgresql.org/docs/19/sql-createtrigger.html)
and [transaction identity functions](https://www.postgresql.org/docs/19/functions-info.html).
The source semantics are measured against native SQLite, with
[JSON1 documentation](https://www.sqlite.org/json1.html) as supporting context.
Documentation is not execution evidence.

## Complete source eligibility

`customerSourceEligibility` requires the native SQLite storage classes for all
four customer columns and the exact customer-kind override membership from the
same source snapshot. `inspectCustomerSourceSnapshot` consumes one complete
iterator, counts every row, and retains every failure by ordinal. It must run
inside the migration's consistent source transaction with no active or portfolio
filter. It neither opens a database nor substitutes a different backup.

The native SELECT shape is:

```sql
SELECT c.id,c.warehouse_id,c.data,c.active,
       typeof(c.id) AS id_type,typeof(c.warehouse_id) AS warehouse_id_type,
       typeof(c.data) AS data_type,typeof(c.active) AS active_type,
       EXISTS (SELECT 1 FROM location_county_overrides o
               WHERE o.kind='customer' AND o.id=c.id) AS has_county_override
FROM customers c ORDER BY c.id COLLATE BINARY;
```

Keep SQLite integers as BigInt until the explicit safe-integer check. The public
helper reports ordinals and reasons, not real customer values. Bind its receipt
to the actual snapshot, complete row count and source hashes in private evidence.
General migration checks for other tables/columns, foreign keys, exact generations
and all authoritative databases remain required.

The PostgreSQL activation guard independently inspects every copied customer row,
including inactive rows. It checks strict JSON, decoded TEXT representability,
nesting, direct address/city/county numeric range, the shared list/count membership
grammar, county affinity and exact copied activation memberships. The guard
refuses copied membership divergence instead of rebuilding it silently.

| Boundary                                                        | Disposition                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Raw whitespace, duplicate members, compound/numeric lexemes     | Preserve exactly until a native mutation changes them                     |
| County INTEGER/boolean under native TEXT affinity               | Compare exact integer text                                                |
| County REAL with a customer override                            | Reject; SQLite REAL-to-TEXT formatting is not approximated                |
| REAL member that the count consumer casts to TEXT               | Reject, including inactive/out-of-scope rows                              |
| Malformed/JSON5 source or malformed embedded membership JSON    | Reject activation; some raw storage operations remain separately measured |
| NUL or unpaired surrogate that PostgreSQL TEXT cannot represent | Reject source/target copy                                                 |
| JSON nesting above the native limit or unsupported float range  | Reject explicitly                                                         |
| Nullable alias key                                              | Preserve multiple NULL aliases                                            |
| Native INSERT OR REPLACE edge                                   | Retain native evidence; no target statement equivalence is claimed        |

## Executable contracts

Pure and in-memory SQLite checks:

```sh
node tools/test-customer-source-eligibility.mjs
node tools/test-postgres-customer-schema.mjs
node tools/customer-county-affinity-contract.mjs
node tools/test-customer-storage-sqlite.mjs
node tools/test-customer-writes-sqlite.mjs
```

The target driver is `tools/test-customer-postgres.mjs`. It requires both explicit
`COMENZI_PG_TEST_DATABASE` and `COMENZI_PG_TEST_URL`, a disposable database named
`comenzi_customer_fixture_` plus a unique suffix, an isolated Unix socket, server
version 190000, and database comment `comenzi customer isolated fixture v1`.
It refuses any existing application relation. The external laboratory must pin
the approved image/binary, source, resource bounds and cleanup before execution.

The driver is designed to run all 106 native storage cases, followed by 103
unchanged common cases on the actual PostgreSQL schema. A source-only run does
not execute or pass those target cases. These three exact native identities
appear in `notExecuted` with `passed:null`:

| Native case identity                                            | Separate target disposition                                                                                                                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `customer.storage.native.consumer-index-json1-predicate`        | `customer.pg.consumer-index.native-json1-lexemes-and-inactive-rows` uses all 16 shared synthetic inputs and the same 7 expected identities, then requires the actual PostgreSQL EXPLAIN plan to use the installed index. |
| `customer.storage.native.nul-membership-needs-text-eligibility` | Both source eligibility and an actual target refusal probe reject decoded NUL. This does not claim storage equivalence.                                                                                                  |
| `customer.storage.native.replace-does-not-fire-delete-trigger`  | Native REPLACE evidence remains; no target statement equivalent is claimed. The caller audit below and the gate for future/external callers remain explicit.                                                             |

The separate index and NUL probes do not count as the omitted native cases.
REPLACE stays a separate statement/integration gate.

Additional target cases execute county affinity, owner/reader/writer/excluded-role
ACLs, excessive grants and altered trigger rejection, all-row activation refusal,
PID/xid8 guard separation, failure after guard insertion, nested rollback and
subsequent successful writes. The target fixture uses the full authority schema.
It runs the existing 69 closed edit/import cases and 57 original implementation
comparisons using two restricted writer adapters. Both SQLite and PostgreSQL
runners compile the same original route/import oracle from source.

Fixture resets and owner-only county/alias setup use a separate owner transaction.
They do not enlarge application grants. The original application actions,
pre/post authorization, competing logout, raw CAS, whole-set checks and rollback
assertions still execute through the restricted writer.

Receipts retain all completed cases and failed observations. Cleanup closes both
application pools, removes only the generated schema/roles and verifies absence.
A failure, omitted case, cleanup error or pending target run must remain explicit.

## INSERT OR REPLACE caller audit

The accompanying private qualification evidence records the exact source
revisions, complete file inventory and results. The audit searched every tracked
`.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.py`, `.sql` and `.sh` source.
It used a case-insensitive, multiline
`INSERT\s+OR\s+REPLACE|REPLACE\s+INTO` search and inspected every match,
including dynamic table names.

The only customer callers found in that scope are fixtures in
`tools/test-activation-portfolio.mjs`, `tools/test-api.mjs`,
`tools/test-browser-remediations.mjs` and `tools/test-partner-portfolio.mjs`,
plus the explicit native storage oracle on the prepared branch. Operational
uses in `tools/activation_report.py` and `tools/activations.py` write
`report_meta` or `activation_meta`; they do not replace customer rows.
No customer business caller was found in the audited tracked source.

This audit does not qualify external/private scripts, generated SQL or future
callers. Any migration flow that replaces customer rows must explicitly preserve
the measured native trigger behavior and pass its intended equivalent before
activation. The omitted REPLACE case remains visible in every target receipt.

## Import volume gate

The source eligibility pass is one complete traversal. The import repository's
three whole-set reads remain unchanged for now. Replacing the prewrite read with
`portfolio_revision.data_revision` is not a sound authority boundary: the existing
writer role can update that column. Removing either set check would also discard
tested phantom/raw-row guards. A later indexed scope query or independently
protected revision must preserve the native membership grammar, preview ordering,
raw CAS, late authorization checks and full-set postcondition before replacing a
read. Representative volume/performance evidence is still required.
