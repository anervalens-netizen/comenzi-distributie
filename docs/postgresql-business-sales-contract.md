# Sales application contract

These tests operate only on the shared disposable laboratory. They do not create
PostgreSQL, roles, schemas, an HTTP listener or a production selector. The
bootstrap owns the exact schema plan, ACL and READY transition.

## Shared entry and order

Set the application/importer URLs, expected database and fixture data directory
before importing the bundle. Load it once:

```js
const loaded = await loadBusinessCoreContract(sourceRoot,
  'business-integration-postgres-entry.ts');
const core = loaded.core;
```

The entry shares one application runtime across core, Sales and `core.aux`.
The importer uses the separate, bounded import capability; ordinary application
credentials remain read-only on Sales. Always call `loaded.close()` in `finally`.

The laboratory creates the database comment
`comenzi-business-disposable-fixture-v1:<dataGeneration>` and the matching READY
control row. `prepareCoreFixture` supplies synthetic accounts and sessions.
Its returned object contains credentials and must stay in private evidence.

Run Sales before other scenarios write Sales. The fixture must have no imports
and a revision of zero. Create the native oracle with
`loadNativeSalesOracle(sourceRoot)`, then call:

```js
await runBusinessSalesPostgresContract({owner, core, fixture,
  oracle: oracle.api, archiveRoot: process.env.MOBIUP_DATA_DIR});
```

`owner` is the same bounded laboratory owner connection used by core. The test
retains its synthetic Sales data and archives for the laboratory's evidence and
cleanup. `oracle.close()` removes only its own temporary SQLite database and
source archives. Do not print fixture credentials or connection URLs.

## Evidence and limits

The oracle extracts the unchanged native declarations from `sales-store.ts` and
records that file's SHA256. Its SQLite environment and directory are private to
the oracle; it does not alter process-global environment variables. The shared
cases compare the native implementation with the asynchronous repository:

- complete row values, duplicate multiplicity and signed returns;
- current/latest typed metadata, import audit rows and action receipts;
- coverage, input order, corrections and affected sites;
- stale revision/mapping, explicit regression and historical acknowledgements;
- idempotent source imports and duplicate action refusal.

Only independent `importedAt` observations are compared after validating each
as an exact ISO timestamp. Integer conversion in raw snapshots is restricted
to declared integer columns. Observable repository responses retain their
actual types, so a PostgreSQL int8 string in `current` or `latest` fails.

The PostgreSQL section also exercises the actual import wrapper and capability:
application write denial, invalid-session denial, owner-injected revocation
after staged row writes, and repair of an audited archive without a new
revision. The injected revocation is a laboratory fault, not an application
writer bypass. Unknown COMMIT fault injection is explicitly not claimed here.

`node tools/test-business-sales-native.mjs` checks the shared cases against a
second native SQLite fixture through the real asynchronous adapter. It does
not qualify PostgreSQL. `BUSINESS_SALES_SOURCE_ROOT` may select an integration
checkout for source reads; the runner's generated modules and databases stay
inside its temporary directory.
