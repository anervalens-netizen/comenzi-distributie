# Business migration data contract

These tools prepare and verify an explicit ten-schema migration. They do not
switch the application, make a database ready, grant roles, or replace the
established recovery backup. Generated evidence and actual schema SQL are private
installation data. Do not commit generated files.

## Metadata and type eligibility

`catalog_metadata.py` uses the existing source-path/publication-lock checks and
reads SQLite schema, index, foreign-key and sequence metadata. An SQLite
authorizer rejects business-table reads and writes. It stores each catalog in a
new private directory and explicitly reports that the ten observations are not a
coherent data snapshot. It does not infer row counts or actual storage types.

`business_manifest.storage_manifest()` produces
`comenzi-business-storage-v1`: the ten ordered schema keys, complete table and
column declarations, primary keys, and original SQLite table/index/view/trigger
SQL. SQLite SQL is evidence and disposable projection DDL, never a PostgreSQL SQL
translation. Unknown affinities, hidden/generated columns and missing derived
schemas require an explicit domain contract.

The existing `sqlite_migration.py snapshot` remains the capture boundary. The
final input must be a full, quiescent capture after writer fencing. A private
`business_manifest.py` profile scans this sealed input once and reports actual
storage-class counts per column, exact typed fingerprints and large tables with
no non-null declared primary key. It refuses loss of NUL text, non-finite real or
unsupported values. Declared affinity is not treated as proof of stored types.

The storage manifest hash is SHA-256 of compact, UTF-8, recursively key-sorted
JSON without a final newline. A published JSON evidence file has one final
newline and therefore a separate file checksum. The owner must store the exact
canonical string in `application.business_storage_manifest`.

Twelve known reporting columns have no SQLite type declaration. Their explicit
`comenzi-business-column-contract-v1` maps only the reviewed identifiers to
integer or text and binds the original catalog and PostgreSQL builder. All-row
storage-class verification is mandatory, even when a table is empty; a missing
policy or an added undeclared column refuses. Mixed or incompatible values are
reported as counts without conversion. The original SQLite DDL remains exact.
Catalog schema hashes exclude mutable sequence counters; the final source
profile captures every sequence value separately as a decimal string.

## Typed pipe

`business_wire.py export` reads only the sealed input and a pinned successful
typed profile. It verifies snapshot file checksums and metadata before and after
streaming. A separately pinned load order may reorder tables only as an exact
bijection of the manifest. It does not remove tables or change columns.

Cells are explicit tagged arrays:

| Tag | Payload |
| --- | --- |
| `n` | No payload; SQL NULL |
| `i` | Canonical signed int64 decimal string |
| `r` | Sixteen lowercase hex digits of the big-endian IEEE-754 double |
| `t` | Canonical base64 of exact UTF-8 text |
| `b` | Canonical base64 of raw bytes |

Base64 keeps line framing independent of business values. A row is limited to
32 MiB in the native length-prefixed encoding and a wire line to 48 MiB. The
anonymous pipe is the only business-row transport; no row-value spool or log is
created. Source and target consumers must apply backpressure and finite process
and query deadlines.

`business_pg_wire.mjs` exports `parameter`, `pgCell`, `validatePgFields`, `events`
and `canonicalJson`. Conversions are per-column and do not install a global `pg`
parser. PostgreSQL int8 stays a decimal string. Target int2/int4 must be safe
integer numbers, real must be float8, text must be native text, and bytes must be
bytea. Incorrect types, unsafe parser values or changed column order refuse.

`business_wire.py fingerprint` accepts target rows in manifest order. It uses the
original native row encoder and external digest-sort algorithm, preserving row
multiplicity and exact storage classes. Only row hashes reach temporary sort
files. Actual table evidence is persisted before comparison, including ordinary
mismatches. Every table and a complete EOF are required. An exact data match is
not an application, ACL, transaction, derived-rebuild, recovery or cutover pass.

## Load phases

The loader must consume reviewed explicit PostgreSQL DDL, preserve the original
106 business tables, and create migration controls separately. Initial loading
must not fire runtime revision triggers. Existing immediate foreign keys require
a valid parent-first table order; new foreign keys are explicitly added and
validated after copying. There is no generic SQL translator, trigger disable or
`session_replication_role` bypass.

Sequence state includes the original SQLite sequence high-water mark as well as
copied IDs. Rebuild and compare derived databases against their new logical
source generations. Keep the runtime control row in `loading` until integrated
behavior, authorization, backup/restore and final cutover gates pass. A failed
attempt keeps its original evidence and requires explicit reconciliation; it is
not replayed or relabeled successful.

## Synthetic verification

From this directory:

```sh
python3 -B -W error::ResourceWarning -m unittest -v test_business_manifest.py test_business_wire.py
node --test test_business_pg_wire.mjs
```

The fixtures verify complete scope, native fingerprint equality, exact integer,
real, text and binary handling, duplicate rows, explicit type refusals, immutable
source checks, incomplete/foreign framing, and persistence of actual mismatch
evidence. They do not execute PostgreSQL or certify production data.
