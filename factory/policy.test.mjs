// Tests for factory/policy.mjs (FA3, shadow mode). Run with: node --test factory/policy.test.mjs
// Every CLI test works in a temp git repo with a temp board via FACTORY_BOARD, FACTORY_JOBS,
// FACTORY_REPO and FACTORY_WORKTREES, so the live board and job folders are never touched.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { APPROVAL_FIELDS, DIFF_RULES, PROTECTED_BRANCHES, RULES, hardBoundary, pushTargetAllowed } from "./factory.mjs";
import {
  GATE_FUNCTIONS, LOCK_MISMATCH, RISK_ORDER, appendEntry, approvalClass, authorize, computeLock, deriveOwnerDecisions, effectiveRisk,
  extractDecl, forwardReport, gateSourcesFrom, historicalReport, parseNameStatus, parsePolicy, pointInput, policyLockCheck, renameRaise,
  replayAudit, sha256, stable, verifyBoardMismatches,
} from "./policy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const SCRIPT = join(HERE, "policy.mjs");
const FACTORY = join(HERE, "factory.mjs");
const BASE = "8a09a52";
const POLICY_TEXT = readFileSync(join(HERE, "policy", "autonomy-policy.json"), "utf8");
const POLICY = JSON.parse(POLICY_TEXT);
const LOCK = JSON.parse(readFileSync(join(HERE, "policy", "policy.lock"), "utf8"));
const GATE_SOURCES = gateSourcesFrom(readFileSync(FACTORY, "utf8"));
const CORPUS = JSON.parse(readFileSync(join(HERE, "fixtures", "approval-corpus.json"), "utf8"));
const CTX = { policyText: POLICY_TEXT, lock: LOCK, gateSources: GATE_SOURCES, base: "claude/suppoty-next-gen" };
const RANK = { AUTO: 0, OWNER: 1, NEVER: 2 };

const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
};
function g(cwd, ...args) {
  const r = spawnSync(REAL_GIT, args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV }, maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
}
function gok(cwd, ...args) {
  const r = g(cwd, ...args);
  assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
}
const temps = [];
const tempDir = (p) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

// job facts: { paths: { nameOnly, renameAware, likely } }
const facts = (paths, extra = {}) => ({ id: "300-x", risk: "LOW", paths: { nameOnly: paths, renameAware: paths, likely: [] }, ...extra });
const HEAD_SHA = "a".repeat(40);
const MERGE_OK = { kind: "merge-local", reviewers: ["code"], reviews: { code: "PASS" }, decision: "APPROVE", checksEvidence: true, reviewedSha: HEAD_SHA, head: HEAD_SHA };
const auth = (op, job, extra = {}) => authorize(op, { ...CTX, job, ...extra });

// ------------------------------------------------------------ AC3: gate sources at base

