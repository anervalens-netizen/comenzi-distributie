# Usage, Manager AI conversations, and billing

These paths use the explicit `BusinessRuntime` PostgreSQL selector. The existing
SQLite runtime remains the default. No migration, database connection, or DDL is
started by importing these modules.

## Transaction APIs

| Module | Contract |
| --- | --- |
| `usage-repository-async.ts` | `UsageRepository(database, schema)` has read/write methods and caller-owned `InTransaction` variants. |
| `usage-store-node.ts` | PostgreSQL auth events are best effort, with at most one operation in flight and no queue. Busy/failure counters are observable. Pulses await their own result. `drainUsageWrites()` waits for the current operation. |
| `manager-ai-chat-repository-async.ts` | `aiChatTransaction(tx, schema)` and asynchronous conversation/run/artifact methods accept the caller's transaction. No database or runtime singleton import. |
| `manager-ai-chat-store.ts` | `withAiAccount` checks session, active manager, profile, scope, and expiry before and after the operation in one transaction. PostgreSQL uses the shared writer lock. |
| `manager-ai-billing-repository-async.ts` | `postgresBillingSnapshot(tx, schemas)` reads history and its logical generation from one snapshot. Records use 256-row keyset pages. `readBillingCards` preserves customer authorization and first JSON key semantics. |

The conversation caller awaits every store operation. Model calls remain outside
transactions. A failed terminal write rolls back its message, attachments,
presentation, run state, and event together. Concurrent duplicate submissions
remain idempotent. Existing lease, effort, run-count, artifact, and message limits
remain in effect.

Billing shares its accumulation rules between SQLite and PostgreSQL. PostgreSQL
generation comes from `readHistoryGeneration`, including the control data UUID
and history epoch/revision; it does not depend on a database file's timestamps.
Customer payloads remain raw text. First duplicate keys, native JSON scalar
types, embedded membership values, and the distinction between direct JSON
equality and TEXT-affinity joins are preserved. No JSONB conversion is used.

## Empty-target DDL contract

`postgresUsageSchema(options)` and `postgresManagerChatSchema(options)` return
pure plans with `createStatements`, `triggerStatements`, and `activateStatements`.
Options name the schema and the owner, reader, and writer roles explicitly. Chat
requires the already prepared application authority schema.

The owner creates the target, copies all four usage and eight chat tables, and
then executes activation in a transaction. The ten chat foreign keys are added
and validated after the copy, before runtime grants. No trigger disabling or
replication-role bypass is used. The plans require no sequences: identifiers are
UUIDs supplied by the application; ordinals and event numbers use the shared
writer lock. Usage/chat need no revision triggers, so `triggerStatements` is
empty. `usage_meta.since` is copied exactly and is read-only to application roles.

Types are explicit: text with C collation, bytea for artifacts, and bigint for
integer fields with the application's safe-integer bounds. The loader must
reject null primary keys, incompatible storage classes, invalid UTF-8/NUL, and
out-of-range integers before activation. Attachment and event JSON shapes are
validated. Existing indexes, partial uniqueness for active runs, and foreign-key
delete behavior follow the native migrations. Activation rejects unexpected
table owners, grants, grant options, and column ACLs.

## Verification and integration limits

Synthetic tests exercise native SQLite regression behavior, concurrent
deduplication, whole-transaction rollback, stop idempotency, owner isolation,
event sequence, JSON lexical/type parity, 600-row billing pagination, scoped
membership, and bounded usage admission. The DDL contract test compares every
chat foreign key with the native SQLite schema. TypeScript checks cover the full
source tree.

These tests do not claim execution against PostgreSQL. The combined business
migration still needs actual PostgreSQL DDL/load/ACL, behavior, concurrency, and
deployment qualification. Billing depends on the common `business-history.ts`
and `business-sql.ts` modules; report analysis has a separate projection path.
The server bundle must provide the `pg` Node dependency without a synchronous
database compatibility layer.
