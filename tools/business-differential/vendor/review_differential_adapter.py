#!/usr/bin/env python3
"""Execute only the pure DSH review functions for the fixed differential runner.

One invocation loads one implementation. The runner must use distinct processes
for baseline and candidate. Inputs and outputs are synthetic JSON; expectations
are evaluated by the runner, independently of this adapter.

The audit hook is a best-effort purity guard, NOT an operating-system sandbox.
It rejects Python-audited networking, process creation, writes and reads other
than the two implementation sources. Run only trusted, reviewed Python code.
"""
import argparse
import copy
import datetime  # Preload the implementation's standard-library dependencies.
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import subprocess  # review-status imports it; invoking it remains forbidden.
import sys


MAX_INPUT_BYTES = 2 * 1024 * 1024
MAX_CASES = 500
OPERATIONS = {
    'pair': ('protocol', 1, 2),
    'fingerprint': ('protocol', 1, 1),
    'disposition': ('protocol', 1, 1),
    'evidence_match_state': ('protocol', 2, 2),
    'source_row': ('status', 4, 4),
    'current_projection': ('status', 3, 3),
}


class PurityViolation(RuntimeError):
    """A requested operation lies outside the adapter's pure-function contract."""


def strict_json(value):
    """Keep booleans, numbers, missing fields and container types distinct."""
    if value is None or type(value) in (str, bool, int):
        return
    if type(value) is float:
        if not math.isfinite(value):
            raise ValueError('Non-finite JSON number')
        return
    if type(value) is list:
        for item in value:
            strict_json(item)
        return
    if type(value) is dict and all(type(key) is str for key in value):
        for item in value.values():
            strict_json(item)
        return
    raise ValueError('Non-JSON result type')


def validate_corpus(value):
    strict_json(value)
    if (not isinstance(value, dict) or type(value.get('schemaVersion')) is not int
            or value['schemaVersion'] != 1 or not isinstance(value.get('cases'), list)
            or not 1 <= len(value['cases']) <= MAX_CASES):
        raise ValueError('Invalid or empty corpus')
    seen = set()
    for case in value['cases']:
        if not isinstance(case, dict):
            raise ValueError('Invalid case')
        identifier, operation, args = case.get('id'), case.get('operation'), case.get('args')
        if (not isinstance(identifier, str) or not re.fullmatch(r'[a-z][a-z0-9_.-]{0,79}', identifier)
                or identifier in seen or not isinstance(operation, str) or operation not in OPERATIONS
                or not isinstance(args, list)):
            raise ValueError('Invalid case identity, operation or arguments')
        _, minimum, maximum = OPERATIONS[operation]
        if not minimum <= len(args) <= maximum:
            raise ValueError('Invalid argument count')
        seen.add(identifier)
    return value['cases']


def source_paths(implementation_root):
    root = Path(implementation_root).resolve(strict=True)
    nested = root / 'ops' / 'dsh-integration'
    bundle = nested if nested.is_dir() else root
    paths = [bundle / 'review_protocol.py', bundle / 'review-status.py']
    for path in paths:
        if path.is_symlink() or not path.is_file():
            raise ValueError('Implementation sources must be regular files')
        path.resolve(strict=True).relative_to(root)
    return [path.resolve(strict=True) for path in paths]


def install_purity_guard(paths):
    allowed = frozenset(str(path) for path in paths)
    violations = []
    filesystem_mutations = {
        'os.remove', 'os.rename', 'os.rmdir', 'os.mkdir', 'os.link', 'os.symlink',
        'os.chmod', 'os.chown', 'os.truncate', 'os.utime', 'os.chdir', 'os.fchdir',
        'os.listdir', 'os.scandir', 'os.putenv', 'os.unsetenv',
    }
    write_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND

    def audit(event, arguments):
        forbidden = (event.startswith(('socket.', 'subprocess.', 'ctypes.', 'sqlite3.', 'fcntl.'))
                     or event in filesystem_mutations
                     or event in ('os.system', 'os.fork', 'os.forkpty', 'os.exec', 'os.posix_spawn',
                                  'os.posix_spawnp', 'os.kill', 'os.killpg', 'pty.spawn'))
        if event == 'open':
            path, mode, flags = arguments
            forbidden = (not isinstance(path, str) or os.path.abspath(path) not in allowed
                         or (isinstance(mode, str) and any(char in mode for char in 'wax+'))
                         or (isinstance(flags, int) and bool(flags & write_flags)))
        if forbidden:
            # Do not retain paths, arguments or data that could contain secrets.
            if len(violations) < 16:
                violations.append(event)
            raise PurityViolation('Pure review adapter rejected a side effect')

    sys.addaudithook(audit)
    return violations


def load_source(name, path):
    # Compile the exact hashed source, never a possibly stale __pycache__ file.
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    code = compile(path.read_bytes(), str(path), 'exec', dont_inherit=True)
    exec(code, module.__dict__)
    return module


def execute(implementation_root, corpus):
    cases = validate_corpus(corpus)
    paths = source_paths(implementation_root)
    sys.dont_write_bytecode = True
    violations = install_purity_guard(paths)
    modules = {
        'protocol': load_source('review_protocol', paths[0]),
        'status': load_source('_review_differential_status', paths[1]),
    }
    rows = []
    for case in cases:
        module, _, _ = OPERATIONS[case['operation']]
        operation = getattr(modules[module], case['operation'])
        actual = operation(*copy.deepcopy(case['args']))
        strict_json(actual)
        if violations:
            # Catch code that swallowed the audit hook's exception.
            raise PurityViolation('Pure review adapter observed a rejected operation')
        rows.append({'id': case['id'], 'actual': actual})
    return {'schemaVersion': 1, 'cases': rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--implementation-root', required=True)
    args = parser.parse_args()
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            raise ValueError('Corpus exceeds input limit')
        corpus = json.loads(raw)
        result = execute(args.implementation_root, corpus)
        print(json.dumps(result, ensure_ascii=True, sort_keys=True, separators=(',', ':'), allow_nan=False))
        return 0
    except BaseException as error:
        # Exception messages may contain source input; return only their class.
        print(json.dumps({'error': {'type': type(error).__name__}}), file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