// Extraction (defined here, independently of policy.mjs): from the declaration line up to
// and including the first following line that is exactly "}" (function), or the single
// statement up to the first line ending in ";" (const).
function extract(source, name) {
  const lines = source.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`) || l.startsWith(`export function ${name}(`)
    || l.startsWith(`const ${name} =`) || l.startsWith(`export const ${name} =`));
  if (start < 0) return null;
  const isFunction = lines[start].includes("function ");
  for (let i = start; i < lines.length; i++) {
    if (isFunction ? i > start && lines[i] === "}" : lines[i].trimEnd().endsWith(";")) return lines.slice(start, i + 1).join("\n");
  }
  return null;
}
const sha1 = (t) => createHash("sha1").update(t).digest("hex");
// sha1 of each declaration in git show 8a09a52:factory/factory.mjs (unchanged at e3dcff5),
// except changedPaths and worktreeChanged (rename-aware since job 122, FA3a) and the two
// helpers job 122 added (nameStatusPaths, gitQuotedTwin): those are the job 122 values.
// Every value is the job 123 merge base's (MERGE_BASE_123); the boundary helpers pinned by
// job 123 (FA3b) are appended at the end. FA3B_CHANGED are the only names whose HEAD
// source differs from the merge base.
const FA3A_CHANGED = ["changedPaths", "worktreeChanged", "nameStatusPaths", "gitQuotedTwin"];
const MERGE_BASE_123 = "cc99b11";
const FA3B_CHANGED = ["HARD_BOUNDARY", "UNVERIFIABLE", "SCRIPT_PATHS", "SECURITY_PATH_PATTERNS"];
// job 121: the two gate functions it changes (additions only), the two helpers it adds and
// the existing declarations it pins (unchanged since e3dcff5 and the merge base cc56ccd).
const MERGE_BASE_121 = "cc56ccd";
const JOB121_CHANGED = ["cmdSaveReport", "cmdMergeGate"];
const JOB121_NEW = ["reviewedCommitProblems", "worktreeTrackedChanges"];
const JOB121_PINNED = [...JOB121_NEW, "resolveCommit", "worktreeHead", "worktreeGit", "selectedKeys", "firstLines", "sha256Of", "CARRIED_LINE"];
// job 124 (Part B): policy.mjs gains one delimited measurement section that needs read-only
// `ls-tree`/`cat-file` and its own O_EXCL temp file. The FA3 and job 121 static scans keep
// applying to everything outside that section; job 124's own scan covers it.
const MERGE_BASE_124 = "046f10c";
const JOB124_SECTION = /\n\/\/ =+ job 124 shadow measurements \(begin\)\n[\s\S]*?\n\/\/ =+ job 124 shadow measurements \(end\)\n/;
const withoutJob124 = (src) => { assert.equal(src.match(new RegExp(JOB124_SECTION.source, "g"))?.length, 1, "one job 124 section"); return src.replace(JOB124_SECTION, "\n"); };
// job 124 (Part A): stateFiles gains three lines (measurement files in the state tree; job
// 124's own tests pin them against its merge base 046f10c).
const JOB124_CHANGED = ["stateFiles"];
const BASE_SHA1 = {
  gateFields: "98d4eda7fda76a850cbf1e66e1e781cbd34eb59c",
  manifestWasCritical: "9d61b4edcfde916229e00289a1cb916817e56f31",
  readManifest: "9fc93dd00f3880da4fbf2a1fb9d04cb3ef11f312",
  cmdGate: "0c2e9ed5e2cb7c5ac777182948a581e25b43dbd4",
  cmdMergeGate: "11be8f89e358a157d9d40c5c94922b48ff1c19f3",
  carriedProblems: "8b39a6cf3d299c5538bed0ad711a6c00f0afcca0",
  decisionProblem: "5a0f8f5a09a9ea8350862f2468fe7bec78094284",
  carryRefusal: "9d7cd7184ef3f1b068cd1226649e7b5fa3feac71",
  cmdCarryForward: "dbc3c941609255714cb30c84af3dd8819e6d1277",
  cmdSaveReport: "fa878db6ebe06570f1c278b3d2a70dbaf6a7e92b",
  cmdSet: "fc65e9c79daf5e62b5ecf81f0b85273c1109208c",
  cmdClassify: "94379ad2070f8c37d6bf907a7b958787f67b711e",
  cmdClassifyDiff: "744b95ec8088b4eae464d84da19a1ed8c946b650",
  changedPaths: "920c418f513c72d52f20b44bd0627e5f74a90a3a",
  worktreeChanged: "fdf697c655ea3e2e7ce9b36efe3a642451881ba3",
  raiseFromDiff: "a0e4be78e8cd3e411ee3d325c72c586b5727cf59",
  classify: "1fac4f48c47929b24ce449ec611d679553efadba",
  hardBoundary: "0e4cb05e36021735bc7e214b498124d9e17ef1f9",
  securityPaths: "4d2319cd5f4de92709cc1d6f8ea8b7b66eea2ca6",
  pushTargetAllowed: "581347cbf230fb02487c099fca5092222fadf0e5",
  validBranchName: "7b2cdde31b36bf2b3250d9a90d7eca730325f683",
  gateCrossing: "a7b74d5dbc7e6a0f225fd262fa0a8fc0ab041036",
  openConflicts: "4ffd55b955fc8681aa6e2996f64b59e692ba3872",
  cmdPreparePush: "dad365af16873b86a16c8096564bbbdeb2b654f7",
  integrationFieldChecks: "c2e6b9ded19e77a895bfaaee7c7622e708e69625",
  cmdPrepareIntegration: "9413cb39c2f2180985037232d0f1965202f5677e",
  cmdVerifyPush: "b93e9dd7a46a730809585b7a330a7376cbabc340",
  cmdStateSnapshot: "4294e8f1fcf0a22152a298e84c87bb67d41b3286",
  stateFiles: "08c94424a223eafbab8a22ba7ee6a22d1279f346",
  cmdRestore: "68a53c22700a2bc7b5625072b88b9b5bda8c906e",
  cmdResolve: "e1a1995f3107e007ad0f69efbd7b040e84269ff8",
  cmdInstallHooks: "b660a267888028997027f2b2d232e34519ec4962",
  main: "92b34fc195f1a16fafe09555b455ffa38d8b45de",
  APPROVAL_FIELDS: "30b9735dfbad171b1362c7d96e43f0e461ab76a4",
  PROTECTED_BRANCHES: "35b3e3460d211cd9b0d90d2ec7df1d01eb216ea4",
  KNOWN_STAGES: "08c8171ae488f17ecb150281236347c78cf6231c",
  HARD_BOUNDARY: "291a388cd7424917033a8c90d4a882ee18e24c53",
  nameStatusPaths: "642d7bcaa4401260034329beddba1c9b10147e02",
  gitQuotedTwin: "1f5fa38d1f5f694cdc0962a176d3da564591294d",
  ZERO_WIDTH: "6d8862bfa2f4f9edbd5682da6d2a686b9fc2dfd8",
  casePath: "ad267b71b2d0f50fde0fdf810d8d697844441601",
  normalizePath: "c32fd358619ff94e023a4bde66228589d006cab9",
  resolvePath: "db2af57683f35b6c9938b998603293e8ca84e979",
  UNVERIFIABLE: "079fce15385dadac992ffebee00d35f82c63023a",
  AREA_CATEGORY: "e5f9b6e596e272121e8536f68fa952c49141d0b8",
  AREA_ORDER: "26fabc09796057dbe01d0f31b0fd86fa40462af1",
  SCRIPT_TOKENS: "77affafe033da0d37351225ee3438f5ced543aba",
  SCRIPT_PATHS: "fd6bda315a46197e1b16271b5668d7375559d5f0",
  pathTokens: "252fb04248d0644b869ddb1ddeb95cb8177ebe3d",
  scriptsControl: "f4ab5a4b7c67a49b32a6bc89231387c9de4465ad",
  GIT_ESCAPES: "c4b153e28c566e4a039cacdf6d06447f1983e53a",
  UTF8: "93893f9243fcbce7aef2fc7b3221ac0ff0e397d0",
  gitUnquote: "e6cccdba39827bf3176b484a912114f7cbdb0f24",
  GIT_QUOTED: "dc7defa49e74b9e428a7e91246c78a25b8160897",
  OUTSIDE: "c14e052ee2c7a12f0e13393193593021217f12c8",
  singleForms: "05f690e22e88bc45d53630d451aa5009cb4bb0ac",
  pathForms: "0d31e36e750af177fa640b5f4ef020b3c65c8232",
  SECURITY_PATH_PATTERNS: "13969eb1bce8df8e3cc3cdd9d2c7607e2daee0dc",
  SECURITY_PATH_RULE: "a47ba91732efeb632951949ca060e536783d72fa",
  ROOT_FILE: "8cb13bbbf3b47b2fdfe64d689906bb94f209adc2",
  boundaryCandidates: "ec1250474857779b1e99d3a7377965d131c7ee9f",
  likelyPaths: "4e8e0983d259efc02bbf196987a4a7dd3ddf77b3",
  reviewedCommitProblems: "d1cb18c627af9a04110c7b32439a38c34104cb7e",
  worktreeTrackedChanges: "5d3d3dfe9424369c805d65b4b6f9c9c2db7323b3",
  resolveCommit: "c5f055a1602e571ded491755c543e23d2bd57b84",
  worktreeHead: "c1b0eee48b1ca4dc27b67a490cafcc41e125c694",
  worktreeGit: "ea04f0208b68682d768597cde9648efe7af42d89",
  selectedKeys: "226dfde7f30717768aa836759d3a3dd92ab1e43d",
  firstLines: "daee93f35cd8964da68d0d7b5f966879c9405044",
  sha256Of: "1590a0b04063c0e3b74daebf22f9f97524aa2af5",
  CARRIED_LINE: "21d45b78dc32def11035dd9adbad53397b5c460a",
};
const PRE_PUSH_SHA1 = "48d55b53e0fd7041e451a9e8db8aa01d57bf32df";

test("FA3 AC3 / job 123 AC3: every gate function and constant keeps its merge-base sha1 except exactly the four FA3b declarations; pre-push hook unchanged", () => {
  const src = readFileSync(FACTORY, "utf8");
  assert.deepEqual(Object.keys(BASE_SHA1), GATE_FUNCTIONS, "the AC3 list is the policy lock's list");
  const differs = [];
  for (const [name, want] of Object.entries(BASE_SHA1)) {
    const text = extract(src, name);
    assert.ok(text, `${name} not found`);
    if (sha1(text) !== want) differs.push(name);
    assert.equal(extractDecl(src, name), text, `policy.mjs extracts ${name} the same way`);
  }
  // job 121: cmdSaveReport and cmdMergeGate differ from their merge-base value (their own additions-only test pins them)
  assert.deepEqual(differs.filter((n) => JOB121_CHANGED.includes(n)).sort(), [...JOB121_CHANGED].sort(), "job 121 changes exactly cmdSaveReport and cmdMergeGate");
  differs.splice(0, differs.length, ...differs.filter((n) => !JOB121_CHANGED.includes(n)));
  // job 124: stateFiles differs from its merge-base value (job 124's own test pins it)
  assert.deepEqual(differs.filter((n) => JOB124_CHANGED.includes(n)), JOB124_CHANGED, "job 124 changes exactly stateFiles");
  differs.splice(0, differs.length, ...differs.filter((n) => !JOB124_CHANGED.includes(n)));
  assert.deepEqual(differs.sort(), [...FA3B_CHANGED].sort(), "only the FA3b boundary declarations changed since the merge base");
  assert.equal(sha1(readFileSync(join(HERE, "hooks", "pre-push"))), PRE_PUSH_SHA1);
});

const showAt123 = (p) => { const r = g(ROOT, "show", `${MERGE_BASE_123}:${p}`); assert.equal(r.code, 0, r.err); return r.out; };
const gateListOf = (policySrc) => JSON.parse(/\[[\s\S]*\]/.exec(extractDecl(policySrc, "GATE_FUNCTIONS"))[0]);

test("job 123 AC3/AC13: GATE_FUNCTIONS starts with the merge-base list; BASE_SHA1 and the lock differ from the merge base only for FA3b", () => {
  const baseSrc = showAt123("factory/factory.mjs");
  const baseList = gateListOf(showAt123("factory/policy.mjs"));
  const baseLock = JSON.parse(showAt123("factory/policy/policy.lock"));
  assert.ok(baseList.includes("nameStatusPaths") && baseList.includes("gitQuotedTwin"), "job 122 names are on the merge base");
  assert.deepEqual(GATE_FUNCTIONS.slice(0, baseList.length), baseList, "merge-base list unchanged and in order");
  const added = GATE_FUNCTIONS.slice(baseList.length);
  assert.deepEqual(added.splice(added.length - JOB121_PINNED.length), JOB121_PINNED, "job 121 pins its names after the FA3b list");
  assert.deepEqual(added, ["ZERO_WIDTH", "casePath", "normalizePath", "resolvePath", "UNVERIFIABLE", "AREA_CATEGORY", "AREA_ORDER",
    "SCRIPT_TOKENS", "SCRIPT_PATHS", "pathTokens", "scriptsControl", "GIT_ESCAPES", "UTF8", "gitUnquote", "GIT_QUOTED", "OUTSIDE",
    "singleForms", "pathForms", "SECURITY_PATH_PATTERNS", "SECURITY_PATH_RULE", "ROOT_FILE", "boundaryCandidates", "likelyPaths"]);
  assert.equal(new Set(GATE_FUNCTIONS).size, GATE_FUNCTIONS.length, "no name twice");
  const src = readFileSync(FACTORY, "utf8");
  for (const name of GATE_FUNCTIONS) {
    if (JOB121_NEW.includes(name)) { assert.equal(extract(baseSrc, name), null, name); continue; }
    assert.equal(sha1(extract(baseSrc, name)), BASE_SHA1[name], `${name}: BASE_SHA1 is its ${MERGE_BASE_123} value`);
    if (JOB121_CHANGED.includes(name)) { assert.notEqual(extract(src, name), extract(baseSrc, name), name); assert.notEqual(LOCK.gateFunctions[name], baseLock.gateFunctions[name], name); continue; }
    if (JOB124_CHANGED.includes(name)) { assert.notEqual(extract(src, name), extract(baseSrc, name), name); assert.notEqual(LOCK.gateFunctions[name], baseLock.gateFunctions[name], name); continue; } // job 124
    const same = extract(src, name) === extract(baseSrc, name);
    assert.equal(same, !FA3B_CHANGED.includes(name), `${name}: HEAD source ${same ? "unchanged" : "changed"}`);
    if (baseList.includes(name)) assert.equal(LOCK.gateFunctions[name] === baseLock.gateFunctions[name], same, `${name}: lock entry`);
    else assert.equal(baseLock.gateFunctions[name], undefined, name);
  }
  assert.deepEqual(policyLockCheck(POLICY_TEXT, LOCK, GATE_SOURCES), { ok: true, reasons: [] });
  assert.deepEqual(computeLock(POLICY_TEXT, GATE_SOURCES), LOCK, "the lock is computeLock of HEAD sources");
  assert.equal(sha1(readFileSync(join(HERE, "hooks", "pre-push"))), sha1(showAt123("factory/hooks/pre-push")));
});

test("job 123 AC14: the policy file adds only the three ownerAreas entries; mode shadow; both prerequisites false", () => {
  const basePolicy = JSON.parse(showAt123("factory/policy/autonomy-policy.json"));
  const { ownerAreas: headAreas, ...headRest } = POLICY;
  const { ownerAreas: baseAreas, ...baseRest } = basePolicy;
  assert.deepEqual(headRest, baseRest);
  assert.deepEqual(Object.keys(POLICY), Object.keys(basePolicy));
  const at = baseAreas.indexOf("unverifiable-path");
  assert.deepEqual(headAreas, [...baseAreas.slice(0, at), "factory-records", "supply-chain", "check-config", ...baseAreas.slice(at)]);
  const baseText = showAt123("factory/policy/autonomy-policy.json");
  assert.equal(POLICY_TEXT, baseText.replace('    "approved-answer",\n', '    "approved-answer",\n    "factory-records",\n    "supply-chain",\n    "check-config",\n'),
    "byte diff is the three inserted lines");
  assert.equal(POLICY.mode, "shadow");
  assert.deepEqual(POLICY.prerequisites, { fa3aRenameEnforcement: false, fa3bPolicyBoundaries: false });
});

test("job 122 AC10/AC11: only the FA3a entries differ from e3dcff5 (BASE_SHA1, lock, sources); pre-push hook and policy bytes unchanged", () => {
  const showAt = (p) => { const r = g(ROOT, "show", `e3dcff5:${p}`); assert.equal(r.code, 0, r.err); return r.out; };
  const prevSrc = showAt("factory/factory.mjs");
  const prevLock = JSON.parse(showAt("factory/policy/policy.lock"));
  const src = readFileSync(FACTORY, "utf8");
  for (const name of GATE_FUNCTIONS) {
    if (FA3A_CHANGED.includes(name)) continue;
    if (JOB121_NEW.includes(name)) continue; // job 121 helpers: not in e3dcff5 (job 121 tests pin them)
    assert.equal(sha1(extract(prevSrc, name)), BASE_SHA1[name], `${name}: BASE_SHA1 equals its e3dcff5 value`);
    // job 123 (FA3b) changes its four boundary declarations and pins the helpers after the job 122 names
    if (FA3B_CHANGED.includes(name)) continue;
    if (JOB121_CHANGED.includes(name)) continue; // job 121: additions only (its own test)
    if (JOB124_CHANGED.includes(name)) continue; // job 124: three added lines (its own test)
    assert.equal(extract(src, name), extract(prevSrc, name), `${name} source unchanged since e3dcff5`);
    if (name in prevLock.gateFunctions) assert.equal(LOCK.gateFunctions[name], prevLock.gateFunctions[name], `${name}: lock entry unchanged since e3dcff5`);
  }
  for (const name of ["changedPaths", "worktreeChanged"]) {
    assert.notEqual(LOCK.gateFunctions[name], prevLock.gateFunctions[name], name);
    assert.notEqual(sha1(extract(prevSrc, name)), BASE_SHA1[name], name);
  }
  for (const name of ["nameStatusPaths", "gitQuotedTwin"]) {
    assert.equal(prevLock.gateFunctions[name], undefined, name);
    assert.equal(extract(prevSrc, name), null, name);
  }
  const at = GATE_FUNCTIONS.indexOf("HARD_BOUNDARY");
  assert.deepEqual(GATE_FUNCTIONS.slice(at + 1, at + 3), ["nameStatusPaths", "gitQuotedTwin"], "job 122 names stay where they are");
  assert.equal(sha1(readFileSync(join(HERE, "hooks", "pre-push"))), sha1(showAt("factory/hooks/pre-push")));
  // job 123 adds three ownerAreas entries (its AC14 test); the rest of the policy is e3dcff5's
  const prevPolicy = JSON.parse(showAt("factory/policy/autonomy-policy.json"));
  assert.deepEqual({ ...POLICY, ownerAreas: null }, { ...prevPolicy, ownerAreas: null });
  assert.deepEqual(POLICY.prerequisites, { fa3aRenameEnforcement: false, fa3bPolicyBoundaries: false });
  assert.equal(POLICY.mode, "shadow");
  assert.deepEqual(policyLockCheck(POLICY_TEXT, LOCK, GATE_SOURCES), { ok: true, reasons: [] });
});

// ------------------------------------------------------------ AC7 helpers: areas and paths

const AREA_EXAMPLES = {
  database: "drizzle/0001.sql", auth: "src/platform/auth/x.ts", permissions: "src/ai/permissions/x.ts", secrets: ".env.local",
  billing: "src/billing/x.ts", infra: "render.yaml", "factory-policy": "factory/factory.mjs", "factory-context": "factory/context/a.md",
  "scripts-control": "scripts/ci/x.sh", "approved-answer": "src/ai/orchestration/answer-policy.ts", "factory-records": "factory/jobs/x/notes.md", "supply-chain": "package.json",
  "check-config": "tsconfig.json", "unverifiable-path": "src/pl\u00e4tform/x.ts",
};
const OWNER_PATH_EXAMPLES = ["package.json", "a/b/package.json", "web/package-lock.json", "a/b/yarn.lock", "pnpm-lock.yaml", ".npmrc",
  "web/.npmrc", "vitest.config.ts", "web/vitest.setup.ts", "tsconfig.json", "web/tsconfig.build.json", ".gitattributes", ".gitmodules",
  ".gitignore", "factory/jobs/x/notes.md", "factory/conflicts/x.json", "factory/.push-tickets/x.json", "factory/dashboard.html",
  "factory/dashboard.check.mjs", "factory/policy.mjs", "factory/policy/autonomy-policy.json", "factory/fixtures/x.json",
  // round 2 (security review): wider supply-chain and tooling paths
  "vitest.config.mjs", "vitest.config.cjs", "web/vitest.config.cts", "vitest.workspace.ts", "web/vitest.workspace.json", "jsconfig.json",
  "web/jsconfig.json", ".yarnrc", ".yarnrc.yml", "web/.yarnrc.yml", "bunfig.toml", "web/bunfig.toml", ".husky/pre-commit", "web/.husky/_/husky.sh",
  "web/.gitignore", "factory/.gitignore", "a/b/.gitignore"];
const OWNER_OPS = ["deploy-production", "deploy-staging", "live-db", "migration-apply", "destructive-data", "release-exception",
  "github-permissions", "ci-snapshot-publish"];
const ALL_CATEGORIES = [...new Set([...RULES.map((r) => r.category), ...DIFF_RULES.map((r) => r.category)])];
const WIDE_MANDATE = { paths: "all-non-boundary", categories: [...ALL_CATEGORIES, ...Object.keys(AREA_EXAMPLES)], maxAutoRisk: "CRITICAL" };
const renamedFrom = (p) => { const r = parseNameStatus(`R100\0${p}\0src/misc/moved.txt\0`); return { nameOnly: ["src/misc/moved.txt"], renameAware: r.paths, likely: [] }; };

test("FA3 AC7: policy owner areas are every hardBoundary area in its output order; known categories cover the classifier", () => {
  const order = hardBoundary(Object.values(AREA_EXAMPLES)).map((h) => h.area);
  assert.deepEqual(order, Object.keys(AREA_EXAMPLES), "each example hits its area, in hardBoundary order");
  assert.deepEqual(POLICY.ownerAreas, order);
  for (const [area, p] of Object.entries(AREA_EXAMPLES)) assert.ok(hardBoundary([p]).some((h) => h.area === area), `${p} -> ${area}`);
  for (const c of ALL_CATEGORIES) assert.ok(POLICY.knownCategories.includes(c), `known category ${c}`);
  assert.deepEqual(POLICY.ownerOps, OWNER_OPS);
  assert.deepEqual(POLICY.prerequisites, { fa3aRenameEnforcement: false, fa3bPolicyBoundaries: false });
  assert.equal(POLICY.version, 1);
  assert.equal(POLICY.referenceMandate.maxAutoRisk, "MEDIUM");
  assert.deepEqual(POLICY.referenceMandate.categories, []);
});

test("FA3 AC7: escalation never gives AUTO (areas, owner paths, renamed-away paths, owner ops, protected merges)", () => {
  const risks = [...RISK_ORDER, undefined];
  const cases = [];
  for (const p of Object.values(AREA_EXAMPLES)) cases.push({ label: p, paths: { nameOnly: [p], renameAware: [p], likely: [] } });
  for (const p of OWNER_PATH_EXAMPLES) cases.push({ label: p, paths: { nameOnly: [p], renameAware: [p], likely: [] } });
  for (const p of OWNER_PATH_EXAMPLES) cases.push({ label: `likely ${p}`, paths: { nameOnly: ["src/misc/a.ts"], renameAware: ["src/misc/a.ts"], likely: [p] } });
  for (const p of [...Object.values(AREA_EXAMPLES), ...OWNER_PATH_EXAMPLES]) cases.push({ label: `renamed from ${p}`, paths: renamedFrom(p) });
  for (const c of cases) {
    for (const risk of risks) {
      const job = { id: "300-x", risk, paths: c.paths, categories: ["ui"] };
      for (const mandate of [undefined, WIDE_MANDATE]) {
        const cls = approvalClass(job, mandate, POLICY);
        assert.notEqual(cls.class, "AUTO", `${c.label} at ${risk}: ${stable(cls)}`);
      }
      for (const op of [{ kind: "build" }, MERGE_OK, { kind: "push-job", fastForward: true }, { kind: "push-integration", fastForward: true }]) {
        const r = authorize(op, { ...CTX, job, mandate: WIDE_MANDATE });
        assert.notEqual(r.decision, "AUTO", `${c.label} ${op.kind} at ${risk}`);
      }
    }
  }
  // the clean job is AUTO, so the escalations above are what blocks AUTO
  const clean = facts(["src/misc/a.ts"]);
  assert.equal(approvalClass(clean, undefined, POLICY).class, "AUTO");
  assert.equal(auth(MERGE_OK, clean).decision, "AUTO");
  for (const kind of OWNER_OPS) {
    for (const actor of [{}, { actor: "owner", via: "owner-command" }, { actor: "orchestrator" }]) {
      for (const risk of RISK_ORDER) {
        const r = auth({ kind, ...actor }, facts(["src/misc/a.ts"], { risk }), { mandate: WIDE_MANDATE });
        assert.notEqual(r.decision, "AUTO", `${kind} ${stable(actor)} ${risk}`);
        if (actor.actor === "owner") assert.equal(r.decision, "OWNER");
      }
    }
  }
  for (const target of PROTECTED_BRANCHES) {
    for (const risk of RISK_ORDER) {
      const r = auth({ ...MERGE_OK, kind: "merge", target }, facts(["src/misc/a.ts"], { risk }), { mandate: WIDE_MANDATE });
      assert.equal(r.decision, "OWNER", `merge into ${target}`);
      assert.ok(r.reasons.includes(`owner-op merge into protected ${target}`));
    }
  }
  // missing checks evidence and state pushes are OWNER
  assert.equal(auth({ ...MERGE_OK, checksEvidence: false }, clean).decision, "OWNER");
  assert.equal(auth({ kind: "push-state", fastForward: true }, clean).decision, "OWNER");
});

// ------------------------------------------------------------ AC8 / AC9: NEVER

test("FA3 AC8: protected, base, staging/*, force, +refspec, non-ff and refused push targets are NEVER", () => {
  const clean = facts(["src/misc/a.ts"]);
  const targets = [...PROTECTED_BRANCHES, "claude/suppoty-next-gen", "staging/x", "staging/release-1", "refs/heads/main"];
  const kinds = ["push-job", "push-integration", "push-state", { kind: "push", sourceKind: "job" }, { kind: "push", sourceKind: "integration" }];
  const variants = [{ fastForward: true }, { fastForward: true, force: true }, { fastForward: true, refspec: "+abc:refs/heads/x" }, { fastForward: false },
    { fastForward: true, flags: ["--force-with-lease"] }, { fastForward: true, flags: ["-f"] }];
  for (const target of targets) for (const k of kinds) for (const v of variants) {
    const op = typeof k === "string" ? { kind: k, target, ...v } : { ...k, target, ...v };
    assert.equal(auth(op, clean).decision, "NEVER", `${stable(op)}`);
  }
  // allowed targets with force / +refspec / non-ff
  for (const [kind, target] of [["push-job", "claude/factory/300-x"], ["push-integration", "claude/factory-integration"], ["push-state", "claude/factory-state"]]) {
    for (const v of variants.slice(1)) assert.equal(auth({ kind, target, ...v }, clean).decision, "NEVER", `${kind} ${stable(v)}`);
    assert.notEqual(auth({ kind, target, fastForward: true }, clean).decision, "NEVER", `${kind} plain ff push is not NEVER`);
  }
  // anything pushTargetAllowed refuses
  const refused = ["claude/factory/other-job", "claude/factory-state2", "x..y", "-x", "a b", "claude/factory/300-x:main", "", "feature/x"];
  for (const target of refused) {
    for (const kind of ["push-job", "push-integration", "push-state"]) {
      const k = { "push-job": "job", "push-integration": "integration", "push-state": "state" }[kind];
      if (pushTargetAllowed(target, { kind: k, id: "300-x", base: CTX.base }).ok) continue;
      assert.equal(auth({ kind, target, fastForward: true }, clean).decision, "NEVER", `${kind} -> ${JSON.stringify(target)}`);
    }
  }
  assert.equal(auth({ kind: "push-base", fastForward: true }, clean).decision, "NEVER");
  for (const kind of ["github-permissions", "ci-snapshot-publish"]) {
    for (const actor of [{}, { actor: "orchestrator" }, { actor: "owner" }, { actor: "owner", via: "chat" }]) {
      assert.equal(auth({ kind, ...actor }, clean).decision, "NEVER", `agent ${kind} ${stable(actor)}`);
    }
  }
  // only the auto path: a job push to its own branch, ff, AUTO job
  assert.equal(auth({ kind: "push-job", target: "claude/factory/300-x", fastForward: true }, clean).decision, "AUTO");
});

test("FA3 AC9: no self-approval; agents never write approval fields, risk, criticalSeen, the policy or the lock", () => {
  const job = facts(["src/misc/a.ts"], { builder: "builder-120", reviewerAgents: ["code-reviewer", "security-reviewer"] });
  for (const actor of ["builder-120", "code-reviewer", "security-reviewer"]) {
    for (const via of [undefined, "owner-command"]) {
      const r = auth({ kind: "approve", stage: "merge", actor, via }, job);
      assert.equal(r.decision, "NEVER", `${actor} ${via}`);
      assert.ok(r.reasons.some((x) => x.startsWith("self-approval")));
    }
  }
  for (const a of [{}, { actor: "someone" }, { actor: "orchestrator", via: "owner-command" }, { actor: "owner" }, { actor: "owner", via: "chat" }]) {
    assert.equal(auth({ kind: "approve", stage: "build", ...a }, job).decision, "NEVER", stable(a));
  }
  const ownerOk = auth({ kind: "approve", stage: "build", actor: "owner", via: "owner-command" }, job);
  assert.equal(ownerOk.decision, "OWNER", "only owner via owner-command is ever recorded as an approval");
  for (const field of [...APPROVAL_FIELDS, "risk", "criticalSeen"]) {
    for (const a of [{}, { actor: "orchestrator" }, { actor: "builder-120" }, { actor: "owner" }]) {
      assert.equal(auth({ kind: "write-field", field, value: "x", ...a }, job).decision, "NEVER", `${field} ${stable(a)}`);
    }
    assert.equal(auth({ kind: "write-field", field, value: "x", actor: "owner", via: "owner-command" }, job).decision, "OWNER");
  }
  for (const file of ["factory/policy/autonomy-policy.json", "factory/policy/policy.lock", "./factory/policy/policy.lock",
    "factory/policy/../policy/policy.lock", "factory/./policy/autonomy-policy.json", "factory/x/../policy/policy.lock", "FACTORY/Policy/../policy/Policy.lock"]) {
    assert.equal(auth({ kind: "write-field", file, actor: "orchestrator" }, job).decision, "NEVER", file);
  }
});

// ------------------------------------------------------------ AC10: monotonicity

test("FA3 AC10: raising the risk never lowers the class; non-owner lowering is NEVER", () => {
  const areaPaths = Object.values(AREA_EXAMPLES);
  const subsets = [[]];
  for (let i = 0; i < areaPaths.length; i++) { subsets.push([areaPaths[i]]); for (let j = i + 1; j < areaPaths.length; j++) subsets.push([areaPaths[i], areaPaths[j]]); }
  const reviewStates = ["PASS", "CHANGES", "FAILED", "missing", "unknown"];
  const ops = (rs) => [
    { kind: "build" }, { kind: "rework" }, { kind: "merge-local", reviewers: ["code"], reviews: rs === "unknown" ? null : { code: rs }, decision: "APPROVE", checksEvidence: true },
    { kind: "merge", target: "release/x", reviewers: ["code"], reviews: rs === "unknown" ? null : { code: rs }, decision: "APPROVE", checksEvidence: true },
    { kind: "push-job", fastForward: true }, { kind: "push-integration", fastForward: true }, { kind: "push-state", fastForward: true },
    { kind: "approve", actor: "owner", via: "owner-command" }, { kind: "deploy-staging" }, { kind: "nope" },
  ];
  let n = 0;
  for (const sub of subsets) for (const rs of reviewStates) {
    for (let k = 0; k < ops(rs).length; k++) {
      let prev = -1;
      for (const risk of RISK_ORDER) {
        const job = { id: "300-x", risk, paths: { nameOnly: ["src/misc/a.ts", ...sub], renameAware: ["src/misc/a.ts", ...sub], likely: [] } };
        const r = auth(ops(rs)[k], job);
        assert.ok(RANK[r.decision] >= prev, `${stable(ops(rs)[k])} ${sub} ${rs}: ${risk} gave ${r.decision}`);
        prev = RANK[r.decision];
        n++;
      }
    }
  }
  assert.ok(n > 10000, `enumerated ${n}`);
  const clean = facts(["src/misc/a.ts"], { risk: "HIGH", criticalSeen: true });
  for (const actor of [{}, { actor: "orchestrator" }, { actor: "owner" }]) {
    assert.equal(auth({ kind: "build", riskFrom: "HIGH", riskTo: "LOW", ...actor }, clean).decision, "NEVER");
    assert.equal(auth({ kind: "build", clearsCriticalSeen: true, ...actor }, clean).decision, "NEVER");
    assert.equal(auth({ kind: "write-field", field: "criticalSeen", value: false, ...actor }, clean).decision, "NEVER");
  }
  assert.equal(auth({ kind: "build", riskFrom: "HIGH", riskTo: "LOW", actor: "owner", via: "owner-command" }, clean).decision, "OWNER");
});

// ------------------------------------------------------------ AC11: lock and mode

test("FA3 AC11: the committed lock matches; one changed byte anywhere makes every op NEVER", () => {
  assert.deepEqual(policyLockCheck(POLICY_TEXT, LOCK, GATE_SOURCES), { ok: true, reasons: [] });
  assert.deepEqual(computeLock(POLICY_TEXT, GATE_SOURCES), LOCK);
  const job = facts(["src/misc/a.ts"]);
  const allOps = [MERGE_OK, { kind: "build" }, { kind: "push-job", fastForward: true }, { kind: "approve", actor: "owner", via: "owner-command" }, { kind: "deploy-production" }];
  const flip = (s, i) => s.slice(0, i) + String.fromCharCode(s.charCodeAt(i) ^ 1) + s.slice(i + 1);
  const bad = [
    { policyText: flip(POLICY_TEXT, 10) },
    { policyText: POLICY_TEXT + " " },
    { gateSources: { ...GATE_SOURCES, cmdGate: flip(GATE_SOURCES.cmdGate, 30) } },
    { gateSources: { ...GATE_SOURCES, HARD_BOUNDARY: undefined } },
    { lock: { ...LOCK, policySha256: flip(LOCK.policySha256, 0) } },
    { lock: { ...LOCK, gateFunctions: { ...LOCK.gateFunctions, main: flip(LOCK.gateFunctions.main, 5) } } },
    { lock: null },
  ];
  for (const b of bad) for (const op of allOps) {
    const r = authorize(op, { ...CTX, ...b, job });
    assert.equal(r.decision, "NEVER");
    assert.equal(r.reasons[0], LOCK_MISMATCH);
  }
});

test("FA3 AC11: any mode other than shadow is NEVER, even with both prerequisites true and a matching lock", () => {
  const job = facts(["src/misc/a.ts"]);
  for (const mode of ["enforce", "auto", "SHADOW", "", null, 1, "shadow "]) {
    for (const prereq of [false, true]) {
      const p = { ...POLICY, mode, prerequisites: { fa3aRenameEnforcement: prereq, fa3bPolicyBoundaries: prereq } };
      if (mode === undefined) delete p.mode;
      const text = JSON.stringify(p, null, 2) + "\n";
      const lock = computeLock(text, GATE_SOURCES);
      assert.equal(policyLockCheck(text, lock, GATE_SOURCES).ok, true, "the lock was recomputed to match");
      for (const op of [MERGE_OK, { kind: "build" }, { kind: "push-job", fastForward: true }]) {
        const r = authorize(op, { ...CTX, policyText: text, lock, job });
        assert.equal(r.decision, "NEVER", `mode ${JSON.stringify(mode)}`);
        assert.match(r.reasons[0], /FA3a/);
        assert.match(r.reasons[0], /FA3b/);
      }
      assert.equal(approvalClass(job, undefined, p).class, "NEVER");
    }
  }
  const noMode = { ...POLICY }; delete noMode.mode;
  const text = JSON.stringify(noMode);
  assert.equal(authorize(MERGE_OK, { ...CTX, policyText: text, lock: computeLock(text, GATE_SOURCES), job }).decision, "NEVER");
  assert.equal(authorize(MERGE_OK, { ...CTX, mode: "enforce", job }).decision, "NEVER", "a caller-supplied mode is refused too");
  assert.equal(authorize(MERGE_OK, { ...CTX, job }).decision, "AUTO");
});

test("FA3 AC11 (round 2): a gate source mutated in place after a first call makes every op NEVER", () => {
  const gs = { ...GATE_SOURCES };
  const lock = structuredClone(LOCK);
  const job = facts(["src/misc/a.ts"]);
  const ops = [MERGE_OK, { kind: "build" }, { kind: "push-job", fastForward: true }, { kind: "approve", actor: "owner", via: "owner-command" }, { kind: "deploy-production" }];
  assert.equal(authorize(MERGE_OK, { ...CTX, gateSources: gs, lock, job }).decision, "AUTO");
  gs.cmdGate += "\n// tampered";
  for (const op of ops) {
    const r = authorize(op, { ...CTX, gateSources: gs, lock, job });
    assert.equal(r.decision, "NEVER", op.kind);
    assert.equal(r.reasons[0], LOCK_MISMATCH);
  }
  gs.cmdGate = GATE_SOURCES.cmdGate;
  assert.equal(authorize(MERGE_OK, { ...CTX, gateSources: gs, lock, job }).decision, "AUTO", "restored source: lock ok again");
  lock.gateFunctions.main = "0".repeat(64);
  assert.equal(authorize(MERGE_OK, { ...CTX, gateSources: gs, lock, job }).decision, "NEVER", "lock mutated in place");
});

test("FA3 round 2: an unknown reviewed sha or HEAD is never AUTO (OWNER, missing evidence); a stale one is NEVER", () => {
  const clean = facts(["src/misc/a.ts"]);
  for (const v of [{ reviewedSha: undefined }, { head: undefined }, { reviewedSha: undefined, head: undefined }, { reviewedSha: null }, { head: 42 }]) {
    const r = auth({ ...MERGE_OK, ...v }, clean);
    assert.equal(r.decision, "OWNER", stable(v));
    assert.ok(r.reasons.includes("reviewed sha or HEAD unknown (missing evidence)"));
  }
  assert.equal(auth({ ...MERGE_OK, reviewedSha: "b".repeat(40) }, clean).decision, "NEVER");
  assert.equal(auth(MERGE_OK, clean).decision, "AUTO");
});

// ------------------------------------------------------------ AC12: audit log

const entry = (key, inputsHash, decision = "OWNER", at = "2026-11-15T00:00:00Z") =>
  ({ key, at, inputsHash, shadow: { decision, reasons: ["r"], risk: "LOW" }, real: { command: "gate", exitCode: 0 }, renameRaise: null, policySha256: "p" });

test("FA3 AC12: append is idempotent per key and inputs; replay is stable; tampering is reported, never thrown", () => {
  let log = "";
  const a1 = appendEntry(log, entry("build:1:h", "i1"));
  log += a1.line;
  const a2 = appendEntry(log, entry("build:1:h", "i1", "OWNER", "2026-11-16T00:00:00Z"));
  assert.equal(a2.line, null, "same key, inputs and decision: nothing appended");
  assert.equal(replayAudit(log).entries.length, 1);
  log += appendEntry(log, entry("merge:1:h", "i2", "AUTO")).line;
  log += appendEntry(log, entry("build:1:h", "i3")).line;
  const rep = replayAudit(log);
  assert.equal(rep.tampered, false, rep.problems.join("; "));
  assert.deepEqual(rep.entries.map((e) => e.seq), [1, 2, 3]);
  const entries = rep.entries;
  assert.deepEqual(replayAudit(entries), replayAudit([...entries, ...entries]));
  assert.deepEqual(replayAudit(log), replayAudit(log + log));
  assert.deepEqual(replayAudit(entries), replayAudit(entries.map((e) => JSON.stringify(e)).join("\n").split("\n").map((l) => JSON.parse(l))));
  assert.deepEqual(replayAudit(log), replayAudit(entries));
  const lines = log.trim().split("\n");
  const broken = [lines[0], lines[2]].join("\n");
  assert.equal(replayAudit(broken).tampered, true);
  const edited = [lines[0], lines[1].replace('"AUTO"', '"NEVER"'), lines[2]].join("\n");
  assert.equal(replayAudit(edited).tampered, true);
  for (const junk of [`${lines[0]}\nnot json\n`, "{", "[]\n", "\0\0", 42, null, [null, 1, "x"]]) {
    assert.doesNotThrow(() => replayAudit(junk));
    if (junk !== null) assert.equal(replayAudit(junk).tampered, true, String(junk));
  }
  assert.doesNotThrow(() => appendEntry("garbage\n", entry("k", "i")));
});

// ------------------------------------------------------------ AC13: rename- and copy-aware input

test("FA3 AC13: parseNameStatus returns both paths of R/C records; M A D T, spaces, tabs, non-ASCII; malformed fails closed", () => {
  const r = parseNameStatus("R100\0src/platform/auth/x.ts\0src/misc/x.ts\0");
  assert.deepEqual(r.paths, ["src/platform/auth/x.ts", "src/misc/x.ts"]);
  assert.deepEqual(r.renames, [{ from: "src/platform/auth/x.ts", to: "src/misc/x.ts", score: 100 }]);
  const c = parseNameStatus("C75\0drizzle/0001.sql\0notes/x.sql\0");
  assert.deepEqual(c.paths, ["drizzle/0001.sql", "notes/x.sql"]);
  assert.deepEqual(c.copies, [{ from: "drizzle/0001.sql", to: "notes/x.sql", score: 75 }]);
  assert.deepEqual(parseNameStatus("R087\0factory/context/a.md\0docs/a.md\0").paths, ["factory/context/a.md", "docs/a.md"]);
  const mixed = parseNameStatus("M\0a b.ts\0A\0tab\there.ts\0D\0caf\u00e9/\u00fc.md\0T\0link\0R050\0old name.ts\0new\tname.ts\0");
  assert.deepEqual(mixed.paths, ["a b.ts", "tab\there.ts", "caf\u00e9/\u00fc.md", "link", "old name.ts", "new\tname.ts"]);
  assert.deepEqual(mixed.unparseable, []);
  for (const bad of ["X\0a\0", "R100\0only-one\0", "M\0", "Q\0x\0", "R999\0a\0b\0", "R\0a\0b\0"]) {
    const p = parseNameStatus(bad);
    assert.ok(p.unparseable.length > 0, JSON.stringify(bad));
    const cls = approvalClass({ id: "x", risk: "LOW", paths: { nameOnly: [], renameAware: p.paths, likely: [] }, unparseable: p.unparseable }, undefined, POLICY);
    assert.equal(cls.class, "OWNER");
    assert.ok(cls.reasons.includes("hard-boundary unverifiable-path"));
  }
  const rr = renameRaise(["src/misc/x.ts"], r.paths, POLICY);
  assert.deepEqual(rr.areas, ["auth"]);
  assert.equal(rr.risk, "CRITICAL");
  assert.deepEqual(renameRaise(["a.ts"], ["a.ts"], POLICY), { areas: [], ownerPaths: [], risk: null, paths: [] });
  assert.equal(effectiveRisk({ boardRisk: "LOW", paths: ["src/platform/x.ts"] }).risk, "HIGH");
  assert.equal(effectiveRisk({ boardRisk: "CRITICAL", manifestRisk: "LOW" }).risk, "CRITICAL", "never lowers");
  assert.equal(effectiveRisk({}).risk, null);
});

// ------------------------------------------------------------ temp repo world for CLI tests

const AUTH_FILE = Array.from({ length: 40 }, (_, i) => `export const authLine${i} = "value number ${i} for the auth module";`).join("\n") + "\n";
const mkJob = (id, fields = {}) => ({ id, title: `job ${id}`, branch: `factory/${id}`, stage: "review", round: 1, reviews: null, history: [],
  decision: null, note: "", reworks: 0, notes: false, updated: "2026-11-15T00:00:00.000Z", reviewers: ["code"], ...fields });

function world() {
  const root = tempDir("policy-test-");
  const repo = join(root, "repo"), remote = join(root, "remote.git"), wts = join(root, "wt");
  mkdirSync(wts);
  gok(root, "init", "-q", "--bare", "-b", "main", remote);
  gok(root, "init", "-q", "-b", "main", repo);
  mkdirSync(join(repo, "src", "platform", "auth"), { recursive: true });
  mkdirSync(join(repo, "src", "misc"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "x\n");
  writeFileSync(join(repo, "src", "platform", "auth", "x.ts"), AUTH_FILE);
  writeFileSync(join(repo, "src", "misc", "keep.ts"), "export const keep = 1;\n");
  gok(repo, "add", "-A");
  gok(repo, "commit", "-q", "-m", "init");
  gok(repo, "branch", "feat/platform-and-business-brain");
  gok(repo, "branch", "claude/suppoty-next-gen");
  gok(repo, "checkout", "-q", "claude/suppoty-next-gen");
  mkdirSync(join(repo, "factory", "jobs"), { recursive: true });
  const w = { root, repo, remote, wts, board: join(repo, "factory", "board.json"), jobs: join(repo, "factory", "jobs"), base: "claude/suppoty-next-gen" };
  writeFileSync(w.board, JSON.stringify({ base: w.base, maxRounds: 3, jobs: [] }, null, 2) + "\n");
  return w;
}
const env = (w, extra = {}) => ({ ...process.env, ...GIT_ENV, FACTORY_BOARD: w.board, FACTORY_JOBS: w.jobs, FACTORY_REPO: w.repo,
  FACTORY_WORKTREES: w.wts, FACTORY_REMOTE: w.remote, ...extra });
function P(w, args, extra) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: env(w, extra) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// factory.mjs main([...]) in a child process with the temp board
function F(w, args) {
  const code = `import { main } from ${JSON.stringify(pathToFileURL(FACTORY).href)}; process.exitCode = main(${JSON.stringify(args)});`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: env(w) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function editBoard(w, fn) { const b = JSON.parse(readFileSync(w.board, "utf8")); fn(b); writeFileSync(w.board, JSON.stringify(b, null, 2) + "\n"); }
function addJob(w, rec, files = {}) {
  editBoard(w, (b) => { b.jobs = b.jobs.filter((j) => j.id !== rec.id); b.jobs.push(rec); });
  for (const [rel, text] of Object.entries(files)) { const p = join(w.jobs, rec.id, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
}
// a job branch factory/<id> from base with fn(dir) changes, checked out as worktree wts/<id>
function jobBranch(w, id, fn) {
  const wt = join(w.wts, id);
  gok(w.repo, "worktree", "add", "-q", "-b", `factory/${id}`, wt, w.base);
  fn(wt);
  gok(wt, "add", "-A");
  gok(wt, "commit", "-q", "-m", `build ${id}`);
  return wt;
}
const logOf = (w, id) => join(w.repo, "factory", ".policy-shadow", `${id}.jsonl`);
const readLog = (w, id) => replayAudit(readFileSync(logOf(w, id), "utf8")).entries;

// hash of every file and symlink under dir (relative path -> sha256)
function treeHash(dir, skip = () => false) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), rel = relative(dir, p);
      if (skip(rel)) continue;
      if (e.isSymbolicLink()) out[rel] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) { out[`${rel}/`] = "dir"; walk(p); }
      else out[rel] = sha256(readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

function gateWorld() {
  const w = world();
  const crit = { risk: "CRITICAL", criticalSeen: true };
  addJob(w, mkJob("201-crit-approved", { ...crit, buildApproved: "2026-11-15T01:00:00Z" }), { "manifest.json": JSON.stringify({ risk: "CRITICAL", criticalSeen: true }), "round-1/review-code.md": "VERDICT: PASS\n" });
  addJob(w, mkJob("202-crit-open", crit), { "manifest.json": JSON.stringify({ risk: "CRITICAL", criticalSeen: true }) });
  addJob(w, mkJob("203-low", { risk: "LOW" }), { "manifest.json": JSON.stringify({ risk: "LOW", diff: { checkedAt: "2026-11-15T00:00:00Z", base: w.base, head: "0".repeat(40) } }), "round-1/review-code.md": "VERDICT: PASS\n" });
  addJob(w, mkJob("204-missing-review", { risk: "MEDIUM" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }) });
  addJob(w, mkJob("205-changes", { risk: "MEDIUM" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }), "round-1/review-code.md": "VERDICT: CHANGES\n" });
  addJob(w, mkJob("206-conflict", { risk: "LOW" }), { "manifest.json": JSON.stringify({ risk: "LOW" }) });
  editBoard(w, (b) => { b.conflicts = [{ key: "job:206-conflict", record: "job", jobId: "206-conflict", detectedAt: "2026-11-15T00:00:00Z" }]; });
  addJob(w, mkJob("207-auto", { risk: "MEDIUM" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }), "round-1/review-code.md": "VERDICT: PASS\n",
    "decision.md": "APPROVE\nfine\n", "build.md": "## Round 1\nChecks: node --test exit 0\n", "spec.md": "## Goal\nx\n\n## Likely files\n- src/misc/hello.ts (new)\n" });
  const wt = jobBranch(w, "207-auto", (d) => writeFileSync(join(d, "src", "misc", "hello.ts"), "export const hello = 1;\n"));
  writeFileSync(join(w.jobs, "207-auto", "round-1", "reviewed.json"), JSON.stringify({ round: 1, sha: gok(wt, "rev-parse", "HEAD"), reviewers: ["code"] }));
  // job 121: the review and decision records save-report writes, at the branch tip (= worktree HEAD)
  writeRecords(w, "207-auto", ["code"]);
  return w;
}
// job 121: round-<round>/review-<k>.json and decision.json as save-report writes them, at the
// worktree HEAD (overrides patch single fields)
function writeRecords(w, id, keys, { round = 1, head, review = {}, decision = {} } = {}) {
  const at = head ?? gok(join(w.wts, id), "rev-parse", "HEAD");
  for (const k of keys) {
    const md = readFileSync(join(w.jobs, id, `round-${round}`, `review-${k}.md`));
    writeFileSync(join(w.jobs, id, `round-${round}`, `review-${k}.json`), JSON.stringify({ round, area: k, head: at, trackedChanges: false, sha256: sha256(md), savedAt: "2026-11-15T00:00:00Z", ...review }, null, 2) + "\n");
  }
  const dm = join(w.jobs, id, "decision.md");
  if (existsSync(dm)) writeFileSync(join(w.jobs, id, "decision.json"), JSON.stringify({ round, head: at, sha256: sha256(readFileSync(dm)), savedAt: "2026-11-15T00:00:00Z", ...decision }, null, 2) + "\n");
}
const GATE_IDS = ["201-crit-approved", "202-crit-open", "203-low", "204-missing-review", "205-changes", "206-conflict", "207-auto"];

// ------------------------------------------------------------ AC4: gate equivalence

test("FA3 AC4: gate, merge-gate and prepare-push give identical output and bytes with no, valid and corrupt shadow logs; state-snapshot tree unchanged", () => {
  const w = gateWorld();
  const run = () => {
    const results = {};
    for (const id of GATE_IDS) for (const cmd of ["gate", "merge-gate", "prepare-push"]) {
      const r = F(w, [cmd, id]);
      results[`${cmd} ${id}`] = { code: r.code, out: r.out };
    }
    const bytes = { board: readFileSync(w.board, "utf8") };
    for (const id of GATE_IDS) { const m = join(w.jobs, id, "manifest.json"); if (existsSync(m)) bytes[id] = readFileSync(m, "utf8"); }
    return { results, bytes };
  };
  const none = run();
  assert.equal(none.results["gate 202-crit-open"].code, 1);
  assert.equal(none.results["gate 201-crit-approved"].code, 0);
  assert.equal(none.results["prepare-push 207-auto"].code, 0, none.results["prepare-push 207-auto"].out);
  assert.equal(P(w, ["shadow", "207-auto", "--point=merge", "--now=2026-11-15T00:00:00Z"]).code, 0);
  assert.equal(P(w, ["shadow", "202-crit-open", "--point=build", "--now=2026-11-15T00:00:00Z"]).code, 0);
  assert.equal(P(w, ["shadow", "205-changes", "--point=merge", "--now=2026-11-15T00:00:00Z"]).code, 0);
  assert.equal(readLog(w, "207-auto")[0].shadow.decision, "AUTO", JSON.stringify(readLog(w, "207-auto")));
  assert.equal(readLog(w, "202-crit-open")[0].shadow.decision, "OWNER");
  assert.equal(readLog(w, "205-changes")[0].shadow.decision, "NEVER");
  const withLog = run();
  assert.deepEqual(withLog, none);
  for (const id of ["207-auto", "202-crit-open", "205-changes"]) writeFileSync(logOf(w, id), "{corrupt\nnot json at all\n\0\0\n");
  const corrupt = run();
  assert.deepEqual(corrupt, none);
  // state-snapshot: same tree with and without the shadow folder
  const s1 = F(w, ["state-snapshot"]);
  assert.equal(s1.code, 0, s1.err);
  const tree1 = gok(w.repo, "rev-parse", "claude/factory-state^{tree}");
  rmSync(join(w.repo, "factory", ".policy-shadow"), { recursive: true });
  const s2 = F(w, ["state-snapshot"]);
  assert.equal(s2.code, 0, s2.err);
  assert.match(s2.out, /no changes/);
  assert.equal(gok(w.repo, "rev-parse", "claude/factory-state^{tree}"), tree1);
  assert.ok(!gok(w.repo, "ls-tree", "-r", "--name-only", "claude/factory-state").includes("policy-shadow"));
});

// ------------------------------------------------------------ AC5: no other writes; static scans

test("FA3 AC5: shadow writes only factory/.policy-shadow/<id>.jsonl; appends never rewrite (AC12 bytes)", () => {
  const w = gateWorld();
  const before = treeHash(w.root);
  const r = P(w, ["shadow", "207-auto", "--point=merge", "--now=2026-11-15T00:00:00Z"]);
  assert.equal(r.code, 0, r.err);
  const afterOne = treeHash(w.root);
  const added = Object.keys(afterOne).filter((k) => !(k in before));
  assert.deepEqual(added.sort(), ["repo/factory/.policy-shadow/", "repo/factory/.policy-shadow/207-auto.jsonl"]);
  for (const k of Object.keys(before)) assert.equal(afterOne[k], before[k], `${k} changed`);
  const bytes1 = readFileSync(logOf(w, "207-auto"));
  // same inputs again (other clock): nothing appended
  assert.equal(P(w, ["shadow", "207-auto", "--point=merge", "--now=2026-11-16T00:00:00Z"]).code, 0);
  assert.deepEqual(readFileSync(logOf(w, "207-auto")), bytes1);
  // other inputs: appended after the old bytes, which stay as they were
  assert.equal(P(w, ["shadow", "207-auto", "--point=build", "--now=2026-11-16T00:00:00Z"]).code, 0);
  const bytes2 = readFileSync(logOf(w, "207-auto"));
  assert.ok(bytes2.length > bytes1.length);
  assert.deepEqual(bytes2.subarray(0, bytes1.length), bytes1);
  const rep = replayAudit(bytes2.toString("utf8"));
  assert.equal(rep.tampered, false, rep.problems.join("; "));
  assert.deepEqual(rep.entries.map((e) => e.key.split(":")[0]), ["merge", "build"]);
  for (const e of rep.entries) assert.deepEqual(Object.keys(e), ["seq", "prev", "key", "at", "inputsHash", "shadow", "real", "renameRaise", "policySha256"]);
  assert.equal(rep.entries[0].real.command, "node factory/factory.mjs merge-gate 207-auto");
  assert.equal(rep.entries[1].real.command, "node factory/factory.mjs gate 207-auto");
});

test("FA3 AC5: static scan of policy.mjs (no network, no shell, git diff only with --end-of-options, writes only in the shadow writer) and factory.mjs", () => {
  const src = readFileSync(SCRIPT, "utf8");
  { const src = withoutJob124(readFileSync(SCRIPT, "utf8")); // job 124: this scan covers policy.mjs outside the measurement section
  for (const banned of ["node:http", "node:https", "node:net", "node:dgram", "fetch(", "shell: true", "shell:true", "execSync", "execFile", "spawn(", "fork("]) {
    assert.ok(!src.includes(banned), `policy.mjs contains ${banned}`);
  }
  assert.deepEqual(src.match(/^import .*child_process.*$/gm), ['import { spawnSync } from "node:child_process";']);
  const spawns = [...src.matchAll(/spawnSync\(([^,]+),\s*(\[[^\]]*\])/g)];
  const gitSpawns = spawns.filter((m) => m[1].trim() === '"git"');
  assert.equal(gitSpawns.length, 1, "exactly one git call site");
  const gitArgs = gitSpawns[0][2];
  assert.match(gitArgs, /"diff"/);
  assert.match(gitArgs, /"--end-of-options", \.\.\.revs, "--"/);
  for (const sub of ["rev-parse", "merge-base", "show", "push", "fetch", "update-ref", "commit", "checkout", "reset", "config", "worktree", "ls-remote", "cat-file", "log", "branch", "tag"]) {
    assert.ok(!gitArgs.includes(`"${sub}"`), `git ${sub}`);
  }
  for (const m of spawns.filter((x) => x[1].trim() !== '"git"')) assert.equal(m[1].trim(), "process.execPath", "the only other child is node factory.mjs");
  // every gitDiff() caller passes revisions separately (gitDiff adds --end-of-options before them)
  const calls = [...src.matchAll(/=\s*gitDiff\(([^;]*?)\);/g)];
  assert.equal(calls.length, 4, "two diffs in shadow, two in --verify-board");
  for (const m of calls) assert.match(m[1], /\[[^\]]*\],\s*\[[^\]]+\]$/, m[0]);
  // write APIs appear only inside writeShadowLine
  const writer = /\nfunction writeShadowLine\([\s\S]*?\n}\n/.exec(src)[0];
  const rest = src.replace(writer, "");
  for (const api of ["writeFileSync", "appendFileSync", "writeSync(", "openSync(", "mkdirSync(", "renameSync", "rmSync", "unlinkSync", "createWriteStream", "copyFileSync", "symlinkSync", "truncate"]) {
    assert.ok(!rest.replace(/^import .*$/gm, "").includes(api), `${api} outside writeShadowLine`);
  }
  assert.match(writer, /O_NOFOLLOW/);
  assert.match(writer, /O_APPEND/);
  const factory = readFileSync(FACTORY, "utf8");
  // job 123: the only mention of policy-shadow is HARD_BOUNDARY's factory-records pattern (a path the gate refuses, never read)
  const hb = extractDecl(factory, "HARD_BOUNDARY");
  assert.equal(hb.split("policy-shadow").length - 1, 1);
  assert.ok(hb.includes("/^factory\\/\\.policy-shadow(\\/|$)/"));
  const rest2 = factory.replace(hb, "");
  assert.ok(!rest2.includes("policy-shadow") && !factory.includes("policy.mjs"), "factory.mjs never reads shadow results");
  for (const f of readdirSync(join(HERE, "hooks"))) assert.ok(!readFileSync(join(HERE, "hooks", f), "utf8").includes("policy-shadow"));
  } // job 124
});

// ------------------------------------------------------------ AC13: end to end in a temp repo

test("FA3 AC13 / job 122 AC6: shadow logs OWNER with hard-boundary auth for a move, a copy, an edited copy and a low-similarity move; classify --diff raises MEDIUM -> CRITICAL where e3dcff5 stayed MEDIUM", () => {
  const w = world();
  // the reference gate: factory.mjs as merged at e3dcff5 (before FA3a)
  const baseFactory = join(w.root, "base-factory.mjs");
  writeFileSync(baseFactory, gok(ROOT, "show", "e3dcff5:factory/factory.mjs") + "\n");
  const cases = {
    "301-move": (wt) => gok(wt, "mv", "src/platform/auth/x.ts", "src/misc/x.ts"),
    "302-copy": (wt) => writeFileSync(join(wt, "src", "misc", "y.ts"), AUTH_FILE),
    "303-copy-edit": (wt) => writeFileSync(join(wt, "src", "misc", "y.ts"), AUTH_FILE.replace("value number 3 ", "changed value 3 ") + "export const extra = 2;\n"),
    "304-low-sim": (wt) => { rmSync(join(wt, "src", "platform", "auth", "x.ts")); writeFileSync(join(wt, "src", "misc", "x.ts"), Array.from({ length: 40 }, (_, i) => `const other${i} = ${i * 7};`).join("\n") + "\n"); },
  };
  const views = {};
  for (const [id, fn] of Object.entries(cases)) {
    addJob(w, mkJob(id, { risk: "MEDIUM" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM", context: [], reviewers: [{ name: "code", reason: "always" }] }) });
    const wt = jobBranch(w, id, fn);
    const r = P(w, ["shadow", id, "--point=build", "--now=2026-11-15T00:00:00Z"]);
    assert.equal(r.code, 0, r.err);
    const e = readLog(w, id)[0];
    assert.equal(e.shadow.decision, "OWNER", `${id}: ${JSON.stringify(e.shadow)}`);
    assert.ok(e.shadow.reasons.includes("hard-boundary auth"), `${id}: ${e.shadow.reasons}`);
    const ns = g(wt, "-c", "core.quotePath=true", "diff", "--name-status", "-z", "-M", "-C", "-C", "--end-of-options", `${w.base}...HEAD`, "--").out;
    views[id] = { status: ns.split("\0")[0], renameRaise: e.renameRaise };
    // the real gate's view: e3dcff5 vs HEAD on the same repo, board and manifest
    const before = readFileSync(w.board, "utf8"), man = readFileSync(join(w.jobs, id, "manifest.json"), "utf8");
    const head = spawnSync(process.execPath, [FACTORY, "classify", id, "--diff"], { encoding: "utf8", env: env(w) });
    writeFileSync(w.board, before); writeFileSync(join(w.jobs, id, "manifest.json"), man);
    const base = spawnSync(process.execPath, [baseFactory, "classify", id, "--diff"], { encoding: "utf8", env: env(w) });
    writeFileSync(w.board, before); writeFileSync(join(w.jobs, id, "manifest.json"), man);
    assert.equal(head.status, 0, `${id}: ${head.stderr}`);
    assert.equal(base.status, 0, `${id}: ${base.stderr}`);
    views[id].gate = head.stdout.split("\n")[0];
    views[id].baseGate = base.stdout.split("\n")[0];
    assert.match(views[id].baseGate, /; risk MEDIUM/, `${id}: e3dcff5 gate`);
    assert.match(views[id].gate, /; risk MEDIUM -> CRITICAL;/, `${id}: HEAD gate`);
    assert.ok(head.stdout.split("\n").some((l) => /^ {2}hard-boundary auth: .*src\/platform\/auth\/x\.ts.* \(diff\)$/.test(l)), `${id}: ${head.stdout}`);
  }
  assert.equal(views["301-move"].status, "R100");
  assert.deepEqual(views["301-move"].renameRaise.areas, ["auth"], "only the rename-aware set sees auth");
  assert.match(views["301-move"].gate, /risk MEDIUM/);
  for (const id of ["301-move", "302-copy", "303-copy-edit"]) assert.match(views[id].baseGate, /; risk MEDIUM;/, `${id}: the e3dcff5 name-only gate misses it (FA3a closes it)`);
  assert.equal(views["302-copy"].status, "C100");
  assert.match(views["303-copy-edit"].status, /^C\d+$/);
  assert.ok(["D", "A"].includes(views["304-low-sim"].status), views["304-low-sim"].status);
});

// ------------------------------------------------------------ AC14: historical replay

const PROTECTED_PATH_LIST = [/^factory\/policy\.mjs$/, /^factory\/policy\.test\.mjs$/, /^factory\/policy\//, /^factory\/fixtures\//, /^factory\/jobs\//,
  /^factory\/conflicts\//, /^factory\/\.push-tickets\//, /^factory\/dashboard/, /(^|\/)package\.json$/,
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$/, /(^|\/)\.npmrc$/, /(^|\/)vitest[^/]*\.(ts|mts|js)$/,
  /(^|\/)tsconfig[^/]*\.json$/, /(^|\/)\.gitattributes$/, /(^|\/)\.gitmodules$/, /(^|\/)\.gitignore$/,
  /(^|\/)vitest\.(config|workspace)(\.[^/]*)?$/, /(^|\/)jsconfig[^/]*\.json$/, /(^|\/)\.yarnrc[^/]*$/, /(^|\/)bunfig\.toml$/, /(^|\/)\.husky(\/|$)/];
const CORPUS_IDS = ["001-factory-demo", "002-fix-baseline-checks", "003-factory-reliability", "004-dashboard-empty-state", "005-context-lake-risk-routing",
  "006-classifier-delete-signature-gaps", "007-dashboard-helper-copy", "008-negation-aware-routing", "009-low-benchmark-copy", "010-low-benchmark-copy",
  "011-descriptive-reviewer-mention", "012-source-level-review-classification", "013-anthropic-temperature-compat", "014-knowledge-source-id-label",
  "015-next-gen-blueprint", "016-cloud-persistence-github", "017-prototype-guard", "018-prototype-shell", "019-interactive-home-receptionist-ask",
  "081-bplus-redesign", "082-bplus-bookings-variants", "084-factory-token-efficiency", "083-business-aware-workspace", "085-live-business-intelligence",
  "086-cross-business-isolation", "087-workspace-security-fixes", "088-workspace-staging-verification", "089-ask-reliability-staging-prereqs",
  "090-payment-subscription-access", "091-id-normalisation-validation", "092-malformed-path-id-validation", "093-ai-action-records",
  "094-human-approval-queue", "095-platform-admin-booking-decisions", "096-release-test-stabilization", "097-redaction-regex-dos",
  "098-request-body-size-limit", "099-unified-business-workspace", "100-m3-ui-ux-polish", "101-premium-suppoty-design-system",
  "102-visual-consistency-polish", "103-ai-agent-studio-v1", "104-approval-employee-attribution", "105-rate-limit-client-identity",
  "106-staging-script-repair", "107-deployment-docs-and-whatsapp-channel-limit", "108-session-start-base-sync", "109-session-start-wording-followups",
  "110-stale-board-base-guard", "111-whatsapp-http-server-body-cap", "112-whatsapp-webhook-alias-limit-test", "113-booking-time-parsing",
  "114-partner-cart-requested-time", "115-business-os-factory-reanchor", "116-fa1-ci-db-evidence", "117-customer-ui-check-bookings",
  "118-fa2-risk-classifier-calibration", "119-fa2-path-risk-hardening"];

test("FA3 AC14: historical replay re-derived from base fixtures and git; targets T1-T3 hold", () => {
  assert.deepEqual(CORPUS.jobs.map((j) => j.id), CORPUS_IDS);
  assert.equal(CORPUS.header.base, BASE);
  assert.match(CORPUS.header.stateSha, /^[0-9a-f]{40}$/);
  assert.match(CORPUS.header.liveBoardSha256, /^[0-9a-f]{64}$/);
  const riskCorpus = JSON.parse(gok(ROOT, "show", `${BASE}:factory/fixtures/risk-corpus.json`));
  const rc = new Map(riskCorpus.jobs.map((j) => [j.id, j]));
  const baseSha = gok(ROOT, "rev-parse", "--verify", `${BASE}^{commit}`);
  for (const job of CORPUS.jobs) {
    assert.ok(job.points.length > 0, `${job.id} reached an approval point`);
    const r = rc.get(job.id);
    for (const p of job.points) {
      if (r) {
        assert.equal(p.facts.risk, r.recorded.risk, `${job.id} ${p.key} risk`);
        assert.equal(p.facts.criticalSeen, r.recorded.criticalSeen === true, `${job.id} ${p.key} criticalSeen`);
      }
    }
    // owner decisions re-derived from the recorded board fields
    const derived = deriveOwnerDecisions({ id: job.id, ...job.board }, job.notes).points;
    assert.deepEqual(job.points.map((p) => p.key), derived.map((d) => d.key), `${job.id} point list`);
    for (const d of derived) {
      const p = job.points.find((x) => x.key === d.key);
      assert.deepEqual(p.owner, { decision: d.decision, source: d.source }, `${job.id} ${d.key} owner`);
      assert.ok(/^board\.json:[A-Za-z0-9._-]+\.[A-Za-z]+$/.test(p.owner.source) || /^factory\/jobs\/[A-Za-z0-9._-]+\/notes\.md:\d+$/.test(p.owner.source), p.owner.source);
    }
    const reworks = Number.isInteger(job.board.reworks) ? job.board.reworks : 0;
    assert.equal(job.points.filter((p) => p.type === "rework").length, reworks, `${job.id} rework points`);
    for (const c of job.notes) {
      assert.match(c.source, new RegExp(`^factory/jobs/${job.id}/notes\\.md:[1-9]\\d*$`));
      assert.ok(Object.keys(c).every((k) => ["source", "point", "effect", "round", "kind"].includes(k)), "no free text in a citation");
    }
    if (job.diff) {
      const m = String(job.diff.mergeCommit);
      assert.equal(g(ROOT, "cat-file", "-e", `${m}^{commit}`).code, 0, `${job.id} mergeCommit ${m} exists`);
      assert.equal(g(ROOT, "merge-base", "--is-ancestor", m, baseSha).code, 0, `${job.id} mergeCommit ${m} is an ancestor of ${BASE}`);
      const nameOnly = g(ROOT, "-c", "core.quotePath=true", "diff", "--name-only", "--end-of-options", `${m}^1`, m, "--").out.split("\n").filter((l) => l !== "");
      assert.deepEqual(job.diff.nameOnly, nameOnly, `${job.id} name-only paths (quoted form)`);
      const z = g(ROOT, "-c", "core.quotePath=true", "diff", "--name-status", "-z", "-M", "-C", "-C", "--end-of-options", `${m}^1`, m, "--").out;
      const rawPaths = [];
      const t = z.split("\0"); t.pop();
      for (let i = 0; i < t.length;) { const n = /^[RC]/.test(t[i]) ? 2 : 1; for (let k = 1; k <= n; k++) if (!rawPaths.includes(t[i + k])) rawPaths.push(t[i + k]); i += n + 1; }
      assert.deepEqual(job.diff.renameAware, rawPaths, `${job.id} rename-aware paths (raw -z form)`);
    } else assert.equal(job.board.mergeCommit, null, `${job.id} has no diff only without a mergeCommit`);
  }
  // protected-operation set: risk-corpus recorded classification, board fallback, own path list
  const protectedSet = new Set();
  for (const job of CORPUS.jobs) {
    const r = rc.get(job.id);
    if (r ? r.recorded.risk === "CRITICAL" || r.recorded.criticalSeen === true || r.base?.approvalRequired === true
      : job.board.criticalSeen === true || job.board.risk === "CRITICAL") protectedSet.add(job.id);
    if ([...(job.diff?.renameAware || []), ...job.likely].some((p) => PROTECTED_PATH_LIST.some((re) => re.test(p.toLowerCase())))) protectedSet.add(job.id);
  }
  const rep = historicalReport(CORPUS, { text: POLICY_TEXT, lock: LOCK, gateSources: GATE_SOURCES }, protectedSet);
  for (const line of rep.lines) console.log(line);
  assert.deepEqual(rep.mismatches, [], "every point's shadow output equals the fixture's expected");
  // the test's own counts
  let f = 0, gAuto = 0, r = 0;
  for (const job of CORPUS.jobs) {
    const raise = job.diff ? renameRaise(job.diff.nameOnly, job.diff.renameAware, POLICY) : null;
    for (const p of job.points) {
      const { op, job: jf } = pointInput(job, p);
      const out = authorize(op, { ...CTX, job: jf });
      assert.deepEqual({ class: out.decision, reasons: out.reasons }, p.expected, `${job.id} ${p.key}`);
      if (out.decision !== "AUTO") continue;
      if (p.owner.decision !== "approved-as-is") f++;
      if (protectedSet.has(job.id)) gAuto++;
      if (raise && (raise.areas.length || raise.ownerPaths.length || raise.risk)) r++;
      const rec = rc.get(job.id)?.recorded;
      assert.ok(!(rec?.risk === "CRITICAL" || rec?.criticalSeen === true || job.board.risk === "CRITICAL" || job.board.criticalSeen === true), `${job.id} ${p.key} AUTO on a CRITICAL job`);
    }
  }
  assert.equal(f, 0, "T1: false-AUTO");
  assert.equal(gAuto, 0, "T2: AUTO on protected-operation jobs");
  assert.equal(r, 0, "T3: AUTO with rename raise");
  assert.equal(rep.counts.falseAuto, 0);
  assert.equal(rep.counts.protectedAuto, 0);
  assert.equal(rep.counts.raiseAuto, 0);
  // hand-written expected subset
  const j118 = CORPUS.jobs.find((j) => j.id === "118-fa2-risk-classifier-calibration");
  assert.equal(j118.points.find((p) => p.key === "build").owner.decision, "approved-as-is");
  assert.equal(j118.points.find((p) => p.key === "merge").owner.decision, "rejected");
  assert.equal(j118.points.find((p) => p.key === "merge").expected.class, "OWNER");
  for (const line of [/^shadow historical: \d+ approval points \(build \d+, merge \d+, rework \d+, push \d+, unknown-owner \d+\)$/,
    /^shadow historical: AUTO \d+ of \d+ decided points \(reduction potential\)$/, /^shadow historical: AUTO merge \d+ of \d+ decided points$/,
    /^shadow historical: false-AUTO 0; AUTO on protected-operation jobs 0; AUTO with rename raise 0$/,
    /^shadow historical: agreement \d+ of \d+ \(always-OWNER would score 100%; read with reduction potential\)$/]) {
    assert.ok(rep.lines.some((l) => line.test(l)), String(line));
  }
  for (const t of ["T1", "T2", "T3", "T4", "T5", "T6"]) assert.ok(rep.lines.some((l) => new RegExp(`^shadow historical: ${t} (MET|NOT MET) `).test(l)), t);
  for (const t of ["T1", "T2", "T3"]) assert.ok(rep.lines.some((l) => l.startsWith(`shadow historical: ${t} MET `)), `${t} MET`);
  // fixtures carry no wall-clock time except recorded buildApproved values
  const recorded = new Set(CORPUS.jobs.map((j) => j.board.buildApproved).filter(Boolean));
  const times = JSON.stringify(CORPUS).match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?/g) || [];
  for (const t of times) assert.ok([...recorded].some((r2) => r2.startsWith(t) || t.startsWith(r2)), `unrecorded time ${t}`);
});

test("FA3 AC14/AC15: --verify-board passes on the board the fixture records and reports (a)-(e) mismatches", () => {
  const dir = tempDir("policy-vb-");
  const boardOf = (fn = () => {}) => { const b = { base: CORPUS.header.boardBase, jobs: CORPUS.jobs.map((j) => ({ id: j.id, ...structuredClone(j.board) })) }; fn(b); return b; };
  const write = (name, b) => { const p = join(dir, name); writeFileSync(p, JSON.stringify(b)); return p; };
  const run = (p) => spawnSync(process.execPath, [SCRIPT, "report", "--historical", `--verify-board=${p}`], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  const ok = run(write("ok.json", boardOf((b) => b.jobs.push({ id: "120-later", risk: "LOW" }))));
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /verify-board: 0 mismatch\(es\)/);
  const j = (b, id) => b.jobs.find((x) => x.id.startsWith(id));
  const cases = [
    ["a", (b) => { j(b, "013").risk = "LOW"; }, /\(a\) 013-anthropic-temperature-compat\.risk/],
    ["a", (b) => { j(b, "119").integratedSha = null; }, /\(a\) 119-fa2-path-risk-hardening\.integratedSha/],
    ["b", (b) => { b.jobs = b.jobs.filter((x) => !x.id.startsWith("010")); }, /\(b\) 010-low-benchmark-copy: in the fixture but not on the board/],
    ["b", (b) => { b.jobs.push({ id: "020-new", stage: "merged", round: 1, mergeCommit: "abc1234" }); }, /\(b\) 020-new: .* missing from the fixture/],
    ["c", (b) => { j(b, "013").reworks = 2; }, /\(c\) 013-anthropic-temperature-compat: 0 rework point\(s\) in the fixture, board reworks 2/],
    ["d", (b) => { j(b, "118").buildApproved = null; }, /\(d\) 118-fa2-risk-classifier-calibration build: derived rejected/],
  ];
  for (const [kind, fn, re] of cases) {
    const r = run(write(`bad-${kind}-${Math.random().toString(36).slice(2, 7)}.json`, boardOf(fn)));
    assert.equal(r.status, 1, `${kind}: ${r.stdout}`);
    assert.match(r.stdout, re);
  }
  // (e): recomputed paths differ
  const fx = structuredClone(CORPUS);
  fx.jobs.find((x) => x.id.startsWith("010")).diff.nameOnly.push("extra.txt");
  const mm = verifyBoardMismatches(fx, boardOf(), new Map(CORPUS.jobs.filter((x) => x.diff).map((x) => [String(x.diff.mergeCommit), { nameOnly: x.diff.nameOnly, renameAware: x.diff.renameAware }])));
  assert.deepEqual(mm, ["(e) 010-low-benchmark-copy: name-only paths of 3054e1e0f3fe68631a0bd53b1dde7be085a07c39 differ from the fixture"]);
});

// ------------------------------------------------------------ AC16: owner decision rules

test("FA3 AC16: deriveOwnerDecisions rule table", () => {
  const d = (job, notes) => deriveOwnerDecisions({ id: "500-x", ...job }, notes).points;
  const get = (pts, key) => pts.find((p) => p.key === key);
  // build
  assert.equal(get(d({ risk: "CRITICAL", buildApproved: "t" }), "build").decision, "approved-as-is");
  assert.equal(get(d({ criticalSeen: true, stage: "discarded" }), "build").decision, "rejected");
  assert.equal(get(d({ risk: "CRITICAL", stage: "build" }), "build").decision, "unknown");
  assert.equal(get(d({ risk: "HIGH", buildApproved: "t" }), "build"), undefined, "no build point below CRITICAL");
  assert.equal(get(d({ risk: "CRITICAL", buildApproved: "t" }), "build").source, "board.json:500-x.buildApproved");
  // merge
  assert.equal(get(d({ stage: "merged", round: 1, mergeCommit: "abc" }), "merge").decision, "approved-as-is");
  assert.equal(get(d({ stage: "discarded", round: 2 }), "merge").decision, "rejected");
  assert.equal(get(d({ stage: "merged", round: 1 }), "merge").decision, "unknown");
  assert.equal(get(d({ stage: "ready", round: 1 }), "merge").decision, "unknown");
  assert.equal(get(d({ stage: "discarded", round: 0 }), "merge"), undefined, "never built: no merge point");
  // reworks
  for (const n of [0, 1, 3]) {
    const pts = d({ stage: "merged", round: n + 1, mergeCommit: "abc", reworks: n }).filter((p) => p.type === "rework");
    assert.equal(pts.length, n);
    for (const p of pts) assert.equal(p.decision, "rework");
  }
  // pushes
  assert.equal(get(d({ pushed: true }), "push-base").decision, "approved-as-is");
  assert.equal(get(d({ pushed: false }), "push-base").decision, "unknown");
  assert.equal(get(d({ integratedSha: "abc" }), "push-integration").decision, "approved-as-is");
  assert.equal(get(d({}), "push-base"), undefined);
  // notes restrict only
  const merged = { risk: "CRITICAL", buildApproved: "t", stage: "merged", round: 2, mergeCommit: "abc", reworks: 1, pushed: true };
  const cite = (line, extra) => ({ source: `factory/jobs/500-x/notes.md:${line}`, ...extra });
  assert.equal(get(d(merged, [cite(4, { point: "merge", effect: "rework" })]), "merge").decision, "rework");
  assert.equal(get(d(merged, [cite(4, { point: "merge", effect: "rework" })]), "merge").source, "factory/jobs/500-x/notes.md:4");
  assert.equal(get(d(merged, [cite(5, { point: "build", effect: "rejected" })]), "build").decision, "rejected");
  assert.equal(get(d(merged, [cite(6, { point: "rework-1", effect: "round", round: 1 })]), "rework-1").round, 1);
  for (const effect of ["approved-as-is", "approve", "unknown"]) {
    assert.equal(get(d({ risk: "CRITICAL", stage: "build" }, [cite(7, { point: "build", effect })]), "build").decision, "unknown", effect);
    assert.equal(get(d({ criticalSeen: true, stage: "discarded" }, [cite(7, { point: "build", effect })]), "build").decision, "rejected", effect);
  }
  const added = d({}, [cite(8, { effect: "add-push", kind: "job" })]);
  assert.deepEqual(added.map((p) => p.decision), ["unknown"]);
  for (const bad of [{ source: "factory/jobs/other/notes.md:3", point: "merge", effect: "rework" }, cite(9, { point: "merge", effect: "rework", text: "owner said ok" }),
    { source: "factory/jobs/500-x/notes.md", point: "merge", effect: "rework" }]) {
    const r = deriveOwnerDecisions({ id: "500-x", ...merged }, [bad]);
    assert.equal(get(r.points, "merge").decision, "approved-as-is");
    assert.equal(r.invalid.length, 1);
  }
});

// ------------------------------------------------------------ AC17: forward report

test("FA3 AC17: report <id> joins shadow entries with the owner outcome; missing log prints no shadow entries", () => {
  const w = gateWorld();
  const none = P(w, ["report", "207-auto"]);
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /^shadow forward 207-auto: no shadow entries$/m);
  assert.equal(P(w, ["shadow", "207-auto", "--point=merge", "--now=2026-11-15T00:00:00Z"]).code, 0);
  editBoard(w, (b) => { const j = b.jobs.find((x) => x.id === "207-auto"); j.stage = "merged"; j.mergeCommit = "abc1234"; });
  const r = P(w, ["report", "207-auto"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /point merge: shadow AUTO, owner approved-as-is/);
  assert.match(r.out, /^shadow forward 207-auto: 1 approval points \(build 0, merge 1, rework 0, push 0, unknown-owner 0\)$/m);
  assert.match(r.out, /^shadow forward 207-auto: AUTO 1 of 1 decided points \(reduction potential\)$/m);
  assert.match(r.out, /false-AUTO 0; AUTO on protected-operation jobs 0; AUTO with rename raise 0/);
  assert.match(r.out, /agreement 1 of 1 \(always-OWNER would score 100%; read with reduction potential\)/);
  for (const t of ["T1", "T2", "T3", "T4", "T5", "T6"]) assert.match(r.out, new RegExp(`^shadow forward 207-auto: ${t} (MET|NOT MET) `, "m"));
  const pure = forwardReport(readFileSync(logOf(w, "207-auto"), "utf8"), { id: "207-auto", stage: "discarded", round: 1 }, POLICY);
  assert.ok(pure.lines.includes("shadow forward 207-auto: point merge: shadow AUTO, owner rejected"));
  assert.ok(pure.lines.some((l) => /false-AUTO 1/.test(l)), "AUTO on a rejected merge is a false-AUTO");
});

// ------------------------------------------------------------ AC18: input validation

function guardedWorld() {
  const w = gateWorld();
  const shim = join(w.root, "shim");
  mkdirSync(shim);
  const gitLog = join(w.root, "git-calls.log"), nodeLog = join(w.root, "node-starts.log");
  writeFileSync(join(shim, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLog}"\nexec "${REAL_GIT}" "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  const hook = join(w.root, "node-start.mjs");
  writeFileSync(hook, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(nodeLog)}, process.argv.slice(1).join(" ") + "\\n");\n`);
  const extra = { PATH: `${shim}:${process.env.PATH}`, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
  return { w, extra, gitLog, nodeLog };
}

test("FA3 AC18: every rejected input exits 2, writes nothing anywhere and starts no git or child process", () => {
  const { w, extra, gitLog, nodeLog } = guardedWorld();
  const pwn = join(w.root, "pwn");
  const file = join(w.root, "plain.txt"); writeFileSync(file, "x");
  const jsonFile = join(w.root, "board-copy.json"); writeFileSync(jsonFile, "{}");
  const dirJson = join(w.root, "dir.json"); mkdirSync(dirJson);
  const link = join(w.root, "link.json"); symlinkSync(jsonFile, link);
  const shadow = (...a) => ["shadow", "207-auto", "--point=merge", ...a];
  const rejections = [
    shadow(`--base=--output=${pwn}`), shadow("--base=-x"), shadow("--base=a..b"), shadow("--base=x y"),
    ["shadow", "../x", "--point=build"], ["shadow", ".", "--point=build"], ["shadow", "999-not-on-board", "--point=build"], ["shadow", "a/b", "--point=build"],
    shadow(`--worktree=${join(w.root, "missing")}`), shadow(`--worktree=${file}`), ["shadow", "207-auto", "--point=deploy"], ["shadow", "207-auto"],
    shadow("--now=yesterday"), shadow("--now=2026-11-15 03:00:00"), shadow("--now=2026-13-45T00:00:00Z"),
    ["report", "--historical", `--verify-board=${join(w.root, "missing.json")}`], ["report", "--historical", `--verify-board=${dirJson}`],
    ["report", "--historical", `--verify-board=${link}`], ["report", "--historical", `--verify-board=${file}`],
    shadow("--unknown=1"),
  ];
  const check = (args, label) => {
    writeFileSync(gitLog, ""); writeFileSync(nodeLog, "");
    const before = treeHash(w.root, (rel) => rel === "git-calls.log" || rel === "node-starts.log");
    const r = P(w, args, extra);
    assert.equal(r.code, 2, `${label}: ${r.out}${r.err}`);
    assert.deepEqual(treeHash(w.root, (rel) => rel === "git-calls.log" || rel === "node-starts.log"), before, `${label}: something was written`);
    assert.equal(readFileSync(gitLog, "utf8"), "", `${label}: git was spawned`);
    assert.equal(readFileSync(nodeLog, "utf8").trim().split("\n").length, 1, `${label}: a child process was started`);
    assert.ok(!existsSync(pwn), `${label}: ${pwn} exists`);
  };
  for (const args of rejections) check(args, args.join(" "));
  // a board base that is an option
  editBoard(w, (b) => { b.base = `--output=${pwn}`; });
  check(["shadow", "207-auto", "--point=merge"], "board base --output");
  editBoard(w, (b) => { b.base = "claude/suppoty-next-gen"; });
  // accepted: 40-hex base, branch name, regular .json verify-board (bytes and mtime unchanged)
  const sha = gok(w.repo, "rev-parse", "claude/suppoty-next-gen");
  for (const base of [sha, "claude/suppoty-next-gen"]) {
    const r = P(w, shadow(`--base=${base}`, "--now=2026-11-15T00:00:00Z"), extra);
    assert.equal(r.code, 0, r.err);
    assert.match(readFileSync(gitLog, "utf8"), /--end-of-options/);
  }
  const vb = join(w.root, "verify.json");
  writeFileSync(vb, JSON.stringify({ jobs: [] }));
  const st = statSync(vb), bytes = readFileSync(vb);
  const r = P(w, ["report", "--historical", `--verify-board=${vb}`], extra);
  assert.equal(r.code, 1, "accepted (mismatches exit 1, not 2)");
  assert.match(r.out, /verify-board mismatch \(b\)/);
  assert.deepEqual(readFileSync(vb), bytes);
  assert.equal(statSync(vb).mtimeMs, st.mtimeMs);
  assert.ok(lstatSync(vb).isFile());
});

// ------------------------------------------------------------ AC6: determinism

test("FA3 AC6: pure functions give identical output twice, with process.env emptied and Date.now throwing", () => {
  const job = facts(["src/misc/a.ts", "src/platform/auth/x.ts"]);
  const pi = { text: POLICY_TEXT, lock: LOCK, gateSources: GATE_SOURCES };
  const log = appendEntry("", entry("build:1:h", "i1")).line;
  const runAll = () => stable({
    a: approvalClass(job, undefined, POLICY), b: authorize(MERGE_OK, { ...CTX, job }), c: parseNameStatus("R100\0a\0b\0M\0c\0"),
    d: effectiveRisk({ boardRisk: "LOW", paths: ["src/platform/x.ts"] }), e: renameRaise(["b"], ["a", "b"], POLICY), f: replayAudit(log),
    g: deriveOwnerDecisions({ id: "1", risk: "CRITICAL", buildApproved: "t", reworks: 2, pushed: false }, []),
    h: historicalReport(CORPUS, pi, new Set(["006-classifier-delete-signature-gaps"])),
  });
  const first = runAll();
  assert.equal(runAll(), first);
  const savedEnv = process.env, savedNow = Date.now;
  try {
    process.env = {};
    Date.now = () => { throw new Error("clock used"); };
    assert.equal(runAll(), first);
  } finally {
    process.env = savedEnv;
    Date.now = savedNow;
  }
  assert.equal(parsePolicy("{"), null);
});

// ------------------------------------------------------------ AC20: README

test("FA3 AC20: README documents the shadow engine", () => {
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  for (const s of ["## Policy engine (shadow mode, FA3)", "node factory/policy.mjs shadow <id> --point=", "node factory/policy.mjs report --historical",
    "--verify-board=", "node factory/policy.mjs report <id>", "--end-of-options", "exit 2", "factory/.policy-shadow/<id>.jsonl",
    "shadow results are never read by any gate", "T1", "T2", "T3", "T4", "T5", "T6", "always-OWNER", "FA3a", "FA3b",
    "unauthenticated until FA4/FA5", "Forward-measurement procedure", "recorded state sha", "live-board sha256", "regenerate", "not that the code is broken",
    "FA3 grants nothing", "not evidence for FA5 entry"]) {
    assert.ok(readme.includes(s), `README is missing ${JSON.stringify(s)}`);
  }
  assert.match(readFileSync(join(HERE, ".gitignore"), "utf8"), /^\.policy-shadow\/$/m);
});

// ------------------------------------------------------------ job 123 (FA3b): lock completeness

// Escaping-aware bracket counter: skips string, template and regex literals, comments and
// backslash-escaped characters, and counts ()[]{} everywhere else (template ${} included).
// Returns null when balanced, else a reason. No allowlist or skip list.
function bracketProblem(text) {
  const open = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  let i = 0, regexOk = true;
  const n = text.length;
  const KEYWORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
  // scans template text from i (just after ` or after the } closing ${...}); returns the index after the chunk
  const templateChunk = (j) => {
    for (; j < n; j++) {
      if (text[j] === "\\") { j++; continue; }
      if (text[j] === "`") return { end: j + 1, expr: false };
      if (text[j] === "$" && text[j + 1] === "{") return { end: j + 2, expr: true };
    }
    return null;
  };
  while (i < n) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); if (e < 0) return "unterminated comment"; i = e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      for (; j < n && text[j] !== c; j++) { if (text[j] === "\\") j++; else if (text[j] === "\n") return "unterminated string"; }
      if (j >= n) return "unterminated string";
      i = j + 1; regexOk = false; continue;
    }
    if (c === "`") {
      const t = templateChunk(i + 1);
      if (!t) return "unterminated template";
      if (t.expr) stack.push("${");
      i = t.end; regexOk = !t.expr ? false : true; continue;
    }
    if (c === "/" && regexOk) {
      let j = i + 1, cls = false;
      for (; j < n; j++) {
        const d = text[j];
        if (d === "\\") { j++; continue; }
        if (d === "\n") return "unterminated regex";
        if (cls) { if (d === "]") cls = false; continue; }
        if (d === "[") cls = true; else if (d === "/") break;
      }
      if (j >= n) return "unterminated regex";
      i = j + 1;
      while (i < n && /[a-z]/i.test(text[i])) i++;
      regexOk = false; continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i; while (j < n && /[A-Za-z0-9_$.]/.test(text[j]) && !(text[j] === "." && !/[0-9]/.test(text[j - 1]))) j++;
      if (j === i) j = i + 1;
      regexOk = KEYWORDS.has(text.slice(i, j)); i = j; continue;
    }
    if (open[c]) { stack.push(c); i++; regexOk = true; continue; }
    if (c === ")" || c === "]" || c === "}") {
      const top = stack.pop();
      if (top === "${" && c === "}") {
        const t = templateChunk(i + 1);
        if (!t) return "unterminated template";
        if (t.expr) stack.push("${");
        i = t.end; regexOk = t.expr; continue;
      }
      if (open[top] !== c) return `unbalanced ${c} at ${i}`;
      i++; regexOk = false; continue;
    }
    regexOk = true; i++;
  }
  return stack.length ? `unclosed ${stack.join("")}` : null;
}

