#!/usr/bin/env python3
"""Opt-in phase timing for the private SIM import calculation.

Tracing is off unless MOBIUP_IMPORT_TRACE is set, so the normal import path
keeps no timing state and writes no extra output. When it is enabled, every
phase is measured and written to MOBIUP_IMPORT_TRACE_FILE, a private file in
the stage directory, or to stderr when no file is given. The trace contains
phase names, durations and process IO counters only: no source row, customer
value or production data is ever traced.
"""
import json
import os
import sys
import time
from contextlib import contextmanager
from contextvars import ContextVar

ENVIRONMENT = 'MOBIUP_IMPORT_TRACE'
FILE_ENVIRONMENT = 'MOBIUP_IMPORT_TRACE_FILE'
_enabled = os.environ.get(ENVIRONMENT, '').strip().lower() in ('1', 'true', 'yes', 'on')
_phases = []
_in_phase = ContextVar('in_import_phase', default=False)


def enabled():
    return _enabled


def enable():
    """Turn tracing on for this process; used by the measurement harness."""
    global _enabled
    _enabled = True


def io_counters():
    counters = {}
    try:
        with open('/proc/self/io', 'r') as stream:
            for line in stream:
                key, _, value = line.partition(':')
                counters[key.strip()] = int(value.strip())
    except (OSError, ValueError):
        pass
    return counters


@contextmanager
def phase(name):
    """Measure one phase; nested phases are reported separately, not summed."""
    if not _enabled:
        yield
        return
    outer = not _in_phase.get()
    token = _in_phase.set(True)
    start = time.perf_counter()
    try:
        yield
    finally:
        _in_phase.reset(token)
        _phases.append((name, round(time.perf_counter() - start, 4), outer))


def reset():
    """Drop the collected phases; used between measured operations."""
    _phases.clear()


def snapshot():
    """Return the collected phases without writing them."""
    return [{'phase': name, 'seconds': seconds} for name, seconds, _ in _phases]


def payload():
    """The measured document of this process."""
    counters = io_counters()
    return {'phases': snapshot(), 'totalSeconds': round(sum(seconds for _, seconds, outer in _phases if outer), 4),
            'io': {key: counters.get(key, 0) for key in ('rchar', 'wchar', 'read_bytes', 'write_bytes', 'syscr', 'syscw')}}


def dump(stream=None):
    """Write the measured document; returns the payload."""
    if not _enabled:
        return None
    document = payload()
    target = os.environ.get(FILE_ENVIRONMENT, '').strip()
    if target:
        try:
            with open(target, 'w') as trace_file:
                json.dump(document, trace_file, separators=(',', ':'))
            return document
        except OSError:
            pass
    (stream or sys.stderr).write('import-trace ' + json.dumps(document, separators=(',', ':')) + '\n')
    (stream or sys.stderr).flush()
    return document
