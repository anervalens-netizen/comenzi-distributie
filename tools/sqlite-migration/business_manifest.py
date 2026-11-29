#!/usr/bin/env python3
"""Private schema manifests and exact typed evidence for a sealed SQLite scope.

No PostgreSQL connection, DDL translation, application control or business-row
publication occurs here. The existing snapshotter remains the capture boundary.
"""
from __future__ import annotations

import argparse
from contextlib import ExitStack
import hashlib
import heapq
import json
import math
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import time

import sqlite_migration as native

ROW_BUDGET = {"format": "comenzi-business-row-budget-v1", "default_bytes": 32 * 1024 ** 2,
              "exceptions": [{"schema": "history", "table": "history_references", "max_bytes": 64 * 1024 ** 2}],
              "wire_line_bytes": 96 * 1024 ** 2,
              "accounting": "sum(8+len(native.encode_cell(value)))"}


def logical_row_limit(schema, table):
    return (64 if (schema, table) == ("history", "history_references") else 32) * 1024 ** 2


VERSION = "comenzi-business-storage-v1"
KEYS = ("application", "sales", "usage", "history", "vodafone_ledger",
        "vodafone_report", "digi_ledger", "digi_report", "partner_activity",
        "vodafone_focus")
CONTROL_TABLES = frozenset(("business_runtime_contract", "business_storage_manifest",
                            "business_source_revisions", "business_import_receipts",
                            "business_import_authority"))
IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
require = native.require
ACCURACY_CODEC = "sqlite-real-text-json-v1"
ACCURACY_SCOPE = ("application", "partner_profiles", "position_accuracy")
ACCURACY_LABELS = frozenset(("address", "address_approximate", "locality_approximate", "street_approximate"))


def validate_storage_column(column, schema=None, table=None):
    scoped = (schema, table, column.get("name")) == ACCURACY_SCOPE
    require(("storageCodec" in column) == scoped, "Missing or unscoped storage codec")
    if scoped:
        require(column["storageCodec"] == ACCURACY_CODEC and column["affinity"] == "real" and
                column["nullable"] is True, "Invalid accuracy storage codec contract")
    return scoped


def accepted_storage_value(value, column, *, schema=None, table=None):
    scoped = validate_storage_column(column, schema, table)
    kind = storage_type(value)
    if kind == "null":
        return column["nullable"] is True
    if scoped:
        return ((kind == "real" and value >= 0) or (kind == "text" and value in ACCURACY_LABELS))
    return kind == column["affinity"]


UNDECLARED_COLUMNS = {
    ("digi_report", "dimension_monthly", "count"): "integer",
    ("digi_report", "dimension_monthly", "last_date"): "text",
    ("vodafone_report", "dimension_monthly", "count"): "integer",
    ("vodafone_report", "dimension_monthly", "last_date"): "text",
    ("vodafone_focus", "activation_effective_movements", "quantity"): "integer",
    **{("vodafone_focus", "activation_imports", name): "text" for name in
       ("operator", "status", "source_kind", "company", "source_at", "period_start", "period_end")},
}


def schema_digest(catalog):
    # Mutable sequence counters are captured again for the final transfer.
    body = {k: v for k, v in catalog.items() if k not in ("catalog_sha256", "sqlite_sequences")}
    return hashlib.sha256(native.json_bytes(body)).hexdigest()


def column_contract(document, *, catalog_ref, builder_ref):
    """Explicit policy for exactly twelve reviewed undeclared reporting columns."""
    for ref in (catalog_ref, builder_ref):
        require(set(ref) == {"path", "sha256"} and type(ref["path"]) is str and
                bool(re.fullmatch(r"[a-f0-9]{64}", ref["sha256"])), "Invalid column contract source reference")
    observed = {(key, table["name"], column["name"])
                for key, record in document["databases"].items()
                for table in record["catalog"]["tables"] for column in table["columns"]
                if column["declared_type"] == ""}
    require(observed == set(UNDECLARED_COLUMNS), "Undeclared columns differ from the exact reviewed twelve")
    return {"format": "comenzi-business-column-contract-v1", "catalog_ref": catalog_ref,
            "builder_ref": builder_ref, "schema_sha256": {
                key: schema_digest(document["databases"][key]["catalog"])
                for key in sorted({entry[0] for entry in UNDECLARED_COLUMNS})},
            "columns": [{"schema": key, "table": table, "column": column,
                         "source_declared_type": "", "transfer_affinity": expected}
                        for (key, table, column), expected in sorted(UNDECLARED_COLUMNS.items())],
            "requires_all_rows_storage_class_verification": True, "conversion_permitted": False}