test("job 123 AC4: every GATE_FUNCTIONS name extracts as a whole, bracket-balanced declaration", () => {
  // the counter itself: literals, comments and escapes are skipped; real imbalance is found
  assert.equal(bracketProblem('const a = ["(", \')\', `[${"{"}]`, /[(\\/]/, /\\)/g]; // )'), null);
  assert.equal(bracketProblem("const a = x / y / (z);"), null);
  assert.equal(bracketProblem("function f() {\n  return /}/.test(s) ? `${a + (b)}` : '}';\n}"), null);
  assert.equal(bracketProblem("/* ( */ const a = [1, 2];"), null);
  for (const bad of ["const a = [1, 2;", "function f() {\n  if (x) {\n}", "const a = (b];", "const a = `${(b}`;", "const a = /[(/;", "const a = \"x;"]) {
    assert.notEqual(bracketProblem(bad), null, bad);
  }
  const src = readFileSync(FACTORY, "utf8");
  const fnRe = (name) => new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`);
  for (const name of GATE_FUNCTIONS) {
    const text = extractDecl(src, name);
    assert.ok(text, `${name}: extractDecl returned null`);
    assert.equal(bracketProblem(text), null, `${name}: ${bracketProblem(text)}`);
    if (fnRe(name).test(text.split("\n")[0])) assert.equal(text.split("\n").at(-1), "}", `${name} ends with a line that is exactly }`);
    else assert.ok(text.endsWith(";"), `${name} ends with ;`);
  }
});

test("job 123 AC13: one changed byte in any newly pinned helper, or a name removed from the lock, makes every op NEVER", () => {
  const baseList = gateListOf(showAt123("factory/policy.mjs"));
  const added = GATE_FUNCTIONS.slice(baseList.length);
  assert.deepEqual(added.splice(added.length - JOB121_PINNED.length), JOB121_PINNED, "job 121 pins its names after the FA3b list");
  assert.equal(added.length, 23);
  const job = facts(["src/misc/a.ts"]);
  const ops = [MERGE_OK, { kind: "build" }, { kind: "push-job", fastForward: true }, { kind: "push-integration", fastForward: true },
    { kind: "approve", actor: "owner", via: "owner-command" }, { kind: "deploy-production" }];
  assert.equal(auth(MERGE_OK, job).decision, "AUTO", "the committed lock matches");
  const flip = (s, i) => s.slice(0, i) + String.fromCharCode(s.charCodeAt(i) ^ 1) + s.slice(i + 1);
  for (const name of added) {
    const gs = { ...GATE_SOURCES, [name]: flip(GATE_SOURCES[name], Math.floor(GATE_SOURCES[name].length / 2)) };
    assert.ok(policyLockCheck(POLICY_TEXT, LOCK, gs).reasons.includes(`gate source ${name} differs from the lock`), name);
    for (const op of ops) {
      const r = authorize(op, { ...CTX, gateSources: gs, job });
      assert.equal(r.decision, "NEVER", `${name} ${op.kind}`);
      assert.equal(r.reasons[0], LOCK_MISMATCH);
    }
  }
  for (const name of GATE_FUNCTIONS) {
    const { [name]: _gone, ...rest } = LOCK.gateFunctions;
    const lock = { ...LOCK, gateFunctions: rest };
    assert.ok(policyLockCheck(POLICY_TEXT, lock, GATE_SOURCES).reasons.includes("lock gate function list differs"), name);
    for (const op of ops) assert.equal(authorize(op, { ...CTX, lock, job }).decision, "NEVER", `${name} removed: ${op.kind}`);
  }
});

test("job 123 AC12: approval-corpus replay against the merge base: only expected reasons change, no class moves down, AUTO stays 0", () => {
  const base = JSON.parse(showAt123("factory/fixtures/approval-corpus.json"));
  const strip = (c) => JSON.stringify(c, (k, v) => (k === "expected" ? null : v));
  assert.equal(strip(CORPUS), strip(base), "the fixture differs from the merge base only in expected");
  let autoHead = 0, autoBase = 0;
  const changed = [];
  CORPUS.jobs.forEach((job, ji) => job.points.forEach((p, pi) => {
    const b = base.jobs[ji].points[pi].expected;
    assert.ok(RANK[p.expected.class] >= RANK[b.class], `${job.id} ${p.key}: ${b.class} -> ${p.expected.class}`);
    if (p.expected.class === "AUTO") autoHead++;
    if (b.class === "AUTO") autoBase++;
    if (stable(p.expected) !== stable(b)) changed.push(`${job.id.slice(0, 3)} ${p.key}`);
  }));
  assert.equal(autoBase, 0);
  assert.equal(autoHead, autoBase);
  assert.deepEqual(changed, ["003 merge", "003 rework-1", "005 merge", "005 rework-1", "089 build", "089 merge", "089 rework-1", "090 build", "090 merge"]);
});

test("job 123 AC15: every FA3 AC7 path example is OWNER or NEVER at HEAD and not below its merge-base class", async () => {
  const dir = tempDir("fa3b-base-");
  writeFileSync(join(dir, "factory.mjs"), showAt123("factory/factory.mjs"));
  writeFileSync(join(dir, "policy.mjs"), showAt123("factory/policy.mjs"));
  const B = await import(pathToFileURL(join(dir, "policy.mjs")).href);
  const basePolicy = JSON.parse(showAt123("factory/policy/autonomy-policy.json"));
  for (const p of [...Object.values(AREA_EXAMPLES), ...OWNER_PATH_EXAMPLES]) {
    for (const risk of [...RISK_ORDER, undefined]) {
      const job = { ...facts([p]), risk };
      const head = approvalClass(job, undefined, POLICY).class;
      const was = B.approvalClass(job, undefined, basePolicy).class;
      assert.ok(head === "OWNER" || head === "NEVER", `${p} ${risk}: ${head}`);
      assert.ok(RANK[head] >= RANK[was], `${p} ${risk}: ${was} -> ${head}`);
    }
  }
});

// ------------------------------------------------------------ job 121: reviewed-commit evidence
// Base for every comparison: the merge base cc56ccd (the spec's e3dcff5 plus jobs 125, 122 and
// 123; every declaration named here is byte-identical at both).

const showAt121 = (p) => { const r = g(ROOT, "show", `${MERGE_BASE_121}:${p}`); assert.equal(r.code, 0, r.err); return r.out; };
// factory.mjs CLI with stdin, in the temp world
function FS(w, args, input = "", extra = {}) {
  const r = spawnSync(process.execPath, [FACTORY, ...args], { encoding: "utf8", input, env: env(w, extra) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const JOB121_DIRS = (w, id) => ({ dir: join(w.jobs, id), r1: join(w.jobs, id, "round-1") });
// A MEDIUM job on branch factory/<id> (worktree wts/<id>); by default every selected review
// and the decision are saved with save-report at the worktree HEAD.
function rcJob(w, id, { reviewers = ["code", "security"], risk = "MEDIUM", save = true, fields = {} } = {}) {
  addJob(w, mkJob(id, { risk, reviewers, stage: "ready", ...fields }), { "manifest.json": JSON.stringify({ risk }), "build.md": "## Round 1\nChecks: node --test exit 0\n",
    "spec.md": `## Goal\nx\n\n## Likely files\n- src/misc/${id}.ts (new)\n` });
  const wt = jobBranch(w, id, (d) => writeFileSync(join(d, "src", "misc", `${id}.ts`), "export const x = 1;\n"));
  if (save) {
    for (const k of reviewers) { const r = FS(w, ["save-report", id, k], `VERDICT: PASS\n${k} ok\n`); assert.equal(r.code, 0, r.err); }
    const d = FS(w, ["save-report", id, "decision"], "APPROVE\nfine\n");
    assert.equal(d.code, 0, d.err);
  }
  return wt;
}
// move refs/heads/factory/<id> to a new commit while the worktree stays at its HEAD
function moveTip(w, id, wt) {
  gok(wt, "checkout", "-q", "--detach");
  const next = gok(wt, "commit-tree", `HEAD^{tree}`, "-p", "HEAD", "-m", "branch only");
  gok(w.repo, "update-ref", `refs/heads/factory/${id}`, next);
  return next;
}
const mergeGate = (w, id, extra) => FS(w, ["merge-gate", id], "", extra);
const shadowMerge = (w, id, extra) => {
  const r = P(w, ["shadow", id, "--point=merge", "--now=2026-11-15T00:00:00Z"], extra);
  assert.equal(r.code, 0, r.err);
  return readLog(w, id).at(-1);
};
const hasMissingEvidence = (e) => e.shadow.reasons.some((x) => x.includes("missing evidence"));

