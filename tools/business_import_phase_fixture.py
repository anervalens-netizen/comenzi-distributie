#!/usr/bin/env python3
"""Isolated synthetic fixture of the staged SIM import path.

The fixture builds the immutable projection that a PostgreSQL cutover exports:
one SQLite file per business schema, plus the storage manifest that describes
their tables. Everything is wholly synthetic: no session, password verifier,
credential or production value is written. The measured import runs against
this private projection and never touches a real database.

    python3 tools/business_import_phase_fixture.py --base work/phases --rows 4000
"""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import activations
from activation_focus_evidence import build_focus_evidence
from activation_report import build_report
from test_activations import fixture as workbook_fixture, row

SCHEMA_KEYS = ['application', 'sales', 'usage', 'history', 'vodafone_ledger', 'vodafone_report',
               'digi_ledger', 'digi_report', 'partner_activity', 'vodafone_focus']
PROJECTION_PATHS = {
    'application': 'mobiup.sqlite', 'sales': 'sales.sqlite', 'usage': 'usage.sqlite',
    'history': 'client-history/client-sales-history.sqlite',
    'partner_activity': 'client-history/partner-activity.sqlite',
    'vodafone_ledger': 'activations.sqlite', 'vodafone_report': 'activation-report.sqlite',
    'digi_ledger': 'digi/activations.sqlite', 'digi_report': 'digi/activation-report.sqlite',
    'vodafone_focus': 'vodafone-focus-evidence.sqlite',
}
RULES = {'version': 1, 'revision': 'synthetic', 'history': 'all', 'assignments': [], 'products': {}}


def normalize_workbook(path):
    """Rewrite the workbook with fixed entry timestamps so its hash is stable."""
    import zipfile
    with zipfile.ZipFile(path) as archive:
        parts = [(item.filename, archive.read(item.filename)) for item in archive.infolist()]
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, value in parts:
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, value)
    return path


def sales_rows(count, offset, dated, company='MobiUp', site='SITE-A'):
    rows = []
    for index in range(count):
        serial = f'{offset + index:018d}'
        rows.append(row(Firma=company, SiteCode=site, TR='TR Example', IMEI=serial + '0', Activat=serial,
                        DocumentDetailId=f'DETAIL-{offset + index}', DocumentId=f'DOC-{offset + index}',
                        DataVDF=dated, DataActivare=dated, CIF=f'CIF-{offset + index}',
                        CodPunctDeLucru='POINT-A'))
    return rows


def affinity(declared, values):
    """The storage affinity of a column, taken from the stored values."""
    kinds = {type(value) for value in values if value is not None}
    if kinds == {int}:
        return 'integer'
    if kinds == {float}:
        return 'real'
    if kinds == {str}:
        return 'text'
    if kinds == {bytes}:
        return 'blob'
    text = (declared or '').upper()
    if 'INT' in text:
        return 'integer'
    if 'BLOB' in text:
        return 'blob'
    if 'REAL' in text or 'FLOA' in text or 'DOUB' in text:
        return 'real'
    return 'text'


def copy_database(source, target):
    """Copy a database into a single clean file without a write-ahead log."""
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        target.unlink()
    connection = sqlite3.connect(source)
    try:
        connection.execute('VACUUM INTO ?', (str(target),))
    finally:
        connection.close()
    for sidecar in (str(target) + '-wal', str(target) + '-shm'):
        if os.path.exists(sidecar):
            os.unlink(sidecar)
    return target


def schema_of(path):
    """Describe one SQLite file exactly as the storage manifest requires."""
    connection = sqlite3.connect(path)
    try:
        tables = []
        objects = []
        names = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        for name in names:
            info = list(connection.execute(f'PRAGMA table_xinfo("{name}")'))
            columns = []
            primary = []
            for column in info:
                # table_xinfo: cid, name, type, notnull, dflt_value, pk, ...
                column_name, declared, notnull, pk = column[1], column[2], column[3], column[5]
                sample = [row[0] for row in connection.execute(
                    f'SELECT "{column_name}" FROM "{name}" LIMIT 200')]
                columns.append({'name': column_name, 'affinity': affinity(declared, sample),
                                'nullable': not bool(notnull)})
                if pk:
                    primary.append((pk, column_name))
            primary = [name for _, name in sorted(primary)]
            tables.append({'name': name, 'columns': columns, 'primaryKey': primary})
        for kind, name, table, sql in connection.execute(
                "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('index','view','trigger') AND sql IS NOT NULL ORDER BY name"):
            objects.append({'type': kind, 'name': name, 'table': table, 'sql': sql})
        return {'tables': tables, 'objects': objects}
    finally:
        connection.close()


def empty_schema(path, key):
    """A minimal but valid file for a schema the measured import does not touch."""
    connection = sqlite3.connect(path)
    try:
        if key == 'application':
            connection.executescript(
                'CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);'
                'CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER);'
                "INSERT INTO users VALUES('synthetic-manager','manager',1);")
            connection.execute('INSERT INTO settings VALUES(?,?)',
                               ('distribution-rules-v1', json.dumps(RULES, sort_keys=True)))
        elif key == 'partner_activity':
            connection.executescript(
                'CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);'
                "INSERT INTO meta VALUES('snapshot','{}');")
        else:
            connection.executescript('CREATE TABLE fixture(id INTEGER PRIMARY KEY,value TEXT);')
        connection.commit()
    finally:
        connection.close()


