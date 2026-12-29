"""Synthetic Digi operator observations: exact identity and provider/company isolation."""
import datetime as dt
import json
import unittest
import zipfile
import activations as a
import test_activations as f

class DigiOperatorTests(unittest.TestCase):
    setUp=f.ActivationsTests.setUp
    tearDown=f.ActivationsTests.tearDown
    fact=f.ActivationsTests.fact
    aliases={('ExampleCo','TR Example'):'SITE-A'}

    def internal(self, rows):
        self.n+=1
        p=f.fixture(self.root/f'internal-{self.n}.xlsx',rows,headers=a.DIGI_HEADERS,header_row=1)
        return a.import_files(self.c,self.root/'data',[p],operator='digi',site_aliases=self.aliases,source_at='2026-10-29')

    def official(self,serial='0000000000000000010',date='2026-10-15',company='EXAMPLECO'):
        return {'Distribuitor':company,'Seria SIM (iccid)':serial,'Data activare':date}

    def operator(self,rows,at='2026-10-29',numeric=None,numeric_date=False,trailing=False,serial_headers=None,**kw):
        self.n+=1
        labels=['Seria SIM (iccid)'] if serial_headers is None else serial_headers
        headers=['Distribuitor',*labels,'Data activare']
        p=f.fixture(self.root/f'op-{self.n}.xlsx',rows,headers=headers,header_row=1,numeric=numeric)
        with zipfile.ZipFile(p) as z:items={n:z.read(n) for n in z.namelist()}
        items['xl/workbook.xml']=items['xl/workbook.xml'].replace(b'name="SIM"',b'name="activari"')
        if trailing:
            items['xl/worksheets/sheet1.xml']=items['xl/worksheets/sheet1.xml'].replace(b'</row>',b'<c r="I1" s="0"/></row>',1)
        if numeric_date:
            serial=(dt.date(2026,10,15)-dt.date(1899,12,30)).days
            items['xl/worksheets/sheet1.xml']=items['xl/worksheets/sheet1.xml'].replace(b'<c r="C2" t="inlineStr"><is><t>2026-10-15</t></is></c>',f'<c r="C2" s="1"><v>{serial}</v></c>'.encode())
            items['xl/styles.xml']=f'<styleSheet xmlns="{a.NS["s"]}"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'.encode()
        with zipfile.ZipFile(p,'w') as z:
            for n,data in items.items():z.writestr(n,data)
        options=dict(operator='digi',source_kind='operator',company='ExampleCo',source_at=at,period_start='2026-10-01',period_end='2026-10-28')
        options.update(kw)
        return a.import_files(self.c,self.root/'data',[p],**options),p,options

    def test_uppercase_iccid_header_preserves_exact_text_and_replay(self):
        record=self.official()
        label='Seria SIM (ICCID)'
        serial=record[label]=record.pop('Seria SIM (iccid)')
        result,path,options=self.operator([record],serial_headers=[label],trailing=True)
        self.assertEqual(result['files'][0]['rows'],1)
        self.assertEqual(self.fact()['serial'],serial)
        self.assertEqual(a.import_files(self.c,self.root/'data',[path],**options)['files'][0]['status'],'already_imported')

    def test_ambiguous_or_inexact_serial_headers_and_numeric_alias_are_rejected(self):
        lower,upper='Seria SIM (iccid)','Seria SIM (ICCID)'
        for labels in ([lower,upper],[upper,lower],[upper,upper],[lower,lower],[],
                       ['Seria SIM (Iccid)'],[upper+' '],['Seria sim (ICCID)'],[upper]):
            record=self.official()
            for label in labels:
                record[label]=record[lower]
            numeric=upper if labels==[upper] else None
            with self.subTest(labels=labels),self.assertRaises(ValueError):
                self.operator([record],serial_headers=labels,numeric=numeric)
        self.assertEqual(self.c.execute('SELECT COUNT(*) FROM activation_imports').fetchone()[0],0)

    def test_second_serial_after_a_gap_is_rejected(self):
        p=f.fixture(self.root/'sparse.xlsx',[self.official()],headers=list(self.official()),header_row=1)
        with zipfile.ZipFile(p) as z:items={n:z.read(n) for n in z.namelist()}
        items['xl/workbook.xml']=items['xl/workbook.xml'].replace(b'name="SIM"',b'name="activari"')
        sheet='xl/worksheets/sheet1.xml'
        extra=b'<c r="I1" t="inlineStr"><is><t>Seria SIM (ICCID)</t></is></c>'
        items[sheet]=items[sheet].replace(b'</row>',extra+b'</row>',1)
        with zipfile.ZipFile(p,'w') as z:
            for n,data in items.items():z.writestr(n,data)
        with self.assertRaisesRegex(a.ImportError,'Unexpected operator headers'):
            list(a.versions.operator_records(p,a.workbook,'digi'))

    def test_exact_serial_activates_blank_internal_and_stays_after_internal_refresh(self):
        self.internal([f.digi_row(Activat='',DataDigi='')])
        result,p,options=self.operator([self.official()],numeric_date=True,trailing=True)
        self.assertEqual(result['files'][0]['rows'],1)
        fact=self.fact()
        self.assertEqual((fact['serial'],fact['month'],fact['candidate_site']),('0000000000000000010','2026-10','SITE-A'))
        self.assertEqual(a.import_files(self.c,self.root/'data',[p],**options)['files'][0]['status'],'already_imported')
        self.internal([f.digi_row(DataDigi='2026-09-15')])
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')
        self.assertEqual(self.fact()['activation_date'],'2026-10-15')

    def test_official_date_repairs_digi_attribution_and_legacy_replay(self):
        self.internal([f.digi_row(Activat='',DataDigi='not-a-date')])
        _,path,options=self.operator([self.official()])
        fact=self.fact()
        self.assertEqual((fact['activation_date'],fact['candidate_site']),('2026-10-15','SITE-A'))
        self.assertNotIn('invalid_DataDigi',fact['reasons'])
        source=self.c.execute("SELECT issues,raw_json FROM activation_movements").fetchone()
        self.assertIn('invalid_DataDigi',source['issues'])
        self.assertEqual(json.loads(source['raw_json'])['DataDigi'],'not-a-date')
        self.c.execute("DELETE FROM activation_meta WHERE key='digi_operator_date_reconciled'")
        self.c.execute("UPDATE activation_facts SET candidate_site=NULL,status='unresolved',reasons='[\"invalid_DataDigi\"]'")
        self.c.commit()
        replay=a.import_files(self.c,self.root/'data',[path],**options)
        self.assertEqual(replay['files'][0]['status'],'already_imported')
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')
        self.assertEqual(self.c.execute('SELECT COUNT(*) FROM activation_imports').fetchone()[0],2)

    def test_official_date_does_not_clear_invalid_movement_date(self):
        self.internal([f.digi_row(Data='not-a-date',Activat='',DataDigi='not-a-date')])
        self.operator([self.official()])
        self.assertIsNone(self.fact()['candidate_site'])
        self.assertIn('invalid_Data',json.loads(self.fact()['reasons']))
        self.assertNotIn('invalid_DataDigi',json.loads(self.fact()['reasons']))

    def test_operator_does_not_freeze_or_replace_digi_site_mapping(self):
        self.operator([self.official()])
        alias=lambda:self.c.execute("SELECT value FROM activation_meta WHERE key='digi_site_aliases'").fetchone()
        self.assertIsNone(alias())
        # Simulate an operator-only ledger initialized by an older importer.
        self.c.execute("INSERT INTO activation_meta VALUES('digi_site_aliases','[]')")
        self.c.commit()
        self.internal([f.digi_row(Activat='',DataDigi='')])
        original=alias()[0]
        self.assertEqual(json.loads(original),[['ExampleCo','TR Example','SITE-A']])
        self.operator([self.official(date='2026-10-16')],at='2026-10-30')
        self.assertEqual(alias()[0],original)
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')
        self.aliases={('ExampleCo','TR Example'):'SITE-B'}
        with self.assertRaisesRegex(ValueError,'Digi site mapping changed'):
            self.internal([f.digi_row(Activat='',DataDigi='')])
        self.assertEqual(alias()[0],original)

    def test_company_isolation_and_missing_distribution(self):
        self.internal([f.digi_row(Canal='OtherCo',Activat='',DataDigi='')])
        self.operator([self.official()])
        fact=self.fact()
        self.assertEqual(fact['company'],'ExampleCo')
        self.assertIsNone(fact['candidate_site'])
        self.assertIn('operator_without_distribution',fact['reasons'])

    def test_latest_correction_and_omission_do_not_delete_old_observation(self):
        self.internal([f.digi_row(Activat='',DataDigi='')])
        self.operator([self.official()],at='2026-10-29')
        self.operator([self.official(date='2026-10-16')],at='2026-10-30')
        self.operator([self.official(serial='0000000000000000020')],at='2026-10-31')
        self.assertEqual(self.c.execute("SELECT activation_date FROM activation_facts WHERE serial='0000000000000000010'").fetchone()[0],'2026-10-16')

    def test_numeric_serial_wrong_company_and_out_of_period_rejected_atomically(self):
        for opts,record in [({'numeric':'Seria SIM (iccid)'},self.official()),({},self.official(company='OtherCo')),({},self.official(date='2026-10-29')),({},self.official(serial='000000000000000001'))]:
            with self.assertRaises(ValueError):self.operator([record],**opts)
        self.assertEqual(self.c.execute('SELECT COUNT(*) FROM activation_imports').fetchone()[0],0)

    def test_incremental_matches_full_and_operator_before_internal(self):
        self.operator([self.official()],defer_rebuild=True)
        batch=self.c.execute('SELECT id FROM activation_imports').fetchone()[0]
        self.c.execute('BEGIN IMMEDIATE');a.reconcile_imports(self.c,[batch]);self.c.commit()
        self.internal([f.digi_row(Activat='',DataDigi='')])
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')
        # Exercise observation -> exact blank-serial IMEI closure, then compare full rebuild.
        result,_,_=self.operator([self.official(date='2026-10-16')],at='2026-10-30',defer_rebuild=True)
        self.c.execute('BEGIN IMMEDIATE');delta=a.reconcile_imports(self.c,[result['files'][0]['import_id']]);self.c.commit()
        self.assertIn(('ExampleCo','digi','0000000000000000010'),delta['imeis'])
        before=[tuple(r) for r in self.c.execute('SELECT * FROM activation_facts ORDER BY company,provider,serial')]
        self.c.execute('BEGIN IMMEDIATE');a.rebuild(self.c);self.c.commit()
        self.assertEqual(before,[tuple(r) for r in self.c.execute('SELECT * FROM activation_facts ORDER BY company,provider,serial')])

    def test_case_only_distributor_variants_resolve_to_exact_sales_identity(self):
        self.internal([f.digi_row(Activat='',DataDigi='')])
        result,path,options=self.operator([self.official(company='exampleco')],company='exampleco')
        self.assertEqual(result['files'][0]['rows'],1)
        self.assertEqual(self.fact()['company'],'ExampleCo')
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')
        self.assertEqual(self.c.execute("SELECT company FROM activation_imports WHERE source_kind='operator'").fetchone()[0],'exampleco',
                         'original supplied case remains in import provenance')
        self.assertEqual(self.c.execute('SELECT company FROM activation_observations').fetchone()[0],'ExampleCo',
                         'derived matching identity uses the exact known sales spelling')
        self.assertEqual(a.import_files(self.c,self.root/'data',[path],**options)['files'][0]['status'],'already_imported',
                         'case-safe imports remain idempotent on the original file hash')

    def test_legacy_case_mismatch_is_reconciled_without_reimport_or_original_changes(self):
        self.internal([f.digi_row(Activat='',DataDigi='')])
        result,_,_=self.operator([self.official(company='exampleco')],company='exampleco',defer_rebuild=True)
        batch=result['files'][0]['import_id']
        self.c.execute("UPDATE activation_observations SET company='exampleco' WHERE import_id=?",(batch,))
        self.c.commit()
        before=self.c.execute('SELECT sha256,company,row_count FROM activation_imports WHERE id=?',(batch,)).fetchone()
        self.c.execute('BEGIN IMMEDIATE'); delta=a.reconcile_imports(self.c,[batch]);self.c.commit()
        self.assertIn(('ExampleCo','digi','0000000000000000010'),delta['imeis'])
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM activation_facts WHERE company='exampleco'").fetchone()[0],0)
        self.assertEqual(self.c.execute('SELECT sha256,company,row_count FROM activation_imports WHERE id=?',(batch,)).fetchone(),before)
        self.c.execute('BEGIN IMMEDIATE'); a.rebuild(self.c); self.c.commit()
        self.assertEqual(self.fact()['candidate_site'],'SITE-A')

    def test_operator_before_sales_with_different_case_reconciles_when_sales_arrive(self):
        self.operator([self.official(company='exampleco')],company='exampleco')
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM activation_facts WHERE company='exampleco'").fetchone()[0],1)
        self.internal([f.digi_row(Activat='',DataDigi='')])
        fact=self.fact()
        self.assertEqual(fact['company'],'ExampleCo')
        self.assertEqual(fact['candidate_site'],'SITE-A')
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM activation_facts WHERE company='exampleco'").fetchone()[0],0)
        rows=[tuple(r) for r in self.c.execute('SELECT * FROM activation_facts ORDER BY company,provider,serial')]
        self.c.execute('BEGIN IMMEDIATE');a.rebuild(self.c);self.c.commit()
        self.assertEqual(rows,[tuple(r) for r in self.c.execute('SELECT * FROM activation_facts ORDER BY company,provider,serial')],
                         'incremental closure must exactly match a full reconciliation')

    def test_case_alias_collision_rejected_without_guessing(self):
        self.internal([f.digi_row(Activat='',DataDigi='')])
        self.internal([f.digi_row(Canal='exampleco',Magazin='TR Other',IMEI='0000000000000000020',Activat='',DataDigi='')])
        with self.assertRaisesRegex(ValueError,'Ambiguous case-insensitive'):
            self.operator([self.official(company='EXAMPLECO')],company='EXAMPLECO')
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM activation_imports WHERE source_kind='operator'").fetchone()[0],0,
                         'ambiguous company spelling must not be published')

    def test_returns_and_retail_remain_unassigned(self):
        self.internal([f.digi_row(Activat='',DataDigi=''),f.digi_row(Activat='',DataDigi='',Data='2026-10-20',Cantitate='-1')])
        self.operator([self.official()])
        self.assertIsNone(self.fact()['candidate_site'])

if __name__=='__main__':unittest.main()
