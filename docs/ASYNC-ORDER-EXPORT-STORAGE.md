# Durable order export storage — prepared Node implementation

## Scope and activation status

This slice prepares the filesystem implementation of the existing
`OrderExportLifecycle`. The application must call
`NodeOrderExportStorage.finalize()`; its internal lifecycle must not be exposed
as an arbitrary-key HTTP API. Routes, runtime selection, the deployed service,
database builders and the frozen finalization repository remain unchanged.

The baseline is `39e2a9225bad434dedcf0b9f559ddc406d06df2d`. This is a normal
integration of previously qualified repository components. Component proofs
are not a full application cutover proof. This slice has no PostgreSQL
execution or production wiring. A new source validation receipt must name the
exact files it executed; a successful native case block does not change an
overall failed validation receipt into a pass.

New files:

- `lib/order-export-storage-node.ts`: private durable storage, recovery and authorized reads.
- `lib/order-export-renderer.ts`: immutable input binding around the existing Excel generators.
- `tools/order-export-storage-contract.mjs`: native SQLite and filesystem contract.
- `tools/test-order-export-storage.mjs`: bounded process interruption driver.
- This document: scope, recovery decisions and remaining application dependencies.

## Durable boundary and recovery

The finalizer performs the existing authority, revision, catalog, customer,
weekly limit, serial and approval checks. This adapter does not duplicate or
replace those decisions.

| Step | Durable evidence | Failure behavior |
| --- | --- | --- |
| Begin | Private operation directory and `intent.json` after file/directory fsync | Incomplete or uncertain begin is retained; no blind retry |
| Render | `stage-intent.json` binds exact final-order JSON, catalog digest, template hashes, output digest and length | Rendering failure leaves the authoritative database unchanged |
| Stage | Immutable `object.xlsx`, then `staged.json` after fsync | The object remains private and cannot be downloaded without a matching finalized database row and committed settlement |
| Business commit | Existing finalizer transaction on the original adapter | Unknown COMMIT is not retried or compensated automatically |
| Settle | `settled.json` records the acknowledged or reconciled disposition | A committed settlement is terminal |
| Known discard | Exact byte identity, unlink, directory fsync and `discarded.json` | Unknown bytes are retained; only this operation's unreferenced object can be removed |

A per-operation Linux `flock` stays held from begin until the wrapper's
`finally`, including gaps between database transactions. The short helper
inherits the parent's open file description. Its exit does not release the
parent's lock. Process death releases the lock; lock files are never unlinked.

`reconcile(operationId)` first obtains that exact operation lock. Its SELECTs
then run inside `database.write()`, using the existing common writer lock.
This is deliberate: an ordinary snapshot taken while a COMMIT is still
settling could wrongly classify the object as unreferenced. Reconciliation
does not issue application INSERT, UPDATE or DELETE statements and does not
replay rendering or finalization.

The classification compares the exact payload text, referenced key, final
revision, immutable order columns, timestamp and staged-byte digest. A
different concurrent finalization preserves the winner and discards only the
loser's proven unreferenced object. A subsequent database rewrite cannot turn
an already committed operation into a rollback.

A `stand_client` order has no Excel object. Its database row does not retain an
export operation identifier. An unknown COMMIT that matches that final row is
therefore reported as `finalized_without_object`; the implementation does not
invent attribution to one of two indistinguishable operations.

## Filesystem and capacity assumptions

The configured root must already be an absolute canonical directory owned by
the service UID, without group/other access or symlink ancestors. Operation
and lock directories are private. File access uses directory FDs, no-follow
opens and inode reattestation. Files must be regular, singly linked and private.
Existing journal/object names are never overwritten. Temporary writes are
fsynced and published by an exclusive same-filesystem hard link; unknown
temporary evidence is retained. The seven SIGKILL tests occur at the named
post-fsync observer points. They do not cover every instruction inside a
filesystem syscall sequence. A death after link publication but before removal
of the temporary link can leave a file with two links. The singly-linked-file
guard then refuses normal reads and reconciliation. That state requires
explicit identity-bound inspection; this adapter does not automatically delete
the second link or claim recovery from every possible crash instruction.

The prepared profile is Linux with a protected absolute `flock` executable.
It rejects known NFS, CIFS, SMB and FUSE filesystem types. Runtime qualification
must still bind the actual filesystem, mount, service UID, executable and
backup/restore behavior. The adapter does not claim qualification of every
filesystem merely because its type is not on the exclusion list.

Default object limit is 32 MiB, with a configurable maximum of 64 MiB.
JSON member reads are bounded at 4 MiB. Staging reserves another object budget,
two JSON budgets and 40 GiB of free storage. Tests use an explicit zero reserve
inside their owned temporary root. A compressed-output bound is not a peak
memory bound for ZIP rendering; actual template/runtime capacity remains a
separate deployment gate.

This protects against accidental or untrusted-path substitution. Code running
as the same trusted service UID can still damage its own storage; such
alterations must lead to refusal and retained evidence, not an invented
recovery result.

## Rendering and authorized downloads

The renderer calls the unchanged `simExport`, `combinedExport` and
`templateExport` functions. It copies and hashes the supplied template bytes
and seed layout. Current catalog products come from the finalizer's existing
transaction snapshot. Seed source rows and current catalog filtering follow
the original route. Customer stand orders remain without an Excel file.

`readFinalized()` checks the actual session, active user, existing manager-only
password-change restriction and order access in one read transaction.
National-manager read semantics match the existing draft reader. It rejects
draft/deleted orders and invalid IDs before arbitrary storage access.
A staged object requires an exact committed journal and finalized-row binding.
The unchanged `repairOrderExport` remains the final read transformation.

