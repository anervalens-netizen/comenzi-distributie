#!/usr/bin/env python3
"""Pure/filesystem fixtures. No service, network, or database is controlled."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "deploy/business-runtime-guard.py"
SPEC = importlib.util.spec_from_file_location("business_runtime_guard", SOURCE)
guard = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(guard)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class StartGuardTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="business-start-guard-")
        self.root = Path(self.temp.name)
        self.release = self.root / "runtime"
        self.sha = "a" * 40
        self.previous = "b" * 40
        for sha in [self.sha, self.previous]:
            folder = self.release / "releases" / sha
            folder.mkdir(parents=True)
            (folder / "server.js").write_text("// Fixture only\n")
            (folder / "RELEASE.json").write_text(json.dumps({"sha": sha, "resourceMode": "private"}))
        (self.release / "current").symlink_to(self.release / "releases" / self.sha)
        psql = self.root / "fixture-psql"
        psql.write_text("not executed\n")
        self.generation = "11111111-2222-4333-8444-555555555555"
        self.policy = {
            "format": guard.FORMAT,
            "release": {"root": str(self.release), "current_link": str(self.release / "current"),
                        "sha": self.sha, "files": {name: digest(self.release / "releases" / self.sha / name)
                                                   for name in ["RELEASE.json", "server.js"]}},
            "database": {"name": "fixture_db", "host": "127.0.0.1", "port": 15432,
                         "sslmode": "disable", "data_generation": self.generation},
            "psql": {"path": str(psql), "resolved": str(psql), "sha256": digest(psql)},
            "units": {"fixture-app.service": {"credentials": {"MOBIUP_POSTGRES_URL": "fixture_app"},
                       "environment": {"MOBIUP_PG_PROJECTION_DIR": str(self.root / "projection")},
                       "files": [], "directories": []}},
        }
        self.environment = {"MOBIUP_DATABASE_ENGINE": "postgresql", "MOBIUP_POSTGRES_DATABASE": "fixture_db",
                            "MOBIUP_POSTGRES_URL": "postgresql://fixture_app:fixture_secret@127.0.0.1:15432/fixture_db?sslmode=disable",
                            "MOBIUP_PG_PROJECTION_DIR": str(self.root / "projection")}
        self.observation = {"database": "fixture_db", "role": "fixture_app", "contract_version": "comenzi-business-pg-v1",
                            "state": "ready", "schema_names": guard.SCHEMAS, "data_generation": self.generation}

    def tearDown(self):
        self.temp.cleanup()

    def admit(self, **kwargs):
        return guard.admit(self.policy, "fixture-app.service", kwargs.get("environment", self.environment),
                           observe=kwargs.get("observe", lambda *_: self.observation))

    def test_exact_release_selector_generation_and_capabilities(self):
        self.assertTrue(self.admit()["passed"])
        for change in [{"MOBIUP_DATABASE_ENGINE": "sqlite"}, {"MOBIUP_DATABASE_ENGINE": ""},
                       {"MOBIUP_POSTGRES_DATABASE": "another"},
                       {"MOBIUP_POSTGRES_URL": self.environment["MOBIUP_POSTGRES_URL"].replace("fixture_app:", "owner:")}]:
            with self.subTest(change=list(change)), self.assertRaises(guard.Refusal):
                self.admit(environment={**self.environment, **change})
        for key, value in [("state", "loading"), ("data_generation", "22222222-2222-4333-8444-555555555555"),
                           ("role", "owner"), ("database", "other")]:
            with self.subTest(field=key), self.assertRaises(guard.Refusal):
                self.admit(observe=lambda *_: {**self.observation, key: value})
        secret = self.environment["MOBIUP_POSTGRES_URL"]
        self.assertNotIn(secret, json.dumps(self.admit()))
        (self.release / "current").unlink()
        (self.release / "current").symlink_to(self.release / "releases" / self.previous)
        with self.assertRaises(guard.Refusal):
            self.admit(observe=lambda *_: self.fail("Historical release must fail before a database read"))

    def test_pinned_asset_and_read_only_database_process(self):
        (self.release / "releases" / self.sha / "server.js").write_text("changed\n")
        with self.assertRaises(guard.Refusal):
            self.admit()
        calls = []
        original = guard.subprocess.run
        def run(argv, **kwargs):
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, 0, json.dumps(self.observation).encode() + b"\n", b"")
        try:
            guard.subprocess.run = run
            endpoint = guard.connection(self.environment["MOBIUP_POSTGRES_URL"],
                                         {"host": "127.0.0.1", "port": 15432, "database": "fixture_db",
                                          "role": "fixture_app", "sslmode": "disable"})
            self.assertEqual(guard.database_state("/fixture/psql", endpoint), self.observation)
        finally:
            guard.subprocess.run = original
        argv, options = calls[0]
        self.assertNotIn("fixture_secret", " ".join(argv))
        self.assertIn("default_transaction_read_only=on", options["env"]["PGOPTIONS"])
        self.assertEqual(options["timeout"], 8)
        self.assertEqual(options["stdin"], subprocess.DEVNULL)
        self.assertNotIn("UPDATE", argv[-1])
        self.assertIn("left(data_generation::text,100)", argv[-1])

    def test_native_activator_fallback_cannot_restart_historical_sqlite(self):
        policy_file = self.root / "fixture-policy.json"
        policy_file.write_text(json.dumps(self.policy))
        observation = self.root / "fixture-observation.json"
        observation.write_text(json.dumps(self.observation))
        events = self.root / "events.jsonl"
        control = self.root / "systemctl-fixture"
        control.write_text("#!/usr/bin/env python3\n" + r'''
import importlib.util,json,os,sys
from pathlib import Path
args=sys.argv[1:]
if args[:2]==['show','mobiup-comenzi-import-worker.service']:
 print('not-found');sys.exit(0)
assert args==['restart','fixture-app.service'],args
spec=importlib.util.spec_from_file_location('guard',os.environ['FIXTURE_GUARD'])
guard=importlib.util.module_from_spec(spec);spec.loader.exec_module(guard)
policy=json.loads(Path(os.environ['FIXTURE_POLICY']).read_text())
state=json.loads(Path(os.environ['FIXTURE_OBSERVATION']).read_text())
try:
 guard.admit(policy,'fixture-app.service',os.environ,observe=lambda *_:state)
 admitted=True
except guard.Refusal:admitted=False
with open(os.environ['FIXTURE_EVENTS'],'a') as out:
 out.write(json.dumps({'release':Path(policy['release']['current_link']).resolve().name,'admitted':admitted})+'\n')
sys.exit(0 if admitted else 1)
''')
        control.chmod(0o700)
        curl = self.root / "unhealthy-fixture"
        curl.write_text("#!/bin/sh\nexit 1\n")
        curl.chmod(0o700)
        sync = self.root / "source-gate-fixture"
        sync.write_text("#!/bin/sh\ntest \"$1\" = \"" + self.sha + "\"\n")
        sync.chmod(0o700)
        broker = self.root / "broker-fixture"
        broker.write_text("#!/bin/sh\nexit 0\n")
        broker.chmod(0o700)
        (self.release / "current").unlink()
        (self.release / "current").symlink_to(self.release / "releases" / self.previous)
        environment = {**os.environ, **self.environment, "MOBIUP_RUNTIME_ROOT": str(self.release),
                       "MOBIUP_SERVICE": "fixture-app.service", "MOBIUP_SYSTEMCTL": str(control),
                       "MOBIUP_CURL": str(curl), "MOBIUP_SOURCE_SYNC_GATE": str(sync),
                       "MOBIUP_ANALYSIS_BROKER_GATE": str(broker), "MOBIUP_HEALTH_ATTEMPTS": "1",
                       "MOBIUP_RELEASE_PRUNE": "0", "MOBIUP_HEALTH_URL": "http://127.0.0.1:1/api/health",
                       "FIXTURE_GUARD": str(SOURCE), "FIXTURE_POLICY": str(policy_file),
                       "FIXTURE_OBSERVATION": str(observation), "FIXTURE_EVENTS": str(events)}
        run = subprocess.run(["bash", str(ROOT / "deploy/activate-release.sh"), self.sha],
                             env=environment, capture_output=True, text=True, timeout=15, check=False)
        self.assertEqual(run.returncode, 3, run.stdout + run.stderr)
        self.assertEqual([json.loads(line) for line in events.read_text().splitlines()],
                         [{"release": self.sha, "admitted": True}, {"release": self.previous, "admitted": False}])


if __name__ == "__main__":
    unittest.main()
