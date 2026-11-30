#!/usr/bin/env python3
"""Run the trusted baseline controller against exact Git source blobs."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
PREFIX = "tools/business-differential/"
BOOTSTRAP_BASE = "c2e1795c3c56e391a961ddfaf290c3cf74703b9b"
SOURCES = (
    "lib/partner-billing-period.ts",
    "lib/partner-sales-health.ts",
)
CONTROL = ("run.py", "adapter.py", "adapter.mjs", "ci.py", "cases.json", "vendor/manifest.json",
           "vendor/review-differential.py", "vendor/review_differential_adapter.py")


def git(repo, *args):
    return subprocess.run(["git", "-c", "core.fsmonitor=false", "-C", str(repo), *args],
                          check=True, capture_output=True, timeout=10).stdout


def read_blob(repo, revision, path):
    tree = git(repo, "ls-tree", revision, "--", path).decode("utf-8").strip()
    if not tree:
        raise FileNotFoundError(path)
    metadata, actual_path = tree.split("\t", 1)
    mode, kind, oid = metadata.split()
    if actual_path != path or mode not in ("100644", "100755") or kind != "blob":
        raise ValueError("Non-regular Git input")
    size = int(git(repo, "cat-file", "-s", oid))
    if size > 2 * 1024 * 1024:
        raise ValueError("Git input too large")
    data = git(repo, "cat-file", "blob", oid)
    if len(data) != size:
        raise ValueError("Incomplete Git input")
    return data, oid


def control_origin(repo, baseline, candidate):
    origin, revision = "pinned_baseline", baseline
    try:
        read_blob(repo, baseline, PREFIX + "run.py")
    except FileNotFoundError:
        if baseline != BOOTSTRAP_BASE:
            raise ValueError("Baseline controller missing")
        # A qualified introduction starts from no controller, not a partial one.
        for name in CONTROL:
            try:
                read_blob(repo, baseline, PREFIX + name)
            except FileNotFoundError:
                continue
            raise ValueError("Incomplete bootstrap baseline controller")
        origin, revision = "candidate_bootstrap", candidate
    for name in CONTROL:
        expected, _ = read_blob(repo, revision, PREFIX + name)
        actual = HERE / name
        if actual.is_symlink() or actual.read_bytes() != expected:
            raise ValueError("Controller differs from pinned " + origin)
    return origin


def run(repo, baseline, candidate):
    repo = Path(repo).resolve(strict=True)
    for revision in (baseline, candidate):
        if not re.fullmatch(r"[a-f0-9]{40}", revision):
            raise ValueError("Full Git commit required")
        if git(repo, "rev-parse", revision + "^{commit}").decode().strip() != revision:
            raise ValueError("Commit identity mismatch")
    origin = control_origin(repo, baseline, candidate)
    spec = importlib.util.spec_from_file_location("_comenzi_business_ci_runner", HERE / "run.py")
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    with tempfile.TemporaryDirectory(prefix="comenzi-differential-ci-") as temporary:
        roots, identities = {}, {}
        for side, revision in (("baseline", baseline), ("candidate", candidate)):
            root = Path(temporary) / side
            blobs = {}
            for name in SOURCES:
                data, oid = read_blob(repo, revision, name)
                output = root / name
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(data)
                blobs[name] = {"gitBlob": oid, "sha256": hashlib.sha256(data).hexdigest()}
            roots[side] = root
            identities[side] = {"commit": revision, "files": blobs}
        report = runner.run_comparison(roots["baseline"], roots["candidate"], HERE / "cases.json")
    report["ci"] = {"controlSource": origin, "revisions": identities}
    return report


def write_report(path, text):
    """Write privately and atomically without importing rejected control code."""
    destination = Path(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent,
                                     prefix=".comenzi-differential-", delete=False) as file:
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        report = run(args.repository, args.baseline, args.candidate)
    except Exception:
        # Keep unexpected ordinary failures payload-free and replace stale reports.
        report = {"schemaVersion": 1, "status": "error", "scope": "comenzi-business-fixture-replay",
                  "errors": [{"stage": "ci", "code": "git_or_control_identity_invalid"}]}
    try:
        write_report(args.output, json.dumps(report, indent=2, sort_keys=True) + "\n")
    except (OSError, ValueError):
        return 2
    print(json.dumps({"status": report["status"], "scope": report["scope"]}))
    return {"pass": 0, "differences": 1}.get(report["status"], 2)


if __name__ == "__main__":
    raise SystemExit(main())
