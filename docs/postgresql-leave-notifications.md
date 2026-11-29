# PostgreSQL leave, notification and push paths

The existing awaited HTTP entrypoints now supply an explicit `SqlQuery` pair to the application gateway. SQLite selects its original dialect. PostgreSQL uses qualified application tables and numbered parameters. The port adds no pool, initializer, schema mutation, SQL translator or network retry.

## Transaction and authorization behavior

Leave request updates, audit events, immutable signed-document storage and notification inserts remain in one application transaction. An event uses the gateway's explicit `whenPreviousChanged()` dependency; PostgreSQL does not emulate SQLite `changes()`. The mutation checks the current session, actor revision, agent scope, employee profile, HR address and complete current approver set after asynchronous PDF preparation. Concurrent request IDs remain idempotent. Concurrent overlapping submissions and stale decisions refuse without a partial audit or notification.

Notification reads and optional push delivery apply the recipient's current leave/order-approval scope. Mark-read writes retain per-user partner read state. Push registration keeps the atomic subscription cap, endpoint ownership checks and key/version predicates for deleting stale subscriptions. Delivery remains best effort after committed domain work.

PostgreSQL int8 counters and revisions are normalized through `safeSqlInteger` before comparisons or JSON output. No global driver parser is changed. The existing qualified application DDL owns these tables; this change does not duplicate it.

## JSON eligibility

Partner feed text uses the application raw-token parser for the first `company`, `location` and `county` member in `partner_requests.payload`. Duplicate keys retain first-key behavior. `business_json_text` rejects JSON REAL-to-TEXT conversion rather than approximating SQLite formatting. Migration admission must prove that these three selected members do not require that conversion. A storage-class profile of the TEXT payload alone is insufficient. The admission can conservatively inspect all valid payloads; the runtime feed selects confirmed, agent-confirmed rows under current recipient scope.

Frozen order-approval recipients retain the qualified repository's JSON-array-of-string-IDs contract. No general JSONB normalization is introduced.

## Verification and limits

- `tools/test-notification-center.mjs`: native SQLite deduplication, scoped union, pagination, private read state and session/scope revocation.
- `tools/test-push-notifications.mjs`: native SQLite endpoint policy, atomic cap, encryption/VAPID vectors, independent decryption, transport bounds, Node TLS/workerd redirect refusal and sanitized failures. Network endpoints are synthetic.
- `tools/test-leave-repository-async.mjs`: real awaited application gateway over disposable SQLite with int64 transport. Tests concurrent idempotency, full rollback on document failure, revocation between PDF preparation and write, overlap races, optimistic decisions and exact numbered-parameter coverage for every exercised PostgreSQL query.

These tests do not claim PostgreSQL execution. Actual PostgreSQL qualification, complete HTTP integration and deployment remain integration gates. The synthetic PDF stub tests transaction ordering, not PDF rendering. The original PDF tests remain separate.
