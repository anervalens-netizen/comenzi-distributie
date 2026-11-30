#!/usr/bin/env python3
"""Offline parity checks for the two pure DSH review modules.

The comparator and adapter come from this runner's bundle, never from either
implementation under test. This is fixture replay, not a production sandbox or
proof that arbitrary application code is safe. No API credentials are inherited.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import sysconfig
import tempfile

try:
    import resource
except ImportError:  # The deployed workflow runs on Linux; do not run unbounded elsewhere.
    resource = None


SCHEMA_VERSION = 1
IMPLEMENTATION_FILES = ("review_protocol.py", "review-status.py")
ADAPTER = Path(__file__).resolve().with_name("review_differential_adapter.py")
MAX_OUTPUT_BYTES = 8 * 1024 * 1024
MAX_CORPUS_BYTES = 2 * 1024 * 1024
MAX_CASES = 500
DEFAULT_TIMEOUT = 20.0
MINIMAL_ENV = {"PATH": os.defpath, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
CASE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}\Z")


def isolated_python_env():
    """Allow only this Python installation's verified shared-library directory.

    setup-python toolcache builds may need their own libpython loader path.
    Derive it from the running interpreter, including when it is in a venv;
    never inherit LD_LIBRARY_PATH, LD_PRELOAD or other caller environment values.
    """
    environment = MINIMAL_ENV.copy()
    if not sys.platform.startswith("linux") or not sysconfig.get_config_var("Py_ENABLE_SHARED"):
        return environment
    libraries = [name for key in ("LDLIBRARY", "INSTSONAME")
                 if isinstance(name := sysconfig.get_config_var(key), str)
                 and Path(name).name == name and ".so" in name]
    base = Path(sys.base_prefix).resolve()
    for name in dict.fromkeys((getattr(sys, "platlibdir", "lib"), "lib", "lib64")):
        if not isinstance(name, str) or Path(name).name != name:
            continue
        directory = (base / name).resolve()
        if (directory.is_relative_to(base) and ":" not in str(directory)
                and any((directory / library).is_file() for library in libraries)):
            environment["LD_LIBRARY_PATH"] = str(directory)
            break
    return environment


class ComparisonError(Exception):
    """Machine-readable, payload-free failure; exception text is never exposed."""

    def __init__(self, stage, code):
        super().__init__(code)
        self.stage = stage
        self.code = code


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=True, allow_nan=False).encode("utf-8")


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _read_corpus(path):
    # Bound the read before parsing, including the later integrity reread.
    with path.open("rb") as file:
        raw = file.read(MAX_CORPUS_BYTES + 1)
    if len(raw) > MAX_CORPUS_BYTES:
        raise ComparisonError("corpus", "corpus_too_large")
    return raw


def _strict_json(data, stage):
    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate object key")
            result[key] = value
        return result

    def reject_constant(value):
        raise ValueError("non-finite number")

    def finite_float(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("non-finite number")
        return number

    try:
        return json.loads(data, object_pairs_hook=unique_pairs,
                          parse_constant=reject_constant, parse_float=finite_float)
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise ComparisonError(stage, "invalid_json") from None


def _validate_corpus(corpus):
    if (not isinstance(corpus, dict)
            or type(corpus.get("schemaVersion")) is not int
            or corpus["schemaVersion"] != SCHEMA_VERSION
            or not isinstance(corpus.get("cases"), list)
            or not corpus["cases"]):
        raise ComparisonError("corpus", "invalid_or_empty_corpus")
    if len(corpus["cases"]) > MAX_CASES:
        raise ComparisonError("corpus", "too_many_cases")
    seen = set()
    for case in corpus["cases"]:
        if not isinstance(case, dict) or not isinstance(case.get("id"), str) \
                or not CASE_ID.fullmatch(case["id"]):
            raise ComparisonError("corpus", "invalid_case_id")
        if case["id"] in seen:
            raise ComparisonError("corpus", "duplicate_case_id")
        seen.add(case["id"])
        if not isinstance(case.get("operation"), str) or not isinstance(case.get("args"), list):
            raise ComparisonError("corpus", "invalid_case_operation_or_args")
        if "expected" not in case and "assertions" not in case:
            raise ComparisonError("corpus", "missing_invariant")
        if "assertions" in case:
            assertions = case["assertions"]
            if not isinstance(assertions, list) or not assertions:
                raise ComparisonError("corpus", "invalid_assertions")
            for assertion in assertions:
                if not isinstance(assertion, dict) or set(assertion) != {"path", "equals"} \
                        or not isinstance(assertion["path"], str):
                    raise ComparisonError("corpus", "invalid_assertion")
                _pointer_tokens(assertion["path"])


def _pointer_tokens(pointer):
    if pointer == "":
        return []
    if not pointer.startswith("/") or re.search(r"~(?![01])", pointer):
        raise ComparisonError("corpus", "invalid_assertion_pointer")
    return [part.replace("~1", "/").replace("~0", "~")
            for part in pointer[1:].split("/")]


def _resolve_pointer(value, pointer):
    for token in _pointer_tokens(pointer):
        if isinstance(value, dict) and token in value:
            value = value[token]
        elif isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]*", token) \
                and int(token) < len(value):
            value = value[int(token)]
        else:
            return False, None
    return True, value


def _bundle(root, stage):
    root = Path(root).resolve(strict=True)
    nested = root / "ops/dsh-integration"
    bundle = nested if nested.is_dir() else root
    if not bundle.is_dir():
        raise ComparisonError(stage, "implementation_directory_missing")
    for filename in IMPLEMENTATION_FILES:
        path = bundle / filename
        if path.is_symlink() or not path.is_file() or path.resolve().parent != bundle:
            raise ComparisonError(stage, "implementation_file_missing_or_symlink")
    return bundle


def _file_hashes(bundle):
    return {name: _sha256((bundle / name).read_bytes()) for name in IMPLEMENTATION_FILES}


def _git_identity(bundle):
    """Report only Git facts obtained from the selected source, never a supplied SHA."""
    result = {"status": "unavailable", "head": None, "dirty": None, "filesTracked": None}
    git = shutil.which("git", path=os.defpath)
    if not git:
        return result

    def command(*args):
        return subprocess.run(
            [git, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
             "-C", str(bundle), *args], capture_output=True, check=False, timeout=5,
            env={**MINIMAL_ENV, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull})

    try:
        head = command("rev-parse", "--verify", "HEAD")
        if head.returncode:
            return result
        sha = head.stdout.decode("ascii").strip()
        if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", sha):
            return result
        state = command("status", "--porcelain=v1", "--untracked-files=all")
        tracked = command("ls-files", "--error-unmatch", "--", *IMPLEMENTATION_FILES)
        if state.returncode:
            return {**result, "status": "error", "head": sha}
        return {"status": "available", "head": sha, "dirty": bool(state.stdout),
                "filesTracked": tracked.returncode == 0}
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        return {**result, "status": "error"}


def _identity(bundle):
    files = _file_hashes(bundle)
    return {"implementationSha256": _sha256(_canonical(files)),
            "files": files, "git": _git_identity(bundle)}


def _execute(bundle, payload, expected_ids, stage, timeout):
    # The fresh cwd prevents accidental local imports; -I ignores PYTHONPATH and
    # user packages, -B avoids modifying the implementation through bytecode.
    if resource is None or not hasattr(resource, "RLIMIT_FSIZE"):
        raise ComparisonError(stage, "output_limit_unavailable")

    def limit_output_file():
        # Enforce the bound while the child runs, not after a print regression
        # fills /tmp. One sentinel byte distinguishes overflow from exact fit.
        limit = MAX_OUTPUT_BYTES + 1
        _, inherited_hard = resource.getrlimit(resource.RLIMIT_FSIZE)
        if inherited_hard != resource.RLIM_INFINITY:
            limit = min(limit, inherited_hard)
        resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))

    with tempfile.TemporaryDirectory(prefix="review-parity-") as cwd, \
            tempfile.TemporaryFile() as stdout:
        try:
            process = subprocess.run(
                [sys.executable, "-I", "-B", str(ADAPTER),
                 "--implementation-root", str(bundle)],
                input=payload, stdout=stdout, stderr=subprocess.DEVNULL, check=False,
                cwd=cwd, env=isolated_python_env(), timeout=timeout,
                preexec_fn=limit_output_file)
        except subprocess.TimeoutExpired:
            raise ComparisonError(stage, "execution_timeout") from None
        except (OSError, subprocess.SubprocessError):
            raise ComparisonError(stage, "execution_unavailable") from None
        stdout.seek(0)
        raw = stdout.read(MAX_OUTPUT_BYTES + 1)
    if len(raw) > MAX_OUTPUT_BYTES:
        raise ComparisonError(stage, "output_too_large")
    if process.returncode:
        raise ComparisonError(stage, "execution_failed")
    if not raw.strip():
        raise ComparisonError(stage, "empty_output")
    response = _strict_json(raw, stage)
    if (not isinstance(response, dict) or set(response) != {"schemaVersion", "cases"}
            or type(response.get("schemaVersion")) is not int
            or response["schemaVersion"] != SCHEMA_VERSION
            or not isinstance(response.get("cases"), list)):
        raise ComparisonError(stage, "invalid_output_schema")
    cases = {}
    for case in response["cases"]:
        if not isinstance(case, dict) or set(case) != {"id", "actual"} \
                or not isinstance(case["id"], str):
            raise ComparisonError(stage, "invalid_output_case")
        if case["id"] in cases:
            raise ComparisonError(stage, "duplicate_output_case")
        cases[case["id"]] = case["actual"]
    if set(cases) != set(expected_ids):
        raise ComparisonError(stage, "missing_or_unexpected_output_cases")
    return cases


def _typename(value):
    return {type(None): "null", bool: "boolean", int: "integer", float: "number",
            str: "string", list: "array", dict: "object"}[type(value)]


def _path(parent, key):
    return parent + "/" + str(key).replace("~", "~0").replace("/", "~1")


def _difference(path, kind, baseline_type, candidate_type, operation):
    structure = {"operation": operation, "path": path, "kind": kind, "baselineType": baseline_type,
                 "candidateType": candidate_type}
    return {**structure, "fingerprint": _sha256(_canonical(structure))}


def _compare(baseline, candidate, path="", *, operation):
    """Strict JSON comparison: no dropped fields, numeric coercion or list sorting."""
    if type(baseline) is not type(candidate):
        return [_difference(path, "type", _typename(baseline), _typename(candidate), operation)]
    if isinstance(baseline, dict):
        differences = []
        for key in sorted(baseline.keys() | candidate.keys()):
            child = _path(path, key)
            if key not in baseline:
                differences.append(_difference(child, "unexpected", "missing", _typename(candidate[key]), operation))
            elif key not in candidate:
                differences.append(_difference(child, "missing", _typename(baseline[key]), "missing", operation))
            else:
                differences.extend(_compare(baseline[key], candidate[key], child, operation=operation))
        return differences
    if isinstance(baseline, list):
        differences = []
        for index in range(max(len(baseline), len(candidate))):
            child = _path(path, index)
            if index >= len(baseline):
                differences.append(_difference(child, "unexpected", "missing", _typename(candidate[index]), operation))
            elif index >= len(candidate):
                differences.append(_difference(child, "missing", _typename(baseline[index]), "missing", operation))
            else:
                differences.extend(_compare(baseline[index], candidate[index], child, operation=operation))
        return differences
    if baseline != candidate:
        return [_difference(path, "value", _typename(baseline), _typename(candidate), operation)]
    return []


def _invariants(cases, outputs):
    failures = []
    for case in cases:
        actual = outputs[case["id"]]
        if "expected" in case:
            failures.extend({"caseId": case["id"], "assertion": "expected", **item}
                            for item in _compare(case["expected"], actual, operation=case["operation"]))
        for index, assertion in enumerate(case.get("assertions", [])):
            present, value = _resolve_pointer(actual, assertion["path"])
            differences = _compare(assertion["equals"], value, assertion["path"],
                                   operation=case["operation"]) if present else [
                _difference(assertion["path"], "missing", _typename(assertion["equals"]),
                            "missing", case["operation"])]
            failures.extend({"caseId": case["id"], "assertion": index, **item} for item in differences)
    return {"status": "fail" if failures else "pass", "failures": failures}


def run_comparison(baseline, candidate, corpus, *, timeout=DEFAULT_TIMEOUT):
    """Return a payload-free report. Every incomplete execution is status=error.

    baseline/candidate accept either a repository root or the installed workflow
    bundle. corpus is a JSON file path. A pass requires parity AND both sets of
    independently checked corpus invariants. No files are written by this API.
    """
    report = {"schemaVersion": SCHEMA_VERSION, "status": "error",
              "scope": "dsh-review-fixture-replay",
              "compatibility": {"status": "not_run", "casesCompared": 0},
              "differences": [],
              "invariants": {side: {"status": "not_run", "failures": []}
                             for side in ("baseline", "candidate")},
              "errors": [], "identity": {}}
    stage = "configuration"
    try:
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise ComparisonError(stage, "invalid_timeout")
        stage = "corpus"
        corpus_path = Path(corpus).resolve(strict=True)
        raw = _read_corpus(corpus_path)
        document = _strict_json(raw, stage)
        _validate_corpus(document)
        report["identity"]["corpus"] = {"sha256": _sha256(raw), "caseCount": len(document["cases"])}
        stage = "comparator"
        report["identity"]["comparator"] = {"sha256": _sha256(Path(__file__).read_bytes())}
        stage = "adapter"
        report["identity"]["adapter"] = {"sha256": _sha256(ADAPTER.read_bytes())}
        bundles = {}
        for side, location in (("baseline", baseline), ("candidate", candidate)):
            stage = side
            bundles[side] = _bundle(location, side)
            report["identity"][side] = _identity(bundles[side])
        # Expectations stay in the verifier; implementation processes receive
        # only the operation and synthetic arguments necessary for execution.
        payload = _canonical({"schemaVersion": SCHEMA_VERSION, "cases": [
            {key: case[key] for key in ("id", "operation", "args")}
            for case in document["cases"]]})
        if len(payload) > MAX_CORPUS_BYTES:
            raise ComparisonError("corpus", "adapter_input_too_large")
        ids = [case["id"] for case in document["cases"]]
        outputs = {}
        for side in ("baseline", "candidate"):
            stage = side
            outputs[side] = _execute(bundles[side], payload, ids, side, timeout)
            report["invariants"][side] = _invariants(document["cases"], outputs[side])
        stage = "identity"
        for side in ("baseline", "candidate"):
            if _file_hashes(bundles[side]) != report["identity"][side]["files"]:
                raise ComparisonError(side, "implementation_changed_during_run")
        for label, path in (("corpus", corpus_path), ("comparator", Path(__file__)), ("adapter", ADAPTER)):
            content = _read_corpus(path) if label == "corpus" else path.read_bytes()
            if _sha256(content) != report["identity"][label]["sha256"]:
                raise ComparisonError(label, "verifier_input_changed_during_run")
        for case in document["cases"]:
            report["differences"].extend({"caseId": case["id"], **difference} for difference in
                _compare(outputs["baseline"][case["id"]], outputs["candidate"][case["id"]],
                         operation=case["operation"]))
        report["compatibility"] = {"status": "differences" if report["differences"] else "pass",
                                   "casesCompared": len(ids)}
        report["status"] = "differences" if (report["differences"] or any(
            item["status"] != "pass" for item in report["invariants"].values())) else "pass"
    except ComparisonError as error:
        report["errors"].append({"stage": error.stage, "code": error.code})
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        report["errors"].append({"stage": stage, "code": "comparison_failed"})
    return report


def _write_report(path, text):
    """Atomically write a private report; failed writes cannot leave a success."""
    destination = Path(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent,
                                     prefix=".review-parity-", delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--corpus", required=True)
    parser.add_argument("--output", help="Private JSON report; omit or use - for stdout")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT,
                        help="Maximum seconds per implementation process (default: 20)")
    args = parser.parse_args(argv)
    report = run_comparison(args.baseline, args.candidate, args.corpus, timeout=args.timeout)
    encoded = json.dumps(report, sort_keys=True, indent=2, allow_nan=False) + "\n"
    try:
        if args.output and args.output != "-":
            _write_report(args.output, encoded)
        else:
            sys.stdout.write(encoded)
    except OSError:
        print('{"schemaVersion":1,"status":"error","errors":[{"stage":"output",'
              '"code":"report_write_failed"}]}', file=sys.stderr)
        return 2
    return {"pass": 0, "differences": 1, "error": 2}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
