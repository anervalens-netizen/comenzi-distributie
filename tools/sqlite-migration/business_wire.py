#!/usr/bin/env python3
"""Private typed pipes for the reviewed SQLite-to-PostgreSQL loader.

The source is an immutable full-scope SQLite snapshot. Raw business cells exist
only in the anonymous pipe. Reports and sort scratch contain metadata/digests.
"""
from __future__ import annotations

import argparse
import base64
import binascii
from contextlib import ExitStack
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import struct
import sys
import tempfile
import time

import business_manifest as manifest
native = manifest.native
require = native.require
MAX_LINE = 96 * 1024 ** 2
MAX_ROW = 32 * 1024 ** 2


def cell_to_wire(value):
    kind = manifest.storage_type(value)
    if kind == "null":
        return ["n"]
    if kind == "integer":
        return ["i", str(value)]
    if kind == "real":
        return ["r", struct.pack(">d", value).hex()]
    raw = value.encode("utf-8") if kind == "text" else value
    return ["t" if kind == "text" else "b", base64.b64encode(raw).decode("ascii")]


def cell_from_wire(cell):
    require(type(cell) is list and cell, "Invalid typed cell")
    if cell == ["n"]:
        return None
    require(len(cell) == 2 and type(cell[1]) is str, "Invalid typed payload")
    kind, value = cell
    if kind == "i":
        require(bool(re.fullmatch(r"0|-?[1-9][0-9]{0,18}", value)), "Noncanonical integer")
        result = int(value)
    elif kind == "r":
        require(bool(re.fullmatch(r"[a-f0-9]{16}", value)), "Invalid IEEE754 payload")
        result = struct.unpack(">d", bytes.fromhex(value))[0]
    elif kind in ("t", "b"):
        try:
            raw = base64.b64decode(value, validate=True)
        except (ValueError, binascii.Error):
            raise native.MigrationError("Invalid binary/text payload") from None
        require(base64.b64encode(raw).decode("ascii") == value, "Noncanonical base64")
        result = raw.decode("utf-8", errors="strict") if kind == "t" else raw
    else:
        raise native.MigrationError("Unknown typed cell tag")
    manifest.storage_type(result)
    return result


def profile(path, expected_sha256):
    require(native.digest(path) == expected_sha256, "Typed profile checksum differs")
    value = native.read_json(path)
    require(value.get("format") == "comenzi-business-typed-source-v1" and
            value.get("encoding") == "typed-length-sha256-sorted-v1" and
            value.get("type_eligible") is True and value.get("blockers") == [],
            "Source type eligibility is not established")
    require(value.get("row_budgets") in (None, manifest.ROW_BUDGET), "Unreviewed row budget")
    if value.get("column_contract"):
        explicit = value["column_contract"]
        require(native.digest(explicit["ref"]["path"]) == explicit["ref"]["sha256"] and
                native.read_json(explicit["ref"]["path"]) == explicit["value"], "Column contract changed")
        for ref in (explicit["value"]["catalog_ref"], explicit["value"]["builder_ref"]):
            require(native.digest(ref["path"]) == ref["sha256"], "Column contract source changed")
    require(hashlib.sha256(native.json_bytes(value["manifest"])).hexdigest() == value["manifest_sha256"],
            "Storage manifest checksum differs")
    require([s["key"] for s in value["manifest"]["schemas"]] == list(manifest.KEYS), "Storage scope/order differs")
    tables = [(s["key"], t) for s in value["manifest"]["schemas"] for t in s["tables"]]
    require(len(tables) == value["table_count"] and tables, "Typed profile table count differs")
    require(set(value["tables"]) == set(manifest.KEYS), "Typed profile schema set differs")
    for schema in value["manifest"]["schemas"]:
        require(set(value["tables"][schema["key"]]) == {t["name"] for t in schema["tables"]},
                "Typed profile table set differs")
        for table in schema["tables"]:
            for column in table["columns"]:
                manifest.validate_storage_column(column, schema["key"], table["name"])
            expected = value["tables"][schema["key"]][table["name"]]
            require(expected["columns"] == [c["name"] for c in table["columns"]] and
                    type(expected["rows"]) is int and expected["rows"] >= 0 and
                    bool(re.fullmatch(r"[a-f0-9]{64}", expected["sorted_row_sha256"])),
                    "Typed profile column/digest contract differs")
            coded = [c for c in table["columns"] if "storageCodec" in c]
            require(set(expected.get("codec_domains", {})) == {c["name"] for c in coded}, "Codec evidence scope differs")
            for column in coded:
                domain = expected["codec_domains"][column["name"]]
                counts = expected["storage_classes"][column["name"]]
                require(domain["storageCodec"] == manifest.ACCURACY_CODEC and domain["invalid"] == 0 and
                        counts["integer"] == counts["blob"] == 0 and set(domain["labels"]) == set(manifest.ACCURACY_LABELS) and
                        all(type(n) is int and n >= 0 for n in domain["labels"].values()) and
                        sum(domain["labels"].values()) == counts["text"], "Codec domain evidence differs")
    return value, tables


