# PostgreSQL position accuracy storage

`application.partner_profiles.position_accuracy` is the single mixed-storage
boundary in the business storage manifest. Its source affinity remains `real`;
the manifest additionally requires `storageCodec: 'sqlite-real-text-json-v1'`
and `nullable: true`. The codec is not valid on another schema, table or column.

SQLite retains the established quality labels as TEXT even though the column
has REAL affinity. Its application reader deliberately treats those labels as
non-numeric accuracy. Quality comes from `position_metadata`; it is a separate
field. Replacing a label with NULL during transfer would lose source data.

## Target domain

PostgreSQL uses `json` (OID 114), with this bounded domain:

| Native SQLite value | PostgreSQL storage | Application value |
| --- | --- | --- |
| NULL | SQL NULL | `null` |
| Finite REAL greater than or equal to zero | JSON number | JavaScript number |
| `address` | JSON string | Original string |
| `address_approximate` | JSON string | Original string |
| `locality_approximate` | JSON string | Original string |
| `street_approximate` | JSON string | Original string |

JSON null, booleans, arrays, objects, other strings, negative numbers and
non-finite numbers are refused. The numeric CHECK first verifies that the
JSON number can be read as float8 before casting. This also bounds large
exponents. PostgreSQL emits NaN and infinities as JSON strings from `to_json`;
the closed string domain refuses them.

The transfer codec must encode only this column. TEXT uses its exact JSON
string representation; REAL uses a finite, round-trippable numeric
representation; NULL remains a SQL null parameter. The PostgreSQL wire
decoder must return the original number/string/NULL category. No global type
parser or generic SQL translation changes.

## Runtime and trigger behavior

The PostgreSQL partner writer binds numeric accuracy with
`to_json($7::float8)`. The HTTP contract remains finite nonnegative number or
NULL; it does not grant users a new way to write legacy labels.

`portfolioRowView` keeps its explicit number/finite/nonnegative check. A stored
legacy string therefore remains `positionAccuracy: null` in the HTTP response,
with quality read independently from the existing metadata. A normal contact
edit may write NULL, exactly as the SQLite writer does; transfer does not
perform such an edit.

Profile dirty-generation triggers do not compare whole JSON rows. The
address-change trigger sets accuracy and the other position fields to SQL
NULL. Those trigger bodies, privileges and source-revision behavior remain
unchanged. Queries never introduce equality, sorting or DISTINCT on this JSON
column.

## Qualification

`tools/test-customer-accuracy.mjs` runs a native SQLite affinity oracle, including
the four labels, NULL and finite numeric extremes. The existing native
Customer storage contract retains all of its assertions.

`runCustomerAccuracyPostgresContract({owner, core, fixture})`, exported from
`tools/customer-accuracy-contract.mjs`, runs only in the caller's existing,
explicitly marked disposable laboratory. It requires the qualified READY
generation and OID 114. It compares native values and storage categories,
checks refusals and unchanged generations, exercises the real partner writer,
and verifies the native address-reset trigger. It creates no database, role,
schema, server or selector. Successful source checks do not replace this
actual PostgreSQL qualification or the complete transfer parity proof.
