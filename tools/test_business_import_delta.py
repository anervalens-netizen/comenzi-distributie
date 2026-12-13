from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('delta', Path(__file__).with_name('business_import_delta.py'))
delta = importlib.util.module_from_spec(spec); spec.loader.exec_module(delta)


class ImportDeltaTest(unittest.TestCase):
    def stage(self, create, columns, before, after, pk):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name); root.chmod(0o700)
        for folder, rows in [('baseline', before), ('data', after)]:
            (root / folder).mkdir(mode=0o700)
            db = sqlite3.connect(root / folder / 'history.sqlite')
            db.execute(create)
            db.executemany('INSERT INTO facts VALUES(' + ','.join('?' for _ in columns) + ')', rows)
            db.commit(); db.close()
        context = {'format': 'comenzi-business-import-stage-v1', 'sourceVersion': 'v1', 'actionId': 'fixture-action',
            'changedSchemas': ['history'], 'paths': {'history': 'history.sqlite'}, 'resultPaths': {'history': 'history.sqlite'},
            'manifest': {'schemas': [{'key': 'history', 'tables': [{'name': 'facts', 'columns': columns, 'primaryKey': pk}]}]}}
        (root / 'context.json').write_text(json.dumps(context)); return root

    def events(self, root):
        result = delta.build(root / 'context.json', reserve=0)
        events = [json.loads(line) for line in (root / 'delta.ndjson').read_text().splitlines()]
        self.assertEqual(delta.hashlib.sha256((root / 'delta.ndjson').read_bytes()).hexdigest(), result['sha256'])
        return result, events

    def test_keyed_diff_preserves_int64_json_duplicates_and_binary(self):
        columns = [{'name': 'id', 'affinity': 'integer', 'nullable': False}, {'name': 'code', 'affinity': 'text', 'nullable': False},
            {'name': 'amount', 'affinity': 'integer', 'nullable': True}, {'name': 'payload', 'affinity': 'blob', 'nullable': False}]
        before = [(1, '0007', None, b'\x00\xff'), (2, '{"k":1,"k":2}', 2**63-1, b'')]
        after = [(2, '{"k":1,"k":2}', -(2**63), b''), (2**53+1, '0007', None, b'\x00\xff')]
        root = self.stage('CREATE TABLE facts(id INTEGER PRIMARY KEY,code TEXT NOT NULL,amount INTEGER,payload BLOB NOT NULL)', columns, before, after, ['id'])
        receipt, events = self.events(root)
        self.assertEqual(receipt['changes'], 3)
        self.assertEqual([e['kind'] for e in events], ['begin', 'table', 'delete', 'upsert', 'upsert', 'end_table', 'end'])
        self.assertEqual(events[3]['cells'][2], ['i', str(-(2**63))])
        self.assertEqual(events[4]['cells'][0], ['i', str(2**53+1)])
        self.assertEqual(events[4]['cells'][3], ['b', 'AP8='])

    def test_aligned_composite_key_update_append_and_noop(self):
        from unittest.mock import patch
        columns = [{'name': name, 'affinity': 'text', 'nullable': False} for name in ('a', 'b', 'v')]
        create = 'CREATE TABLE facts(a TEXT, b TEXT, v TEXT, PRIMARY KEY(b,a))'
        rows = [('z', 'x', 'old'), ('a', 'x', 'same')]
        for after in [rows, [('z', 'x', 'new'), rows[1], ('a', 'y', 'append')]]:
            root = self.stage(create, columns, rows, after, ['b', 'a'])
            with patch.object(delta, 'wire', wraps=delta.wire) as encode:
                receipt, events = self.events(root)
            values = [] if after == rows else [after[0], after[-1]]
            self.assertEqual(encode.call_count, len(values))
            self.assertEqual(receipt['changes'], len(values))
            self.assertEqual([e['cells'] for e in events if e['kind'] == 'upsert'],
                             [delta.wire(row, columns) for row in values])

    def test_reordered_suffix_delete_insert_and_update(self):
        columns = [{'name': name, 'affinity': 'text', 'nullable': False} for name in ('id', 'v')]
        create = 'CREATE TABLE facts(id TEXT PRIMARY KEY, v TEXT)'
        before = [('a', '1'), ('b', '2'), ('c', '3'), ('d', '4')]
        after = [('a', '1'), ('d', '4'), ('e', '5'), ('b', 'new')]
        _, events = self.events(self.stage(create, columns, before, after, ['id']))
        self.assertEqual(events[2:-2], [
            {'kind': 'upsert', 'cells': delta.wire(after[-1], columns)},
            {'kind': 'delete', 'cells': [delta.cell('c', columns[0])]},
            {'kind': 'upsert', 'cells': delta.wire(after[2], columns)}])

    def test_equal_values_still_require_valid_storage_and_text(self):
        columns = [{'name': 'id', 'affinity': 'integer', 'nullable': False},
                   {'name': 'v', 'affinity': 'text', 'nullable': False}]
        for value in (None, 'a\0b', 1):
            rows = [(1, value)]
            root = self.stage('CREATE TABLE facts(id INTEGER PRIMARY KEY, v)', columns, rows, rows, ['id'])
            with self.assertRaises(ValueError): self.events(root)
        columns[1]['affinity'] = 'real'
        root = self.stage('CREATE TABLE facts(id INTEGER PRIMARY KEY, v)', columns, [(1, 1.0)], [(1, 1)], ['id'])
        with self.assertRaises(ValueError): self.events(root)
        self.assertFalse(delta.same_row((1, -0.0), (1, 0.0), columns))

    def test_manifest_key_without_unique_constraint_does_not_skip_duplicate(self):
        columns = [{'name': 'id', 'affinity': 'integer', 'nullable': False}]
        root = self.stage('CREATE TABLE facts(id INTEGER)', columns, [(1,)], [(1,), (1,)], ['id'])
        with self.assertRaisesRegex(ValueError, 'not unique'): self.events(root)

    def test_duplicate_null_multiset_replacement(self):
        columns = [{'name': 'code', 'affinity': 'text', 'nullable': True}]
        root = self.stage('CREATE TABLE facts(code TEXT)', columns, [(None,), (None,), ('001',)], [(None,), ('001',), ('001',)], [])
        _, events = self.events(root)
        self.assertEqual(events[1]['mode'], 'replace')
        self.assertEqual(events[2]['kind'], 'clear')
        self.assertEqual(len([e for e in events if e['kind'] == 'insert']), 3)

    def test_equal_multiset_different_order_is_no_change(self):
        columns = [{'name': 'n', 'affinity': 'real', 'nullable': True}]
        root = self.stage('CREATE TABLE facts(n REAL)', columns, [(1.25,), (None,), (1.25,)], [(None,), (1.25,), (1.25,)], [])
        result, events = self.events(root)
        self.assertEqual(result['tables'], 0); self.assertEqual(len(events), 2)

    def test_nullable_primary_key_preserves_duplicates(self):
        columns = [{'name': 'id', 'affinity': 'text', 'nullable': True}]
        root = self.stage('CREATE TABLE facts(id TEXT PRIMARY KEY)', columns, [(None,), (None,)], [(None,), (None,), (None,)], ['id'])
        _, events = self.events(root); self.assertEqual(events[1]['mode'], 'replace')

    def test_mixed_storage_and_nul_are_rejected_without_receipt(self):
        for value in [b'001', 'bad\0text']:
            columns = [{'name': 'code', 'affinity': 'text', 'nullable': False}]
            root = self.stage('CREATE TABLE facts(code)', columns, [('001',)], [(value,)], [])
            with self.assertRaises(ValueError): self.events(root)
            self.assertFalse((root / 'delta-receipt.json').exists())

    def test_source_symlink_is_refused(self):
        columns = [{'name': 'n', 'affinity': 'integer', 'nullable': False}]
        root = self.stage('CREATE TABLE facts(n INTEGER)', columns, [(1,)], [(2,)], [])
        original = root / 'baseline' / 'history.sqlite'; original.rename(original.with_suffix('.kept'))
        original.symlink_to('history.kept')
        with self.assertRaises(ValueError): self.events(root)

    def test_large_reference_is_exact_and_other_tables_keep_the_small_bound(self):
        columns = [{'name': name, 'affinity': 'text', 'nullable': name == 'id'}
                   for name in ['id', 'created_at', 'rule_version', 'partners_json', 'master_json']]
        create = 'CREATE TABLE facts(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,rule_version TEXT NOT NULL,partners_json TEXT NOT NULL,master_json TEXT NOT NULL)'
        body = '{"payload":"' + 'x' * (50 * 1024**2) + '"}'
        before = [('reference', '2030-01-01', 'synthetic', '[]', '[]')]
        after = [('reference', '2030-01-01', 'synthetic', body, '[]')]
        root = self.stage(create, columns, before, after, ['id'])
        for folder in ['baseline', 'data']:
            with closing(sqlite3.connect(root / folder / 'history.sqlite')) as db:
                db.execute('ALTER TABLE facts RENAME TO history_references')
                db.commit()
        context_path = root / 'context.json'
        context = json.loads(context_path.read_text())
        context['manifest']['schemas'][0]['tables'][0]['name'] = 'history_references'
        context_path.write_text(json.dumps(context))
        receipt = delta.build(context_path, reserve=0)
        self.assertEqual((receipt['changes'], receipt['tables']), (1, 1))
        self.assertGreater(receipt['bytes'], 48 * 1024**2)
        with (root / 'delta.ndjson').open() as stream:
            rows = [json.loads(line) for line in stream]
        self.assertEqual(rows[2]['kind'], 'upsert')
        self.assertEqual(delta.base64.b64decode(rows[2]['cells'][3][1]), body.encode())
        ordinary = self.stage(create, columns, before, after, ['id'])
        with self.assertRaises(sqlite3.DataError):
            delta.build(ordinary / 'context.json', reserve=0)
        self.assertFalse((ordinary / 'delta-receipt.json').exists())


if __name__ == '__main__': unittest.main()