def emit(stream, value):
    raw = native.json_bytes(value) + b"\n"
    require(len(raw) <= MAX_LINE, "Typed wire line exceeds its bound")
    stream.write(raw)


def read_event(stream):
    raw = stream.readline(MAX_LINE + 1)
    require(raw and raw.endswith(b"\n") and len(raw) <= MAX_LINE, "Incomplete or oversized typed event")
    value = json.loads(raw)
    require(type(value) is dict, "Typed event is not an object")
    return value


def row_from_wire(cells, columns, *, schema=None, table=None):
    require(type(cells) is list and len(cells) == len(columns), "Typed row width differs")
    row = [cell_from_wire(cell) for cell in cells]
    require(sum(8 + len(native.encode_cell(v)) for v in row) <= manifest.logical_row_limit(schema, table),
            "Typed row exceeds its bound")
    for value, column in zip(row, columns):
        require(manifest.accepted_storage_value(value, column, schema=schema, table=table),
                "Typed value differs from the explicit storage contract")
    return row


def export_snapshot(snapshot_root, profile_path, expected_profile_sha256, output, *, deadline_seconds=3600,
                    order_path=None, order_sha256=None):
    require(0 < deadline_seconds <= 21600, "Invalid source pipe deadline")
    deadline = time.monotonic() + deadline_seconds
    proof, tables = profile(profile_path, expected_profile_sha256)
    root = Path(snapshot_root).resolve(strict=True)
    native.local_filesystem(root)
    path = root / "manifest.json"
    require(native.digest(path) == proof["source_manifest_sha256"], "Source snapshot manifest differs")
    source = native.read_json(path)
    if any(column["declared_type"] == "" for record in source["databases"].values()
           for table in record["catalog"]["tables"] for column in table["columns"]):
        require(proof.get("column_contract") is not None, "Missing explicit storage contract")
    require(source.get("cross_database_consistency_verified") is True and
            source.get("sources_with_concurrent_commits") == [] and
            manifest.storage_manifest(source, proof["column_contract"]["value"] if proof.get("column_contract") else None)
            == proof["manifest"], "Unqualified snapshot or schema differs")
    require(bool(order_path) == bool(order_sha256), "Both load-order arguments are required")
    if order_path:
        require(native.digest(order_path) == order_sha256, "Load-order checksum differs")
        order = native.read_json(order_path)
        lookup = {(key, table["name"]): (key, table) for key, table in tables}
        require(type(order) is list and all(type(x) is list and len(x) == 2 and
                all(type(n) is str for n in x) for x in order), "Invalid load-order shape")
        require(len(order) == len(tables) and {tuple(x) for x in order} == set(lookup),
                "Load-order must contain every table exactly once")
        tables = [lookup[tuple(entry)] for entry in order]
    with ExitStack() as stack:
        connections = {}
        for schema in proof["manifest"]["schemas"]:
            key = schema["key"]
            record = source["databases"][key]
            require(record["file"] == key + ".sqlite", "Snapshot filename differs")
            db_path = root / record["file"]
            require(native.digest(db_path) == record["sha256"], "Source database checksum differs")
            connection = stack.enter_context(native.read_database(db_path, deadline))
            connection.execute("BEGIN")
            require(native.json_bytes(native.catalog(connection)) == native.json_bytes(record["catalog"]),
                    "Source schema or sequence state differs")
            connections[key] = connection
        emit(output, {"kind": "begin", "format": "comenzi-business-typed-pipe-v1",
                      "profile_sha256": expected_profile_sha256, "tables": len(tables)})
        for key, table in tables:
            require(time.monotonic() < deadline, "Source pipe deadline expired")
            columns = table["columns"]
            emit(output, {"kind": "table", "schema": key, "table": table["name"], "columns": columns})
            query = "SELECT " + ",".join(manifest.identifier(c["name"]) for c in columns) + " FROM " + manifest.identifier(table["name"])
            count = 0
            connection = connections[key]
            limit = manifest.logical_row_limit(key, table["name"]) if proof.get("row_budgets") else MAX_ROW
            connection.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, limit)
            for row in connection.execute(query):
                require(time.monotonic() < deadline, "Source pipe deadline expired")
                cells = [cell_to_wire(value) for value in row]
                row_from_wire(cells, columns, schema=key if proof.get("row_budgets") else None,
                              table=table["name"])  # Enforce the explicit table budget at the pipe boundary.
                emit(output, {"kind": "row", "cells": cells})
                count += 1
            require(count == proof["tables"][key][table["name"]]["rows"], "Source row count differs")
            emit(output, {"kind": "end_table", "schema": key, "table": table["name"], "rows": count})
    for key, record in source["databases"].items():
        require(native.digest(root / record["file"]) == record["sha256"], "Source snapshot changed during streaming")
    require(native.digest(path) == proof["source_manifest_sha256"] and
            native.digest(profile_path) == expected_profile_sha256, "Source metadata changed during streaming")
    emit(output, {"kind": "end", "tables": len(tables), "profile_sha256": expected_profile_sha256})
    output.flush()


