"""Pure behavior regression controls; no database, app or credentials."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
REPOSITORY = HERE.parents[1]


def module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


class ComenziDifferentialTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runner = module(HERE / "run.py", "_comenzi_fixture_runner")
        cls.ci = module(HERE / "ci.py", "_comenzi_fixture_ci")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="comenzi-fixture-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.baseline = self.snapshot("baseline")
        self.candidate = self.snapshot("candidate")

    def snapshot(self, name):
        root = self.root / name
        for relative in self.runner.SOURCE_PATHS.values():
            dest = root / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPOSITORY / relative, dest)
        return root

    def replace(self, root, filename, old, new):
        path = root / self.runner.SOURCE_PATHS[filename]
        source = path.read_text()
        self.assertIn(old, source)
        path.write_text(source.replace(old, new))

    def append(self, root, filename, code):
        path = root / self.runner.SOURCE_PATHS[filename]
        path.write_text(path.read_text() + "\n" + code + "\n")

    def compare(self, **kwargs):
        return self.runner.run_comparison(self.baseline, self.candidate, **kwargs)

    def test_independent_corpus_and_bound_source_identities(self):
        report = self.compare()
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["compatibility"]["casesCompared"], 46)
        self.assertEqual(report["invariants"]["candidate"]["status"], "pass")
        self.assertIn("adapter.mjs", report["identity"]["domainController"]["files"])
        self.assertIn("lib/partner-sales-health.ts", report["identity"]["sourcePaths"]["baseline"])
        self.assertNotIn("Synthetic supported observation", json.dumps(report))

    def test_candidate_selection_regression_has_stable_fingerprints(self):
        self.replace(self.candidate, "partner-billing-period.ts",
                     "return [", "return false; return [")
        report = self.compare()
        self.assertEqual(report["status"], "differences")
        self.assertEqual(report["invariants"]["candidate"]["status"], "fail")
        self.assertTrue(report["differences"])
        self.assertTrue(all(len(row["fingerprint"]) == 64 for row in report["differences"]))

    def test_equal_wrong_implementations_do_not_prove_correctness(self):
        for root in (self.baseline, self.candidate):
            self.replace(root, "partner-billing-period.ts", "return [", "return false; return [")
        report = self.compare()
        self.assertEqual(report["compatibility"]["status"], "pass")
        self.assertEqual(report["status"], "differences")
        self.assertEqual(report["invariants"]["baseline"]["status"], "fail")
        self.assertEqual(report["invariants"]["candidate"]["status"], "fail")

    def test_fractional_acceptance_reports_all_cases(self):
        self.replace(self.candidate, "partner-sales-health.ts",
                     "if(!Number.isSafeInteger(row.valueCents)) throw new Error('Invalid billing amount');",
                     "// Synthetic candidate incorrectly accepts fractional cents.")
        report = self.compare()
        self.assertEqual(report["status"], "differences")
        self.assertEqual(report["compatibility"]["casesCompared"], 46)
        self.assertEqual(report["invariants"]["baseline"]["status"], "pass")
        self.assertEqual(report["invariants"]["candidate"]["status"], "fail")
        self.assertEqual(report["errors"], [])
        self.assertTrue(any(row["caseId"] == "fractional-cent-rejected"
                            for row in report["invariants"]["candidate"]["failures"]))

    def test_checker_shape_error_reports_all_cases(self):
        self.replace(self.candidate, "partner-billing-period.ts",
                     "return partners.filter(", "return null; return partners.filter(")
        report = self.compare()
        self.assertEqual(report["status"], "differences")
        self.assertEqual(report["compatibility"]["casesCompared"], 46)
        self.assertEqual(report["invariants"]["candidate"]["status"], "fail")
        self.assertEqual(report["errors"], [])

    def test_net_billing_oracle_is_independent_of_candidate_claims(self):
        for root in (self.baseline, self.candidate):
            self.replace(root, "partner-sales-health.ts", "billingDays:dates.length",
                         "billingDays:dates.length+1")
        report = self.compare()
        self.assertEqual(report["compatibility"]["status"], "pass")
        self.assertEqual(report["status"], "differences")
        self.assertTrue(any(row["path"] == "/checks/netBillingDays"
                            for row in report["invariants"]["candidate"]["failures"]))

    def test_nonfinite_and_undefined_outputs_fail_closed(self):
        for expression in ("NaN", "undefined"):
            with self.subTest(expression=expression):
                path = self.candidate / self.runner.SOURCE_PATHS["partner-billing-period.ts"]
                shutil.copyfile(REPOSITORY / self.runner.SOURCE_PATHS["partner-billing-period.ts"], path)
                self.replace(self.candidate, "partner-billing-period.ts", "return [", "return " + expression + ";\n  return [")
                report = self.compare()
                self.assertEqual(report["status"], "error")
                self.assertTrue(report["errors"])

    def test_forbidden_module_import_is_an_execution_error(self):
        self.append(self.candidate, "partner-billing-period.ts", 'import fs from "node:fs";')
        report = self.compare()
        self.assertEqual(report["status"], "error")
        self.assertEqual(report["errors"][0]["code"], "execution_failed")

    def test_swallowed_dynamic_import_still_fails(self):
        self.append(self.candidate, "partner-billing-period.ts",
                    'try { await import("node:fs"); } catch {}')
        report = self.compare()
        self.assertEqual(report["status"], "error")

    def test_nontermination_has_a_bounded_error(self):
        self.append(self.candidate, "partner-billing-period.ts", "while (true) {}")
        report = self.compare(timeout=0.5)
        self.assertEqual(report["status"], "error")
        self.assertIn(report["errors"][0]["code"], ("execution_timeout", "execution_failed"))

    def test_linked_or_missing_source_fails_closed(self):
        path = self.candidate / self.runner.SOURCE_PATHS["partner-sales-health.ts"]
        path.unlink()
        self.assertEqual(self.compare()["status"], "error")
        path.symlink_to(self.baseline / self.runner.SOURCE_PATHS["partner-sales-health.ts"])
        self.assertEqual(self.compare()["status"], "error")

    def test_empty_or_duplicate_corpus_is_an_error(self):
        corpus = self.root / "cases.json"
        corpus.write_text('{"schemaVersion":1,"cases":[]}')
        self.assertEqual(self.compare(corpus=corpus)["status"], "error")
        document = json.loads((HERE / "cases.json").read_text())
        document["cases"].append(document["cases"][0])
        corpus.write_text(json.dumps(document))
        self.assertEqual(self.compare(corpus=corpus)["status"], "error")

    def test_candidate_forged_adapter_and_corpus_are_ignored(self):
        rogue = self.candidate / "tools/business-differential"
        rogue.mkdir(parents=True)
        (rogue / "adapter.mjs").write_text("process.stdout.write('pass');")
        (rogue / "cases.json").write_text('{"schemaVersion":1,"cases":[]}')
        self.replace(self.candidate, "partner-billing-period.ts", "return [", "return false; return [")
        self.assertEqual(self.compare()["status"], "differences")

    def test_cli_private_report_and_exit_status(self):
        output = self.root / "report.json"
        result = subprocess.run([sys.executable, str(HERE / "run.py"),
            "--baseline", str(self.baseline), "--candidate", str(self.candidate),
            "--output", str(output)], capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(output.read_text())["status"], "pass")
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def git(self, root, *args):
        return subprocess.run(["git", "-C", str(root), *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def test_missing_nonbootstrap_controller_is_rejected(self):
        self.git(self.candidate, "init", "-q")
        self.git(self.candidate, "config", "user.name", "Fixture")
        self.git(self.candidate, "config", "user.email", "fixture@users.noreply.github.com")
        self.git(self.candidate, "add", ".")
        self.git(self.candidate, "commit", "-qm", "Synthetic baseline")
        head = self.git(self.candidate, "rev-parse", "HEAD")
        with self.assertRaises(ValueError):
            self.ci.run(self.candidate, head, head)

    def bootstrap_fixture(self, partial_baseline=False):
        repository = self.candidate
        control = repository / "tools/business-differential"
        if partial_baseline:
            control.mkdir(parents=True)
            shutil.copyfile(HERE / "cases.json", control / "cases.json")
        self.git(repository, "init", "-q")
        self.git(repository, "config", "user.name", "Fixture")
        self.git(repository, "config", "user.email", "fixture@users.noreply.github.com")
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic bootstrap baseline")
        baseline = self.git(repository, "rev-parse", "HEAD")
        shutil.copytree(HERE, control, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("__pycache__"))
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic adapter introduction")
        candidate = self.git(repository, "rev-parse", "HEAD")
        trusted = self.root / "bootstrap-control"
        shutil.copytree(control, trusted)
        ci = module(trusted / "ci.py", "_comenzi_bootstrap_ci")
        ci.BOOTSTRAP_BASE = baseline
        return ci, repository, baseline, candidate, trusted

    def test_bootstrap_corpus_is_bound_to_candidate_commit(self):
        ci, repository, baseline, candidate, trusted = self.bootstrap_fixture()
        report = ci.run(repository, baseline, candidate)
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["compatibility"]["casesCompared"], 46)
        self.assertEqual(report["ci"]["controlSource"], "candidate_bootstrap")
        document = json.loads((trusted / "cases.json").read_text())
        document["cases"] = document["cases"][:1]
        (trusted / "cases.json").write_text(json.dumps(document))
        with self.assertRaises(ValueError):
            ci.run(repository, baseline, candidate)

    def test_bootstrap_rejects_modified_controller(self):
        ci, repository, baseline, candidate, trusted = self.bootstrap_fixture()
        adapter = trusted / "adapter.mjs"
        adapter.write_text(adapter.read_text() + "\n// uncommitted controller change\n")
        with self.assertRaises(ValueError):
            ci.run(repository, baseline, candidate)

    def test_bootstrap_rejects_partial_baseline_bundle(self):
        ci, repository, baseline, candidate, _ = self.bootstrap_fixture(partial_baseline=True)
        with self.assertRaises(ValueError):
            ci.run(repository, baseline, candidate)

    def test_ci_error_report_never_imports_rejected_controller(self):
        _, repository, _, candidate, trusted = self.bootstrap_fixture()
        marker = self.root / "rejected-controller-executed"
        (trusted / "run.py").write_text(
            "from pathlib import Path\nPath(" + repr(str(marker))
            + ").write_text('executed')\nraise SystemExit(0)\n")
        output = self.root / "rejected-controller-report.json"
        result = subprocess.run([sys.executable, "-I", "-B", str(trusted / "ci.py"),
            "--repository", str(repository), "--baseline", candidate,
            "--candidate", candidate, "--output", str(output)],
            capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertFalse(marker.exists(), "Rejected control must never execute")
        self.assertEqual(json.loads(output.read_text())["status"], "error")
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_pinned_git_controller_ignores_candidate_verifier(self):
        repository = self.candidate
        control = repository / "tools/business-differential"
        shutil.copytree(HERE, control, ignore=shutil.ignore_patterns("__pycache__"))
        self.git(repository, "init", "-q")
        self.git(repository, "config", "user.name", "Fixture")
        self.git(repository, "config", "user.email", "fixture@users.noreply.github.com")
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic baseline")
        baseline = self.git(repository, "rev-parse", "HEAD")
        self.replace(repository, "partner-billing-period.ts", "return [", "return false; return [")
        (control / "cases.json").write_text('{"schemaVersion":1,"cases":[]}')
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic candidate")
        candidate = self.git(repository, "rev-parse", "HEAD")
        report = self.ci.run(repository, baseline, candidate)
        self.assertEqual(report["ci"]["controlSource"], "pinned_baseline")
        self.assertEqual(report["ci"]["revisions"]["baseline"]["commit"], baseline)
        self.assertEqual(report["ci"]["revisions"]["candidate"]["commit"], candidate)
        self.assertEqual(report["status"], "differences")

    def test_direct_cli_replaces_stale_report_after_rejected_manifest(self):
        for index, manifest in enumerate(({}, [])):
            with self.subTest(manifest=manifest):
                control = self.root / ("rejected-control-" + str(index))
                shutil.copytree(HERE, control, ignore=shutil.ignore_patterns("__pycache__"))
                (control / "vendor/manifest.json").write_text(json.dumps(manifest))
                marker = self.root / ("rejected-code-" + str(index))
                (control / "vendor/review-differential.py").write_text(
                    "from pathlib import Path\nPath(" + repr(str(marker))
                    + ").write_text('executed')\nraise SystemExit(0)\n")
                output = self.root / ("stale-direct-" + str(index) + ".json")
                output.write_text('{"status":"pass","stale":true}')
                output.chmod(0o644)
                result = subprocess.run([sys.executable, "-I", "-B", str(control / "run.py"),
                    "--baseline", str(self.baseline), "--candidate", str(self.candidate),
                    "--output", str(output)], capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertFalse(marker.exists(), "Rejected comparator must never execute")
                report = json.loads(output.read_text())
                self.assertEqual(report["status"], "error")
                self.assertNotIn("stale", report)
                self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_ci_unexpected_error_replaces_stale_report_without_details(self):
        output = self.root / "stale-ci.json"
        output.write_text('{"status":"pass","stale":true}')
        output.chmod(0o644)
        script = (
            "import importlib.util,sys\n"
            "spec=importlib.util.spec_from_file_location('qualified_ci',sys.argv[1])\n"
            "ci=importlib.util.module_from_spec(spec);spec.loader.exec_module(ci)\n"
            "def fail(*args): raise RuntimeError('synthetic-private-exception')\n"
            "ci.run=fail\n"
            "sys.argv=['ci.py','--repository',sys.argv[2],'--baseline','0'*40,"
            "'--candidate','1'*40,'--output',sys.argv[3]]\n"
            "raise SystemExit(ci.main())\n")
        result = subprocess.run([sys.executable, "-I", "-B", "-c", script,
            str(HERE / "ci.py"), str(self.candidate), str(output)],
            capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 2, result.stderr)
        report = json.loads(output.read_text())
        self.assertEqual(report["status"], "error")
        self.assertNotIn("stale", report)
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(b"synthetic-private-exception", result.stdout + result.stderr)
        self.assertNotIn("synthetic-private-exception", output.read_text())


if __name__ == "__main__":
    unittest.main()
