# Pure business differential adapter

This source-only adapter compares two exact implementations of billing-period
selection and partner-activity indicators. It reuses the unchanged shared
comparator from `anervalens-netizen/astancu-website` commit
`b72a41e148992bd831b49b2fe2305e8c29df4dcd`; the vendor manifest binds its bytes.

The source closure is exactly `lib/partner-billing-period.ts` and
`lib/partner-sales-health.ts`. Type-only snapshot imports disappear during
Node's TypeScript transform. Application initialization, stores, SDKs and
business persistence are not loaded.

## Contract and corpus

Forty-six wholly synthetic cases cover:

- accepted/invalid period syntax, explicit missing history, known positive years;
- 90/365-day boundaries, future dates, movement versus billing dates;
- selection order and missing snapshot rows;
- regular, overdue and inactive thresholds on a fixed weekly billing series;
- source coverage date versus wall date, stale and incomplete-history suppression;
- repeated days, net cancellations, future rows, reactivation and seasonality;
- invalid dates, fractional cents and invalid rule/sample settings.

Expected business outcomes are fixed in the corpus. An independent checker
recomputes net positive billing dates from original inputs with integer arithmetic,
checks the source-clock boundary and conservative alert eligibility, and confirms
that incomplete history cannot establish new/reactivated activity. It does not
derive correctness from candidate-returned flags.

The JSON adapter represents a missing snapshot row as `null`, converted to
`undefined` only at the pure function boundary. Snapshot rows are explicit
unique `[id,row]` pairs converted to a realm-local Map. The adapter preserves
input order, missing-versus-null output, numeric types and declared domain error
codes. Unexpected errors, non-finite results, undefined array entries or invalid
execution are failures, not a compatible empty result.

This is a bounded correctness contract for these helpers. It does not certify
authenticated reporting, customer identity reconciliation, import persistence,
all possible monetary magnitudes, database migration or production health.
Import/parser adapters and transaction parity require their own reviewed scopes.

## Run

Python 3.12 or later and Node 24 suffice; no package installation or database is
required.

```sh
python3 -I -B -m unittest discover -s tools/business-differential -p 'test_*.py' -v
python3 tools/business-differential/run.py --baseline /path/to/baseline \
  --candidate /path/to/candidate --output /path/to/private-report.json
```

Exit 0 requires parity and both independent invariant sets. Exit 1 reports
differences or invariant failures. Exit 2 means incomplete/invalid execution.
Reports retain source, corpus and controller hashes, case IDs and payload-free
difference fingerprints. File output is atomic with mode 0600.

For a writable report destination, both CLIs replace an existing report with a
payload-free error document when a manifest is invalid or an ordinary controller
exception occurs. Report writing uses only the standard library and never
reloads rejected code. Check the exit status as well as the report: a filesystem
write failure can prevent replacement.

Twenty-two harness regressions cover equal-but-wrong revisions, independent net
billing checks, forbidden imports, non-finite/undefined values, timeouts, invalid
source/corpus, candidate verifier substitution and exact Git identities.

## Isolation and trust

Each revision runs in a fresh process with a minimal environment, output bound
and timeout. The Python shim replaces its process with the fixed Node adapter.
The source runs in a VM realm without filesystem/network APIs, with all runtime
imports refused and string/Wasm code generation disabled. Input objects are
created inside that realm. These are best-effort effect guards, **not an OS
security sandbox for hostile code**; use reviewed source and isolated execution.

The controller snapshots and hashes regular, bounded source files and checks
their identities again afterward. Candidate adapter/corpus files are never
loaded by the trusted comparator.

## CI integration

The proposed hosted workflow runs candidate harness regressions separately,
then extracts the controller/corpus from the exact base commit. `ci.py` verifies
those bytes and reads exact baseline/candidate Git blobs.

These are two distinct checks. Candidate harness tests exercise proposed tooling;
the parity job uses the previously merged controller so a candidate cannot
redefine its own oracle or reduce its own corpus. A parity pass alone does not
qualify proposed controller or corpus changes. Those changes need their own
reviewed harness tests and exact-commit qualification. After they merge, later
pull requests use the updated base controller. The report records which
controller, corpus and source identities actually ran.

A candidate that accepts fractional cents fails the integer-amount invariant
without aborting the other cases. Unexpected checker shape errors become a
failed per-case check; they do not erase the remaining comparison results.

Only introduction from
`c2e1795c3c56e391a961ddfaf290c3cf74703b9b` permits
`candidate_bootstrap`; the controller and corpus must still match the exact
candidate Git blobs. Partial baseline bundles and uncommitted control changes
are errors. Both workflow branches extract immutable Git content, including
bootstrap, so candidate tests cannot substitute a reduced working-tree corpus.
Later missing baseline controllers fail. If the integration base advances before
introduction, explicitly review and qualify that new bootstrap identity.
No automatic difference acceptance exists.

Integrate this tooling only through the normal source review and CI process,
coordinated with any active business-storage migration. The adapter itself
requires no production selector, database, service or runtime activation.
