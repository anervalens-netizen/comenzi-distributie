# PostgreSQL business reports

PostgreSQL holds the authoritative application, sales, usage and reporting data.
The runtime does not start or seed a database. The owner must publish the exact
ten-schema contract, storage manifest and a nonzero data generation before the
PostgreSQL selector is admitted.

## Report calculations

Existing SQLite report algorithms run against disposable, private files exported
from one PostgreSQL REPEATABLE READ transaction. A projection cannot read the
former authoritative SQLite files. Every row is copied with an explicit storage
contract: int64 stays exact, TEXT retains its spelling, BLOB remains bytes, and
NULL is not replaced. No global PostgreSQL parser changes are used.

Each component is bound to the owner-controlled manifest, database generation and
source revision. Its receipt includes its SHA256 and byte count. A collection is
published by atomic rename only after every component and derived history marker
is checked. Restoring the database requires a new data generation. Changes to the
projection algorithm or its allowlists require a new projection format version.

Tables with a non-null primary key use keyset batches. Other tables use bounded
heap-page ranges and transient CTIDs within the same snapshot. CTIDs are never
stored as business identifiers, cache keys or migration receipts. This preserves
duplicate and NULL rows without OFFSET scans or an artificial row-count limit.
Before fetching row bodies, the server measures logical column byte lengths in
the same snapshot. Fetches use at most 512 rows and a 2 MiB target byte budget.
A single row over 32 MiB is refused before the driver reads its body. The exact
`history.history_references` table has a 64 MiB bound because each row contains
an aggregated historical reference. Its large rows are fetched one at a time.

Application projections omit sessions, password verifiers and account secrets.
Users have an explicit column allowlist. Settings have a fixed business-key and
prefix allowlist. Worker environments contain no database, model or service
credentials. The request supplies its authorized scope afresh, and the source
version is checked after calculation.

The projection directory must be explicit, private and separate from retained
authoritative files. The cache has a 64 GiB bound and must preserve 40 GiB of free
disk. A database advisory lock admits one builder. Unused collections and their
unreferenced components expire after 30 minutes. Workers have bounded queues,
memory and deadlines. At most one long bonus/ranking calculation occupies the two
worker slots.

## Derived history metadata

The partner activity snapshot must be proven to match its history source before
the owner rebinds its metadata after initial copy. Exact data parity is checked
before this documented metadata transformation. The PostgreSQL logical marker
contains the database generation, history epoch and history revision.

A disposable projection adapts that verified marker to its own SQLite inode and
schema marker, so the existing report validation remains meaningful. It refuses
missing or mismatched source markers. Rebinding is never a substitute for
rebuilding a stale derived snapshot.

## Additional CRM storage

`postgresCrmSchema` defines six existing tables and their exact 54 columns. It
keeps text values, raw JSON and original source metadata. Foreign keys are added
and validated after the copy. County overrides are applied by an owner function
with a fixed search path. Ordinary application roles have read access only.

CRM business identifiers are required. PostgreSQL primary keys refuse NULL,
including where SQLite's legacy TEXT PRIMARY KEY syntax technically permitted
it. The all-row source profile must be checked against target constraints before
copy. The loader must report incompatible rows and stop; it must not normalize,
discard or invent identifiers.

## Activation gate

Pure contract tests and compilation do not authorize production cutover. The
release still requires PostgreSQL execution tests, full typed source/target
parity, an independently verified restore, authenticated business report checks,
and the repository review/deployment gates. Keep the production selector on its
current engine until those gates are satisfied.
