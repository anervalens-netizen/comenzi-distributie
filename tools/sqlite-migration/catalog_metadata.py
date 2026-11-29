#!/usr/bin/env python3
"""Bounded live schema observation. No application rows or consistency claim."""
from contextlib import ExitStack
import argparse
import hashlib
from pathlib import Path
import sqlite3
import time

import sqlite_migration as native


def metadata_authorizer(action, first, second, database, origin):
    if action == sqlite3.SQLITE_READ:
        return sqlite3.SQLITE_OK if first in ("sqlite_master", "sqlite_schema", "sqlite_sequence") else sqlite3.SQLITE_DENY
    if action == sqlite3.SQLITE_PRAGMA:
        return sqlite3.SQLITE_OK if first.lower() in (
            "table_xinfo", "index_list", "index_xinfo", "foreign_key_list",
            "page_count", "page_size", "schema_version", "data_version") else sqlite3.SQLITE_DENY
    if action == sqlite3.SQLITE_FUNCTION:
        return sqlite3.SQLITE_OK if second == "like" else sqlite3.SQLITE_DENY
    if action == sqlite3.SQLITE_TRANSACTION:
        return sqlite3.SQLITE_OK if first in ("BEGIN", "ROLLBACK") else sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK if action == sqlite3.SQLITE_SELECT else sqlite3.SQLITE_DENY


def observe(data_root, activation_root, source_revision, *, deadline_seconds=60):
    native.require(0 < deadline_seconds <= 300, "Invalid metadata deadline")
    deadline = time.monotonic() + deadline_seconds
    result = {"format": native.FORMAT, "kind": "catalog_inventory", "at": native.now(),
              "source_revision": source_revision, "sqlite_version": sqlite3.sqlite_version,
              "business_rows_read": False, "catalog_and_sequence_metadata_only": True,
              "activation_pair_data_validated": False,
              "cross_database_consistency_verified": False,
              "production_cutover_ready": False, "databases": {}}
    with native.scope(data_root, activation_root) as (databases, pins):
        result["publication_paths"] = {key: {name: str(value) for name, value in pin.items()}
                                       for key, pin in pins.items()}
        for database in databases:
            native.require(time.monotonic() < deadline, "Metadata deadline expired")
            if not database.path.exists() and database.kind == "derived":
                result["databases"][database.key] = {"kind": "derived", "status": "missing_rebuild_required"}
                continue
            before = native.identity(database.path)
            with native.read_database(database.path, deadline) as connection:
                connection.set_authorizer(metadata_authorizer)
                connection.execute("BEGIN")
                catalog = native.catalog(connection)
                indexes = {}
                for table in catalog["tables"]:
                    for index in table["indexes"]:
                        indexes[index[1]] = native.bounded_rows(connection,
                            "PRAGMA index_xinfo(" + native.sql_identifier(index[1]) + ")")
                pragmas = {name: connection.execute("PRAGMA " + name).fetchone()[0]
                           for name in ("schema_version", "data_version", "page_count", "page_size")}
                connection.execute("ROLLBACK")
            native.require(native.identity(database.path) == before, "Database file identity changed")
            result["databases"][database.key] = {
                "kind": database.kind, "status": "catalog_read", "path": str(database.path),
                "file_identity": {"device": before[0], "inode": before[1]},
                "allocated_database_bytes": pragmas["page_count"] * pragmas["page_size"],
                "pragmas": pragmas, "catalog": catalog, "index_xinfo": indexes}
    result["finished_at"] = native.now()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", required=True)
    parser.add_argument("--activation-root", required=True)
    parser.add_argument("--source-revision", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--deadline-seconds", type=int, default=60)
    args = parser.parse_args()
    output = Path(args.output_dir).absolute()
    native.require(output.parent.is_dir(), "Metadata parent must already exist")
    output.mkdir(mode=0o700)  # Refuses every prior attempt, including incomplete.
    native.fsync_directory(output.parent)
    result = observe(args.data_root, args.activation_root, args.source_revision,
                     deadline_seconds=args.deadline_seconds)
    refs = {}
    for key, record in result["databases"].items():
        path = output / (key + ".json")
        native.publish_json(path, record)
        refs[key] = {"path": str(path), "sha256": native.digest(path)}
    result["catalog_refs"] = refs
    path = output / "inventory.json"
    native.publish_json(path, result)
    summary = {"status": "metadata_observed", "inventory_ref": {"path": str(path), "sha256": native.digest(path)},
               "tables": {key: len(value.get("catalog", {}).get("tables", [])) for key, value in result["databases"].items()},
               "business_rows_read": False, "cross_database_consistency_verified": False}
    print(native.json_bytes(summary).decode())


if __name__ == "__main__":
    main()
