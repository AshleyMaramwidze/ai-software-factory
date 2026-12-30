#!/usr/bin/env node
// Factory CI evidence (job 116, FA1): turn a Vitest JSON report into a machine-checked
// evidence record for one exact commit.
//
//   REQUIRE_DATABASE_TESTS=1 node scripts/ci/test-evidence.mjs <report.json> <evidence.json>
//
// The result is FAIL (exit 1) when the report is missing, unparsable or empty, any test or
// file failed, any test or file was skipped/pending/todo without a valid allowlist entry,
// REQUIRE_DATABASE_TESTS is not "1", GITHUB_SHA differs from HEAD, or any tracked
// `src/**/*.integration.test.ts` file is absent from the report or has 0 passed tests.
//
// Node built-ins only. It never prints environment values or DATABASE_URL: the console
// output is the result, the reasons, the counts and the names of skipped/missing tests.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Tracked database suites. The `:(glob)` magic makes `**/` match zero directories too, so
// the top-level `src/launch.integration.test.ts` is included. Computed every run.
export const INTEGRATION_PATHSPEC = ":(glob)src/**/*.integration.test.ts";

/** @param {string} [cwd] */
export function listIntegrationFiles(cwd = process.cwd()) {
  const out = execFileSync("git", ["ls-files", "-z", "--", INTEGRATION_PATHSPEC], { cwd, encoding: "utf8" });
  return out.split("\0").filter((f) => f.length > 0).sort();
}

const SKIP_STATUSES = new Set(["skipped", "pending", "todo", "disabled"]);
const SHA_RE = /^[0-9a-f]{40}$/;

/** Repo-relative path for a report file name (absolute in Vitest's JSON report). */
function relativeName(name, rootDir) {
  const n = String(name).replace(/\\/g, "/");
  if (rootDir) {
    const root = String(rootDir).replace(/\\/g, "/").replace(/\/+$/, "");
    if (n.startsWith(`${root}/`)) return n.slice(root.length + 1);
  }
  return n;
}

