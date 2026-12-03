// CLI wrapper: reads engineering/ref-case.json, verifies it against the
// shared physics model, prints the result. Exit 0 iff everything passes.
//
//   node src/verify-reference.js            human-readable
//   node src/verify-reference.js --json     machine-readable

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import * as Physics from "./physics.js";
import { verifyCase } from "./verify-core.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASE_PATH = resolve(HERE, "..", "engineering", "ref-case.json");

const c = JSON.parse(readFileSync(CASE_PATH, "utf8"));
const v = verifyCase(c, Physics);
const summary = {
  case: CASE_PATH,
  schema: c.schema,
  passed: v.passed,
  failed: v.failed,
  ok: v.ok,
  checks: v.checks,
  ledger: v.ledger,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  for (const k of v.checks) {
    console.log((k.ok ? "PASS  " : "FAIL  ") + k.label +
      (Object.keys(k.detail).length ? "  " + JSON.stringify(k.detail) : ""));
  }
  console.log(`\n${v.passed} passed, ${v.failed} failed — ${v.ok ? "OK" : "FAILED"}`);
  console.log("\n满电入坡: " + JSON.stringify(v.ledger.full));
  console.log("接近满电: " + JSON.stringify(v.ledger.near));
}
process.exit(v.ok ? 0 : 1);
