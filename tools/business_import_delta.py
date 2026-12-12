#!/usr/bin/env python3
"""Typed differences between two private, immutable import snapshots.

This program never opens PostgreSQL or an authoritative SQLite database. The
publisher binds this exact file to source revisions before applying any row.
"""
import base64
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import sqlite3
import struct
import sys
import time

import import_trace

FORMAT = 'comenzi-business-import-delta-v1'
MAX_LINE = 48 * 1024**2
HISTORY_REFERENCE_LINE = 96 * 1024**2
MAX_BYTES = 16 * 1024**3
RESERVE = 40 * 1024**3


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]{0,62}', value):
        raise ValueError('Invalid delta identifier')
    return '"' + value + '"'


def cell(value, column):
    kind = 'null' if value is None else {int: 'integer', float: 'real', str: 'text', bytes: 'blob'}.get(type(value))
    if kind == 'null':
        if not column['nullable']: raise ValueError('Unexpected NULL in staged data')
        return ['n']
    if kind != column['affinity']: raise ValueError('Staged storage class differs from the qualified column')
    if kind == 'integer':
        if not -(2**63) <= value < 2**63: raise ValueError('Integer outside int64')
        return ['i', str(value)]
    if kind == 'real':
        if not math.isfinite(value): raise ValueError('Non-finite staged real')
        return ['r', struct.pack('>d', value).hex()]
    if kind == 'text':
        if '\0' in value: raise ValueError('PostgreSQL cannot preserve NUL text')
        value = value.encode('utf-8', errors='strict')
    return ['t' if kind == 'text' else 'b', base64.b64encode(value).decode('ascii')]


def wire(row, columns): return [cell(v, c) for v, c in zip(row, columns, strict=True)]
def raw(value): return json.dumps(value, ensure_ascii=True, separators=(',', ':'), sort_keys=True).encode('ascii')


def ordinary(path):
    p = Path(path)
    if p.is_symlink() or not p.is_file(): raise ValueError('Delta source must be an ordinary private file')
    return p.resolve(strict=True)


def connect(path):
    c = sqlite3.connect(ordinary(path).as_uri() + '?mode=ro', uri=True)
    c.execute('PRAGMA query_only=ON')
    c.execute('PRAGMA cache_size=-4096')
    c.execute('BEGIN')
    return c