def operator_source(path, count, offset):
    """A synthetic operator activation export for the focus evidence."""
    records = [{'SerieText': f'{offset + index:018d}', 'DATE_OF_ACTIVATION': '2026-09-14',
                'COUNTY_OF_ACTIVATION': 'ARGES', 'Paid SIM Category': '-'} for index in range(count)]
    with open(path, 'wb') as raw:
        with gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as stream:
            stream.write(json.dumps(records).encode())
    return path


def build_ledger(root, files, operator_file):
    """Build a private activation ledger, its derived report and its focus evidence."""
    root.mkdir(parents=True, exist_ok=True)
    connection = activations.connect(root)
    try:
        for path in files:
            activations.import_files(connection, root, [path], operator='vodafone', source_kind='internal',
                                    source_at='2026-09-30', period_start='2026-09-01', period_end='2026-09-30')
        if operator_file is not None:
            activations.import_files(connection, root, [operator_file], operator='vodafone', source_kind='operator',
                                    source_at='2026-09-30', period_start='2026-09-01', period_end='2026-09-30',
                                    company='Vodafone')
    finally:
        connection.close()
    build_report(root, RULES)
    # The focus evidence is built from a private generation directory, exactly
    # like the published ledger keeps it.
    generation = root / 'generations' / 'synthetic-generation'
    generation.mkdir(parents=True, exist_ok=True)
    shutil.move(str(root / 'activations.sqlite'), str(generation / 'activations.sqlite'))
    shutil.move(str(root / 'activation-report.sqlite'), str(generation / 'activation-report.sqlite'))
    build_focus_evidence(generation, force=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', required=True, type=Path)
    parser.add_argument('--rows', type=int, default=4000, help='Rows of the measured import')
    parser.add_argument('--history', type=int, default=3, help='Number of historical imports')
    parser.add_argument('--history-rows', type=int, default=4000, help='Rows per historical import')
    parser.add_argument('--clean', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    base = args.base.resolve()
    if args.clean and base.exists():
        shutil.rmtree(base)
    projection = base / 'projection'
    sources = base / 'sources'
    projection.mkdir(parents=True, exist_ok=True)
    sources.mkdir(parents=True, exist_ok=True)

    history = []
    for index in range(args.history):
        path = sources / f'history-{index}.xlsx'
        workbook_fixture(path, sales_rows(args.history_rows, index * args.history_rows, '20260910'))
        normalize_workbook(path)
        history.append(path)
    measured = sources / 'measured.xlsx'
    workbook_fixture(measured, sales_rows(args.rows, args.history * args.history_rows, '20261010'))
    normalize_workbook(measured)

    operator = operator_source(sources / 'operator.json.gz', max(1, args.history_rows // 4), 900000)
    work = base / 'ledger'
    if work.exists():
        shutil.rmtree(work)
    build_ledger(work, history, operator)

    digi = base / 'digi'
    if digi.exists():
        shutil.rmtree(digi)
    digi.mkdir(parents=True, exist_ok=True)
    digi_connection = activations.connect(digi)
    digi_connection.close()

    for key, relative in PROJECTION_PATHS.items():
        target = projection / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if key == 'vodafone_ledger':
            copy_database(work / 'generations' / 'synthetic-generation' / 'activations.sqlite', target)
        elif key == 'vodafone_report':
            copy_database(work / 'generations' / 'synthetic-generation' / 'activation-report.sqlite', target)
        elif key == 'digi_ledger':
            copy_database(digi / 'activations.sqlite', target)
        elif key == 'vodafone_focus':
            copy_database(work / 'generations' / 'synthetic-generation' / 'vodafone-focus-evidence.sqlite', target)
        else:
            empty_schema(target, key)
        os.chmod(target, 0o400)
    shutil.rmtree(work)
    shutil.rmtree(digi)

    manifest = {'version': 'comenzi-business-storage-v1', 'schemas': []}
    for key in SCHEMA_KEYS:
        if key == 'usage':
            described = {'tables': [{'name': 'fixture', 'columns': [
                {'name': 'id', 'affinity': 'integer', 'nullable': False}], 'primaryKey': ['id']}], 'objects': []}
        else:
            described = schema_of(projection / PROJECTION_PATHS[key])
        manifest['schemas'].append({'key': key, **described})
    state = {'generation': 'synthetic-generation', 'manifestHash': hashlib.sha256(
        json.dumps(manifest, sort_keys=True).encode()).hexdigest(), 'manifest': manifest,
        'revisions': {key: '1' for key in SCHEMA_KEYS},
        'sourceSha256': hashlib.sha256(measured.read_bytes()).hexdigest(),
        'sourceBytes': measured.stat().st_size}
    (base / 'state.json').write_text(json.dumps(state, indent=2, sort_keys=True))
    print(json.dumps({'base': str(base), 'projection': str(projection), 'rows': args.rows,
                      'history': args.history, 'historyRows': args.history_rows,
                      'source': str(measured),
                      'sourceSha256': hashlib.sha256(measured.read_bytes()).hexdigest(),
                      'sourceBytes': measured.stat().st_size}, indent=2))


if __name__ == '__main__':
    main()
