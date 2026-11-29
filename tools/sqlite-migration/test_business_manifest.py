"""Wholly synthetic schema/type/fingerprint regression tests; no PostgreSQL."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest

import business_manifest as contract
import sqlite_migration as native
from test_sqlite_migration import fixture, REVISION


class BusinessManifestTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.data = fixture(self.root)

    def capture(self):
        self.snapshot = self.root / "captured"
        document = native.snapshot(self.data, None, self.snapshot, REVISION,
                                   max_bytes=128 * 1024 ** 2, min_free_bytes=0)
        return document

    def profile(self, document):
        count = sum(len(row["catalog"]["tables"]) for row in document["databases"].values())
        return contract.profile_snapshot(self.snapshot, expected_manifest_sha256=native.digest(self.snapshot / "manifest.json"),
                                         expected_table_count=count, chunk_rows=2, min_free_bytes=0)

    def test_complete_scope_matches_original_fingerprints_without_row_values(self):
        document = self.capture()
        actual = self.profile(document)
        original = native.fingerprint(self.snapshot, chunk_rows=2, min_free_bytes=0)
        self.assertTrue(actual["type_eligible"])
        self.assertEqual([s["key"] for s in actual["manifest"]["schemas"]], list(contract.KEYS))
        for key, record in original["databases"].items():
            for table, expected in record["tables"].items():
                found = actual["tables"][key][table]
                self.assertEqual({k: found[k] for k in expected}, expected)
        raw = json.dumps(actual)
        self.assertNotIn("generic-hash", raw)
        self.assertNotIn("generic-provider", raw)
        self.assertFalse(actual["business_rows_in_output"])
        self.assertFalse(actual["postgresql_schema_qualified"])
        self.assertFalse(actual["production_cutover_ready"])
        self.assertEqual(list(self.snapshot.glob(".business-type-hashes-*")), [])

    def test_exact_typed_multiset_matches_native_with_duplicates_and_binary(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE values_table(n INTEGER,r REAL,t TEXT,b BLOB)")
            values = [(None, None, None, None), (9223372036854775807, 1.25, "001\né", b"\x00\xff"),
                      (-9223372036854775808, -0.5, "1e3", b""), (9223372036854775807, 1.25, "001\né", b"\x00\xff")]
            db.executemany("INSERT INTO values_table VALUES(?,?,?,?)", values)
            columns = [{"name": n} for n in ("n", "r", "t", "b")]
            expected = native.sorted_row_fingerprint(db, "values_table", self.root, chunk_rows=1,
                                                     deadline=time.monotonic() + 20, min_free_bytes=0)
            reducer = contract.TypedFingerprint(columns, self.root, chunk_rows=1,
                                                 deadline=time.monotonic() + 20, min_free_bytes=0)
            for row in reversed(values):
                reducer.add(row)
            actual = reducer.finish()
            self.assertEqual({k: actual[k] for k in expected}, expected)
            self.assertEqual(actual["rows"], 4)
            self.assertEqual(actual["storage_classes"]["n"], {"null": 1, "integer": 3, "real": 0, "text": 0, "blob": 0})
            self.assertEqual(list(self.root.glob("*.hashes")), [])

    def test_integer_primary_key_alias_and_nullable_primary_keys_remain_distinct(self):
        with closing(sqlite3.connect(self.data / "mobiup.sqlite")) as db:
            db.executescript("CREATE TABLE nullable_text(id TEXT PRIMARY KEY); CREATE TABLE descending(id INTEGER PRIMARY KEY DESC); CREATE TABLE strict_key(id INTEGER PRIMARY KEY) WITHOUT ROWID;")
        manifest = contract.storage_manifest(self.capture())
        tables = {table["name"]: table for table in manifest["schemas"][0]["tables"]}
        self.assertFalse(tables["sample"]["columns"][0]["nullable"])
        self.assertTrue(tables["nullable_text"]["columns"][0]["nullable"])
        self.assertTrue(tables["descending"]["columns"][0]["nullable"])
        self.assertFalse(tables["strict_key"]["columns"][0]["nullable"])

    def test_mixed_storage_type_is_reported_and_never_normalized(self):
        with closing(sqlite3.connect(self.data / "mobiup.sqlite")) as db:
            db.execute("INSERT INTO sample(id,value) VALUES(2,?)", (b"not text",))
            db.commit()
        result = self.profile(self.capture())
        self.assertFalse(result["type_eligible"])
        self.assertEqual(result["blockers"], [{"schema": "application", "table": "sample", "column": "value",
                         "reason": "stored_type_or_nullability_differs", "counts": {"null": 0, "integer": 0, "real": 0, "text": 1, "blob": 1},
                         "declared_affinity": "text"}])

    def test_snapshot_mutation_refuses_and_leaves_no_owned_scratch(self):
        document = self.capture()
        with closing(sqlite3.connect(self.snapshot / "application.sqlite")) as db:
            db.execute("UPDATE sample SET value='changed'")
            db.commit()
        with self.assertRaisesRegex(native.MigrationError, "checksum differs"):
            self.profile(document)
        self.assertEqual(list(self.snapshot.glob(".business-type-hashes-*")), [])

    def test_unsupported_schema_and_values_are_explicit_refusals(self):
        for value in ["DECIMAL(12,2)", "BOOLEAN", "DATE"]:
            with self.assertRaises(native.MigrationError):
                contract.affinity(value)
        for value in ["a\x00b", float("nan"), float("inf"), 2 ** 63, True]:
            with self.assertRaises(native.MigrationError):
                contract.storage_type(value)
        document = self.capture()
        document["databases"]["partner_activity"] = {"kind": "derived", "status": "missing_rebuild_required"}
        with self.assertRaisesRegex(native.MigrationError, "Missing schema"):
            contract.storage_manifest(document)

    def test_exact_twelve_undeclared_columns_require_policy_and_all_rows_conformance(self):
        with native.scope(self.data) as (databases, _):
            paths = {d.key: d.path for d in databases}
        grouped = {}
        for (schema, table, column), kind in contract.UNDECLARED_COLUMNS.items():
            grouped.setdefault((schema, table), []).append((column, kind))
        for (schema, table), columns in grouped.items():
            with closing(sqlite3.connect(paths[schema])) as db:
                db.execute('CREATE TABLE ' + native.sql_identifier(table) + '(' +
                           ','.join(native.sql_identifier(name) for name, _ in columns) + ')')
                db.execute('INSERT INTO ' + native.sql_identifier(table) + ' VALUES(' +
                           ','.join('?' for _ in columns) + ')',
                           [7 if kind == 'integer' else 'native text' for _, kind in columns])
                if schema == 'digi_report' and table == 'dimension_monthly':
                    db.execute('INSERT INTO dimension_monthly VALUES(?,?)', ('not an integer', 'native text'))
                db.commit()
        document = self.capture()
        with self.assertRaisesRegex(native.MigrationError, 'explicit reviewed contract'):
            self.profile(document)
        catalog_path = self.root / 'catalog.json'; native.publish_json(catalog_path, document)
        builder_path = self.root / 'builder.ts'; builder_path.write_text('synthetic reviewed builder')
        policy = contract.column_contract(document,
            catalog_ref={'path': str(catalog_path), 'sha256': native.digest(catalog_path)},
            builder_ref={'path': str(builder_path), 'sha256': native.digest(builder_path)})
        self.assertEqual(len(policy['columns']), 12)
        policy_path = self.root / 'column-contract.json'; native.publish_json(policy_path, policy)
        count = sum(len(row['catalog']['tables']) for row in document['databases'].values())
        actual = contract.profile_snapshot(self.snapshot,
            expected_manifest_sha256=native.digest(self.snapshot / 'manifest.json'), expected_table_count=count,
            min_free_bytes=0, column_contract_path=policy_path, column_contract_sha256=native.digest(policy_path))
        self.assertFalse(actual['type_eligible'])
        self.assertEqual(len(actual['blockers']), 1)
        self.assertEqual(actual['blockers'][0]['counts']['integer'], 1)
        self.assertEqual(actual['blockers'][0]['counts']['text'], 1)
        self.assertEqual(actual['blockers'][0]['column'], 'count')
        self.assertNotIn('not an integer', json.dumps(actual))
        forged = json.loads(json.dumps(policy)); forged['columns'][0]['transfer_affinity'] = 'blob'
        with self.assertRaisesRegex(native.MigrationError, 'contract differs'):
            contract.storage_manifest(document, forged)


if __name__ == "__main__":
    unittest.main()