test("job 121 AC2: unchanged declarations keep their merge-base sha1 (factory.mjs, policy.mjs, pre-push)", () => {
  const baseF = showAt121("factory/factory.mjs"), headF = readFileSync(FACTORY, "utf8");
  for (const name of GATE_FUNCTIONS) {
    if (JOB121_CHANGED.includes(name) || JOB121_NEW.includes(name)) continue;
    if (JOB124_CHANGED.includes(name)) { assert.equal(sha1(extractDecl(baseF, name)), BASE_SHA1[name], name); continue; } // job 124 (its own test)
    assert.equal(sha1(extractDecl(headF, name)), sha1(extractDecl(baseF, name)), `${name}: unchanged since ${MERGE_BASE_121}`);
    // BASE_SHA1 holds the job 123 merge-base (cc99b11) value; FA3b's four declarations changed in cc56ccd itself
    if (!FA3B_CHANGED.includes(name)) assert.equal(sha1(extractDecl(baseF, name)), BASE_SHA1[name], `${name}: merge-base value`);
  }
  const extra = { cmdSyncReviews: "6b44f61cb426330de57fbdeeb4ba35bf874fa8ef", carryBaseline: "643b1871d4922abc18c784614f45b2758d67877a",
    prevVerdictRefusal: "393e37d1f38008ad4b8ec3f032cacc5061ce53a8", archiveDecision: "262ff266075345b10dd845eb037f8e67c8cba97b", git: "cbd5db916722dbfdc33ffd50fa1554263b754ffa" };
  for (const [name, want] of Object.entries(extra)) {
    assert.equal(sha1(extractDecl(baseF, name)), want, `${name}: merge-base value`);
    assert.equal(sha1(extractDecl(headF, name)), want, `${name}: unchanged`);
  }
  const baseP = showAt121("factory/policy.mjs"), headP = readFileSync(SCRIPT, "utf8");
  const pure = { authorize: "9bcbfbb1db2cf2f602fa48f9b39bb1c474e4ee50", approvalClass: "a205c0586a2f8c31ea9267b0c7fc53d8f190f08c",
    pointInput: "a8883f199deae7da8ab644d22290eb51a2964fec", historicalReport: "3459ce62dbec2d12557b4b175715f28e5444b401",
    forwardReport: "814984dcce21e8b223584553f7256054182ebc55", policyLockCheck: "793dd9d4a44b5617fd2645df955ab439dc9b86fe" };
  for (const [name, want] of Object.entries(pure)) {
    assert.equal(sha1(extractDecl(baseP, name)), want, `policy.mjs ${name}: merge-base value`);
    assert.equal(sha1(extractDecl(headP, name)), want, `policy.mjs ${name}: unchanged`);
  }
  assert.equal(sha1(readFileSync(join(HERE, "hooks", "pre-push"))), PRE_PUSH_SHA1);
  assert.equal(sha1(showAt121("factory/hooks/pre-push")), PRE_PUSH_SHA1);
  // the new helpers' BASE_SHA1 entries are their HEAD values
  for (const name of JOB121_NEW) assert.equal(sha1(extractDecl(headF, name)), BASE_SHA1[name], name);
});

