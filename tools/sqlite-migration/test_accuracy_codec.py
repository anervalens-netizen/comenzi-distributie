import hashlib
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path

import business_manifest as m
import business_wire as wire

COLUMN = {'name':'position_accuracy','affinity':'real','nullable':True,'storageCodec':m.ACCURACY_CODEC}
SCOPE = {'schema':'application','table':'partner_profiles'}


class AccuracyCodecTests(unittest.TestCase):
    def test_actual_sqlite_affinity_and_native_typed_hash_are_unchanged(self):
        connection=sqlite3.connect(':memory:')
        self.addCleanup(connection.close)
        connection.execute('CREATE TABLE sample(position_accuracy REAL)')
        values=[None,0.0,0.1,5e-324,1.7976931348623157e308,*sorted(m.ACCURACY_LABELS)]
        connection.executemany('INSERT INTO sample VALUES (?)',[(v,) for v in values])
        rows=list(connection.execute('SELECT position_accuracy FROM sample'))
        with tempfile.TemporaryDirectory() as tmp:
            reducer=m.TypedFingerprint([COLUMN],tmp,deadline=time.monotonic()+10,min_free_bytes=0,**SCOPE)
            for row in rows:
                self.assertTrue(m.accepted_storage_value(row[0],COLUMN,**SCOPE))
                cells=[wire.cell_to_wire(row[0])]
                self.assertEqual(wire.row_from_wire(cells,[COLUMN],**SCOPE),list(row))
                reducer.add(row)
            evidence=reducer.finish()
        expected=hashlib.sha256(''.join(x+'\n' for x in sorted(m.native.row_digest(row) for row in rows)).encode()).hexdigest()
        self.assertEqual(evidence['sorted_row_sha256'],expected)
        self.assertEqual(evidence['storage_classes']['position_accuracy'],{'null':1,'integer':0,'real':4,'text':4,'blob':0})
        self.assertEqual(evidence['codec_domains']['position_accuracy']['invalid'],0)
        self.assertEqual(evidence['codec_domains']['position_accuracy']['labels'],{x:1 for x in sorted(m.ACCURACY_LABELS)})

    def test_domain_and_exact_scope_refuse_coercion(self):
        for value in [-1.0,1,'1.0','NaN','Infinity','unknown',b'address']:
            self.assertFalse(m.accepted_storage_value(value,COLUMN,**SCOPE))
            with self.assertRaises(m.native.MigrationError):wire.row_from_wire([wire.cell_to_wire(value)],[COLUMN],**SCOPE)
        for wrong in [dict(schema='sales',table='partner_profiles'),dict(schema='application',table='foreign')]:
            with self.assertRaises(m.native.MigrationError):m.validate_storage_column(COLUMN,**wrong)
        for changed in [{k:v for k,v in COLUMN.items() if k!='storageCodec'}, {**COLUMN,'affinity':'text'},
                        {**COLUMN,'nullable':False},{**COLUMN,'storageCodec':'other'}]:
            with self.assertRaises(m.native.MigrationError):m.validate_storage_column(changed,**SCOPE)
        generic={'name':'ratio','affinity':'real','nullable':True}
        self.assertFalse(m.accepted_storage_value('address',generic,schema='application',table='sample'))

    def test_full_scan_counts_invalid_domain_without_losing_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            reducer=m.TypedFingerprint([COLUMN],tmp,deadline=time.monotonic()+10,min_free_bytes=0,**SCOPE)
            for value in ['address','unknown',-1.0,None]:reducer.add((value,))
            evidence=reducer.finish()
        self.assertEqual(evidence['rows'],4)
        self.assertEqual(evidence['codec_domains']['position_accuracy']['invalid'],2)
        self.assertEqual(evidence['codec_domains']['position_accuracy']['labels']['address'],1)


if __name__=='__main__':unittest.main()
