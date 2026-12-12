#!/usr/bin/env python3
"""Private computation adapter. Only the PostgreSQL publisher can commit business data."""
import contextlib
import json
import os
from pathlib import Path
import sqlite3
import sys

import import_trace


def validate_private_stage():
    value = os.environ.get('MOBIUP_BUSINESS_IMPORT_STAGE')
    if not value: raise ValueError('Explicit private stage required')
    record = Path(value)
    if record.is_symlink() or not record.is_file(): raise ValueError('Invalid private stage record')
    root = record.parent.resolve(strict=True)
    info = root.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077: raise ValueError('Stage is not private')
    context = json.loads(record.read_text())
    data = root / 'data'
    if context.get('format') != 'comenzi-business-import-stage-v1' or data.is_symlink() or not data.is_dir():
        raise ValueError('Invalid private stage contract')
    if os.environ.get('MOBIUP_DATABASE_ENGINE') != 'sqlite' or Path(os.environ['MOBIUP_DATA_DIR']).resolve(strict=True) != data:
        raise ValueError('Private calculation cannot use authoritative storage')
    if Path(os.environ['MOBIUP_ACTIVATIONS_DIR']).resolve(strict=True) != data:
        raise ValueError('Private activation root differs')
    return root, context


def run(request):
    root, context = validate_private_stage()
    job = request['job']
    if (job['id'], job['kind'], job['actor']['id'], job['source']['sha256']) != (
        context['jobId'], context['kind'], context['actorId'], context['sourceHash']):
        raise ValueError('Private stage identity differs')
    if request['mode'] != 'execute': raise ValueError('Reconciliation requires the PostgreSQL receipt')
    if request['action'] == 'commit' and (context.get('actionId') != request['action_id'] or context.get('phase') != 'calculation'):
        raise ValueError('Private commit calculation is not admitted')
    if job['kind'] == 'sales_location':
        import import_engine_history as history_adapter
        return history_adapter.run(request, stage_only=True)
    import import_engine_sim as sim_adapter
    try:
        return sim_adapter.run(request, stage_only=True)
    except sim_adapter.MailSourceRejected:
        if request['action'] != 'preview' or job.get('channel') != 'mail':
            raise
        return {'state': 'failed', 'error': {'code': 'mail_source_rejected',
                'message': 'Fișierul original nu a trecut verificarea previzualizării din mail.'}}


if __name__ == '__main__':
    os.umask(0o077)
    try:
        with contextlib.redirect_stdout(sys.stderr): result = run(json.load(sys.stdin))
        print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))
        import_trace.dump()
    except Exception as error:
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        sys.exit(1)
