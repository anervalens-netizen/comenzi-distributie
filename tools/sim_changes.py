"""Transactional first images for a disposable PostgreSQL SIM calculation.

Only stage-owned files are consumed. The authoritative database, the
reporting components and offline activation jobs never use this path.
"""
import json
import os
from pathlib import Path

from business_import_delta import identifier, declared_key, ordinary

LARGE = {
    'vodafone_ledger': {'activation_movements', 'activation_occurrences', 'activation_facts',
                         'activation_observations', 'activation_effective_movements'},
    'vodafone_report': {'details', 'cohorts', 'monthly_contributions'},
}


def check_journals(*paths):
    for path in paths:
        for suffix in ('-wal', '-journal', '-shm'):
            sidecar = Path(str(path) + suffix)
            if not os.path.lexists(sidecar):
                continue
            # A read-only preview can create an empty WAL and a shared
            # memory index. Neither contains transactions. Leave them at
            # the old path. Never detach a database with pending frames.
            if (sidecar.is_symlink() or not sidecar.is_file() or suffix == '-journal' or
                    (suffix == '-wal' and sidecar.stat().st_size != 0)):
                raise ValueError('Unexpected SIM journal')


def identity(path):
    check_journals(path)
    stat = ordinary(path).stat()
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns]


def seed(root, current, stage, *, report=False):
    """Transfer the private seed once. A failed calculation cannot be retried."""
    source = current / ('activation-report.sqlite' if report else 'activations.sqlite')
    base = root / 'baseline' / source.name
    destination = stage / source.name
    if (current != root / 'data/generations/postgresql-snapshot' or
            stage.parent != current.parent or source.is_symlink() or base.is_symlink() or
            not base.samefile(source) or source.stat().st_nlink != (3 if report else 2) or
            source.stat().st_mode & 0o222 or source.stat().st_uid != os.getuid()):
        raise ValueError('Expected independent read-only SIM seed')
    if report and (destination.is_symlink() or not destination.samefile(source)):
        raise ValueError('Unexpected report copy')
    check_journals(source, base, destination)
    if report:
        source.unlink()
    else:
        source.rename(destination)
    base.unlink()
    if destination.stat().st_nlink != 1:
        raise ValueError('Shared SIM working ledger')
    destination.chmod(0o600)
    # A cold, multi-gigabyte integrity check follows indexes in a random
    # order. Queue sequential read-ahead before SQLite opens this inode.
    # This is advisory only. No page is pinned or trusted by the verifier.
    if hasattr(os, 'posix_fadvise') and hasattr(os, 'POSIX_FADV_WILLNEED'):
        try:
            with destination.open('rb') as handle:
                chunk = 1024**2
                for offset in range(0, destination.stat().st_size, chunk):
                    os.posix_fadvise(handle.fileno(), offset, chunk, os.POSIX_FADV_WILLNEED)
        except OSError:
            pass