def build(context_path, *, reserve=RESERVE):
    context_path = ordinary(context_path)
    root = context_path.parent
    context = json.loads(context_path.read_text())
    if context.get('format') != 'comenzi-business-import-stage-v1': raise ValueError('Invalid stage contract')
    if root.stat().st_mode & 0o077 or root.stat().st_uid != os.getuid(): raise ValueError('Stage must be private')
    output = root / 'delta.ndjson'
    digest = hashlib.sha256()
    size = changes = tables = 0
    deadline = time.monotonic() + 3600
    with output.open('xb') as stream:
        os.chmod(output, 0o600)
        line_limit = MAX_LINE
        def emit(value):
            nonlocal size
            line = raw(value) + b'\n'
            size += len(line)
            if len(line) > line_limit or size > MAX_BYTES or time.monotonic() > deadline:
                raise ValueError('Import delta exceeded its resource bound')
            if shutil.disk_usage(root).free < reserve: raise ValueError('Import disk reserve exhausted')
            stream.write(line); digest.update(line)
        emit({'kind': 'begin', 'format': FORMAT, 'sourceVersion': context['sourceVersion'], 'actionId': context['actionId']})
        for schema in context['manifest']['schemas']:
            key = schema['key']
            if key not in context['changedSchemas']: continue
            source_path = root / 'baseline' / context['paths'][key]
            result_path = root / 'data' / context['resultPaths'][key]
            if not result_path.resolve(strict=True).is_relative_to(root / 'data'):
                raise ValueError('Staged result escaped its private directory')
            before, after = connect(source_path), connect(result_path)
            try:
                for table in schema['tables']:
                    name = table['name']
                    with import_trace.phase('delta table '+key+'.'+name):
                        line_limit = HISTORY_REFERENCE_LINE if key == 'history' and name == 'history_references' else MAX_LINE
                        row_limit = (64 if key == 'history' and name == 'history_references' else 32) * 1024**2
                        for db in (before, after): db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, row_limit)
                        if key == 'history' and name == 'history_revision': continue
                        columns = table['columns']; names = ','.join(identifier(c['name']) for c in columns)
                        select = 'SELECT ' + names + ' FROM ' + identifier(name)
                        actual = [r[1] for r in after.execute('PRAGMA table_xinfo(' + identifier(name) + ')')]
                        if actual != [c['name'] for c in columns]: raise ValueError('Staged schema differs from its manifest')
                        pk = table['primaryKey']
                        indexes = [next(n for n, c in enumerate(columns) if c['name'] == p) for p in pk]
                        # NULL PKs are legal in some original SQLite tables. Such a
                        # table uses exact multiset comparison and atomic replacement.
                        keyed = bool(pk) and not any(db.execute('SELECT 1 FROM ' + identifier(name) + ' WHERE ' +
                            ' OR '.join(identifier(p) + ' IS NULL' for p in pk) + ' LIMIT 1').fetchone() for db in (before, after))
                        emitted = False
                        def begin(mode):
                            nonlocal tables, emitted
                            if emitted: return
                            emit({'kind': 'table', 'schema': key, 'table': name, 'mode': mode})
                            emitted = True; tables += 1
                        if keyed:
                            predicate = ' AND '.join(identifier(p) + ' COLLATE BINARY IS ?' for p in pk)
                            lookup = select + ' WHERE ' + predicate
                            # Bounded indexed probes avoid keeping business rows or
                            # a complete primary-key set in application memory.
                            for previous in before.execute(select):
                                previous_wire = wire(previous, columns)
                                values = tuple(previous[i] for i in indexes)
                                found = after.execute(lookup, values).fetchmany(2)
                                if len(found) > 1: raise ValueError('Staged primary key is not unique')
                                if not found:
                                    begin('keyed'); emit({'kind': 'delete', 'cells': [previous_wire[i] for i in indexes]}); changes += 1
                                elif previous_wire != wire(found[0], columns):
                                    begin('keyed'); emit({'kind': 'upsert', 'cells': wire(found[0], columns)}); changes += 1
                            for current in after.execute(select):
                                current_wire = wire(current, columns)
                                if not before.execute(lookup, tuple(current[i] for i in indexes)).fetchone():
                                    begin('keyed'); emit({'kind': 'upsert', 'cells': current_wire}); changes += 1
                        else:
                            # External SQLite sort contains only SHA256 row digests.
                            # Multiplicities are retained, including equal NULL rows.
                            scratch = sqlite3.connect(root / 'delta-digests.sqlite')
                            try:
                                scratch.execute('PRAGMA journal_mode=OFF'); scratch.execute('PRAGMA cache_size=-4096')
                                scratch.execute('CREATE TABLE IF NOT EXISTS hashes(side INTEGER,h BLOB)')
                                scratch.execute('DELETE FROM hashes')
                                counts = []
                                for side, db in enumerate((before, after)):
                                    count = 0
                                    for row in db.execute(select):
                                        scratch.execute('INSERT INTO hashes VALUES(?,?)', (side, hashlib.sha256(raw(wire(row, columns))).digest()))
                                        count += 1
                                        if count % 8192 == 0 and (time.monotonic() > deadline or shutil.disk_usage(root).free < reserve):
                                            raise ValueError('Delta comparison resource bound exceeded')
                                    counts.append(count)
                                h = []
                                for side in range(2):
                                    digest_rows = hashlib.sha256()
                                    for (value,) in scratch.execute('SELECT h FROM hashes WHERE side=? ORDER BY h', (side,)): digest_rows.update(value)
                                    h.append(digest_rows.digest())
                                if counts[0] != counts[1] or h[0] != h[1]:
                                    begin('replace'); emit({'kind': 'clear'})
                                    for row in after.execute(select): emit({'kind': 'insert', 'cells': wire(row, columns)}); changes += 1
                            finally: scratch.close()
                        if emitted: emit({'kind': 'end_table'})
            finally: before.close(); after.close()
        emit({'kind': 'end', 'tables': tables, 'changes': changes})
        stream.flush(); os.fsync(stream.fileno())
    scratch_path = root / 'delta-digests.sqlite'
    if scratch_path.exists(): scratch_path.unlink()
    receipt = {'format': FORMAT, 'sha256': digest.hexdigest(), 'bytes': size, 'changes': changes, 'tables': tables}
    receipt_path = root / 'delta-receipt.json'
    with receipt_path.open('x') as stream: json.dump(receipt, stream, separators=(',', ':')); stream.flush(); os.fsync(stream.fileno())
    return receipt


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(build(sys.argv[1]), separators=(',', ':')))
        import_trace.dump()
    except Exception as error:
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        sys.exit(1)