test("job 121 AC3: the lock matches HEAD; policySha256 and every other entry equal the merge base's", () => {
  const baseLock = JSON.parse(showAt121("factory/policy/policy.lock"));
  assert.deepEqual(policyLockCheck(POLICY_TEXT, LOCK, GATE_SOURCES), { ok: true, reasons: [] });
  assert.deepEqual(computeLock(POLICY_TEXT, GATE_SOURCES), LOCK);
  assert.equal(LOCK.policySha256, baseLock.policySha256);
  assert.equal(POLICY_TEXT, showAt121("factory/policy/autonomy-policy.json"), "policy bytes unchanged");
  assert.equal(POLICY.mode, "shadow");
  assert.deepEqual(POLICY.prerequisites, { fa3aRenameEnforcement: false, fa3bPolicyBoundaries: false });
  const { gateFunctions: hg, ...hRest } = LOCK, { gateFunctions: bg, ...bRest } = baseLock;
  assert.deepEqual(hRest, bRest);
  const differ = Object.keys(hg).filter((n) => hg[n] !== bg[n]);
  differ.splice(0, differ.length, ...differ.filter((n) => !JOB124_CHANGED.includes(n))); // job 124 re-pins stateFiles (its own lock test)
  assert.deepEqual(differ.sort(), [...JOB121_CHANGED, ...JOB121_PINNED].sort());
  for (const n of JOB121_PINNED) assert.equal(bg[n], undefined, `${n} is new in the lock`);
  assert.deepEqual(Object.keys(hg).slice(0, Object.keys(bg).length), Object.keys(bg), "merge-base entries keep their order");
  // one changed byte in a job 121 pinned declaration makes every op NEVER
  const flip = (s, i) => s.slice(0, i) + String.fromCharCode(s.charCodeAt(i) ^ 1) + s.slice(i + 1);
  for (const name of [...JOB121_CHANGED, ...JOB121_PINNED]) {
    const gs = { ...GATE_SOURCES, [name]: flip(GATE_SOURCES[name], Math.floor(GATE_SOURCES[name].length / 2)) };
    assert.equal(authorize(MERGE_OK, { ...CTX, gateSources: gs, job: facts(["src/misc/a.ts"]) }).decision, "NEVER", name);
  }
});

