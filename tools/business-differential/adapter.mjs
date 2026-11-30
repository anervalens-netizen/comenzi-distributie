#!/usr/bin/env node
/**
 * Pure source fixture execution in a fresh restricted VM realm.
 * This is a best-effort effect guard, not a hostile-code security sandbox.
 */
import {readFileSync, lstatSync, realpathSync} from "node:fs";
import {join, resolve} from "node:path";
import {stripTypeScriptTypes} from "node:module";
import vm from "node:vm";

const FILES = ["partner-billing-period.ts", "partner-sales-health.ts"];
const OPERATIONS = {
  validBillingPeriod: ["partner-billing-period.ts", 1],
  billingPeriodMatches: ["partner-billing-period.ts", 3],
  selectBillingPeriod: ["partner-billing-period.ts", 3],
  partnerActivity: ["partner-sales-health.ts", 5],
};
const MAX = 2 * 1024 * 1024;
const own = (value, key) => Object.hasOwn(value, key);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
function fail() { throw new Error("invalid_fixture_or_execution"); }
function strict(value) {
  if (value === null || ["string", "boolean"].includes(typeof value)) return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) { for (const item of value) strict(item); return; }
  if (plain(value)) { for (const item of Object.values(value)) strict(item); return; }
  fail();
}
function bounded(path) {
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) fail();
  if (lstatSync(path).size > MAX) fail();
  const value = readFileSync(path, "utf8");
  if (Buffer.byteLength(value) > MAX) fail();
  return value;
}
function checks(operation, args, actual) {
  // Check original inputs outside the implementation realm; candidate-returned
  // assertions are never used as evidence of business correctness.
  if (!plain(actual) || !own(actual, "result")) return {};
  const result = actual.result;
  if (operation === "selectBillingPeriod") {
    return {sourceRowsPreserved: result.every(row =>
      args[0].some(original => JSON.stringify(row) === JSON.stringify(original)))};
  }
  if (operation !== "partnerActivity") return {};
  const [rows, sourceThrough, today, complete, overrides] = args;
  const asOf = sourceThrough < today ? sourceThrough : today;
  const lag = Math.max(0, (Date.parse(today) - Date.parse(sourceThrough)) / 86400000);
  const totals = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.valueCents)) return {integerBillingAmounts: false};
    if (row.date <= asOf) totals.set(row.date, (totals.get(row.date) ?? 0n) + BigInt(row.valueCents));
  }
  const positive = [...totals].filter(([,value]) => value > 0n).map(([date]) => date)
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  const staleAfter = overrides.staleAfterDays ?? 3;
  return {
    sourceClockBound: result.asOf === asOf && result.sourceLagDays === lag,
    netBillingDays: result.billingDays === positive.length &&
      result.firstBilling === (positive[0] ?? null) &&
      result.lastBilling === (positive.at(-1) ?? null),
    incompleteCoverageConservative: complete ||
      (result.status === "insufficient_history" && !result.alertEligible && !result.isNew && !result.reactivated),
    alertEvidenceSafe: !result.alertEligible ||
      (complete && lag <= staleAfter && !result.seasonalPossible &&
       ["overdue", "inactive"].includes(result.status)),
  };
}