def validate_column_contract(document, contract):
    if contract is None:
        return {}
    expected = column_contract(document, catalog_ref=contract["catalog_ref"], builder_ref=contract["builder_ref"])
    require(contract == expected, "Explicit reporting column contract differs")
    return dict(UNDECLARED_COLUMNS)


def identifier(value):
    require(type(value) is str and bool(IDENTIFIER.fullmatch(value)), "Unsupported storage identifier")
    return native.sql_identifier(value)


def affinity(declared):
    """SQLite affinity is a declaration, never proof of actual stored types."""
    require(type(declared) is str, "Column declaration is not text")
    value = declared.upper()
    if "INT" in value:
        return "integer"
    if any(token in value for token in ("CHAR", "CLOB", "TEXT")):
        return "text"
    if value == "" or "BLOB" in value:
        return "blob"
    if any(token in value for token in ("REAL", "FLOA", "DOUB")):
        return "real"
    raise native.MigrationError("NUMERIC or unknown affinity requires an explicit domain contract")


def storage_manifest(document, explicit_columns=None):
    require(document.get("format") == native.FORMAT and
            document.get("kind") in ("snapshot", "catalog_inventory"), "Unsupported catalog envelope")
    require(set(document.get("databases", {})) == set(KEYS), "Storage manifest requires the exact ten schemas")
    overrides = validate_column_contract(document, explicit_columns)
    schemas = []
    for key in KEYS:
        record = document["databases"][key]
        require(record.get("status") in ("copied", "catalog_read"), "Missing schema requires explicit derived rebuild metadata")
        catalog = record["catalog"]
        unsigned = {k: v for k, v in catalog.items() if k != "catalog_sha256"}
        require(hashlib.sha256(native.json_bytes(unsigned)).hexdigest() == catalog["catalog_sha256"], "Catalog metadata checksum differs")
        tables = []
        seen = set()
        for table in catalog["tables"]:
            name = table["name"]
            identifier(name)
            require(name not in seen and not name.startswith("sqlite_"), "Duplicate or internal source table")
            require(key != "application" or name not in CONTROL_TABLES,
                    "Migration control tables cannot be source business tables")
            seen.add(name)
            source_columns = table["columns"]
            require(source_columns and len(source_columns) <= 2000, "Unsupported column count")
            pk = sorted((c["primary_key_ordinal"], c["name"]) for c in source_columns if c["primary_key_ordinal"])
            require([ordinal for ordinal, _ in pk] == list(range(1, len(pk) + 1)), "Primary key ordinals differ")
            # An INTEGER PRIMARY KEY rowid alias is non-null even though xinfo
            # reports notnull=0. PRIMARY KEY DESC has a real pk index and is not
            # such an alias. WITHOUT ROWID/STRICT already report notnull.
            rowid_alias = (len(pk) == 1 and not any(index[3] == "pk" for index in table["indexes"]))
            columns = []
            column_names = set()
            for column in source_columns:
                identifier(column["name"])
                require(column["name"] not in column_names and column["hidden"] == 0,
                        "Duplicate, virtual or generated column requires a domain contract")
                column_names.add(column["name"])
                alias = rowid_alias and column["primary_key_ordinal"] == 1 and column["declared_type"].upper() == "INTEGER"
                selected_affinity = overrides.get((key, name, column["name"]), affinity(column["declared_type"]))
                target_column = {"name": column["name"], "affinity": selected_affinity,
                                 "nullable": not (column["not_null"] or alias)}
                if (key, name, column["name"]) == ACCURACY_SCOPE:
                    target_column["storageCodec"] = ACCURACY_CODEC
                validate_storage_column(target_column, key, name)
                columns.append(target_column)
            tables.append({"name": name, "columns": columns, "primaryKey": [name for _, name in pk]})
        require(tables, "Empty schema requires an explicit domain contract")
        objects = []
        object_names = set()
        for kind, name, table, sql in catalog["objects"]:
            identifier(name)
            identifier(table)
            require(kind in ("table", "index", "view", "trigger") and name not in object_names,
                    "Duplicate or unsupported source schema object")
            require(type(sql) is str and bool(re.match(r"^CREATE\s", sql, re.I)), "Missing original SQLite DDL")
            require(table in seen or kind == "view", "Schema object refers to an unknown table")
            object_names.add(name)
            objects.append({"type": kind, "name": name, "table": table, "sql": sql})
        schemas.append({"key": key, "tables": tables, "objects": objects})
    return {"version": VERSION, "schemas": schemas}