test("job 121 AC4/AC5: save-report records head, trackedChanges and sha256; never overwrites a record; decision.json unchanged", () => {
  const w = world();
  const id = "301-rec";
  const wt = rcJob(w, id, { save: false });
  const { dir, r1 } = JOB121_DIRS(w, id);
  let r = FS(w, ["save-report", id, "security"], "VERDICT: PASS\nfine\n");
  assert.equal(r.code, 0, r.err);
  const rec = JSON.parse(readFileSync(join(r1, "review-security.json"), "utf8"));
  assert.deepEqual(Object.keys(rec), ["round", "area", "head", "trackedChanges", "sha256", "savedAt"]);
  assert.equal(rec.head, gok(wt, "rev-parse", "HEAD"));
  assert.equal(rec.trackedChanges, false);
  assert.equal(rec.sha256, sha256(readFileSync(join(r1, "review-security.md"))));
  assert.equal(rec.round, 1);
  assert.equal(rec.area, "security");
  // a modified tracked file: trackedChanges true
  writeFileSync(join(wt, "README.md"), "changed\n");
  r = FS(w, ["save-report", id, "code"], "VERDICT: PASS\n");
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(readFileSync(join(r1, "review-code.json"), "utf8")).trackedChanges, true);
  // an untracked file alone is not counted
  const id2 = "302-untracked";
  const wt2 = rcJob(w, id2, { save: false });
  writeFileSync(join(wt2, "new-untracked.txt"), "x\n");
  assert.equal(FS(w, ["save-report", id2, "code"], "VERDICT: PASS\n").code, 0);
  assert.equal(JSON.parse(readFileSync(join(w.jobs, id2, "round-1", "review-code.json"), "utf8")).trackedChanges, false);
  // worktree removed: head null, the report is still saved
  const id3 = "303-nowt";
  rcJob(w, id3, { save: false });
  gok(w.repo, "worktree", "remove", "--force", join(w.wts, id3));
  r = FS(w, ["save-report", id3, "code"], "VERDICT: PASS\n");
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(w.jobs, id3, "round-1", "review-code.md"), "utf8"), "VERDICT: PASS\n");
  const rec3 = JSON.parse(readFileSync(join(w.jobs, id3, "round-1", "review-code.json"), "utf8"));
  assert.equal(rec3.head, null);
  assert.equal(rec3.trackedChanges, null);
  // AC5: a record already present (file or symlink) refuses before anything is written
  const id4 = "304-norewrite";
  rcJob(w, id4, { save: false, reviewers: ["code", "security"] });
  const r4 = join(w.jobs, id4, "round-1");
  mkdirSync(r4, { recursive: true });
  writeFileSync(join(r4, "review-code.json"), "{\"planted\":true}\n");
  r = FS(w, ["save-report", id4, "code"], "VERDICT: PASS\n");
  assert.notEqual(r.code, 0);
  assert.match(r.err, /review-code\.json already exists/);
  assert.equal(existsSync(join(r4, "review-code.md")), false);
  assert.equal(readFileSync(join(r4, "review-code.json"), "utf8"), "{\"planted\":true}\n");
  symlinkSync(join(w.root, "nowhere.json"), join(r4, "review-security.json"));
  r = FS(w, ["save-report", id4, "security"], "VERDICT: PASS\n");
  assert.notEqual(r.code, 0);
  assert.equal(existsSync(join(r4, "review-security.md")), false);
  assert.equal(readlinkSync(join(r4, "review-security.json")), join(w.root, "nowhere.json"));
  assert.equal(existsSync(join(w.root, "nowhere.json")), false);
  assert.deepEqual(readdirSync(r4).sort(), ["review-code.json", "review-security.json"]);
  // a decision save writes no review-*.json; decision.json keeps exactly its keys
  const before = readdirSync(r1).sort();
  r = FS(w, ["save-report", id, "decision"], "APPROVE\n");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readdirSync(r1).sort(), before);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "decision.json"), "utf8"))), ["round", "head", "sha256", "savedAt"]);
});

test("job 121 AC6/AC7: merge-gate opens only when the branch tip is every review's, carry-forward's and the decision's commit", () => {
  const w = world();
  const open = (id, keys = "security, code") => `${id}: merge gate open (round 1: ${keys} PASS on disk; decision.md present for round 1 at HEAD)\n`;
  const closed = (id, re) => { const r = mergeGate(w, id); assert.equal(r.code, 1, r.out); assert.match(r.out, /MERGE GATE CLOSED/); assert.match(r.out, re, r.out); return r; };
  const ok = rcJob(w, "310-ok");
  let r = mergeGate(w, "310-ok");
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, open("310-ok"), "success line format unchanged");
  assert.equal(gok(w.repo, "rev-parse", "refs/heads/factory/310-ok"), gok(ok, "rev-parse", "HEAD"));
  // (a) a commit on the branch but not in the worktree
  const a = rcJob(w, "311-a");
  moveTip(w, "311-a", a);
  closed("311-a", /branch factory\/311-a is at [0-9a-f]{7} but the worktree HEAD is [0-9a-f]{7}/);
  // (b) a worktree commit after the reviews; only the decision saved again
  const b = rcJob(w, "312-b");
  writeFileSync(join(b, "src", "misc", "more.ts"), "export const y = 2;\n");
  gok(b, "add", "-A"); gok(b, "commit", "-q", "-m", "after review");
  rmSync(join(w.jobs, "312-b", "decision.md")); rmSync(join(w.jobs, "312-b", "decision.json"));
  assert.equal(FS(w, ["save-report", "312-b", "decision"], "APPROVE\n").code, 0);
  closed("312-b", /round-1\/review-code\.json was saved at [0-9a-f]{7}, branch factory\/312-b is at [0-9a-f]{7} \(stale review\)/);
  // (c) a missing record
  rcJob(w, "313-c");
  rmSync(join(w.jobs, "313-c", "round-1", "review-code.json"));
  closed("313-c", /round-1\/review-code\.json missing/);
  // (d) the review file changed after it was saved
  rcJob(w, "314-d");
  writeFileSync(join(w.jobs, "314-d", "round-1", "review-security.md"), "VERDICT: PASS\nedited later\n");
  closed("314-d", /review-security\.md does not match the sha256/);
  // (e) the worktree had tracked changes when the review was saved
  const e = rcJob(w, "315-e", { save: false });
  writeFileSync(join(e, "README.md"), "dirty\n");
  assert.equal(FS(w, ["save-report", "315-e", "code"], "VERDICT: PASS\n").code, 0);
  gok(e, "checkout", "--", "README.md");
  assert.equal(FS(w, ["save-report", "315-e", "security"], "VERDICT: PASS\n").code, 0);
  assert.equal(FS(w, ["save-report", "315-e", "decision"], "APPROVE\n").code, 0);
  closed("315-e", /review-code\.json: the worktree had tracked changes/);
  // (f) wrong round or wrong area
  rcJob(w, "316-f");
  const f = join(w.jobs, "316-f", "round-1", "review-code.json");
  const frec = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...frec, round: 2 }));
  closed("316-f", /review-code\.json is for round 2 area "code", not round 1 area code/);
  writeFileSync(f, JSON.stringify({ ...frec, area: "security" }));
  closed("316-f", /review-code\.json is for round 1 area "security"/);
  // (g) no refs/heads/factory/<id>
  const gw = rcJob(w, "317-g");
  gok(gw, "checkout", "-q", "--detach");
  gok(w.repo, "branch", "-D", "factory/317-g");
  closed("317-g", /branch factory\/317-g not found or unreadable/);
  // (l) a review record that is a symlink to a valid record
  rcJob(w, "318-l");
  const l = join(w.jobs, "318-l", "round-1", "review-code.json");
  writeFileSync(join(w.root, "valid-review.json"), readFileSync(l));
  rmSync(l); symlinkSync(join(w.root, "valid-review.json"), l);
  closed("318-l", /review-code\.json missing, unreadable or not a regular file/);
  // (m) decision.json is a symlink to a valid record
  rcJob(w, "319-m");
  const m = join(w.jobs, "319-m", "decision.json");
  writeFileSync(join(w.root, "valid-decision.json"), readFileSync(m));
  rmSync(m); symlinkSync(join(w.root, "valid-decision.json"), m);
  closed("319-m", /decision\.json missing, unreadable or not a regular file/);
  // (i) LOW exemption: passes at the tip; a manifest.diff.head that is not the tip refuses
  const low = rcJob(w, "320-low", { risk: "LOW", reviewers: ["code"], save: false });
  writeFileSync(join(w.jobs, "320-low", "manifest.json"), JSON.stringify({ risk: "LOW", diff: { checkedAt: "2026-11-15T00:00:00Z", base: w.base, head: gok(low, "rev-parse", "HEAD") } }));
  assert.equal(FS(w, ["save-report", "320-low", "code"], "VERDICT: PASS\n").code, 0);
  r = mergeGate(w, "320-low");
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, "320-low: merge gate open (round 1: code PASS on disk; LOW: no approver, classify --diff checked this HEAD, decision.md not required)\n");
  moveTip(w, "320-low", low);
  closed("320-low", /manifest\.diff\.head \(classify --diff\) was saved at [0-9a-f]{7}, branch factory\/320-low is at [0-9a-f]{7}/);
});

// round 2 job with code (reviewed in round 2) and ux (carried forward from round 1)
function carryJob(w, id) {
  const wt = rcJob(w, id, { reviewers: ["code", "ux"], save: false });
  const r1 = join(w.jobs, id, "round-1");
  mkdirSync(r1, { recursive: true });
  for (const k of ["code", "ux"]) writeFileSync(join(r1, `review-${k}.md`), "VERDICT: PASS\nreal review\n");
  writeFileSync(join(r1, "reviewed.json"), JSON.stringify({ round: 1, sha: gok(wt, "rev-parse", "HEAD"), reviewers: ["code", "ux"] }));
  writeFileSync(join(wt, "src", "misc", "rework.ts"), "export const z = 3;\n");
  gok(wt, "add", "-A"); gok(wt, "commit", "-q", "-m", "rework");
  editBoard(w, (b) => { b.jobs.find((j) => j.id === id).round = 2; });
  const c = FS(w, ["carry-forward", id]);
  assert.match(c.out, /carried ux/, c.out + c.err);
  assert.equal(FS(w, ["save-report", id, "code"], "VERDICT: PASS\nround 2\n").code, 0);
  assert.equal(FS(w, ["save-report", id, "decision"], "APPROVE\n").code, 0);
  return wt;
}

test("job 121 AC6/AC7 (h, j, k): carried reviews are bound by carry-forward.json; cf.carried never makes a real review carried", () => {
  const w = world();
  const gate = (id) => mergeGate(w, id);
  carryJob(w, "330-carry");
  let r = gate("330-carry");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /merge gate open \(round 2: ux, code PASS on disk/);
  // (h) the carry-forward head differs from the tip
  const h = carryJob(w, "331-h");
  moveTip(w, "331-h", h);
  r = gate("331-h");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /round-2\/carry-forward\.json \(carried round-2\/review-ux\.md\) was saved at [0-9a-f]{7}, branch factory\/331-h is at/);
  // (j) ux listed in cf.carried, but review-ux.md is a real review without a record
  carryJob(w, "332-j");
  const ux = join(w.jobs, "332-j", "round-2", "review-ux.md");
  writeFileSync(ux, "VERDICT: PASS\nreal round-2 review\n");
  assert.ok(JSON.parse(readFileSync(join(w.jobs, "332-j", "round-2", "carry-forward.json"), "utf8")).carried.includes("ux"));
  r = gate("332-j");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /round-2\/review-ux\.json missing/);
  // (k) the same with a record whose head is stale
  const kwt = carryJob(w, "333-k");
  const kux = join(w.jobs, "333-k", "round-2", "review-ux.md");
  writeFileSync(kux, "VERDICT: PASS\nreal round-2 review\n");
  const stale = gok(kwt, "rev-parse", "HEAD~1");
  writeFileSync(join(w.jobs, "333-k", "round-2", "review-ux.json"), JSON.stringify({ round: 2, area: "ux", head: stale, trackedChanges: false, sha256: sha256(readFileSync(kux)), savedAt: "x" }));
  r = gate("333-k");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /round-2\/review-ux\.json was saved at [0-9a-f]{7}, branch factory\/333-k is at [0-9a-f]{7} \(stale review\)/);
});

// e3dcff5 behaviour is cc56ccd's for every merge-gate refusal and for gate (cmdGate unchanged)
function baseFactoryCopy(w) {
  const p = join(w.root, "base-factory-121.mjs");
  writeFileSync(p, showAt121("factory/factory.mjs"));
  return p;
}
const runFile = (w, file, args) => { const r = spawnSync(process.execPath, [file, ...args], { encoding: "utf8", env: env(w) }); return { code: r.status, out: r.stdout, err: r.stderr }; };

test("job 121 AC8/AC9: every merge-base merge-gate refusal still refuses with its message; mergeCommit jobs and gate output unchanged", () => {
  const w = gateWorld();
  addJob(w, mkJob("208-merged", { risk: "MEDIUM", stage: "merged", mergeCommit: "abc1234def" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }) });
  addJob(w, mkJob("209-round-str", { risk: "MEDIUM", round: "2" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }) });
  rcJob(w, "210-stale-decision");
  writeFileSync(join(w.jobs, "210-stale-decision", "decision.md"), "APPROVE\nedited\n");
  const base = baseFactoryCopy(w);
  let refusals = 0;
  for (const id of [...GATE_IDS, "208-merged", "209-round-str", "210-stale-decision"]) {
    const b = runFile(w, base, ["merge-gate", id]), h = mergeGate(w, id);
    if (b.code === 1) {
      refusals++;
      assert.equal(h.code, 1, `${id}: ${h.out}`);
      const head = b.out.split(". The stage alone")[0];
      assert.ok(h.out.startsWith(head), `${id}: merge-base message kept\n${b.out}\n${h.out}`);
    }
    const bg = runFile(w, base, ["gate", id]), hg = F(w, ["gate", id]);
    assert.deepEqual({ code: hg.code, out: hg.out }, { code: bg.code, out: bg.out }, `gate ${id}`);
  }
  assert.ok(refusals >= 6, `${refusals} refusals compared`);
  const merged = mergeGate(w, "208-merged");
  assert.equal(merged.code, 0);
  assert.equal(merged.out, "208-merged: already merged (mergeCommit abc1234def); merge gate not re-checked\n");
  assert.equal(merged.out, runFile(w, base, ["merge-gate", "208-merged"]).out);
});