async function main() {
  const index = process.argv.indexOf("--implementation-root");
  if (index < 0 || !process.argv[index + 1]) fail();
  const root = realpathSync(resolve(process.argv[index + 1]));
  const raw = readFileSync(0);
  if (raw.length > MAX) fail();
  const input = JSON.parse(raw.toString("utf8"));
  strict(input);
  if (!plain(input) || input.schemaVersion !== 1 || !Array.isArray(input.cases) ||
      input.cases.length < 1 || input.cases.length > 500) fail();
  const ids = new Set();
  for (const entry of input.cases) {
    if (!plain(entry) || Object.keys(entry).sort().join() !== "args,id,operation" ||
        typeof entry.id !== "string" || !/^[a-z][a-z0-9_.-]{0,79}$/.test(entry.id) ||
        ids.has(entry.id) || !own(OPERATIONS, entry.operation) ||
        !Array.isArray(entry.args) || entry.args.length !== OPERATIONS[entry.operation][1]) fail();
    ids.add(entry.id);
  }
  let denied = false;
  const context = vm.createContext(Object.create(null), {
    codeGeneration: {strings: false, wasm: false},
  });
  vm.runInContext(
    "globalThis.structuredClone = value => JSON.parse(JSON.stringify(value));",
    context, {timeout: 1000});
  const modules = new Map();
  for (const name of FILES) {
    const path = join(root, name);
    if (realpathSync(path) !== path) fail();
    const source = bounded(path);
    const code = stripTypeScriptTypes(source, {mode: "transform", sourceMap: false});
    const mod = new vm.SourceTextModule(code, {
      context, identifier: name,
      importModuleDynamically() { denied = true; fail(); },
    });
    modules.set(name, mod);
  }
  const link = _specifier => {
    // Runtime imports are not part of the two-file pure source closure.
    denied = true;
    fail();
  };
  for (const mod of modules.values()) if (mod.status === "unlinked") await mod.link(link);
  for (const mod of modules.values()) if (mod.status === "linked") await mod.evaluate({timeout: 1000});
  const output = [];
  for (const entry of input.cases) {
    const [name] = OPERATIONS[entry.operation];
    const mod = modules.get(name);
    context.__invoke = mod.namespace[entry.operation];
    context.__argsJson = JSON.stringify(entry.args);
    // Parse inside the realm. Never pass caller functions or host data objects.
    const script = new vm.Script(`
      (() => {
        const args = JSON.parse(__argsJson);
        const operation = ${JSON.stringify(entry.operation)};
        if (operation === "billingPeriodMatches" && args[0] === null) args[0] = undefined;
        if (operation === "selectBillingPeriod") {
          const rows = args[1].rows;
          if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row) || row.length !== 2) ||
              new Set(rows.map(row => row[0])).size !== rows.length) throw new Error("invalid_snapshot");
          args[1].rows = new Map(rows);
        }
        const serialize = value => JSON.stringify(value, (_key, item) =>
          item instanceof Map ? {"$map": [...item.entries()]} : item);
        const before = serialize(args);
        let actual;
        try {
          const result = __invoke(...args);
          if (result === undefined) throw new Error("undefined_result");
          actual = {result};
        } catch (error) {
          const errors = {
            "Invalid billing period": "invalid_billing_period",
            "Invalid ISO date": "invalid_date",
            "Invalid billing amount": "invalid_billing_amount",
            "Invalid activity rule": "invalid_activity_rule",
            "Invalid sample rules": "invalid_sample_rules",
          };
          if (error && error.name === "Error" && Object.hasOwn(errors, error.message))
            actual = {error: {type: "Error", code: errors[error.message]}};
          else throw error;
        }
        const validate = (value, active = new Set()) => {
          if (value === null || ["string", "boolean"].includes(typeof value)) return;
          if (typeof value === "number" && Number.isFinite(value)) return;
          if (typeof value !== "object" || active.has(value)) throw new Error("non_json_result");
          if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype &&
              Object.getPrototypeOf(value) !== null) throw new Error("non_json_result");
          if (Object.getOwnPropertySymbols(value).length) throw new Error("non_json_result");
          active.add(value);
          if (Array.isArray(value)) {
            for (const item of value) validate(item, active);
          } else {
            for (const item of Object.values(value)) if (item !== undefined) validate(item, active);
          }
          active.delete(value);
        };
        validate(actual);
        return JSON.stringify({actual, inputUnchanged: serialize(args) === before});
      })()
    `);
    const encoded = script.runInContext(context, {timeout: 1000});
    if (typeof encoded !== "string" || Buffer.byteLength(encoded) > MAX || denied) fail();
    const value = JSON.parse(encoded);
    strict(value);
    // Undefined object keys have the same omitted-key semantics as HTTP JSON.
    const actual = value.actual;
    let independentChecks;
    try {
      independentChecks = checks(entry.operation, entry.args, actual);
    } catch {
      // A malformed candidate result must not discard the other case results.
      independentChecks = {checkerCompleted: false};
    }
    actual.checks = {...independentChecks, inputUnchanged: value.inputUnchanged};
    output.push({id: entry.id, actual});
  }
  if (denied) fail();
  const encoded = JSON.stringify({schemaVersion: 1, cases: output});
  if (Buffer.byteLength(encoded) > MAX) fail();
  process.stdout.write(encoded + "\n");
}
main().catch(() => {
  process.stderr.write('{"error":{"type":"FixtureExecutionError"}}\n');
  process.exitCode = 2;
});