def fingerprint_stream(stream, profile_path, expected_profile_sha256, output_root, *,
                       deadline_seconds=3600, min_free_bytes=native.RESERVE):
    require(0 < deadline_seconds <= 21600, "Invalid target pipe deadline")
    deadline = time.monotonic() + deadline_seconds
    proof, tables = profile(profile_path, expected_profile_sha256)
    output_root = Path(output_root)
    require(output_root.is_dir() and not output_root.is_symlink(), "Private evidence directory must already exist")
    expected_begin = {"kind": "begin", "format": "comenzi-business-typed-pipe-v1",
                      "profile_sha256": expected_profile_sha256, "tables": len(tables)}
    require(read_event(stream) == expected_begin, "Target typed header differs")
    actuals, refs, mismatches = {}, {}, []
    with tempfile.TemporaryDirectory(prefix=".target-row-hashes-", dir=output_root) as tmp:
        for ordinal, (key, table) in enumerate(tables):
            require(time.monotonic() < deadline, "Target pipe deadline expired")
            require(read_event(stream) == {"kind": "table", "schema": key, "table": table["name"],
                                          "columns": table["columns"]}, "Target table order/schema differs")
            reducer = manifest.TypedFingerprint(table["columns"], tmp, deadline=deadline,
                                                min_free_bytes=min_free_bytes,
                                                schema=key if proof.get("row_budgets") else None, table=table["name"])
            while True:
                event = read_event(stream)
                if event.get("kind") == "row":
                    require(set(event) == {"kind", "cells"}, "Unknown target row fields")
                    reducer.add(row_from_wire(event["cells"], table["columns"],
                        schema=key if proof.get("row_budgets") else None, table=table["name"]))
                else:
                    require(event == {"kind": "end_table", "schema": key, "table": table["name"], "rows": reducer.rows},
                            "Target table completion differs")
                    break
            actual = reducer.finish()
            # Persist actual proof before comparison; a mismatch is not a missing receipt.
            path = output_root / f"table-{ordinal:03d}.json"
            native.publish_json(path, {"schema": key, "table": table["name"], "actual": actual})
            refs.setdefault(key, {})[table["name"]] = {"path": str(path), "sha256": native.digest(path)}
            actuals.setdefault(key, {})[table["name"]] = actual
            if actual != proof["tables"][key][table["name"]]:
                mismatches.append({"schema": key, "table": table["name"], "reason": "typed_rows_or_storage_profile_differ"})
        require(read_event(stream) == {"kind": "end", "tables": len(tables), "profile_sha256": expected_profile_sha256},
                "Target pipe completion differs")
        require(stream.read(1) == b"", "Unexpected data after target pipe completion")
    require(native.digest(profile_path) == expected_profile_sha256, "Typed profile changed during verification")
    result = {"format": "comenzi-business-typed-target-v1", "profile_sha256": expected_profile_sha256,
              "table_count": len(tables), "tables": actuals, "actual_refs": refs, "mismatches": mismatches,
              "typed_parity_passed": not mismatches, "application_parity_qualified": False,
              "production_cutover_ready": False}
    native.publish_json(output_root / "typed-target.json", result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("export", "fingerprint"))
    parser.add_argument("--profile", required=True)
    parser.add_argument("--profile-sha256", required=True)
    parser.add_argument("--snapshot")
    parser.add_argument("--output-dir")
    parser.add_argument("--order")
    parser.add_argument("--order-sha256")
    parser.add_argument("--deadline-seconds", type=int, default=3600)
    args = parser.parse_args()
    if args.mode == "export":
        require(args.snapshot and not args.output_dir, "Source pipe arguments differ")
        export_snapshot(args.snapshot, args.profile, args.profile_sha256, sys.stdout.buffer,
                        deadline_seconds=args.deadline_seconds, order_path=args.order,
                        order_sha256=args.order_sha256)
    else:
        require(args.output_dir and not args.snapshot and not args.order and not args.order_sha256,
                "Target pipe arguments differ")
        result = fingerprint_stream(sys.stdin.buffer, args.profile, args.profile_sha256, args.output_dir,
                                    deadline_seconds=args.deadline_seconds)
        print(native.json_bytes({"status": "typed_parity_passed" if result["typed_parity_passed"] else "typed_parity_failed",
                                 "table_count": result["table_count"], "mismatches": result["mismatches"]}).decode())
        if not result["typed_parity_passed"]:
            raise SystemExit(2)


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        raise SystemExit(3) from None
    except (native.MigrationError, OSError, ValueError, TypeError, KeyError, sqlite3.Error):
        print("Typed migration pipe refused; inspect private metadata evidence.", file=sys.stderr)
        raise SystemExit(1) from None
