"""Synthetic full-scope typed-pipe tests. No PostgreSQL or live business files."""
from contextlib import closing
import io
import json
from pathlib import Path
import sqlite3
import struct
import tempfile
import unittest

import business_wire as wire
from test_sqlite_migration import fixture, REVISION
native = wire.native


class TypedPipeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        data = fixture(self.root)
        with closing(sqlite3.connect(data / 'mobiup.sqlite')) as db:
            db.execute('CREATE TABLE exact_values(i INTEGER,r REAL,t TEXT,b BLOB)')
            db.executemany('INSERT INTO exact_values VALUES(?,?,?,?)', [
                (9223372036854775807, 1.25, '0001\né😀', b'\x00\xff'),
                (-9223372036854775808, -0.5, '', b''), (None, None, None, None),
                (9223372036854775807, 1.25, '0001\né😀', b'\x00\xff')])
            db.commit()
        self.snapshot = self.root / 'snapshot'
        captured = native.snapshot(data, None, self.snapshot, REVISION,
                                   max_bytes=128 * 1024 ** 2, min_free_bytes=0)
        count = sum(len(x['catalog']['tables']) for x in captured['databases'].values())
        self.profile = wire.manifest.profile_snapshot(self.snapshot,
            expected_manifest_sha256=native.digest(self.snapshot / 'manifest.json'),
            expected_table_count=count, min_free_bytes=0)
        self.path = self.root / 'typed-source.json'
        native.publish_json(self.path, self.profile)
        self.sha = native.digest(self.path)

    def exported(self):
        result = io.BytesIO()
        wire.export_snapshot(self.snapshot, self.path, self.sha, result, deadline_seconds=20)
        return result.getvalue()

    def reduce(self, raw, name):
        target = self.root / name
        target.mkdir(mode=0o700)
        return wire.fingerprint_stream(io.BytesIO(raw), self.path, self.sha, target,
                                       deadline_seconds=20, min_free_bytes=0)

    def test_full_scope_exact_int64_binary_text_real_null_and_duplicates(self):
        raw = self.exported()
        result = self.reduce(raw, 'target')
        self.assertTrue(result['typed_parity_passed'])
        self.assertEqual(result['tables'], self.profile['tables'])
        self.assertFalse(result['production_cutover_ready'])
        self.assertNotIn('0001', json.dumps(result))
        self.assertEqual(list((self.root / 'target').glob('.target-row-hashes-*')), [])
        self.assertEqual(struct.pack('>d', wire.cell_from_wire(wire.cell_to_wire(-0.0))), b'\x80' + b'\x00' * 7)

    def test_mismatch_retains_actual_before_comparison_and_does_not_pass(self):
        events = [json.loads(line) for line in self.exported().splitlines()]
        changed = False
        for event in events:
            if event['kind'] == 'row' and not changed and event['cells'][0][0] == 'i':
                event['cells'][0] = ['i', '42']; changed = True
        self.assertTrue(changed)
        result = self.reduce(b''.join(native.json_bytes(e) + b'\n' for e in events), 'mismatch')
        self.assertFalse(result['typed_parity_passed'])
        self.assertEqual(len(result['mismatches']), 1)
        first = self.root / 'mismatch/table-000.json'
        self.assertTrue(first.is_file())
        self.assertEqual(native.read_json(first)['actual'], result['tables']['application']['exact_values'])
        self.assertTrue((self.root / 'mismatch/typed-target.json').is_file())

    def test_wrong_order_truncation_and_noncanonical_cells_refuse(self):
        raw = self.exported()
        events = [json.loads(line) for line in raw.splitlines()]
        events[1]['table'] = 'foreign_table'
        with self.assertRaises(native.MigrationError):
            self.reduce(b''.join(native.json_bytes(e) + b'\n' for e in events), 'foreign')
        with self.assertRaises(native.MigrationError):
            self.reduce(raw[:-2], 'truncated')
        with self.assertRaises(native.MigrationError):
            self.reduce(raw + b'{}\n', 'extra')
        for cell in [['i', '01'], ['i', str(2 ** 63)], ['r', '7ff0000000000000'],
                     ['t', 'YQ==\n'], ['t', '/w=='], ['b', 'Zg='], ['n', 'extra']]:
            with self.assertRaises((native.MigrationError, UnicodeError)):
                wire.cell_from_wire(cell)

    def test_export_order_is_an_exact_bijection_without_schema_or_value_changes(self):
        order = [[s['key'], t['name']] for s in self.profile['manifest']['schemas'] for t in s['tables']]
        order.reverse()
        path = self.root / 'load-order.json'
        native.publish_json(path, order)
        output = io.BytesIO()
        wire.export_snapshot(self.snapshot, self.path, self.sha, output, deadline_seconds=20,
                             order_path=path, order_sha256=native.digest(path))
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([[e['schema'], e['table']] for e in events if e['kind'] == 'table'], order)
        short = self.root / 'incomplete-order.json'
        native.publish_json(short, order[:-1])
        with self.assertRaisesRegex(native.MigrationError, 'every table exactly once'):
            wire.export_snapshot(self.snapshot, self.path, self.sha, io.BytesIO(), deadline_seconds=20,
                                 order_path=short, order_sha256=native.digest(short))


if __name__ == '__main__':
    unittest.main()
