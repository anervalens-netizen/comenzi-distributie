#!/usr/bin/env python3
"""Stage, validate and atomically publish one network generation under an explicit private root."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from contextvars import copy_context
import fcntl
import json
import os
from pathlib import Path
import shutil
import sqlite3
import time
import uuid
import activations
import import_trace
from activation_focus_evidence import build_focus_evidence
from activation_report import build_report, build_report_incremental, IncrementalReportUnavailable
from activation_versions import FACTS_VERSION


def submit_phase(pool, task):
    # Each worker needs its own copy of the parent trace nesting state.
    return pool.submit(copy_context().run, task)


@contextmanager
def authorized_publication(settings_db, authorization, required_scope='global'):
    """Hold the session/profile writer lock until publication is durable.

    The authorization is a private server-derived handle, never a raw cookie.
    This is intentionally separate from offline maintenance callers.
    """
    path=Path(settings_db).resolve().as_uri()+'?mode=rw'
    db=sqlite3.connect(path,timeout=5,uri=True)
    try:
        db.execute('BEGIN IMMEDIATE')
        valid=db.execute('''SELECT 1 FROM users u JOIN sessions s ON s.user_id=u.id
            WHERE u.id=? AND u.role='manager' AND u.active=1 AND u.must_change_password=0
            AND u.profile_revision=? AND u.manager_scope=? AND u.manager_scope=?
            AND s.token_hash=? AND s.expires_at>?''',
            (authorization.get('userId'),authorization.get('profileVersion'),
             authorization.get('managerScope'),required_scope,authorization.get('tokenHash'),int(time.time()*1000))).fetchone()
        if not valid:raise PermissionError('Sesiunea sau drepturile managerului s-au schimbat.')
        yield db
    finally:
        db.rollback();db.close()


def rules_payload(rules):
    return json.dumps(rules,sort_keys=True,separators=(',',':')) if rules else ''


def report_state(path,generation,rules):
    """The published report metadata when it still describes this ledger."""
    if not path.is_file():return None
    try:
        connection=sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True)
        try:
            meta=dict(connection.execute('SELECT key,value FROM report_meta'))
        finally:
            connection.close()
    except sqlite3.Error:
        return None
    if meta.get('version')!='4' or meta.get('factsVersion')!=FACTS_VERSION:return None
    if meta.get('sourceGeneration')!=generation or meta.get('rules')!=rules_payload(rules):return None
    return meta


def report_counts(path):
    connection=sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True)
    try:
        counts=dict(connection.execute("SELECT CASE WHEN month='' THEN 'undated' ELSE 'dated' END,SUM(count) FROM monthly GROUP BY 1"))
        imports=len(json.loads(dict(connection.execute('SELECT key,value FROM report_meta'))['sourceImports']))
        return counts,imports
    finally:
        connection.close()


def verify_ledger(connection):
    """Check all staged ledger pages, index entries, uniqueness and relations."""
    if [row[0] for row in connection.execute('PRAGMA integrity_check')]!=['ok']:
        raise ValueError('Invalid ledger')
    if connection.execute('PRAGMA foreign_key_check').fetchall():raise ValueError('Invalid ledger')


def verify_report(path,generation,rebuilt):
    """Verify the staged report and return the digest of its published bytes.

    A rebuilt report is structurally checked because this run wrote it; a reused
    report is the already verified parent file. The digest proves that the
    published bytes are the verified bytes.
    """
    connection=sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True)
    try:
        connection.execute('PRAGMA cache_size=-196608')
        connection.execute(f'PRAGMA mmap_size={1280*1024**2}')
        meta=dict(connection.execute('SELECT key,value FROM report_meta'))
        if meta.get('sourceGeneration')!=generation:raise ValueError('Invalid activation report')
        if rebuilt and [row[0] for row in connection.execute('PRAGMA integrity_check')]!=['ok']:raise ValueError('Invalid activation report')
    finally:
        connection.close()
    return activations.digest(path)


def run_job(directory,batches,rules=None,before_publish=None,publication_guard=None,before_stage=None,force_reconcile=False,repair_excel_dates=False,changes=None):
    if (force_reconcile or repair_excel_dates) and batches:raise ValueError('Maintenance cannot mix in new imports')
    if force_reconcile and repair_excel_dates:raise ValueError('Choose one maintenance mode')
    root=Path(directory).resolve();root.mkdir(mode=0o700,parents=True,exist_ok=True)
    with (root/'.activation-job.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        current=(root/'current').resolve() if (root/'current').is_symlink() else root
        generations=root/'generations'
        if generations.is_symlink():raise ValueError('Invalid generation directory')
        generations.mkdir(mode=0o700,exist_ok=True)
        if current!=root and (current.parent!=generations or not current.is_dir()):raise ValueError('Invalid current generation')
        if before_stage:before_stage(current)
        stage=generations/str(uuid.uuid4());stage.mkdir(mode=0o700)
        pool=ThreadPoolExecutor(max_workers=2) if changes else None
        try:
            source_path=current/'activations.sqlite'
            if source_path.exists():
                with import_trace.phase('stage-copy'):
                    if changes:
                        from sim_changes import seed
                        seed(changes.root,current,stage)
                    else:
                        source=sqlite3.connect(source_path.as_uri()+'?mode=ro',uri=True);target=sqlite3.connect(stage/'activations.sqlite')
                        try:source.backup(target)
                        finally:source.close();target.close()
                originals=current/'activation-originals'
                if originals.exists():
                    (stage/'activation-originals').mkdir(mode=0o700)
                    for p in originals.glob('*.xlsx'):
                        if p.is_symlink() or not p.is_file() or activations.digest(p)!=p.stem:raise ValueError('Invalid retained original')
                        os.link(p,stage/'activation-originals'/p.name)
            c=activations.connect(stage,staged=True)
            receipts=[]; import_ids=[]; old_generation=None; new_generation=None; delta=None; date_repair=None
            try:
                if changes:changes.begin(c,'vodafone_ledger')
                old=c.execute("SELECT value FROM activation_meta WHERE key='generation'").fetchone()
                old_generation=old[0] if old else None
                with import_trace.phase('ledger-import'):
                    for batch in batches:
                        options=dict(batch);paths=[Path(p) for p in options.pop('files')]
                        receipt=activations.import_files(c,stage,paths,defer_rebuild=True,**options)
                        import_ids.extend(r['import_id'] for r in receipt['files'] if r['status']=='imported')
                        receipts.append(receipt)
                # The staged copy is private; commit all affected components as a
                # single reconciliation after every source has been imported.
                c.execute('BEGIN IMMEDIATE')
                try:
                    if force_reconcile:
                        # Repair previously mis-keyed derived facts without
                        # changing immutable imports, original files or receipts.
                        activations.rebuild(c)
                        delta={'full':True,'serials':set(),'imeis':set(),'sites':set()}
                    elif repair_excel_dates:
                        date_repair=activations.repair_vodafone_excel_dates(c,stage)
                        repaired=date_repair.pop('movement_ids')
                        if repaired:
                            delta=activations.reconcile_imports(c,[],movement_ids=repaired)
                    else:
                        with import_trace.phase('ledger-reconcile'):
                            delta=activations.reconcile_imports(c,import_ids)
                    c.commit()
                except BaseException:
                    c.rollback()
                    raise
                with import_trace.phase('ledger-verify'):
                    activations.verify_batches(c,import_ids)
                    if changes:changes.finish(c,'vodafone_ledger')
                    else:verify_ledger(c)
                row=c.execute("SELECT value FROM activation_meta WHERE key='generation'").fetchone()
                new_generation=row[0] if row else None
                # The published bytes are made durable before the pointer moves.
                c.execute('PRAGMA synchronous=FULL')
                c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            finally:c.close()
            if repair_excel_dates and delta is None:
                # Idempotent maintenance: no new generation for no proven changes.
                shutil.rmtree(stage)
                return {'generation':current.name,'previousGeneration':current.name,
                        'imports':[],'dateRepair':date_repair,'unchanged':True}
            def check_ledger():
                with import_trace.phase('ledger-integrity'):
                    db=sqlite3.connect((stage/'activations.sqlite').as_uri()+'?mode=ro',uri=True)
                    try:
                        db.execute('PRAGMA cache_size=-262144')
                        db.execute(f'PRAGMA mmap_size={640*1024**2}')
                        verify_ledger(db)
                    finally:db.close()
            def focus():
                try:
                    with import_trace.phase('focus-evidence'):
                        return build_focus_evidence(stage)
                except (OSError,sqlite3.DatabaseError,ValueError) as exc:
                    return 'unavailable: '+type(exc).__name__
            if pool:
                checked=submit_phase(pool, check_ledger)
                evidence=submit_phase(pool, focus)
            report_path=current/'activation-report.sqlite'
            fallback=None
            rebuilt=True
            published=report_state(report_path,new_generation,rules) if report_path.is_file() else None
            if delta['full'] or not report_path.is_file() or not old_generation:
                fallback='full ledger reconciliation or no previous report'
            elif new_generation==old_generation and published is not None:
                # The reconciliation changed no fact, so the published report is
                # still exact. Reuse it instead of copying and rebuilding it.
                with import_trace.phase('report-reuse'):
                    os.link(report_path,stage/'activation-report.sqlite')
                counts,imports=report_counts(report_path)
                report={'counts':counts,'imports':imports,'builtAt':published['builtAt'],'mode':'reused'}
                rebuilt=False
            else:
                with import_trace.phase('report-incremental'):
                    os.link(report_path,stage/'activation-report.sqlite')
                    try:
                        report=build_report_incremental(stage,delta,old_generation,rules,changes=changes)
                    except IncrementalReportUnavailable as exc:
                        fallback=str(exc)
            if fallback:
                with import_trace.phase('report-full'):
                    report=build_report(stage,rules)
                    report['rebuildReason']=fallback
            report['focusEvidence']=evidence.result() if pool else focus()
            with import_trace.phase('report-verify'):
                report['sha256']=verify_report(stage/'activation-report.sqlite',new_generation,rebuilt)
            if pool:checked.result()
            if before_publish:before_publish(stage)
            for name in ['activations.sqlite','activation-report.sqlite']:
                with (stage/name).open('rb') as f:os.fsync(f.fileno())
            fd=os.open(stage,os.O_RDONLY)
            try:os.fsync(fd)
            finally:os.close(fd)
            # A caller enforcing session revocation must hold its application
            # writer transaction across the actual pointer change, not merely
            # check it in before_publish. The guard is entered only after the
            # stage is durable and remains held through the directory fsync.
            with import_trace.phase('publish'):
                with publication_guard(stage) if publication_guard else nullcontext():
                    pointer=root/('.current-'+str(uuid.uuid4()))
                    pointer.symlink_to(stage.relative_to(root),target_is_directory=True)
                    os.replace(pointer,root/'current')
                    fd=os.open(root,os.O_RDONLY)
                    try:os.fsync(fd)
                    finally:os.close(fd)
            return {'generation':stage.name,'previousGeneration':current.name if current!=root else 'legacy','imports':receipts,'report':report,**({'dateRepair':date_repair} if date_repair is not None else {})}
        except BaseException:
            # Keep failed staging and originals for private diagnosis. The old pointer is unchanged.
            raise
        finally:
            if pool:pool.shutdown(wait=True)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--data-dir',type=Path,required=True);p.add_argument('--manifest',type=Path,required=True);p.add_argument('--rules',type=Path);p.add_argument('--force-reconcile',action='store_true');p.add_argument('--repair-excel-dates',action='store_true')
    a=p.parse_args();os.umask(0o077)
    print(json.dumps(run_job(a.data_dir,json.loads(a.manifest.read_text()),json.loads(a.rules.read_text()) if a.rules else None,force_reconcile=a.force_reconcile,repair_excel_dates=a.repair_excel_dates)))
