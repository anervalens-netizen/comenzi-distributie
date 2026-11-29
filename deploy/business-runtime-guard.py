#!/usr/bin/env python3
"""Read-only ExecStartPre admission for an owner-qualified PostgreSQL release.

The policy is installed by the operator, outside candidate releases. This program
never changes a selector, starts a unit, creates schema, or repairs admission.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from urllib.parse import parse_qsl, unquote, urlsplit


SCHEMAS = "application,sales,usage,history,vodafone_ledger,vodafone_report,digi_ledger,digi_report,partner_activity,vodafone_focus"
FORMAT = "comenzi-business-start-policy-v1"
SQL = """SELECT json_build_object(
 'database',current_database(),'role',current_user,
 'contract_version',left(contract_version,100),'state',left(state,20),
 'schema_names',left(schema_names,300),'data_generation',left(data_generation::text,100)
)::text FROM application.business_runtime_contract WHERE id=1;"""


class Refusal(Exception):
    pass


def require(value, message):
    if not value:
        raise Refusal(message)


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        require(key not in value, "Duplicate policy key")
        value[key] = item
    return value


def stamp(value):
    return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns


def read_file(path, limit, *, owner=None):
    path = Path(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1,
                "Expected a regular file with one link")
        require(before.st_size <= limit and not before.st_mode & 0o022,
                "Unsafe file size or write permissions")
        require(owner is None or before.st_uid == owner, "File owner changed")
        with os.fdopen(os.dup(fd), "rb") as source:
            data = source.read(limit + 1)
        require(len(data) <= limit and stamp(before) == stamp(os.fstat(fd)),
                "File changed during admission")
        return data
    finally:
        os.close(fd)


def absolute(value):
    require(isinstance(value, str) and value.startswith("/")
            and str(Path(value)) == value and ".." not in Path(value).parts,
            "An absolute normalized path is required")
    return Path(value)


def checked_file(reference):
    require(set(reference) == {"path", "resolved", "sha256"}, "Invalid file reference")
    path, resolved = absolute(reference["path"]), absolute(reference["resolved"])
    require(path.resolve(strict=True) == resolved and not resolved.is_symlink(),
            "Qualified file path changed")
    require(re.fullmatch("[a-f0-9]{64}", reference["sha256"]) is not None,
            "Invalid file fingerprint")
    data = read_file(resolved, 128 * 1024 * 1024)
    require(hashlib.sha256(data).hexdigest() == reference["sha256"], "Qualified file bytes changed")
    return data


def load_policy(path):
    candidate = absolute(path)
    require(candidate.resolve(strict=True) == candidate, "Policy cannot use a symlink")
    for parent in candidate.parents:
        info = parent.stat()
        require(info.st_uid == 0 and not info.st_mode & 0o022,
                "Policy ancestry must be controlled by root")
    policy = json.loads(read_file(candidate, 1024 * 1024, owner=0), object_pairs_hook=unique_object)
    require(policy.get("format") == FORMAT, "Unknown start policy")
    return policy


def release_state(policy):
    release = policy["release"]
    require(re.fullmatch("[a-f0-9]{40}", release["sha"]) is not None, "Invalid qualified revision")
    root = absolute(release["root"])
    require(root.resolve(strict=True) == root, "Release root changed")
    expected = root / "releases" / release["sha"]
    current = absolute(release["current_link"])
    require(current.is_symlink() and current.resolve(strict=True) == expected,
            "Current release is not the qualified PostgreSQL release")
    require(expected.resolve(strict=True) == expected, "Qualified release cannot be redirected")
    files = release["files"]
    require(isinstance(files, dict) and "RELEASE.json" in files and "server.js" in files,
            "Qualified release files are missing")
    manifest = None
    for name, digest in files.items():
        require(isinstance(name, str) and not name.startswith("/") and ".." not in Path(name).parts,
                "Invalid release member")
        data = checked_file({"path": str(expected / name), "resolved": str(expected / name), "sha256": digest})
        if name == "RELEASE.json":
            manifest = json.loads(data, object_pairs_hook=unique_object)
    require(manifest["sha"] == release["sha"] and manifest["resourceMode"] == "private",
            "Release metadata does not match admission")
    return str(expected)


def connection(value, expected):
    require(isinstance(value, str) and value and not any(c in value for c in "\r\n\0"),
            "PostgreSQL credential is missing")
    try:
        uri = urlsplit(value)
        query = parse_qsl(uri.query, strict_parsing=True)
        require(uri.scheme in ("postgres", "postgresql") and not uri.fragment,
                "Invalid PostgreSQL URL")
        require(len(query) <= 1 and all(key == "sslmode" for key, _ in query),
                "Unexpected PostgreSQL connection option")
        sslmode = dict(query).get("sslmode", "prefer")
        require(sslmode in ("disable", "prefer", "require", "verify-ca", "verify-full"),
                "Unsupported connection security mode")
        actual = {"host": uri.hostname, "port": uri.port or 5432,
                  "database": unquote(uri.path[1:]), "role": unquote(uri.username or ""),
                  "sslmode": sslmode}
        require(actual == expected and uri.password is not None, "Connection identity changed")
        password = unquote(uri.password)
        require(not any(c in password for c in "\r\n\0"), "Invalid credential encoding")
        return {**actual, "password": password}
    except (ValueError, TypeError):
        raise Refusal("Invalid PostgreSQL connection configuration") from None


def database_state(psql, endpoint):
    environment = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C",
                   "PGHOST": endpoint["host"], "PGPORT": str(endpoint["port"]),
                   "PGDATABASE": endpoint["database"], "PGUSER": endpoint["role"],
                   "PGPASSWORD": endpoint["password"], "PGSSLMODE": endpoint["sslmode"],
                   "PGPASSFILE": "/dev/null", "PGCONNECT_TIMEOUT": "5",
                   "PGOPTIONS": "-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000"}
    result = subprocess.run([psql, "--no-psqlrc", "--no-password", "--no-align", "--tuples-only",
                             "--quiet", "--set=ON_ERROR_STOP=1", "--command", SQL],
                            env=environment, stdin=subprocess.DEVNULL, capture_output=True, timeout=8, check=False)
    require(result.returncode == 0 and len(result.stdout) <= 16384 and len(result.stderr) <= 16384,
            "Read-only PostgreSQL admission failed")
    require(len(result.stdout.splitlines()) == 1, "Expected one migration admission row")
    return json.loads(result.stdout, object_pairs_hook=unique_object)


def admit(policy, unit, environment, *, observe=database_state):
    require(policy.get("format") == FORMAT, "Unknown start policy")
    require(unit in policy["units"], "Unit has no PostgreSQL start authority")
    rules = policy["units"][unit]
    release = release_state(policy)  # Reject historical SQLite before any connection.
    require(environment.get("MOBIUP_DATABASE_ENGINE") == "postgresql", "PostgreSQL selector required")
    database = policy["database"]
    require(environment.get("MOBIUP_POSTGRES_DATABASE") == database["name"], "Database selector changed")
    require(re.fullmatch("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", database["data_generation"]) is not None
            and database["data_generation"] != "00000000-0000-0000-0000-000000000000", "Invalid database generation")
    require(rules["credentials"] and isinstance(rules["credentials"], dict), "Unit credentials are not admitted")
    for key, expected in rules["environment"].items():
        require(environment.get(key) == expected, "Qualified unit environment changed")
    for reference in rules["files"]:
        checked_file(reference)
    for directory in rules["directories"]:
        path = absolute(directory["path"])
        info = path.lstat()
        require(path.resolve(strict=True) == path and stat.S_ISDIR(info.st_mode)
                and info.st_uid == directory["uid"] and stat.S_IMODE(info.st_mode) == directory["mode"],
                "Qualified runtime directory changed")
    psql = policy["psql"]
    checked_file(psql)
    roles = []
    for variable, role in rules["credentials"].items():
        require(variable in ("MOBIUP_POSTGRES_URL", "MOBIUP_POSTGRES_IMPORT_URL", "MOBIUP_POSTGRES_BACKUP_URL"),
                "Unknown credential purpose")
        expected = {"host": database["host"], "port": database["port"], "database": database["name"],
                    "role": role, "sslmode": database["sslmode"]}
        endpoint = connection(environment.get(variable), expected)
        actual = observe(psql["resolved"], endpoint)
        require(actual == {"database": database["name"], "role": role,
                           "contract_version": "comenzi-business-pg-v1", "state": "ready",
                           "schema_names": SCHEMAS, "data_generation": database["data_generation"]},
                "Database admission or role changed")
        roles.append(role)
    require(len(roles) == len(set(roles)), "Separate capabilities must use separate roles")
    require(release_state(policy) == release, "Release changed during database admission")
    return {"format": "comenzi-business-start-admission-v1", "passed": True, "unit": unit,
            "release_sha": policy["release"]["sha"], "engine": "postgresql",
            "data_generation": database["data_generation"], "roles_checked": len(roles)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--policy", required=True)
    parser.add_argument("--unit", required=True)
    args = parser.parse_args()
    try:
        result = admit(load_policy(args.policy), args.unit, os.environ)
    except (Refusal, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # Credentials, database errors and application data never enter the journal.
        print("Business PostgreSQL start admission refused", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