def storage_type(value):
    if value is None:
        return "null"
    if type(value) is int:
        require(-(2 ** 63) <= value < 2 ** 63, "Integer is outside signed int64")
        return "integer"
    if type(value) is float:
        require(math.isfinite(value), "Non-finite real requires a domain contract")
        return "real"
    if type(value) is str:
        require("\x00" not in value, "PostgreSQL text cannot preserve a NUL value")
        value.encode("utf-8", errors="strict")
        return "text"
    if type(value) is bytes:
        return "blob"
    raise native.MigrationError("Unsupported SQLite cell storage class")


class TypedFingerprint:
    """The original typed-length-sha256-sorted-v1 algorithm, fed by any cursor.

    Only fixed-size row digests reach scratch. No business values are retained.
    Duplicate digests and exact floating bits are preserved.
    """
    def __init__(self, columns, scratch, *, deadline, chunk_rows=50000, min_free_bytes=native.RESERVE,
                 schema=None, table=None):
        require(0 < chunk_rows <= 100000 and min_free_bytes >= 0, "Invalid fingerprint budget")
        self.columns, self.scratch, self.deadline = columns, Path(scratch), deadline
        self.chunk_rows, self.reserve = chunk_rows, min_free_bytes
        self.row_limit = logical_row_limit(schema, table)
        self.hashes, self.chunks, self.rows, self.max_row_bytes = [], [], 0, 0
        self.profile = [{"null": 0, "integer": 0, "real": 0, "text": 0, "blob": 0} for _ in columns]
        self.schema, self.table = schema, table
        self.codec_domains = {c["name"]: {"storageCodec": ACCURACY_CODEC, "invalid": 0,
                             "labels": {label: 0 for label in sorted(ACCURACY_LABELS)}} for c in columns
                             if validate_storage_column(c, schema, table)}

    def add(self, row):
        require(time.monotonic() <= self.deadline, "Typed fingerprint deadline exceeded")
        require(len(row) == len(self.columns), "Typed row column count differs")
        row_bytes = 0
        for index, value in enumerate(row):
            kind = storage_type(value)
            self.profile[index][kind] += 1
            column = self.columns[index]
            if column["name"] in self.codec_domains:
                domain = self.codec_domains[column["name"]]
                if not accepted_storage_value(value, column, schema=self.schema, table=self.table):
                    domain["invalid"] += 1
                elif kind == "text":
                    domain["labels"][value] += 1
            row_bytes += 8 + len(native.encode_cell(value))
        require(row_bytes <= self.row_limit, "Typed row exceeds the bounded row budget")
        self.hashes.append(native.row_digest(row))
        self.rows += 1
        self.max_row_bytes = max(self.max_row_bytes, row_bytes)
        if len(self.hashes) >= self.chunk_rows:
            self.flush()

    def flush(self):
        if not self.hashes:
            return
        needed = len(self.hashes) * 65
        require(shutil.disk_usage(self.scratch).free - needed >= self.reserve, "Fingerprint reserve exhausted")
        path = self.scratch / ("rows-" + str(len(self.chunks)) + ".hashes")
        with path.open("xb") as output:
            path.chmod(0o600)
            output.write(("\n".join(sorted(self.hashes)) + "\n").encode("ascii"))
        self.chunks.append(path)
        self.hashes = []

    def finish(self):
        self.flush()
        generation = 0
        while len(self.chunks) > 64:
            next_chunks = []
            for offset in range(0, len(self.chunks), 64):
                group = self.chunks[offset:offset + 64]
                require(time.monotonic() <= self.deadline, "Fingerprint merge deadline exceeded")
                needed = sum(path.stat().st_size for path in group)
                require(shutil.disk_usage(self.scratch).free - needed >= self.reserve, "Fingerprint merge reserve exhausted")
                path = self.scratch / f"merge-{generation}-{offset}.hashes"
                with ExitStack() as stack, path.open("xb") as output:
                    path.chmod(0o600)
                    files = [stack.enter_context(p.open("rb")) for p in group]
                    for value in heapq.merge(*files):
                        require(time.monotonic() <= self.deadline, "Fingerprint merge deadline exceeded")
                        output.write(value)
                for old in group:
                    old.unlink()
                next_chunks.append(path)
            self.chunks = next_chunks
            generation += 1
        result = hashlib.sha256()
        with ExitStack() as stack:
            files = [stack.enter_context(path.open("rb")) for path in self.chunks]
            for value in heapq.merge(*files):
                require(time.monotonic() <= self.deadline, "Fingerprint deadline exceeded")
                result.update(value)
        for path in self.chunks:
            path.unlink()
        return {"columns": [column["name"] for column in self.columns], "rows": self.rows,
                "sorted_row_sha256": result.hexdigest(), "max_encoded_row_bytes": self.max_row_bytes,
                "storage_classes": {c["name"]: p for c, p in zip(self.columns, self.profile)},
                **({"codec_domains": self.codec_domains} if self.codec_domains else {})}


