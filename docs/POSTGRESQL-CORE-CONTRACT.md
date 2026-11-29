# Integrated business core qualification

`tools/business-core-postgres-contract.mjs` is an importable contract for the
single disposable business laboratory. It opens no PostgreSQL target and starts
no HTTP server. It applies no DDL or READY transition. It must never receive a
production connection or endpoint.

The laboratory bootstrap supplies the exact composed schema and role grants,
then its synthetic fixture generations and READY state. It sets the database
comment to `comenzi-business-disposable-fixture-v1:<dataGeneration>`. The contract
checks that actual comment, `current_database()`, and the application control
row before its first write. Each later write phase checks the owner connection
and admitted application connection against the same database and generation.

## Caller interface

1. Set the Node application selector and private PostgreSQL connection variables
   before loading test exports. `loadBusinessCoreContract(directory)` compiles
   the production modules with their real Node adapters and returns `{core,close}`.
   It uses one ordinary application runtime pool in this test process.
2. Call `prepareCoreFixture({owner,core,expectedDatabase,dataGeneration})`. `owner`
   is the laboratory bootstrap query client. The function creates four fictional
   accounts, three customers, one catalog override, and their sessions. It returns
   `fixture`, including ephemeral credentials; never put that object in public logs.
   Existing fixture rows are not erased. Rows remain for laboratory cleanup.
3. Call `runCoreJsonContract({core})`, then
   `runCorePortfolioContract({owner,core,fixture})` and
   `runCoreStockContract({owner,core,fixture})` sequentially.
4. The common laboratory starts the actual built HTTP application on loopback
   with the same PostgreSQL instance and the three explicit export paths. Its
   immutable `serverBinding` has format `comenzi-business-disposable-http-v1`,
   `origin`, `database`, `dataGeneration`, `engine: postgresql`, actual `pid`,
   `buildSha256`, and `exportRoot`. The bootstrap owns process/build/config
   verification. Call `runCoreHttpContract({owner,core,origin,fixture,exportRoot,
   serverBinding})` after that verification.
5. Retain each result or thrown failure before cleanup. Close the loader in
   `finally`; the common laboratory owns server shutdown and target cleanup.

The Node stock parser worker must have been built by the normal build script.
The export directories must be private and owned by the actual HTTP process user;
the historical inventory uses the same data generation and can have no entries
for a new synthetic instance. No Import Engine queue is used by this contract.

## Behavior verified

The JSON oracle is real `node:sqlite`, including first duplicate keys, nested
members, scalar types, raw container lexemes, membership forms and explicit
refusal of unsafe integers or unsupported REAL-to-TEXT conversion. It compares
the actual PostgreSQL functions through the qualified application driver.

Operational cases execute production queries for agent/global/assigned scope,
dynamic seek parameters, profile revision and address CAS, day-plan membership,
and duplicate visits. The latter proves that a conditional dependent statement
does not overwrite a later-edited plan. Session revocation must reject a
previously captured actor. A real workbook goes through the normal parser and
stock publisher; the exact action receipt must commit atomically with stock, and
reusing a stale preview must write neither stock nor another receipt.

HTTP cases use real sessions and routes: login, denial, catalog/customer scope,
order idempotency and revision conflicts, finalization, durable export objects
and delivered bytes, customer edit CAS, approval list, operational metadata, and
logout. The export check retains both the stored object hash and the actual
delivery transformation. It does not assume repaired delivery bytes equal the
stored object without checking the native transformation.

Compilation and import checks alone are not PostgreSQL qualification. The four
execution result sections remain unverified until the common laboratory runs
them against its actual target and built server.
