# Auxiliary business PostgreSQL contract

`tools/business-aux-postgres-contract.mjs` exports `runAuxiliaryPostgresContract({owner,core,fixture,directory,onProgress?})`.
It runs only against the shared disposable laboratory. It never creates a database, role, schema, READY marker, HTTP server or application pool.

Load `business-integration-postgres-entry.ts` through `loadBusinessCoreContract`. This entry combines the existing core and Sales exports with `core.aux`. All application functions share the same bundled `getBusinessRuntime` instance. The laboratory supplies its dedicated owner connection and the result of `prepareCoreFixture`. `directory` is the absolute path to this integrated source checkout.

Before each domain, the contract verifies the exact database name, nonzero generation, disposable database comment, READY row and the actual application connection's database/generation. Every mutation is synthetic. The lab retains those rows for its evidence and removes its own database at closeout.

The domains run sequentially:

| Domain | Actual PostgreSQL behavior checked |
| --- | --- |
| Usage | SQLite repository parity for pulse/auth/throttle/closed state, duplicate concurrent pulses, outer transaction rollback, detail scope, one pending write with a held application writer lock and observable busy/failure results. The isolated usage stream preserves pre-existing core HTTP events. |
| Chat | Real manager session and portfolio authority, concurrent submission deduplication, conflicting submission refusal, complete terminal rollback, first JSON member and typed partial text, event sequence, owner isolation, binary artifacts, idempotent removal and post-write session revocation. No model call runs. |
| Billing | Actual scoped customers, global franchise ambiguity, 257 rows across the native keyset boundary, null values, safe integer conversion, explicit row budget and one logical generation snapshot. The fixture selects an explicit history reference; it does not rewrite `current_reference`. |
| Leave and notifications | Native profile trigger, real PDF creation and digest, document uniqueness failure after domain writes with complete rollback, concurrent duplicate creation and overlap refusal, optimistic approval, recipient isolation and private legacy read state. |
| Push storage | Native endpoint policy, passive refresh, unchanged refresh, key rotation, ownership, concurrent cap of ten and revoked-session refusal. A fresh synthetic recipient has no notification, cannot match earlier queued alerts, and all its endpoints are removed. No delivery API is called. |

The usage oracle is the same asynchronous repository executed on SQLite using the original SQLite DDL. Earlier native-facade parity remains a separate qualification; this contract does not relabel it as a new PostgreSQL result. Billing keyset rows are checked independently against the exact synthetic input values. Shared JSON/storage/import tests remain owned by the core and storage contracts.

Source-only compilation and import must report `postgresql_execution_verified:false`. An actual result is returned only after every PostgreSQL assertion passes. Any thrown assertion or database error remains a failed laboratory run. The contract has no retry or fallback to an authoritative SQLite runtime.