def profile_snapshot(snapshot_dir, *, expected_manifest_sha256, expected_table_count,
                     deadline_seconds=1800, chunk_rows=50000, min_free_bytes=native.RESERVE,
                     column_contract_path=None, column_contract_sha256=None, on_progress=None):
    require(deadline_seconds > 0 and expected_table_count > 0, "Invalid snapshot profile bound")
    root = Path(snapshot_dir).resolve(strict=True)
    native.local_filesystem(root)
    original = root / "manifest.json"
    require(native.digest(original) == expected_manifest_sha256, "Snapshot manifest differs")
    document = native.read_json(original)
    require(document.get("kind") == "snapshot" and document.get("cross_database_consistency_verified") is True
            and document.get("sources_with_concurrent_commits") == [], "A quiescent full-scope snapshot is required")
    require(bool(column_contract_path) == bool(column_contract_sha256), "Both column contract arguments are required")
    explicit_columns = None
    if column_contract_path:
        require(native.digest(column_contract_path) == column_contract_sha256, "Column contract checksum differs")
        explicit_columns = native.read_json(column_contract_path)
        for key in ("catalog_ref", "builder_ref"):
            ref = explicit_columns[key]
            require(native.digest(ref["path"]) == ref["sha256"], "Column contract source changed")
    if any(column["declared_type"] == "" for record in document["databases"].values()
           for table in record["catalog"]["tables"] for column in table["columns"]):
        require(explicit_columns is not None, "Undeclared storage columns require the explicit reviewed contract")
    manifest = storage_manifest(document, explicit_columns)
    require(sum(len(schema["tables"]) for schema in manifest["schemas"]) == expected_table_count,
            "Source table inventory differs from the reviewed count")
    deadline = time.monotonic() + deadline_seconds
    results, blockers, large_no_pk = {}, [], []
    with tempfile.TemporaryDirectory(prefix=".business-type-hashes-", dir=root) as tmp:
        scratch = Path(tmp)
        for schema in manifest["schemas"]:
            key = schema["key"]
            record = document["databases"][key]
            require(record.get("file") == key + ".sqlite", "Snapshot filename differs")
            path = root / record["file"]
            require(native.digest(path) == record["sha256"], "Snapshot database checksum differs")
            results[key] = {}
            with native.read_database(path, deadline) as connection:
                connection.execute("BEGIN")
                require(native.json_bytes(native.catalog(connection)) == native.json_bytes(record["catalog"]),
                        "Snapshot schema or sequence metadata differs")
                for table in schema["tables"]:
                    if on_progress:
                        on_progress({"phase": "table_started", "schema": key, "table": table["name"],
                                     "logical_row_limit": logical_row_limit(key, table["name"])})
                    # This connection reads a checksum-pinned sealed copy only. The
                    # historical native reader and production SQLite limits remain unchanged.
                    connection.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, logical_row_limit(key, table["name"]))
                    names = [column["name"] for column in table["columns"]]
                    query = "SELECT " + ",".join(map(identifier, names)) + " FROM " + identifier(table["name"])
                    reducer = TypedFingerprint(table["columns"], scratch, deadline=deadline,
                                               chunk_rows=chunk_rows, min_free_bytes=min_free_bytes,
                                               schema=key, table=table["name"])
                    for row in connection.execute(query):
                        reducer.add(row)
                    evidence = reducer.finish()
                    results[key][table["name"]] = evidence
                    if on_progress:
                        on_progress({"phase": "table_profiled", "schema": key, "table": table["name"],
                                     "evidence": evidence})
                    for column in table["columns"]:
                        counts = evidence["storage_classes"][column["name"]]
                        coded = validate_storage_column(column, key, table["name"])
                        accepted = ("null", "real", "text") if coded else ("null", column["affinity"])
                        wrong = {kind: count for kind, count in counts.items() if count and kind not in accepted}
                        invalid_codec = coded and evidence["codec_domains"][column["name"]]["invalid"] > 0
                        if wrong or invalid_codec or (counts["null"] and not column["nullable"]):
                            blockers.append({"schema": key, "table": table["name"], "column": column["name"],
                                             "reason": "stored_type_or_nullability_differs", "counts": counts,
                                             "declared_affinity": column["affinity"]})
                    safe_pk = bool(table["primaryKey"]) and all(not column["nullable"] for column in table["columns"]
                                                               if column["name"] in table["primaryKey"])
                    if not safe_pk and evidence["rows"] > 100000:
                        large_no_pk.append({"schema": key, "table": table["name"], "rows": evidence["rows"],
                                            "required_export": "bounded_server_cursor_in_one_snapshot"})
            require(native.digest(path) == record["sha256"], "Snapshot changed during typed profile")
    require(native.digest(original) == expected_manifest_sha256, "Snapshot manifest changed during profile")
    return {"format": "comenzi-business-typed-source-v1", "source_manifest_sha256": expected_manifest_sha256,
            "row_budgets": ROW_BUDGET,
            "source_revision": document["source_revision"], "manifest": manifest,
            "column_contract": ({"ref": {"path": str(column_contract_path), "sha256": column_contract_sha256},
                                 "value": explicit_columns} if explicit_columns else None),
            "source_sequences": {key: [{"table": name, "value": str(value)} for name, value in
                                      record["catalog"]["sqlite_sequences"]]
                                 for key, record in document["databases"].items()},
            "manifest_sha256": hashlib.sha256(native.json_bytes(manifest)).hexdigest(),
            "encoding": "typed-length-sha256-sorted-v1", "tables": results,
            "table_count": expected_table_count, "type_eligible": not blockers, "blockers": blockers,
            "large_without_nonnull_primary_key": large_no_pk, "business_rows_in_output": False,
            "postgresql_schema_qualified": False, "application_parity_qualified": False,
            "production_cutover_ready": False, "completed_at": native.now()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot-dir", type=Path, required=True)
    parser.add_argument("--snapshot-manifest-sha256", required=True)
    parser.add_argument("--expected-table-count", type=int, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--deadline-seconds", type=int, default=1800)
    parser.add_argument("--chunk-rows", type=int, default=50000)
    parser.add_argument("--column-contract")
    parser.add_argument("--column-contract-sha256")
    args = parser.parse_args()
    result = profile_snapshot(args.snapshot_dir, expected_manifest_sha256=args.snapshot_manifest_sha256,
                              expected_table_count=args.expected_table_count,
                              deadline_seconds=args.deadline_seconds, chunk_rows=args.chunk_rows,
                              column_contract_path=args.column_contract,
                              column_contract_sha256=args.column_contract_sha256)
    native.publish_json(args.output, result)
    print(json.dumps({"status": "profiled", "type_eligible": result["type_eligible"],
                      "table_count": result["table_count"], "blocker_count": len(result["blockers"]),
                      "large_without_nonnull_primary_key": result["large_without_nonnull_primary_key"],
                      "business_rows_in_output": False, "production_cutover_ready": False}))


if __name__ == "__main__":
    try:
        main()
    except (native.MigrationError, OSError, ValueError, TypeError, KeyError, sqlite3.Error) as error:
        print(json.dumps({"status": "failed", "error_class": type(error).__name__,
                          "reason": str(error) if isinstance(error, native.MigrationError) else "Input or storage failure"}))
        raise SystemExit(1)