Existing exports are not guessed from filenames. They require a separate
private historical root and immutable per-key inventory of byte length,
SHA-256 and exact payload SHA-256. The row must reference a key belonging to
that order. An incomplete new operation never falls back to historical files.
The caller must create that inventory from a consistent migration snapshot;
this slice does not scan or adopt the production file store.

## Native qualification contract

The driver uses actual SQLite transactions, the production repository
implementations and real private files. It creates synthetic users, customers,
products and resources. Its source inputs are hashed before and after execution.
It does not use a production database, copied task queue or email recipient.

The 51 case identifiers cover:

- Five order kinds, unchanged Excel XML/member order, input copies and template identity.
- Lost begin/stage/object/staging acknowledgements, unknown COMMIT and lost settlement.
- Seven actual SIGKILL points: begin, stage intent, object, staged, inside UPDATE, after COMMIT and settled.
- Three controlled child-process pauses for lock exclusion, a concurrent winner and authority revocation.
- Unknown bytes, payload/column rewrites and committed-settlement protection.
- Session, scope, expiry, active status, manager password change and malformed order identifiers.
- Symlink, hardlink, mode, root replacement, incomplete journal and capacity refusal.
- Exact historical inventory requirements and unchanged stored business rows during recovery.

The XML oracle compares ordered uncompressed XLSX member names, bytes and
digests against the unchanged generators. ZIP timestamp metadata is not a
business equality assertion. The synthetic oracle is not evidence that
installed private templates were tested. A separate private template receipt
must bind the actual asset bytes, source metadata and exact source revision.
It must never be committed with business assets.

The child driver has bounded output and lifetime, verifies its own bundle and
path boundaries, and waits for its children to terminate before deleting only
its own synthetic fixture directory. Earlier failed validation receipts remain
failed. Native SQLite success is not PostgreSQL success.

## Remaining application closure

The following inventory is source-backed at the baseline above. Static SQL
matches are candidates, not independent business features or a complete
transitive runtime proof. The runtime alias table in `vite.config.ts` must be
included; direct import traversal alone misses the `#mobiup-*` Node backends.

| Area | Existing sources / interfaces | Remaining activation work |
| --- | --- | --- |
| Authority, sessions, draft/list orders, settings, catalog/customer reads and user counts | Prepared async repositories and existing component contracts | Integrate all callsites only after the whole application dependency closure is ported; retain source eligibility, collation, JSON and generation gates |
| Finalization, approvals and weekly limits | `order-finalization-repository-async.ts`, `order-limit-repository-async.ts`, `order-limits-server.ts` | Reuse the existing prepared port; do not create a second approval authority |
| Export persistence | `exports.ts`, `order-workbook.ts`, `export-cleanup.ts`, runtime file API and export/finalize routes | This adapter; PostgreSQL integration, historical file inventory, endpoint wiring and native recovery qualification remain separate |
| Customers and catalog mutation | `client-import-server.ts`, `catalog.ts`, customer/partner triggers and projections | Complete customer writer/import work in its separate owner branch; catalog mutations and product-photo storage still need a closed transaction/file contract |
| Partner workflows and notifications | `partner-requests.ts`, `partner-portfolio.ts`, `partner-planning.ts`, `partner-mail.ts`, `push-notifications.ts` | Compose customer primitives, authorization, atomic workflow updates and explicit post-commit delivery; never activate copied channels |
| Inventory, stock, transfers and leave | `inventory-server.ts`, `stock-server.ts`, `transfer-server.ts`, `leave-server.ts` | Port their SQL/CAS/generation and file/import closures; prepared order repositories do not cover these routes |
| Sales, historical imports and usage | `sales-store.ts`, `sales-server.ts`, `import-engine-sales.ts`, `client-history-import-*`, `historical-sales.ts`, `usage-store-node.ts` | Preserve import authority and generation consistency across stores; do not nest independent PostgreSQL transactions or silently retain a SQLite business authority |
| Activation/operator reports and verification | `activation-store-node.ts`, `activation-distribution-node.ts`, `sim-verification*-node.ts`, Vodafone/Digi modules | Port native report SQL, source selection, cache and ledger dependencies with exact output/order oracles |
| Derived snapshots and analytics | `partner-activity-*`, `partner-detail-snapshot.ts`, `partner-sales-store.ts`, `revenue-reconciliation-snapshot.ts`, commercial-focus/Vodafone-focus and manager-AI modules | Preserve source generations, derived publication boundaries and read authorization; native cache/SQLite locking is not replaced by a repository selector |
| Runtime, jobs and recovery | `runtime-node.ts`, alias-selected Node stores, Python import/report/publish scripts, backup/restore helpers | Complete schema/data/file migration, writer fencing, recovery, operational collection and verified deployment |

The database scope remains the eight authoritative stores (application, sales,
usage, history, Vodafone ledger/report and Digi ledger/report) plus two derived
stores (partner activity and Vodafone focus). The inventory identified 40
direct SQLite import/open/type candidate modules among the inspected runtime
closure, including the intentional SQLite adapter. That count is not a
percentage-complete migration metric. Python workers, dynamic aliases and
cross-store publication require their own closure evidence.

One concrete importer risk is already visible: the legacy sales path holds
application SQLite authority while opening a separate sales writer. The
PostgreSQL adapter explicitly rejects nested transactions, even through another
DSN. A future importer slice must define and qualify an authorized common
transaction and role design; it must not remove that safeguard to imitate the
old call stack.