class Changes:
    def __init__(self, root, context):
        self.root = root
        self.context = context
        self.tables = {s['key']: s['tables'] for s in context['manifest']['schemas'] if s['key'] in LARGE}
        self.recorded = {}

    def begin(self, db, schema):
        # Record both sides of UPDATE (including key moves). With recursion
        # enabled, SQLite also exposes the implicit DELETE of REPLACE.
        if db.execute("SELECT 1 FROM sqlite_schema WHERE type='trigger'").fetchone():
            raise ValueError('Unexpected SIM trigger')
        db.execute('PRAGMA recursive_triggers=ON')
        if db.execute('PRAGMA recursive_triggers').fetchone()[0] != 1:
            raise ValueError('SIM change recording unavailable')
        db.execute('PRAGMA cache_size=-98304')
        db.execute('PRAGMA temp_store=FILE')
        base = self.root / 'baseline' / (schema + '.before')
        db.execute('ATTACH DATABASE ? AS prior', (str(base),))
        db.execute('BEGIN')
        large = LARGE[schema]
        for table in self.tables[schema]:
            name = table['name']
            quoted = identifier(name)
            cols = [c['name'] for c in table['columns']]
            fields = ','.join(map(identifier, cols))
            if [r[1] for r in db.execute('PRAGMA main.table_xinfo('+quoted+')')] != cols:
                raise ValueError('SIM columns changed')
            pk = table['primaryKey']
            if name not in large:
                if pk and declared_key(db, name) == pk:
                    keys = ','.join(map(identifier, pk))
                    db.execute(f'CREATE TABLE prior.{quoted}({fields},PRIMARY KEY({keys}))')
                    db.execute(f'INSERT INTO prior.{quoted} SELECT * FROM main.{quoted}')
                else:
                    db.execute(f'CREATE TABLE prior.{quoted} AS SELECT * FROM main.{quoted}')
                continue
            if not pk or declared_key(db, name) != pk:
                raise ValueError('SIM identity changed')
            keys = ','.join(map(identifier, pk))
            if db.execute(f'SELECT 1 FROM main.{quoted} WHERE ' +
                          ' OR '.join(identifier(k)+' IS NULL' for k in pk)+' LIMIT 1').fetchone():
                raise ValueError('Unexpected NULL SIM key')
            journal = identifier('changes_' + name)
            db.execute(f'CREATE TEMP TABLE {journal}(_old INTEGER,{fields},PRIMARY KEY({keys})) WITHOUT ROWID')
            for event, images in [('INSERT', ['NEW']), ('DELETE', ['OLD']), ('UPDATE', ['OLD', 'NEW'])]:
                statements = []
                for image in images:
                    values = ','.join(image+'.'+identifier(c) for c in cols)
                    old = 'OLD.rowid' if image == 'OLD' else 'NULL'
                    # An outer OR REPLACE can override an inner OR IGNORE.
                    # Test absence explicitly so the first image always wins.
                    # NEW/OLD inherit source affinity. Unary plus keeps
                    # the raw key and avoids a scan of the untyped journal.
                    match = ' AND '.join(f'{identifier(k)}=+{image}.{identifier(k)}' for k in pk)
                    statements.append(f'INSERT INTO {journal} SELECT {old},{values} WHERE NOT EXISTS '
                                      f'(SELECT 1 FROM {journal} WHERE {match});')
                trigger = identifier('track_' + event + '_' + name)
                db.execute(f'CREATE TEMP TRIGGER {trigger} AFTER {event} ON main.{quoted} BEGIN ' +
                           ''.join(statements)+' END')
        db.commit()

    def finish(self, db, schema):
        path = self.root / 'baseline' / (schema + '.after')
        db.execute('ATTACH DATABASE ? AS modified', (str(path),))
        db.execute('BEGIN')
        for table in self.tables[schema]:
            name = table['name']
            if name not in LARGE[schema]:
                continue
            quoted = identifier(name)
            journal = identifier('changes_' + name)
            fields = ','.join(identifier(c['name']) for c in table['columns'])
            keys = ','.join(map(identifier, table['primaryKey']))
            for alias in ('prior', 'modified'):
                db.execute(f'CREATE TABLE {alias}.{quoted}({fields},PRIMARY KEY({keys}))')
            db.execute(f'INSERT INTO prior.{quoted}(rowid,{fields}) SELECT _old,{fields} '
                       f'FROM {journal} WHERE _old IS NOT NULL')
            db.execute(f'INSERT INTO modified.{quoted} SELECT m.* FROM {journal} j '
                       f'CROSS JOIN main.{quoted} m USING({keys}) ORDER BY m.rowid')
        db.commit()
        for alias in ('prior', 'modified'):
            if db.execute(f'PRAGMA {alias}.integrity_check').fetchall()[0][0] != 'ok':
                raise ValueError('Invalid SIM changes')
            db.execute('DETACH DATABASE '+alias)
        self.recorded[schema] = [identity(self.root/'baseline'/(schema+ext)) for ext in ('.before','.after')]

    def seal(self, stage):
        if 'vodafone_ledger' not in self.recorded:
            raise ValueError('Unrecorded SIM ledger')
        for key, files in self.recorded.items():
            files.append(identity(stage / self.context['paths'][key]))
        with (self.root/'baseline'/'sim-changes.json').open('x') as out:
            json.dump([self.context['actionId'], self.recorded], out)
            out.flush()
            os.fsync(out.fileno())


def snapshots(root, context, schema, result):
    if schema not in LARGE or (root/'baseline'/'activations.sqlite').exists():
        return None
    action, recorded = json.loads(ordinary(root/'baseline'/'sim-changes.json').read_text())
    if action != context['actionId'] or 'vodafone_ledger' not in recorded:
        raise ValueError('Unbound SIM changes')
    if schema not in recorded:
        return None
    files = [root/'baseline'/(schema+ext) for ext in ('.before','.after')]
    if recorded[schema] != [identity(path) for path in [*files, result]]:
        raise ValueError('Changed SIM snapshot')
    return files