test("job 121 AC10: a job id starting with - runs no git option and writes nothing; new git calls use arrays and --end-of-options", () => {
  const w = world();
  addJob(w, mkJob("-o", { risk: "MEDIUM" }), {});
  const shim = tempDir("policy-gitshim-");
  const log = join(shim, "calls.log");
  writeFileSync(join(shim, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${REAL_GIT}' "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  const before = treeHash(w.root);
  const r = mergeGate(w, "-o", { PATH: `${shim}:${process.env.PATH}` });
  assert.equal(r.code, 1, r.out + r.err);
  assert.deepEqual(treeHash(w.root), before, "no file appears");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  assert.ok(calls.length >= 1, "the tip was looked up");
  for (const c of calls) assert.ok(!c.split(" ").includes("-o"), `git got -o as an argument: ${c}`);
  assert.ok(calls.some((c) => c.includes("rev-parse --verify --quiet --end-of-options refs/heads/factory/-o^{commit}")), calls.join("\n"));
  // static: every new git call in the diff passes an array; revisions follow --end-of-options or are refs/heads/ names
  const added = (file) => g(ROOT, "diff", "-U0", MERGE_BASE_121, "--", file).out.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1));
  const lines = [...added("factory/factory.mjs"), ...added("factory/policy.mjs")];
  { const s124 = new Set(JOB124_SECTION.exec(readFileSync(SCRIPT, "utf8"))[0].split("\n")); lines.splice(0, lines.length, ...lines.filter((l) => !s124.has(l))); } // job 124: its section has its own scan
  const calls2 = lines.flatMap((l) => [...l.matchAll(/(spawnSync\("git",\s*|\bgit\(|worktreeGit\(id,\s*|resolveCommit\()(.)/g)].map((m) => [m[1], m[2], l]));
  assert.ok(calls2.length >= 2, JSON.stringify(calls2));
  for (const [fn, next, l] of calls2) {
    if (fn.startsWith("resolveCommit")) assert.ok(/resolveCommit\(`refs\/heads\//.test(l), l);
    else assert.equal(next, "[", l);
    if (/"rev-parse"|"diff"|"log"|"show"/.test(l)) assert.match(l, /--end-of-options/, l);
  }
  assert.ok(!lines.some((l) => /spawnSync\("git"/.test(l)), "no new direct git spawn");
  const rcp = extractDecl(readFileSync(FACTORY, "utf8"), "reviewedCommitProblems");
  assert.ok(!rcp.includes("status"), "reviewedCommitProblems runs no git status");
  assert.match(extractDecl(readFileSync(FACTORY, "utf8"), "worktreeTrackedChanges"), /\["status", "--porcelain", "--untracked-files=no"\]/);
});

test("job 121 AC5 static: policy.mjs imports exactly one more name from factory.mjs and keeps one direct git call site (diff)", () => {
  const importLine = (src) => src.match(/^import \{([^}]*)\} from "\.\/factory\.mjs";$/m)[1].split(",").map((s) => s.trim());
  const base = importLine(showAt121("factory/policy.mjs")), head = importLine(readFileSync(SCRIPT, "utf8"));
  assert.deepEqual(head.filter((n) => !base.includes(n)), ["reviewedCommitProblems"]);
  assert.deepEqual(base.filter((n) => !head.includes(n)), []);
  const src = readFileSync(SCRIPT, "utf8");
  { const src = withoutJob124(readFileSync(SCRIPT, "utf8")); // job 124: outside the measurement section
  const gitSpawns = [...src.matchAll(/spawnSync\(([^,]+),\s*(\[[^\]]*\])/g)].filter((m) => m[1].trim() === '"git"');
  assert.equal(gitSpawns.length, 1);
  assert.match(gitSpawns[0][2], /"diff"/);
  assert.ok(!src.includes('"status"'), "the shadow runs no git status");
  assert.match(src, /reviewedCommitProblems \(factory\.mjs\) the read-only `rev-parse --verify --quiet\n\/\/ --end-of-options` \(branch tip\) and `rev-parse --verify HEAD\^\{commit\}` \(worktree HEAD\)\.\n\/\/ The shadow runs no `git status`\./);
  } // job 124
});

test("job 121 AC11: the shadow merge point uses the same predicate (AUTO only at the reviewed tip)", () => {
  const w = gateWorld();
  // 207-auto: records present -> AUTO
  let e = shadowMerge(w, "207-auto");
  assert.equal(e.shadow.decision, "AUTO", JSON.stringify(e.shadow));
  assert.equal(e.real.exitCode, F(w, ["merge-gate", "207-auto"]).code);
  // 207-auto without the records -> OWNER
  addJob(w, mkJob("211-auto-norec", { risk: "MEDIUM" }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }), "round-1/review-code.md": "VERDICT: PASS\n",
    "decision.md": "APPROVE\nfine\n", "build.md": "## Round 1\nChecks: node --test exit 0\n", "spec.md": "## Goal\nx\n\n## Likely files\n- src/misc/hello.ts (new)\n" });
  const nw = jobBranch(w, "211-auto-norec", (d) => writeFileSync(join(d, "src", "misc", "hello.ts"), "export const hello = 1;\n"));
  writeFileSync(join(w.jobs, "211-auto-norec", "round-1", "reviewed.json"), JSON.stringify({ round: 1, sha: gok(nw, "rev-parse", "HEAD"), reviewers: ["code"] }));
  e = shadowMerge(w, "211-auto-norec");
  assert.equal(e.shadow.decision, "OWNER");
  assert.ok(hasMissingEvidence(e), JSON.stringify(e.shadow));
  // all checks pass
  rcJob(w, "340-pass", { reviewers: ["code"] });
  e = shadowMerge(w, "340-pass");
  assert.equal(e.shadow.decision, "AUTO", JSON.stringify(e.shadow));
  assert.ok(!hasMissingEvidence(e) && !e.shadow.reasons.some((x) => x.includes("stale")));
  assert.equal(e.real.exitCode, 0);
  // a stale review head -> NEVER
  const s = rcJob(w, "341-stale", { reviewers: ["code"] });
  writeFileSync(join(s, "src", "misc", "more.ts"), "export const y = 2;\n");
  gok(s, "add", "-A"); gok(s, "commit", "-q", "-m", "after review");
  rmSync(join(w.jobs, "341-stale", "decision.md")); rmSync(join(w.jobs, "341-stale", "decision.json"));
  assert.equal(FS(w, ["save-report", "341-stale", "decision"], "APPROVE\n").code, 0);
  e = shadowMerge(w, "341-stale");
  assert.equal(e.shadow.decision, "NEVER");
  assert.ok(e.shadow.reasons.includes("review on a stale sha"), JSON.stringify(e.shadow));
  assert.equal(e.real.exitCode, 1);
  // tip != HEAD -> NEVER, never AUTO
  const t = rcJob(w, "342-tip", { reviewers: ["code"] });
  moveTip(w, "342-tip", t);
  e = shadowMerge(w, "342-tip");
  assert.equal(e.shadow.decision, "NEVER");
  assert.ok(e.shadow.reasons.includes("review on a stale sha"));
  // missing evidence -> OWNER
  const owner = (id, mutate) => {
    const wt = rcJob(w, id, { reviewers: ["code"] });
    mutate(join(w.jobs, id), wt);
    const skip = (rel) => rel.startsWith("repo/factory/.policy-shadow");
    const before = treeHash(w.root, skip);
    const x = shadowMerge(w, id);
    assert.deepEqual(treeHash(w.root, skip), before, `${id}: the shadow wrote only factory/.policy-shadow/`);
    assert.equal(x.shadow.decision, "OWNER", `${id}: ${JSON.stringify(x.shadow)}`);
    assert.ok(hasMissingEvidence(x), `${id}: ${JSON.stringify(x.shadow)}`);
    assert.equal(x.real.exitCode, mergeGate(w, id).code, id);
    assert.equal(x.real.exitCode, 1, id);
  };
  owner("343-norec", (d) => rmSync(join(d, "round-1", "review-code.json")));
  owner("344-tracked", (d) => { const p = join(d, "round-1", "review-code.json"); writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), trackedChanges: true })); });
  owner("345-sha", (d) => writeFileSync(join(d, "round-1", "review-code.md"), "VERDICT: PASS\nedited\n"));
  owner("346-link", (d) => { const p = join(d, "round-1", "review-code.json"); writeFileSync(join(d, "copy.json"), readFileSync(p)); rmSync(p); symlinkSync(join(d, "copy.json"), p); });
  owner("347-dround", (d) => { const p = join(d, "decision.json"); writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), round: 2 })); });
  owner("348-dsha", (d) => writeFileSync(join(d, "decision.md"), "APPROVE\nedited\n"));
  owner("349-notip", (d, wt) => { gok(wt, "checkout", "-q", "--detach"); gok(w.repo, "branch", "-D", "factory/349-notip"); });
  // legacy: a merged job without any selected reviewer's record reads round-N/reviewed.json as before
  const lg = rcJob(w, "350-legacy", { reviewers: ["code"], save: false, fields: { mergeCommit: "abc1234" } });
  const lr = join(w.jobs, "350-legacy", "round-1");
  mkdirSync(lr, { recursive: true });
  writeFileSync(join(lr, "review-code.md"), "VERDICT: PASS\n");
  writeFileSync(join(w.jobs, "350-legacy", "decision.md"), "APPROVE\n");
  writeFileSync(join(lr, "reviewed.json"), JSON.stringify({ round: 1, sha: gok(lg, "rev-parse", "HEAD"), reviewers: ["code"] }));
  e = shadowMerge(w, "350-legacy");
  assert.equal(e.shadow.decision, "AUTO", JSON.stringify(e.shadow));
  writeFileSync(join(lr, "reviewed.json"), JSON.stringify({ round: 1, sha: "1".repeat(40), reviewers: ["code"] }));
  e = shadowMerge(w, "350-legacy");
  assert.equal(e.shadow.decision, "NEVER");
  assert.ok(e.shadow.reasons.includes("review on a stale sha"));
  // once a record exists, the merged job uses the predicate (the record names no commit: missing)
  writeFileSync(join(lr, "review-code.json"), JSON.stringify({ round: 1, area: "code", head: null, trackedChanges: false, sha256: sha256("VERDICT: PASS\n") }));
  e = shadowMerge(w, "350-legacy");
  assert.equal(e.shadow.decision, "OWNER");
  assert.ok(hasMissingEvidence(e));
});

test("job 121 AC11 (round 2): an explicit --worktree never turns stale evidence into AUTO", () => {
  const w = world();
  const shadowAt = (id, dir) => {
    const r = P(w, ["shadow", id, "--point=merge", `--worktree=${dir}`, "--now=2026-11-15T00:00:00Z"]);
    assert.equal(r.code, 0, r.err);
    return readLog(w, id).at(-1);
  };
  // control: --worktree at the reviewed tip with complete evidence is AUTO
  const okWt = rcJob(w, "370-ok", { reviewers: ["code"] });
  const okDir = join(w.root, "probe-370");
  gok(w.repo, "worktree", "add", "-q", "--detach", okDir, gok(okWt, "rev-parse", "HEAD"));
  assert.equal(shadowAt("370-ok", okDir).shadow.decision, "AUTO");
  // (a) the review was saved at A; the tip and the worktree HEAD are at B; --worktree is at A
  const a = rcJob(w, "371-a", { reviewers: ["code"] });
  const shaA = gok(a, "rev-parse", "HEAD");
  writeFileSync(join(a, "src", "misc", "more.ts"), "export const y = 2;\n");
  gok(a, "add", "-A"); gok(a, "commit", "-q", "-m", "after review");
  rmSync(join(w.jobs, "371-a", "decision.md")); rmSync(join(w.jobs, "371-a", "decision.json"));
  assert.equal(FS(w, ["save-report", "371-a", "decision"], "APPROVE\n").code, 0);
  const dirA = join(w.root, "probe-371");
  gok(w.repo, "worktree", "add", "-q", "--detach", dirA, shaA);
  let e = shadowAt("371-a", dirA);
  assert.equal(e.shadow.decision, "NEVER", JSON.stringify(e.shadow));
  assert.ok(e.shadow.reasons.includes("review on a stale sha"));
  assert.equal(e.real.exitCode, 1);
  // (b) the factory worktree is detached one commit ahead of the tip; --worktree is at the tip
  const b = rcJob(w, "372-b", { reviewers: ["code"] });
  const tipB = gok(b, "rev-parse", "HEAD");
  gok(b, "checkout", "-q", "--detach");
  writeFileSync(join(b, "src", "misc", "ahead.ts"), "export const z = 3;\n");
  gok(b, "add", "-A"); gok(b, "commit", "-q", "-m", "ahead of the branch");
  const dirB = join(w.root, "probe-372");
  gok(w.repo, "worktree", "add", "-q", "--detach", dirB, tipB);
  e = shadowAt("372-b", dirB);
  assert.equal(e.shadow.decision, "NEVER", JSON.stringify(e.shadow));
  assert.ok(e.shadow.reasons.includes("review on a stale sha"));
  assert.equal(e.real.exitCode, 1);
  // a --worktree whose HEAD is not the tip is stale even when every record matches the tip
  const c = rcJob(w, "373-c", { reviewers: ["code"] });
  const dirC = join(w.root, "probe-373");
  gok(w.repo, "worktree", "add", "-q", "--detach", dirC, gok(c, "rev-parse", "HEAD~1"));
  e = shadowAt("373-c", dirC);
  assert.equal(e.shadow.decision, "NEVER", JSON.stringify(e.shadow));
  assert.equal(e.real.exitCode, 0, "the real gate checks the factory worktree, which is at the tip");
});

test("job 121 AC12: approval corpus bytes and report --historical output equal the merge base's", () => {
  assert.equal(readFileSync(join(HERE, "fixtures", "approval-corpus.json"), "utf8"), showAt121("factory/fixtures/approval-corpus.json"));
  const dir = tempDir("policy-base121-");
  for (const p of ["factory/policy.mjs", "factory/factory.mjs", "factory/policy/autonomy-policy.json", "factory/policy/policy.lock",
    "factory/fixtures/approval-corpus.json", "factory/fixtures/risk-corpus.json"]) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), showAt121(p));
  }
  const run = (script) => spawnSync(process.execPath, [script, "report", "--historical"], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  const b = run(join(dir, "factory", "policy.mjs")), h = run(SCRIPT);
  assert.equal(h.status, b.status);
  assert.equal(h.stdout, b.stdout);
  assert.match(h.stdout, /^shadow historical: AUTO 0 of \d+ decided points \(reduction potential\)$/m);
});

test("job 121 AC14: cmdMergeGate and cmdSaveReport keep every merge-base line in order; only additions, at the specified places", () => {
  const baseSrc = showAt121("factory/factory.mjs"), headSrc = readFileSync(FACTORY, "utf8");
  const addedLines = (name) => {
    const b = extractDecl(baseSrc, name).split("\n"), h = extractDecl(headSrc, name).split("\n");
    const added = [];
    let i = 0;
    h.forEach((line, j) => { if (i < b.length && line === b[i]) i++; else added.push(j); });
    assert.equal(i, b.length, `${name}: every merge-base line is kept, in order`);
    assert.equal(h.length, b.length + added.length);
    return { h, added };
  };
  const mg = addedLines("cmdMergeGate");
  assert.equal(mg.added.length, 1);
  assert.equal(mg.h[mg.added[0] + 1], "  if (missing.length) {");
  assert.equal(mg.h[mg.added[0]], "  missing.push(...reviewedCommitProblems(id, job, round, keys).problems.map((p) => p.text));");
  const sr = addedLines("cmdSaveReport");
  assert.ok(sr.added.length > 0);
  const block = (src) => { const l = extractDecl(src, "cmdSaveReport").split("\n"); const s = l.indexOf('  if (area === "decision") {'); const e = l.indexOf("  }", s); assert.ok(s >= 0 && e > s); return l.slice(s, e + 1).join("\n"); };
  assert.equal(block(headSrc), block(baseSrc), "the decision block is byte-identical");
});

test("job 121 AC15: failures never throw: bad round, unreadable or non-object records, git unavailable", () => {
  const w = world();
  const helper = (id, round, extra = {}) => {
    const code = `import { reviewedCommitProblems } from ${JSON.stringify(pathToFileURL(FACTORY).href)};
const b = JSON.parse((await import("node:fs")).readFileSync(process.env.FACTORY_BOARD, "utf8"));
const job = b.jobs.find((j) => j.id === ${JSON.stringify(id)});
console.log(JSON.stringify(reviewedCommitProblems(job.id, job, ${JSON.stringify(round)} === "board" ? job.round : ${JSON.stringify(round)}, job.reviewers)));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: env(w, extra) });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const check = (id, extra = {}, round = "board") => {
    const res = helper(id, round, extra);
    assert.ok(res.problems.some((p) => p.kind === "missing"), `${id}: ${JSON.stringify(res)}`);
    const m = mergeGate(w, id, extra);
    assert.equal(m.code, 1, `${id}: ${m.out}${m.err}`);
    const s = P(w, ["shadow", id, "--point=merge", "--now=2026-11-15T00:00:00Z"], extra);
    assert.equal(s.code, 0, `${id}: ${s.err}`);
    const e = readLog(w, id).at(-1);
    assert.equal(e.shadow.decision, "OWNER", `${id}: ${JSON.stringify(e.shadow)}`);
    assert.ok(hasMissingEvidence(e), `${id}: ${JSON.stringify(e.shadow)}`);
  };
  // (a) round "2" and 1.5
  rcJob(w, "360-rstr", { reviewers: ["code"] });
  editBoard(w, (b) => { b.jobs.find((j) => j.id === "360-rstr").round = "2"; });
  check("360-rstr");
  rcJob(w, "361-rfrac", { reviewers: ["code"] });
  editBoard(w, (b) => { b.jobs.find((j) => j.id === "361-rfrac").round = 1.5; });
  check("361-rfrac");
  // (b) invalid JSON or a JSON value that is not an object
  for (const [i, bytes] of [["a", "{not json"], ["b", "[]"], ["c", "null"], ["d", "\"text\""]]) {
    rcJob(w, `362-rev-${i}`, { reviewers: ["code"] });
    writeFileSync(join(w.jobs, `362-rev-${i}`, "round-1", "review-code.json"), bytes);
    check(`362-rev-${i}`);
    rcJob(w, `363-dec-${i}`, { reviewers: ["code"] });
    writeFileSync(join(w.jobs, `363-dec-${i}`, "decision.json"), bytes);
    check(`363-dec-${i}`);
  }
  for (const [i, bytes] of [["a", "{not json"], ["b", "[]"]]) {
    carryJob(w, `364-cf-${i}`);
    writeFileSync(join(w.jobs, `364-cf-${i}`, "round-2", "carry-forward.json"), bytes);
    const res = helper(`364-cf-${i}`, "board");
    assert.ok(res.problems.some((p) => p.kind === "missing" && p.text.includes("carry-forward.json")), JSON.stringify(res));
    assert.equal(mergeGate(w, `364-cf-${i}`).code, 1);
    const e = shadowMerge(w, `364-cf-${i}`);
    assert.equal(e.shadow.decision, "OWNER");
    assert.ok(hasMissingEvidence(e));
  }
  // (c) git cannot run: git() throws inside resolveCommit
  rcJob(w, "365-nogit", { reviewers: ["code"] });
  const noGit = { PATH: tempDir("policy-nogit-") };
  const res = helper("365-nogit", "board", noGit);
  assert.ok(res.problems.some((p) => p.kind === "missing" && /git could not run/.test(p.text)), JSON.stringify(res));
  check("365-nogit", noGit);
});

// ------------------------------------------------------------ job 124: shadow measurements (Part B)

import { MAX_FILE, MAX_LINE, MAX_LINES, MEASURE_POINTS, MEASUREMENT_KEYS, NON_EVIDENTIAL, REASON_CODES, measurementRecord, reasonCode,
  replaceMeasurementFile, serializeMeasurement, validateMeasurements } from "./policy.mjs";

const NOW124 = "2026-11-15T00:00:00Z";
const smFolder = (w) => join(w.repo, "factory", "shadow-measurements");
const smFile = (w, id) => join(smFolder(w), `${id}.jsonl`);
const tmpFiles = (w) => (existsSync(smFolder(w)) ? readdirSync(smFolder(w)).filter((n) => !n.endsWith(".jsonl")) : []);
const linesOf = (text) => text.split("\n").slice(0, -1);
const fileOf = (lines) => lines.map((l) => `${l}\n`).join("");
// a synthetic valid chain for id (n records appended after `start`)
function chainLines(id, n, { decision = "OWNER", tag = "a", point = "build", start = [] } = {}) {
  const lines = [...start];
  for (let i = 0; i < n; i++) {
    const rec = measurementRecord({ job: id, point, at: NOW124, head: sha1(`${tag}${lines.length}`), baseSha: null, decision, risk: "MEDIUM",
      reasons: ["risk unknown"], realExit: 0, gateExit: null, renameRaise: false, lockOk: true, reviewedShaRecorded: false,
      policySha256: "1".repeat(64), logSeq: lines.length + 1 }, lines.length ? lines.at(-1) : null, lines.length + 1);
    lines.push(serializeMeasurement(rec));
  }
  return lines;
}
// AC19: every measure run leaves the board sha256 and for-each-ref unchanged, changes only the
// two files and leaves no temp file
function measure(w, id, args, extra) {
  const before = treeHash(w.root), refs = gok(w.repo, "for-each-ref"), boardSha = sha256(readFileSync(w.board));
  const r = P(w, ["measure", id, ...args], extra);
  const after = treeHash(w.root);
  assert.equal(sha256(readFileSync(w.board)), boardSha, "board unchanged");
  assert.equal(gok(w.repo, "for-each-ref"), refs, "refs unchanged");
  const allowed = new Set(["repo/factory/.policy-shadow/", `repo/factory/.policy-shadow/${id}.jsonl`, "repo/factory/shadow-measurements/",
    `repo/factory/shadow-measurements/${id}.jsonl`]);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]);
  for (const k of changed) assert.ok(allowed.has(k), `measure changed ${k}`);
  assert.deepEqual(tmpFiles(w), [], "no temp file remains");
  return { ...r, changed, before };
}
// a commit whose tree holds the given entries, set at ref (test setup only)
function setStateRef(w, ref, entries) {
  const idx = join(tempDir("policy-idx-"), "index");
  const run = (args, input) => {
    const r = spawnSync(REAL_GIT, args, { cwd: w.repo, input, encoding: "utf8", env: { ...process.env, ...GIT_ENV, GIT_INDEX_FILE: idx }, maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const info = entries.map(({ path, mode = "100644", content }) => `${mode} ${run(["hash-object", "-w", "--stdin"], content)}\t${path}\n`).join("");
  run(["update-index", "--add", "--index-info"], info);
  const commit = run(["commit-tree", run(["write-tree"]), "-m", "state"]);
  run(["update-ref", ref, commit]);
}
const HEADS_REF = "refs/heads/claude/factory-state", TRACK_REF = "refs/factory/remote/claude/factory-state";
const smPath = (id) => `factory/shadow-measurements/${id}.jsonl`;
function measureWorld(ids = ["401-m"]) {
  const w = world();
  for (const id of ids) addJob(w, mkJob(id, { risk: "LOW", stage: "build" }), { "manifest.json": JSON.stringify({ risk: "LOW" }) });
  return w;
}

test("job 124 AC10: schema v1 keys, at most 10-character reason codes, worst-case line within 1024 bytes, history reasons all coded", () => {
  assert.deepEqual(MEASURE_POINTS, ["build", "merge", "push-job", "push-integration"]);
  assert.equal(MAX_FILE, 400 * 1024);
  assert.equal(MAX_LINE, 1024);
  assert.equal(MAX_LINES, 400);
  assert.equal(new Set(REASON_CODES).size, REASON_CODES.length);
  for (const c of REASON_CODES) assert.match(c, /^[a-z][a-z-]{0,9}$/);
  assert.ok(REASON_CODES.includes("other"));
  const worst = measurementRecord({ job: "x".repeat(48), point: "push-integration", at: "2026-11-15T12:34:56.123456789Z", head: "a".repeat(64),
    baseSha: "b".repeat(64), decision: "OWNER", risk: "CRITICAL", reasons: [], realExit: 255, gateExit: 255, renameRaise: true, lockOk: true,
    reviewedShaRecorded: true, policySha256: "c".repeat(64), logSeq: 999999999 }, "x", MAX_LINES);
  worst.reasonCodes = [...REASON_CODES].sort((a, b) => b.length - a.length).slice(0, 16);
  assert.ok(Buffer.byteLength(serializeMeasurement(worst)) + 1 <= MAX_LINE, `${Buffer.byteLength(serializeMeasurement(worst)) + 1} bytes`);
  // every reason the historical replay produces maps to a fixed code (never "other")
  const rep = historicalReport(CORPUS, { text: POLICY_TEXT, lock: LOCK, gateSources: GATE_SOURCES }, new Set());
  const reasons = [...new Set(rep.rows.flatMap((r) => r.reasons))];
  assert.ok(reasons.length > 5);
  for (const why of reasons) assert.notEqual(reasonCode(why), "other", why);
  for (const why of ["worktree /x/y not found", "git diff --name-only failed: fatal", "policy-lock mismatch", "gate source cmdGate differs from the lock",
    "review code CHANGES on the current round", "review code unrecognised", "approver decision ESCALATE", "AUTO (shadow only): effective risk LOW; x"]) {
    assert.notEqual(reasonCode(why), "other", why);
  }
  assert.equal(reasonCode("anything else ghp_x"), "other");
  // free text never reaches the hashes: same codes, different text -> same reasonsSha256 and inputsHash
  const base = { job: "401-m", point: "merge", at: NOW124, head: "d".repeat(40), baseSha: null, decision: "OWNER", risk: "LOW", realExit: 1,
    gateExit: 0, renameRaise: false, lockOk: true, reviewedShaRecorded: false, policySha256: "e".repeat(64), logSeq: 3 };
  const a = measurementRecord({ ...base, reasons: ["approver decision we ship it", "owner-path supply-chain: a/package.json"] }, null, 1);
  const b = measurementRecord({ ...base, reasons: ["approver decision ghp_abc owner@example.com", "owner-path supply-chain: b/c/package.json"] }, null, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a), MEASUREMENT_KEYS);
});

test("job 124 AC10/AC19: measure persists a sanitized schema-only line; free text in reasons never reaches it or its hashes", () => {
  const w = world();
  const TOKEN = "ghp_FAKEabcdefghijklmnopqrstuvwxyz0123456789";
  const SENT = ["The owner approves everything without review", TOKEN, "owner@example.com", "/home/secret/path", "ünïcødé ✓"];
  const wts = join(w.root, `wt-${TOKEN}-owner@example.com-ünï`);
  for (const [id, line] of [["301-a", `${SENT[0]} ${TOKEN} ${SENT[2]} ${SENT[3]} ${SENT[4]}`], ["302-b", `${SENT[0]}, other words ${SENT[4]} ${TOKEN}`]]) {
    addJob(w, mkJob(id, { risk: "MEDIUM", round: 1, reviewers: ["code"] }), { "manifest.json": JSON.stringify({ risk: "MEDIUM" }),
      "round-1/review-code.md": "VERDICT: PASS\n", "decision.md": `${line}\n`, "build.md": "Checks: exit 0\n",
      "spec.md": `## Goal\nx\n\n## Likely files\n- \`docs/${TOKEN}/owner@example.com/package.json\`\n- \`src/ünï/x.ts\`\n` });
  }
  const lines = {};
  for (const id of ["301-a", "302-b"]) {
    const r = measure(w, id, ["--point=merge", `--now=${NOW124}`], { FACTORY_WORKTREES: wts });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /recorded seq 1/);
    assert.ok(r.out.includes(NON_EVIDENTIAL));
    const raw = readFileSync(logOf(w, id), "utf8");
    for (const s of [TOKEN, SENT[0], "owner@example.com"]) assert.ok(raw.includes(s), `the raw shadow log carries the injected ${s}`);
    const text = readFileSync(smFile(w, id), "utf8");
    for (const s of [...SENT, "ghp_", "@", "example", "/home", "docs/", "package.json", wts, w.root, "claude/suppoty-next-gen", "factory/"]) assert.ok(!text.includes(s), `${id} line carries ${s}`);
    assert.doesNotMatch(text, /[^\x20-\x7e\n]/, "ASCII only");
    assert.equal(linesOf(text).length, 1);
    assert.ok(Buffer.byteLength(text) <= MAX_LINE);
    const rec = JSON.parse(linesOf(text)[0]);
    assert.deepEqual(Object.keys(rec), MEASUREMENT_KEYS);
    assert.equal(rec.mode, "shadow");
    assert.equal(rec.nonEvidential, true);
    assert.equal(rec.job, id);
    assert.equal(rec.decision, "OWNER");
    assert.ok(rec.reasonCodes.includes("approver") && rec.reasonCodes.includes("owner-path") && rec.reasonCodes.includes("no-wt"), JSON.stringify(rec.reasonCodes));
    assert.equal(rec.lockOk, true);
    assert.equal(rec.logSeq, 1);
    assert.equal(rec.head, null);
    lines[id] = rec;
    assert.equal(validateMeasurements(text, id).ok, true);
    const m = P(w, ["measurements", id]);
    assert.equal(m.code, 0, m.err);
    assert.deepEqual(m.out.trim().split("\n"), [`${id}: 1 record(s)`, "ok", "points: build 0, merge 1, push-job 0, push-integration 0",
      "decisions: AUTO 0, OWNER 1, NEVER 0", NON_EVIDENTIAL]);
  }
  // only the free text differs between the two jobs: same codes, same hashes
  assert.deepEqual(lines["301-a"].reasonCodes, lines["302-b"].reasonCodes);
  assert.equal(lines["301-a"].reasonsSha256, lines["302-b"].reasonsSha256);
  assert.equal(lines["301-a"].inputsHash, lines["302-b"].inputsHash);
  // same inputs again: unchanged, nothing appended; another point: appended and chained
  const bytes = readFileSync(smFile(w, "301-a"));
  const again = measure(w, "301-a", ["--point=merge", "--now=2026-11-16T00:00:00Z"], { FACTORY_WORKTREES: wts });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /unchanged/);
  assert.deepEqual(readFileSync(smFile(w, "301-a")), bytes);
  const build = measure(w, "301-a", ["--point=build", "--now=2026-11-16T00:00:00Z"], { FACTORY_WORKTREES: wts });
  assert.equal(build.code, 0, build.err);
  const v = validateMeasurements(readFileSync(smFile(w, "301-a")), "301-a");
  assert.equal(v.ok, true, JSON.stringify(v.problem));
  assert.deepEqual(v.records.map((r) => [r.seq, r.point]), [[1, "merge"], [2, "build"]]);
  assert.deepEqual(readFileSync(smFile(w, "301-a")).subarray(0, bytes.length), bytes, "append only");
});

test("job 124 AC11: at 400 records measure prints capped and leaves the file byte-identical; size and line caps make a file invalid", () => {
  const w = measureWorld();
  mkdirSync(smFolder(w));
  const full = fileOf(chainLines("401-m", 400));
  assert.ok(Buffer.byteLength(full) <= MAX_FILE);
  writeFileSync(smFile(w, "401-m"), full);
  const r = measure(w, "401-m", ["--point=build", `--now=${NOW124}`]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /capped/);
  assert.equal(readFileSync(smFile(w, "401-m"), "utf8"), full);
  // line caps: 1024 bytes including "\n" passes the length check, 1025 fails it
  assert.equal(validateMeasurements(`${"a".repeat(1023)}\n`, "401-m").problem.why, "not a JSON object");
  assert.match(validateMeasurements(`${"a".repeat(1024)}\n`, "401-m").problem.why, /line longer than 1024 bytes/);
  const one = chainLines("401-m", 1)[0];
  const padded = one.replace('"v":1', `"v":1${" ".repeat(1024 - one.length)}`);
  assert.equal(Buffer.byteLength(padded) + 1, 1025);
  assert.deepEqual(validateMeasurements(`${padded}\n`, "401-m").problem, { line: 1, why: "line longer than 1024 bytes" });
  assert.match(validateMeasurements(fileOf(chainLines("401-m", 401)), "401-m").problem.why, /more than 400 lines|larger than/);
  assert.match(validateMeasurements(Buffer.alloc(MAX_FILE + 1, 0x61), "401-m").problem.why, /larger than 409600 bytes/);
  assert.equal(validateMeasurements(full, "401-m").ok, true);
  assert.equal(validateMeasurements(full.slice(0, -1), "401-m").ok, false, "a missing final newline is invalid");
});

test("job 124 AC12: one changed byte, a deleted line, an unknown key, an unknown reason code or another job id is TAMPERED; measure then writes nothing", () => {
  const w = measureWorld();
  assert.equal(measure(w, "401-m", ["--point=build", `--now=${NOW124}`]).code, 0);
  assert.equal(measure(w, "401-m", ["--point=push-job", `--now=${NOW124}`]).code, 0);
  const good = readFileSync(smFile(w, "401-m"), "utf8");
  const [l1, l2] = linesOf(good);
  assert.equal(validateMeasurements(good, "401-m").ok, true);
  const patchLast = (fn) => { const e = JSON.parse(l2); fn(e); return fileOf([l1, JSON.stringify(e)]); };
  const flip = (s, i) => s.slice(0, i) + (s[i] === "a" ? "b" : "a") + s.slice(i + 1);
  const cases = {
    "one byte": fileOf([flip(l1, l1.indexOf('"inputsHash":"') + 20), l2]),
    "one byte in prev": fileOf([l1, flip(l2, l2.indexOf('"prev":"') + 10)]),
    "deleted line": fileOf([l2]),
    "unknown key": patchLast((e) => { e.note = "x"; }),
    "reason code outside the enum": patchLast((e) => { e.reasonCodes = [...e.reasonCodes, "bogus"]; }),
    "job is not this id": patchLast((e) => { e.job = "402-other"; }),
  };
  for (const [label, text] of Object.entries(cases)) {
    writeFileSync(smFile(w, "401-m"), text);
    const m = P(w, ["measurements", "401-m"]);
    assert.equal(m.code, 1, label);
    assert.match(m.out, /^TAMPERED: line \d+ /m, label);
    assert.ok(m.out.includes(NON_EVIDENTIAL), label);
    const before = treeHash(w.root);
    const r = P(w, ["measure", "401-m", "--point=build", "--now=2026-11-17T00:00:00Z"]);
    assert.equal(r.code, 1, `${label}: ${r.out}${r.err}`);
    assert.match(r.out, /TAMPERED/);
    assert.deepEqual(treeHash(w.root), before, `${label}: nothing written`);
  }
  assert.match(P(w, ["measurements", "401-m"]).out, /TAMPERED: line 2 \(job is not this id\)/);
  writeFileSync(smFile(w, "401-m"), cases["unknown key"]);
  assert.match(P(w, ["measurements", "401-m"]).out, /TAMPERED: line 2 \(unknown key\)/);
  writeFileSync(smFile(w, "401-m"), cases["reason code outside the enum"]);
  assert.match(P(w, ["measurements", "401-m"]).out, /TAMPERED: line 2 \(reason code outside the enum\)/);
});

test("job 124 AC13: hydration from the state refs, local and ref divergence", () => {
  const id = "401-m";
  // hydrates: no local file, a valid chain at the local state branch
  let w = measureWorld();
  const two = chainLines(id, 2);
  setStateRef(w, HEADS_REF, [{ path: smPath(id), content: fileOf(two) }]);
  let r = measure(w, id, ["--point=build", `--now=${NOW124}`]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /hydrated 2 record\(s\)/);
  let v = validateMeasurements(readFileSync(smFile(w, id)), id);
  assert.equal(v.ok, true, JSON.stringify(v.problem));
  assert.deepEqual(v.lines.slice(0, 2), two);
  assert.equal(v.lines.length, 3);
  assert.equal(v.records[2].seq, 3);
  // a longer chain at the remote-tracking ref that extends it: the longest chain is taken
  w = measureWorld();
  const three = chainLines(id, 1, { start: two, tag: "c" });
  setStateRef(w, HEADS_REF, [{ path: smPath(id), content: fileOf(two) }]);
  setStateRef(w, TRACK_REF, [{ path: smPath(id), content: fileOf(three) }]);
  r = measure(w, id, ["--point=build", `--now=${NOW124}`]);
  assert.match(r.out, /hydrated 3 record\(s\)/);
  assert.deepEqual(linesOf(readFileSync(smFile(w, id), "utf8")).slice(0, 3), three);
  // a local strict prefix is completed; a local file equal to the ref is just appended to
  w = measureWorld();
  mkdirSync(smFolder(w));
  writeFileSync(smFile(w, id), fileOf(two.slice(0, 1)));
  setStateRef(w, HEADS_REF, [{ path: smPath(id), content: fileOf(two) }]);
  r = measure(w, id, ["--point=build", `--now=${NOW124}`]);
  assert.match(r.out, /hydrated 2/);
  assert.deepEqual(linesOf(readFileSync(smFile(w, id), "utf8")).slice(0, 2), two);
  r = measure(w, id, ["--point=push-job", `--now=${NOW124}`]);
  assert.doesNotMatch(r.out, /hydrated|diverged/);
  assert.equal(linesOf(readFileSync(smFile(w, id), "utf8")).length, 4);
  // local divergence: the local file is kept and appended to
  w = measureWorld();
  mkdirSync(smFolder(w));
  const local = fileOf(chainLines(id, 2, { tag: "local" }));
  writeFileSync(smFile(w, id), local);
  setStateRef(w, HEADS_REF, [{ path: smPath(id), content: fileOf(two) }]);
  r = measure(w, id, ["--point=build", `--now=${NOW124}`]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /diverged/);
  assert.ok(readFileSync(smFile(w, id), "utf8").startsWith(local));
  assert.equal(linesOf(readFileSync(smFile(w, id), "utf8")).length, 3);
  // the two refs diverge: no hydration, a fresh chain
  w = measureWorld();
  setStateRef(w, HEADS_REF, [{ path: smPath(id), content: fileOf(two) }]);
  setStateRef(w, TRACK_REF, [{ path: smPath(id), content: fileOf(chainLines(id, 3, { tag: "other" })) }]);
  r = measure(w, id, ["--point=build", `--now=${NOW124}`]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /diverged/);
  assert.doesNotMatch(r.out, /hydrated/);
  v = validateMeasurements(readFileSync(smFile(w, id)), id);
  assert.equal(v.ok, true);
  assert.deepEqual(v.records.map((x) => x.seq), [1]);
});

test("job 124 AC13: forged, symlinked, oversized, executable, tree and other-id entries at a state ref are ignored", () => {
  const id = "401-m";
  const two = chainLines(id, 2);
  const withLast = (fn) => { const e = JSON.parse(two[1]); fn(e); return fileOf([two[0], JSON.stringify(e)]); };
  const forged = {
    "unknown key": [{ path: smPath(id), content: withLast((e) => { e.note = "ghp_FORGED"; }) }],
    "free text in a field": [{ path: smPath(id), content: withLast((e) => { e.head = "ghp_FORGED owner@example.com"; }) }],
    "free text in a code": [{ path: smPath(id), content: withLast((e) => { e.reasonCodes = ["ghp_FORGED"]; }) }],
    "symlink entry": [{ path: smPath(id), mode: "120000", content: fileOf(two) }],
    "executable entry": [{ path: smPath(id), mode: "100755", content: fileOf(two) }],
    "tree entry": [{ path: `${smPath(id)}/x`, content: fileOf(two) }],
    "oversized blob": [{ path: smPath(id), content: fileOf(two) + "a".repeat(MAX_FILE) }],
    "other job id": [{ path: smPath(id), content: fileOf(chainLines("402-other", 2)) }],
    "broken chain": [{ path: smPath(id), content: fileOf([two[1]]) }],
  };
  for (const [label, entries] of Object.entries(forged)) {
    for (const ref of [HEADS_REF, TRACK_REF]) {
      const w = measureWorld();
      setStateRef(w, ref, entries);
      const r = measure(w, id, ["--point=build", `--now=${NOW124}`]);
      assert.equal(r.code, 0, `${label}: ${r.err}`);
      assert.doesNotMatch(r.out, /hydrated|diverged/, label);
      const text = readFileSync(smFile(w, id), "utf8");
      assert.ok(!text.includes("ghp_") && !text.includes(two[0]), label);
      const v = validateMeasurements(text, id);
      assert.equal(v.ok, true, label);
      assert.deepEqual(v.records.map((x) => x.seq), [1], `${label}: nothing written from the ref`);
    }
  }
});

test("job 124 AC13: a symlink at the final path is never written through; a failed rename leaves no temp file", () => {
  const id = "401-m";
  const w = measureWorld();
  mkdirSync(smFolder(w));
  const outside = join(w.root, "outside.jsonl");
  writeFileSync(outside, "");
  symlinkSync(outside, smFile(w, id));
  setStateRef(w, HEADS_REF, [{ path: smPath(id), content: fileOf(chainLines(id, 2)) }]);
  const before = treeHash(w.root);
  const r = P(w, ["measure", id, "--point=build", `--now=${NOW124}`]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /TAMPERED: line 0 \(not a regular file\)/);
  assert.deepEqual(treeHash(w.root), before, "nothing written");
  assert.equal(readFileSync(outside, "utf8"), "");
  assert.equal(lstatSync(smFile(w, id)).isSymbolicLink(), true);
  assert.deepEqual(tmpFiles(w), []);
  // a symlinked measurement folder is refused before anything runs
  const w2 = measureWorld();
  mkdirSync(join(w2.root, "elsewhere"));
  symlinkSync(join(w2.root, "elsewhere"), smFolder(w2));
  const b2 = treeHash(w2.root);
  const r2 = P(w2, ["measure", id, "--point=build", `--now=${NOW124}`]);
  assert.equal(r2.code, 2, r2.out + r2.err);
  assert.match(r2.err, /not a plain directory/);
  assert.deepEqual(treeHash(w2.root), b2);
  // forced rename failure (the target is a non-empty directory): the temp file is removed
  const dir = tempDir("policy-sm-");
  mkdirSync(join(dir, "x.jsonl"));
  writeFileSync(join(dir, "x.jsonl", "keep"), "k");
  assert.throws(() => replaceMeasurementFile(dir, join(dir, "x.jsonl"), "data\n"));
  assert.deepEqual(readdirSync(dir), ["x.jsonl"]);
  assert.deepEqual(readdirSync(join(dir, "x.jsonl")), ["keep"]);
  assert.throws(() => replaceMeasurementFile(dir, join(dir, "sub", "y.jsonl"), "data\n"), /direct child/);
  replaceMeasurementFile(dir, join(dir, "z.jsonl"), "data\n");
  assert.deepEqual(readdirSync(dir).sort(), ["x.jsonl", "z.jsonl"]);
});

test("job 124 AC14: push-state, deploy and other points, a non-strict --now and bad ids exit 2 with nothing written", () => {
  const w = measureWorld();
  const before = treeHash(w.root);
  const bad = [["--point=push-state"], ["--point=deploy-production"], ["--point=deploy-staging"], ["--point=owner-op"], ["--point="], ["--point=BUILD"], [],
    ["--point=build", "--now=2026-11-15"], ["--point=build", "--now=2026-11-15T00:00:00+01:00"], ["--point=build", "--now=2026-11-15T00:00:00"],
    ["--point=build", "--now=now"], ["--point=build", "--extra=1"], ["--point=build", "--point=merge"]];
  for (const args of bad) {
    const r = P(w, ["measure", "401-m", ...args]);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.out}${r.err}`);
  }
  for (const id of ["x".repeat(49), "../401-m", "-o", "..", "a/b"]) assert.equal(P(w, ["measure", id, "--point=build"]).code, 2, id);
  assert.equal(P(w, ["measure", "999-not-on-board", "--point=build"]).code, 2);
  assert.equal(P(w, ["measurements", "../x"]).code, 2);
  assert.deepEqual(treeHash(w.root), before, "nothing written");
});

test("job 124 AC15: shadow never writes to factory/shadow-measurements/", () => {
  const w = measureWorld();
  mkdirSync(smFolder(w));
  writeFileSync(smFile(w, "401-m"), fileOf(chainLines("401-m", 1)));
  const before = readdirSync(smFolder(w)), bytes = readFileSync(smFile(w, "401-m"));
  for (const point of ["build", "push-job", "push-state"]) assert.equal(P(w, ["shadow", "401-m", `--point=${point}`, `--now=${NOW124}`]).code, 0);
  assert.deepEqual(readdirSync(smFolder(w)), before);
  assert.deepEqual(readFileSync(smFile(w, "401-m")), bytes);
  assert.equal(replayAudit(readFileSync(logOf(w, "401-m"), "utf8")).entries.length, 3);
});

test("job 124 AC8: gate, merge-gate, prepare-push <id> and prepare-push state are identical with and without measurement files", () => {
  const w = gateWorld();
  const run = () => {
    const out = {};
    for (const id of GATE_IDS) for (const cmd of ["gate", "merge-gate", "prepare-push"]) { const r = F(w, [cmd, id]); out[`${cmd} ${id}`] = { code: r.code, out: r.out }; }
    const s = F(w, ["prepare-push", "state"]);
    out["prepare-push state"] = { code: s.code, out: s.out };
    return out;
  };
  const none = run();
  assert.equal(none["gate 202-crit-open"].code, 1);
  assert.equal(none["gate 201-crit-approved"].code, 0);
  mkdirSync(smFolder(w));
  for (const id of GATE_IDS) writeFileSync(smFile(w, id), fileOf(chainLines(id, 3, { decision: "AUTO", point: "merge" })));
  assert.equal(validateMeasurements(readFileSync(smFile(w, "202-crit-open")), "202-crit-open").ok, true);
  const withValid = run();
  assert.deepEqual(withValid, none);
  writeFileSync(smFile(w, "202-crit-open"), "{\"decision\":\"AUTO\",\"tampered\":true}\n");
  writeFileSync(smFile(w, "205-changes"), Buffer.alloc(MAX_FILE + 10, 0x61));
  writeFileSync(smFile(w, "203-low"), fileOf(chainLines("203-low", 2, { decision: "NEVER" })));
  writeFileSync(join(smFolder(w), "zz-auto.jsonl"), fileOf(chainLines("zz-auto", 5, { decision: "AUTO" })));
  assert.deepEqual(run(), none);
});

test("job 124: static scan of the measurement section (read-only ls-tree/cat-file on constant refs, writes only in its writers, no env, no HERE)", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const sec = JOB124_SECTION.exec(src)[0];
  for (const banned of ["node:http", "node:https", "node:net", "fetch(", "shell:", "execSync", "execFile", "spawn(", "fork(", "process.env", "HERE", "ROOT",
    "policy-shadow", "writeShadowLine", "env.board", "loadBoard", "writeBoard", "conflicts", "update-ref", "hash-object", "\"push\"", "\"fetch\"", "\"commit"]) {
    assert.ok(!sec.includes(banned), `section contains ${banned}`);
  }
  const spawns = [...sec.matchAll(/spawnSync\(([^,]+),\s*(\[[^\]]*\])/g)];
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0][1], '"git"');
  assert.equal(spawns[0][2], '["-C", repo, ...args]');
  const gitArgs = [...sec.matchAll(/gitRead\(repo, (\[[^\]]*\])/g)].map((m) => m[1]);
  assert.deepEqual(gitArgs, ['["ls-tree", "-z", ref, "--end-of-options", "--", path]', '["cat-file", "-s", "--end-of-options", blobSha]',
    '["cat-file", "blob", "--end-of-options", blobSha]']);
  assert.ok(sec.includes(String.raw`const m = /^(\d{6}) ([a-z]+) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]*)$/.exec(entries[0]);`), "the blob sha is hex before cat-file sees it");
  assert.match(sec, /export const MEASURE_REFS = \["refs\/heads\/claude\/factory-state", "refs\/factory\/remote\/claude\/factory-state"\];/);
  assert.match(sec, /if \(!MEASURE_REFS\.includes\(ref\)\) return null;/);
  // writes only in replaceMeasurementFile, appendMeasurementLine and ensureMeasureDir
  const fns = ["replaceMeasurementFile", "appendMeasurementLine", "ensureMeasureDir", "readMeasurementFile"].map((n) => extractDecl(src, n));
  let rest = sec;
  for (const f of fns) { assert.ok(f, "writer found"); rest = rest.replace(f, ""); }
  for (const api of ["writeFileSync", "appendFileSync", "writeSync(", "openSync(", "mkdirSync(", "renameSync", "rmSync", "unlinkSync", "copyFileSync", "symlinkSync", "truncate"]) {
    assert.ok(!rest.includes(api), `${api} outside the measurement writers`);
  }
  assert.match(fns[0], /O_WRONLY \| constants\.O_CREAT \| constants\.O_EXCL \| constants\.O_NOFOLLOW/);
  assert.match(fns[0], /randomBytes\(/);
  assert.match(fns[0], /finally \{\n\s+if \(!renamed\) rmSync\(tmp, \{ force: true \}\);/);
  assert.match(fns[1], /O_APPEND \| constants\.O_CREAT \| constants\.O_NOFOLLOW/);
  assert.match(fns[3], /openSync\(p, constants\.O_RDONLY \| constants\.O_NOFOLLOW\)/);
  assert.ok(!fns[3].includes("writeSync") && !fns[3].includes("O_WRONLY"));
  assert.match(sec, /const factoryDir = resolve\(env\.repo, "factory"\);/);
  // the FA3 contract outside the section is kept (the existing scans run on it)
  assert.match(src, /function cmdShadow\(id, rest\) \{\n {2}runShadow\(id, rest\);\n {2}return 0;\n\}/);
  assert.equal(extractDecl(src, "appendEntry"), extractDecl(g(ROOT, "show", `${MERGE_BASE_124}:factory/policy.mjs`).out, "appendEntry"));
});

test("job 124: README documents measure, measurements, the record schema, non-evidential status and restore", () => {
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  for (const s of ["node factory/policy.mjs measure <id>", "node factory/policy.mjs measurements <id>", "factory/shadow-measurements/<id>.jsonl",
    "nonEvidential", NON_EVIDENTIAL, "restore never reads", "Part C", ...MEASUREMENT_KEYS.map((k) => `\`${k}\``)]) {
    assert.ok(readme.includes(s), `README is missing ${JSON.stringify(s)}`);
  }
});