function sameFile(name, rel) {
  return name === rel || name.endsWith(`/${rel}`);
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function count(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : NaN;
}

/**
 * Pure evaluation. `report` is the parsed Vitest JSON report, its raw text, or
 * null/undefined when the file is missing. Only the listed GITHUB_* variables and
 * REQUIRE_DATABASE_TESTS are read from `env`.
 */
export function evaluateEvidence({ report, env = {}, headSha, integrationFiles = [], allowlist = [], event = null, rootDir = null }) {
  const reasons = [];
  const eventName = env.GITHUB_EVENT_NAME ?? null;
  const prHeadSha = eventName === "pull_request" ? (event?.pull_request?.head?.sha ?? null) : null;
  const evidence = {
    sha: typeof headSha === "string" ? headSha : null,
    ref: env.GITHUB_REF ?? null,
    eventName,
    runId: env.GITHUB_RUN_ID ?? null,
    runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
    prHeadSha,
    requireDatabaseTests: env.REQUIRE_DATABASE_TESTS === "1",
    totals: { files: 0, tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0 },
    databaseSuites: { expected: integrationFiles.length, ran: 0, missing: [] },
    skippedTests: [],
    allowlistedSkips: [],
    result: "FAIL",
    reasons,
  };

  // Commit identity.
  if (!evidence.sha || !SHA_RE.test(evidence.sha)) reasons.push("HEAD commit SHA is unavailable");
  else if (env.GITHUB_SHA !== undefined && env.GITHUB_SHA !== evidence.sha) reasons.push("GITHUB_SHA does not match git HEAD");
  if (eventName === "pull_request" && !(typeof prHeadSha === "string" && SHA_RE.test(prHeadSha))) {
    reasons.push("pull_request event payload has no head SHA");
  }
  if (!evidence.requireDatabaseTests) reasons.push('REQUIRE_DATABASE_TESTS is not "1"');

  // Allowlist: explicit, documented exclusions only.
  const allowed = [];
  if (!Array.isArray(allowlist)) reasons.push("allowlist is not a JSON array");
  else {
    allowlist.forEach((entry, i) => {
      const valid = entry && typeof entry === "object" && ["file", "test", "reason", "approvedBy"].every((k) => nonEmptyString(entry[k]));
      if (valid) allowed.push(entry);
      else reasons.push(`allowlist entry ${i} needs non-empty file, test, reason and approvedBy`);
    });
  }
  const isAllowlisted = (file, test) => allowed.some((a) => sameFile(file, a.file) && a.test === test);

  // Report.
  let parsed = report;
  if (typeof report === "string") {
    try {
      parsed = JSON.parse(report);
    } catch {
      parsed = undefined;
      reasons.push("test report is not valid JSON");
    }
  } else if (report === null || report === undefined) {
    reasons.push("test report is missing");
  }
  const files = parsed && typeof parsed === "object" && Array.isArray(parsed.testResults) ? parsed.testResults : null;
  if (parsed && !files) reasons.push("test report has no testResults array");

  if (files) {
    const t = evidence.totals;
    t.files = files.length;
    t.tests = count(parsed.numTotalTests);
    t.passed = count(parsed.numPassedTests);
    t.failed = count(parsed.numFailedTests);
    t.skipped = count(parsed.numPendingTests);
    t.todo = count(parsed.numTodoTests);
    for (const [k, v] of Object.entries(t)) if (Number.isNaN(v)) reasons.push(`test report total "${k}" is missing`);
    if (!(t.tests > 0) || files.length === 0) reasons.push("test report contains no tests");
    if (t.failed > 0) reasons.push(`${t.failed} test(s) failed`);

    const passedByFile = new Map();
    let failedFiles = 0;
    let unexpectedSkips = 0;
    for (const f of files) {
      const name = relativeName(f?.name ?? "", rootDir);
      const assertions = Array.isArray(f?.assertionResults) ? f.assertionResults : [];
      let passed = 0;
      let allSkipsAllowlisted = assertions.length > 0;
      for (const a of assertions) {
        const status = a?.status;
        const test = String(a?.fullName ?? a?.title ?? "");
        if (status === "passed") passed += 1;
        else if (SKIP_STATUSES.has(status)) {
          const entry = { file: name, test, status };
          if (isAllowlisted(name, test)) evidence.allowlistedSkips.push(entry);
          else {
            evidence.skippedTests.push(entry);
            unexpectedSkips += 1;
            allSkipsAllowlisted = false;
          }
        } else if (status !== "failed") {
          reasons.push(`unknown test status in ${name}: ${test}`);
        }
      }
      passedByFile.set(name, (passedByFile.get(name) ?? 0) + passed);
      if (f?.status === "failed") failedFiles += 1;
      else if (SKIP_STATUSES.has(f?.status) && !allSkipsAllowlisted) {
        reasons.push(`test file skipped: ${name}`);
        if (assertions.length === 0) evidence.skippedTests.push({ file: name, test: "(whole file)", status: f.status });
      }
    }
    if (failedFiles > 0) reasons.push(`${failedFiles} test file(s) failed`);
    if (unexpectedSkips > 0) reasons.push(`${unexpectedSkips} test(s) skipped or todo without an allowlist entry`);
    // Totals that report more skips/todos than the allowlisted assertions also fail.
    if ((t.skipped || 0) + (t.todo || 0) > evidence.allowlistedSkips.length && unexpectedSkips === 0) {
      reasons.push("report counts skipped/todo tests that are not allowlisted");
    }

    for (const rel of integrationFiles) {
      let passed = 0;
      for (const [name, n] of passedByFile) if (sameFile(name, rel)) passed += n;
      if (passed > 0) evidence.databaseSuites.ran += 1;
      else evidence.databaseSuites.missing.push(rel);
    }
  } else {
    evidence.databaseSuites.missing.push(...integrationFiles);
  }
  if (integrationFiles.length === 0) reasons.push("no tracked database suites (*.integration.test.ts) found");
  if (evidence.databaseSuites.missing.length > 0) {
    reasons.push(`${evidence.databaseSuites.missing.length} database suite(s) did not run with a passed test`);
  }

  evidence.result = reasons.length === 0 ? "PASS" : "FAIL";
  return evidence;
}

function readJson(path) {
  if (!path || !existsSync(path)) return null;
  return readFileSync(path, "utf8");
}

function main(argv) {
  const [reportPath, outPath] = argv;
  if (!reportPath || !outPath) {
    console.error("usage: node scripts/ci/test-evidence.mjs <vitest-report.json> <evidence.json>");
    return 2;
  }
  let rootDir = null;
  let headSha = null;
  let integrationFiles = [];
  try {
    rootDir = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    headSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    integrationFiles = listIntegrationFiles(rootDir);
  } catch {
    console.error("test-evidence: git data unavailable");
  }

  let allowlist;
  const allowlistPath = join(dirname(fileURLToPath(import.meta.url)), "test-evidence-allowlist.json");
  try {
    allowlist = JSON.parse(readFileSync(allowlistPath, "utf8"));
  } catch {
    allowlist = null; // evaluateEvidence reports "allowlist is not a JSON array"
  }

  let event = null;
  if (process.env.GITHUB_EVENT_PATH) {
    try {
      event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    } catch {
      event = null;
    }
  }

  const evidence = evaluateEvidence({
    report: readJson(resolve(reportPath)),
    env: process.env,
    headSha,
    integrationFiles,
    allowlist,
    event,
    rootDir,
  });
  writeFileSync(resolve(outPath), `${JSON.stringify(evidence, null, 2)}\n`);

  const t = evidence.totals;
  const d = evidence.databaseSuites;
  console.log(`test-evidence: ${evidence.result}`);
  console.log(`  totals: files=${t.files} tests=${t.tests} passed=${t.passed} failed=${t.failed} skipped=${t.skipped} todo=${t.todo}`);
  console.log(`  database suites: expected=${d.expected} ran=${d.ran} missing=${d.missing.length}`);
  for (const m of d.missing) console.log(`  missing database suite: ${m}`);
  for (const s of evidence.skippedTests) console.log(`  skipped (${s.status}): ${s.file} > ${s.test}`);
  for (const s of evidence.allowlistedSkips) console.log(`  allowlisted skip (${s.status}): ${s.file} > ${s.test}`);
  for (const r of evidence.reasons) console.log(`  reason: ${r}`);
  return evidence.result === "PASS" ? 0 : 1;
}

function invokedPath() {
  try {
    return process.argv[1] ? realpathSync(resolve(process.argv[1])) : "";
  } catch {
    return "";
  }
}

const invoked = invokedPath();
if (invoked && import.meta.url === pathToFileURL(invoked).href) {
  process.exitCode = main(process.argv.slice(2));
}
