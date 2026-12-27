# PostgreSQL business imports

The selected PostgreSQL runtime owns all ten business schemas. The ordinary web
role cannot write sales ledgers or history/reporting tables. Import execution uses
an explicit, separate `MOBIUP_POSTGRES_IMPORT_URL` capability. The owner installs
fixed authorization/mapping functions with a fixed search path and no PUBLIC
execution privilege. Application startup never creates roles, tables or grants.

## Sales

`SalesRepository` uses the supplied transaction. It preserves signed quantities,
integer cents, duplicate source lines and the native coverage comparison. Month
replacement requires the same revision, agent mapping and acknowledgement checks
as SQLite. The immutable action receipt belongs to the same transaction as the
rows, month metadata and revision. Integer metadata is converted only at explicit
application number boundaries; unsafe integers fail.

`importPostgresSales` checks the actor and current mapping under the shared
business writer lock. Original files are content addressed, checked by SHA256,
flushed and published before commit. An ambiguous COMMIT retains the source for
reconciliation. A known rollback may remove only the newly published,
unreferenced file while holding the same writer lock.

## History and SIM calculations

The existing parsers and calculations run against private, disposable SQLite
copies exported from a single PostgreSQL snapshot. These files contain no
sessions, password verifiers or database credentials. They are not authoritative
business storage. No calculation child connects to PostgreSQL.

Each job has an operating system lock across web and import-engine processes.
Preview and commit use the same private history inode. Context includes the
database generation, manifest hash, relevant source revisions, distribution
rules, frozen input hash and actor. A changed source requires a fresh preview.
Input files and any original archive needed for an idempotent SIM calculation
are verified before use.

The typed delta preserves int64, binary values, exact text and finite real values.
Tables without a usable non-null identity retain duplicate and NULL multiplicity.
Publication checks the sealed stream hash and counts. Batches are limited by both
rows and bytes; a row above 32 MiB is refused. Only
`history.history_references` permits up to 64 MiB per row. Its base64 wire frame
has a 96 MiB ceiling; ordinary table frames keep 48 MiB. A large row is flushed
immediately as a single-row statement. The importer applies the delta,
adopts independently checked derived-history metadata, publishes source archives
and inserts the action receipt in one authorized PostgreSQL transaction. Both
authorization and source-version checks use the same client. The application
reports completion only after reading the matching receipt in a new transaction.

Reconciliation reads the immutable receipt and never repeats calculation or
publication. Missing receipts with a prior uncertain attempt stay unresolved.
Confirmed commits remain confirmed if disposable-file cleanup fails.

## Vodafone staging

The optional reserve lives under the private projection root. The existing
PostgreSQL Vodafone warmup needs write access to that root and enough time
left before its deadline. It prepares at most one pair up to 8 GiB while
retaining at least 48 GiB free. It verifies both SHA256 digests and binds
the file identities to the current boot and component versions. A preview
claims the pair with a directory rename. Missing, stale or consumed pairs
fall back to the regular stage copy. An interrupted SIM preparation has a
separate name and can be discarded only under its job lock. Once published,
the normal stage and receipt reconciliation rules apply.

Only the PostgreSQL worker consumes the private seed. The shared reporting
components remain immutable. The ledger and incremental report use temporary
triggers on their respective writer connections. Rollbacks discard changes.
Key moves retain both identities. The worker explicitly enables recursive
triggers for implicit deletes on replacement. Before and after images are
bound to the action and final file identities. Smaller and unkeyed tables,
full report rebuilds and focus evidence retain full comparison. Report
calculation and evidence generation can run while the reconciled ledger
is verified. The worker waits for all checks before moving its private
pointer. A calculated stage never authorizes a PostgreSQL write by itself.

For timing, record the scheduled reserve build, preview admission, parser,
calculation, typed delta and SQL commit separately. Compare the same inputs
and revisions, including duplicate imports and the persisted receipt. A
prepared import timing excludes the reserve build. A cold measurement must
include all preparation performed for that request.

## Resource and recovery boundaries

Calculations have explicit time, output and memory limits. Output overflow and
deadline expiry terminate and drain the whole isolated process group. Import
storage preserves 40 GiB of free space, allows at most four unresolved stages
before admitting another preview, and refuses oversized delta streams. Published
copies are removed after receipt confirmation. Preview-only copies expire after
24 hours under their job lock. Unresolved calculations are retained for explicit
reconciliation; they are never silently replayed or discarded.

The recovery set must include all referenced original sales, history and
activation files as well as the database. A PostgreSQL restore must receive a new
database generation and an explicitly qualified history metadata adoption before
runtime admission. Keeping a stopped SQLite generation is useful recovery
evidence; it does not include subsequent PostgreSQL writes.

## Qualification

`test_business_import_delta.py` checks storage fidelity, multiplicity, refusal of
unsupported values and source containment. `test-business-import-runtime.mjs`
checks real process-group termination, cross-holder file locks and child
credential isolation. These tests do not replace actual PostgreSQL transaction,
permission, rollback, source-CAS, original-file and receipt tests. Production
cutover also requires the full migration parity/recovery proof and authenticated
application verification.

## Phase profile

A staged business import has four phases, and only one of them is proportional
to the imported rows:

1. immutable projection copying - the private snapshot of every projected schema;
2. private calculation - the parsers and the reconciliation, in disposable
   SQLite copies;
3. typed delta generation - the difference between the snapshot and the
   calculated result;
4. PostgreSQL publication - the application of that difference.

`tools/bench-business-import-phases.mjs` measures the four phases separately on
an isolated synthetic fixture (`tools/business_import_phase_fixture.py`): a
wholly synthetic projection, a synthetic source and an isolated PostgreSQL
cluster that the harness creates, uses and removes. The harness prints one
canonical digest of the semantic result - the ledger, the derived report and
the focus evidence, without the values of a single run - so an optimization
cannot change a derived result silently. `tools/test-business-import-phases.mjs`
freezes that digest.

The private calculation writes its own phase trace when `MOBIUP_IMPORT_TRACE=1`
is set: the stage copy, the parse and write of the source, the reconciliation,
the facts rebuild, the verification, the report and the publication. The trace
holds phase names, durations and process counters only.

### Benchmark isolation

Run the benchmark with Node. Each invocation creates a private subdirectory of
`--base` and cleans only its own files. With `--keep`, stderr reports the
directory to pass to a subsequent `--reuse-fixture --base <directory>` run.
Fixture generation requires an empty directory. PostgreSQL publication uses a
private Unix socket and a disposable cluster when server binaries are available.
Specify a server directory with `--postgres-bin`, or supply initdb, postgres
and pg_ctl together via PATH. Without a local server the publication is
explicitly reported as skipped. For the synthetic Vodafone case, the harness
loads historical ledger, report and Focus rows before timing the delta. After
commit it compares each table with the calculated SQLite result, counting
duplicate rows. These two steps are outside the publication measurement.
If shutdown cannot be verified, inspect the retained directory before cleanup.

### Keyed snapshot comparison

For non-null keys declared as the primary key in both snapshots, the delta
reader walks two cursors together while the keys match. It validates unchanged
values without serializing them. If the baseline ends first, the remaining
rows are inserts. A missing or differently ordered key switches the rest of
the comparison to indexed lookups and a full pass for new keys. This keeps
the original event order without assuming any particular SQLite scan order.
Tables without a usable key still use the multiset comparison. This optimization
still reads the historical rows and requires no change log or persistent cache.
