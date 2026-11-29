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


if __name__ == '__main__': unittest.main()
