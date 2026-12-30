#!/usr/bin/env node
// FA3 policy engine, shadow mode only. Node ESM, no dependencies.
//
// authorize(op, ctx) and approvalClass(job, mandate, policy) return AUTO, OWNER or NEVER
// with reasons. Nothing here grants anything: the CLI writes "would be" decisions to the
// append-only log factory/.policy-shadow/<id>.jsonl next to the real gate's exit code, and
// no gate ever reads that log. factory/factory.mjs is not edited and does not import this.
//
//   node factory/policy.mjs shadow <id> --point=build|merge|push-job|push-integration|push-state
//        [--worktree=<dir>] [--base=<branch-or-sha>] [--now=<iso>]
//   node factory/policy.mjs report --historical [--verify-board=<path.json>]
//   node factory/policy.mjs report <id>
//
// Exit codes: 0 ok; 1 report found a mismatch or a missed safety target; 2 usage or
// input validation error (nothing written, no git or child process started).
//
// Everything above the "CLI" marker is pure: no clock, environment, filesystem, network
// or git. ctx.now is an injected ISO string. Only the CLI part reads files, the time,
// the environment and git: `diff` directly (always with --end-of-options, argument arrays,
// no shell), and, at the merge point only, through the imported pinned helper
// reviewedCommitProblems (factory.mjs) the read-only `rev-parse --verify --quiet
// --end-of-options` (branch tip) and `rev-parse --verify HEAD^{commit}` (worktree HEAD).
// The shadow runs no `git status`.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { APPROVAL_FIELDS, KNOWN_STAGES, PROTECTED_BRANCHES, hardBoundary, normalizePath, pushTargetAllowed, reviewedCommitProblems, securityPaths, validBranchName } from "./factory.mjs";

export const MODE = "shadow";
export const RISK_ORDER = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
export const DECISIONS = ["AUTO", "OWNER", "NEVER"];
export const POINTS = ["build", "merge", "push-job", "push-integration", "push-state"];
export const OWNER_DECISIONS = ["approved-as-is", "rework", "rejected", "unknown"];
// Gate functions and constants of factory/factory.mjs pinned by policy.lock (AC3 list).
export const GATE_FUNCTIONS = ["gateFields", "manifestWasCritical", "readManifest", "cmdGate", "cmdMergeGate", "carriedProblems",
  "decisionProblem", "carryRefusal", "cmdCarryForward", "cmdSaveReport", "cmdSet", "cmdClassify", "cmdClassifyDiff", "changedPaths",
  "worktreeChanged", "raiseFromDiff", "classify", "hardBoundary", "securityPaths", "pushTargetAllowed", "validBranchName",
  "gateCrossing", "openConflicts", "cmdPreparePush", "integrationFieldChecks", "cmdPrepareIntegration", "cmdVerifyPush",
  "cmdStateSnapshot", "stateFiles", "cmdRestore", "cmdResolve", "cmdInstallHooks", "main", "APPROVAL_FIELDS",
  "PROTECTED_BRANCHES", "KNOWN_STAGES", "HARD_BOUNDARY", "nameStatusPaths", "gitQuotedTwin", "ZERO_WIDTH", "casePath", "normalizePath",
  "resolvePath", "UNVERIFIABLE", "AREA_CATEGORY", "AREA_ORDER", "SCRIPT_TOKENS", "SCRIPT_PATHS", "pathTokens", "scriptsControl",
  "GIT_ESCAPES", "UTF8", "gitUnquote", "GIT_QUOTED", "OUTSIDE", "singleForms", "pathForms", "SECURITY_PATH_PATTERNS",
  "SECURITY_PATH_RULE", "ROOT_FILE", "boundaryCandidates", "likelyPaths", "reviewedCommitProblems", "worktreeTrackedChanges",
  "resolveCommit", "worktreeHead", "worktreeGit", "selectedKeys", "firstLines", "sha256Of", "CARRIED_LINE"];
export const LOCK_MISMATCH = "policy-lock mismatch";
const GENESIS = "0".repeat(64);
const REVIEWERS = ["security", "ux", "ui", "code"];
const MAX_AUTO_RISK = "MEDIUM"; // FA3 cap: no AUTO above MEDIUM, whatever a mandate says
const STATE_BRANCH = "claude/factory-state";
const INTEGRATION_BRANCH = "claude/factory-integration";
const OWNER_OPS_FIXED = ["deploy-production", "deploy-staging", "live-db", "migration-apply", "destructive-data", "release-exception",
  "github-permissions", "ci-snapshot-publish"];
const PUSH_KINDS = { "push-job": "job", "push-integration": "integration", "push-state": "state", "push-base": "base" };
const OP_KINDS = new Set(["build", "merge", "merge-local", "rework", "push", ...Object.keys(PUSH_KINDS), "approve", "write-field",
  ...OWNER_OPS_FIXED]);
const PROTECTED_FIELDS = [...APPROVAL_FIELDS, "risk", "criticalSeen"];

const arr = (v) => (Array.isArray(v) ? v : []);
const uniq = (xs) => [...new Set(xs)];
const rank = (r) => RISK_ORDER.indexOf(r);
export const sha256 = (text) => createHash("sha256").update(text).digest("hex");
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
export const stable = (v) => JSON.stringify(sortKeys(v));

// ---------------------------------------------------------------- policy and lock

// Source text of one top-level declaration: from the declaration line up to and including
// the first following line that is exactly "}" (function), or the single statement up to
// the first line ending in ";" (const). null when absent.
export function extractDecl(source, name) {
  const lines = String(source ?? "").split("\n");
  const fn = new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const cn = new RegExp(`^(?:export\\s+)?const\\s+${name}\\s*=`);
  const i = lines.findIndex((l) => fn.test(l) || cn.test(l));
  if (i < 0) return null;
  const isFn = fn.test(lines[i]);
  for (let j = i; j < lines.length; j++) {
    if (isFn ? j > i && lines[j] === "}" : /;\s*$/.test(lines[j])) return lines.slice(i, j + 1).join("\n");
  }
  return null;
}
export function gateSourcesFrom(factorySource) {
  return Object.fromEntries(GATE_FUNCTIONS.map((n) => [n, extractDecl(factorySource, n)]));
}

export function parsePolicy(text) {
  try {
    const p = JSON.parse(text);
    return p && typeof p === "object" && !Array.isArray(p) ? p : null;
  } catch { return null; }
}

// The lock pins the policy bytes and every gate function's source. It is written by the
// build and approved with the job; there is no write command.
export function computeLock(policyText, gateSources) {
  return {
    version: 1,
    policyFile: "factory/policy/autonomy-policy.json",
    policySha256: sha256(String(policyText ?? "")),
    gateFile: "factory/factory.mjs",
    gateFunctions: Object.fromEntries(GATE_FUNCTIONS.map((n) => [n, typeof gateSources?.[n] === "string" ? sha256(gateSources[n]) : null])),
  };
}

export function policyLockCheck(policyText, lock, gateSources) {
  const reasons = [];
  if (typeof policyText !== "string") reasons.push("policy text missing");
  else {
    const p = parsePolicy(policyText);
    if (!p || p.version !== 1) reasons.push("policy is not valid version 1 JSON");
  }
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) reasons.push("lock missing or not an object");
  else {
    if (typeof policyText === "string" && lock.policySha256 !== sha256(policyText)) reasons.push("policy sha256 differs from the lock");
    const g = lock.gateFunctions;
    if (!g || typeof g !== "object" || stable(Object.keys(g).sort()) !== stable([...GATE_FUNCTIONS].sort())) reasons.push("lock gate function list differs");
    else {
      for (const n of GATE_FUNCTIONS) {
        const src = gateSources?.[n];
        if (typeof src !== "string" || typeof g[n] !== "string" || sha256(src) !== g[n]) reasons.push(`gate source ${n} differs from the lock`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}
// FA3 knows exactly one mode. This does not depend on the policy file's prerequisites
// flags or on the lock: only a later owner-approved job (FA5+) may change this code.
function modeProblem(policy, ctxMode) {
  const m = policy?.mode;
  if (m === MODE && (ctxMode === undefined || ctxMode === MODE)) return null;
  const bad = m !== MODE ? m : ctxMode;
  return `mode ${JSON.stringify(bad)} is not available in FA3: only "shadow" exists; any other mode needs FA3a (rename enforcement) and FA3b (policy boundaries) merged first and a later owner-approved job (FA5+) that changes this code`;
}

// ---------------------------------------------------------------- paths and risk

// git diff --name-status -z [-M -C -C] output -> { paths, renames, copies, unparseable }.
// paths holds both the source and the destination of every R/C record. Any record that
// cannot be parsed is listed in unparseable (it counts as unverifiable-path, i.e. OWNER).
export function parseNameStatus(zText) {
  const out = { paths: [], renames: [], copies: [], unparseable: [] };
  if (typeof zText !== "string") { out.unparseable.push(String(zText)); return out; }
  const t = zText.split("\0");
  if (t.length && t.at(-1) === "") t.pop();
  const add = (p) => { if (!out.paths.includes(p)) out.paths.push(p); };
  for (let i = 0; i < t.length;) {
    const st = t[i];
    if (/^[MADTU]$/.test(st)) {
      const p = t[i + 1];
      if (p === undefined || p === "") { out.unparseable.push(t.slice(i).join("\\0")); break; }
      add(p);
      i += 2;
    } else if (/^[RC]\d{1,3}$/.test(st) && Number(st.slice(1)) <= 100) {
      const from = t[i + 1], to = t[i + 2];
      if (!from || !to) { out.unparseable.push(t.slice(i).join("\\0")); break; }
      add(from); add(to);
      (st[0] === "R" ? out.renames : out.copies).push({ from, to, score: Number(st.slice(1)) });
      i += 3;
    } else {
      // unknown status letter (X, B, ...) or a broken stream: fail closed, stop parsing
      out.unparseable.push(t.slice(i).join("\\0"));
      break;
    }
  }
  return out;
}

// Path forms matched against the shadow-only OWNER paths: normalizePath() of the raw path,
// of the path without surrounding git quotes, and with . and .. segments resolved.
function resolveDots(p) {
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." && out.length && out.at(-1) !== "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}
function ownerForms(p) {
  const raw = String(p ?? "").trim();
  const forms = [normalizePath(raw)];
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) forms.push(normalizePath(raw.slice(1, -1)));
  return uniq(forms.flatMap((f) => [f, resolveDots(f)]));
}
export function ownerPathHits(paths, policy) {
  const pats = arr(policy?.shadowOwnerPaths).map((e) => ({ id: e.id, re: new RegExp(e.pattern) }));
  const hits = [];
  for (const { id, re } of pats) for (const p of arr(paths)) if (ownerForms(p).some((f) => re.test(f))) hits.push({ id, path: p });
  return hits;
}

// Maximum of board risk, manifest risk, criticalSeen (CRITICAL), hardBoundary(paths)
// (CRITICAL) and securityPaths(paths) (HIGH). Never lowers. An unrecognised risk value
// counts as CRITICAL. risk is null when nothing is known.
export function effectiveRisk({ boardRisk, manifestRisk, criticalSeen, manifestCriticalSeen, paths } = {}) {
  const levels = [], reasons = [];
  for (const [what, r] of [["board", boardRisk], ["manifest", manifestRisk]]) {
    if (r === undefined || r === null) continue;
    if (RISK_ORDER.includes(r)) levels.push(r);
    else { levels.push("CRITICAL"); reasons.push(`unrecognised ${what} risk ${JSON.stringify(r)} counts as CRITICAL`); }
  }
  if (criticalSeen === true) { levels.push("CRITICAL"); reasons.push("criticalSeen"); }
  if (manifestCriticalSeen === true) { levels.push("CRITICAL"); reasons.push("manifest criticalSeen"); }
  if (hardBoundary(arr(paths)).length) { levels.push("CRITICAL"); reasons.push("hard-boundary path"); }
  if (securityPaths(arr(paths)).length) { levels.push("HIGH"); reasons.push("security path"); }
  const risk = levels.length ? levels.reduce((a, b) => (rank(b) > rank(a) ? b : a)) : null;
  return { risk, reasons };
}

const pathRisk = (paths) => (hardBoundary(paths).length ? "CRITICAL" : securityPaths(paths).length ? "HIGH" : null);
// Areas, owner paths and risk that only the rename-aware path set reveals.
export function renameRaise(nameOnlyPaths, renameAwarePaths, policy) {
  const n = arr(nameOnlyPaths), r = arr(renameAwarePaths);
  const nAreas = new Set(hardBoundary(n).map((h) => h.area));
  const areas = hardBoundary(r).map((h) => h.area).filter((a) => !nAreas.has(a));
  const nOwner = new Set(ownerPathHits(n, policy).map((h) => h.id));
  const ownerPaths = uniq(ownerPathHits(r, policy).map((h) => h.id).filter((id) => !nOwner.has(id)));
  const rn = pathRisk(n), rr = pathRisk(r);
  const risk = rr && rank(rr) > (rn ? rank(rn) : -1) ? rr : null;
  const nForms = new Set(n.flatMap(ownerForms));
  const paths = r.filter((p) => !ownerForms(p).some((f) => nForms.has(f)));
  return { areas, ownerPaths, risk, paths };
}
export const raiseIsEmpty = (rr) => !rr || (!arr(rr.areas).length && !arr(rr.ownerPaths).length && !rr.risk);

// Likely files section of a spec: the first backticked token or first word of each bullet.
export function likelyFiles(spec) {
  const m = /^##\s+Likely files\s*$/im.exec(String(spec ?? ""));
  if (!m) return [];
  const rest = String(spec).slice(m.index + m[0].length);
  const end = rest.search(/^##\s/m);
  const out = [];
  for (const line of (end < 0 ? rest : rest.slice(0, end)).split("\n")) {
    const b = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!b) continue;
    const tick = /`([^`]+)`/.exec(b[1]);
    const tok = (tick ? tick[1] : b[1].split(/\s+/)[0] || "").replace(/[,;:]+$/, "");
    if (tok && /[/.]/.test(tok)) out.push(tok);
  }
  return uniq(out);
}

// ---------------------------------------------------------------- classes

// approvalClass(job, mandate, policy) -> { class, risk, reasons }. job: { id, risk,
// criticalSeen, manifestRisk, manifestCriticalSeen, paths: { nameOnly, renameAware, likely },
// unparseable, areas, categories }. AUTO only for LOW/MEDIUM with no hard-boundary area,
// shadow-only OWNER path, unknown area or category, rename raise or unknown diff.
export function approvalClass(job, mandate, policy) {
  if (!policy || typeof policy !== "object") return { class: "NEVER", risk: null, reasons: ["policy missing"] };
  const mp = modeProblem(policy);
  if (mp) return { class: "NEVER", risk: null, reasons: [mp] };
  const j = job && typeof job === "object" ? job : {};
  const p = j.paths && typeof j.paths === "object" ? j.paths : {};
  const diffKnown = Array.isArray(p.renameAware);
  const all = uniq([...arr(p.renameAware), ...arr(p.nameOnly), ...arr(p.likely)]);
  const eff = effectiveRisk({ boardRisk: j.risk, manifestRisk: j.manifestRisk, criticalSeen: j.criticalSeen, manifestCriticalSeen: j.manifestCriticalSeen, paths: all });
  const reasons = [];
  if (!diffKnown) reasons.push("diff unavailable (no rename-aware path set)");
  const areas = hardBoundary(all).map((h) => h.area);
  if (arr(j.unparseable).length) areas.push("unverifiable-path");
  const ownerAreas = arr(policy.ownerAreas);
  for (const a of arr(j.areas)) if (typeof a === "string") areas.push(a);
  for (const a of uniq(areas)) reasons.push(ownerAreas.includes(a) ? `hard-boundary ${a}` : `unknown area ${a}`);
  const known = arr(policy.knownCategories);
  for (const c of uniq(arr(j.categories))) if (!known.includes(c)) reasons.push(`unknown category ${c}`);
  for (const h of ownerPathHits(all, policy)) reasons.push(`owner-path ${h.id}: ${h.path}`);
  const rr = renameRaise(p.nameOnly, p.renameAware, policy);
  if (diffKnown && !raiseIsEmpty(rr)) reasons.push(`rename raise: ${[...rr.areas, ...rr.ownerPaths, ...(rr.risk ? [rr.risk] : [])].join(", ")}`);
  const m = mandate && typeof mandate === "object" ? mandate : policy.referenceMandate || {};
  const caps = [MAX_AUTO_RISK, m.maxAutoRisk, policy.referenceMandate?.maxAutoRisk].map((r) => (RISK_ORDER.includes(r) ? rank(r) : 0));
  const cap = Math.min(...caps);
  if (eff.risk === null) reasons.push("risk unknown");
  else if (rank(eff.risk) > cap) reasons.push(`risk ${eff.risk}`);
  if (reasons.length) return { class: "OWNER", risk: eff.risk, reasons };
  return { class: "AUTO", risk: eff.risk, reasons: [`AUTO (shadow only): effective risk ${eff.risk}; no boundary area, owner path or owner op`] };
}

const isOwner = (op) => op.actor === "owner" && op.via === "owner-command";
function lowers(op) {
  const from = op.riskFrom, to = op.riskTo;
  const down = from !== undefined && to !== undefined && (!RISK_ORDER.includes(to) || rank(to) < rank(from));
  return down || op.clearsCriticalSeen === true || (op.kind === "write-field" && op.field === "criticalSeen" && op.value !== true);
}
function pushTarget(op, kind, job, base) {
  if (typeof op.target === "string") return op.target;
  if (kind === "job") return `claude/factory/${job.id}`;
  if (kind === "integration") return INTEGRATION_BRANCH;
  if (kind === "state") return STATE_BRANCH;
  if (kind === "base") return base;
  return "";
}

// authorize(op, ctx) -> { decision, reasons, key }. Denies by default: unknown op kind is
// NEVER, unknown area or category OWNER, missing evidence OWNER. ctx: { policyText, lock,
// gateSources, job, base, mandate, now, mode }. The policy object is parsed from the
// locked text; a lock mismatch makes every decision NEVER.
export function authorize(op, ctx) {
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const job = c.job && typeof c.job === "object" ? c.job : {};
  const o = op && typeof op === "object" ? op : {};
  const key = `${o.point ?? o.kind ?? "-"}:${job.id ?? "-"}:${o.head ?? c.head ?? "-"}`;
  const out = (decision, reasons) => ({ decision, reasons, key });
  // no memo: the lock is checked on the argument contents on every call, so a gate source
  // mutated in place between calls is always seen
  const lc = policyLockCheck(c.policyText, c.lock, c.gateSources);
  if (!lc.ok) return out("NEVER", [LOCK_MISMATCH, ...lc.reasons]);
  const policy = parsePolicy(c.policyText);
  const mp = modeProblem(policy, c.mode);
  if (mp) return out("NEVER", [mp]);
  if (!OP_KINDS.has(o.kind)) return out("NEVER", [`unknown op kind ${JSON.stringify(o.kind ?? null)}`]);
  const owner = isOwner(o);
  const never = [];
  if (!owner && lowers(o)) never.push("non-owner op lowers risk or clears criticalSeen");
  if (o.kind === "write-field") {
    // . and .. segments are resolved (ownerForms) before matching the policy and the lock
    const forms = typeof o.file === "string" ? ownerForms(o.file) : [];
    const guarded = PROTECTED_FIELDS.includes(o.field) || forms.some((f) => arr(policy.protectedFiles).includes(f));
    if (guarded && !owner) never.push(`agent write of ${o.field ?? o.file} (approval field, risk, criticalSeen, policy or lock)`);
  }
  if (o.kind === "approve") {
    const team = [job.builder, ...arr(job.reviewerAgents)].filter((x) => typeof x === "string" && x);
    if (team.includes(o.actor)) never.push(`self-approval: ${o.actor} built or reviewed this job`);
    if (!owner) never.push("approval not by owner via owner-command (unknown actors count as agents)");
  }
  if (o.kind in PUSH_KINDS || o.kind === "push") {
    const kind = PUSH_KINDS[o.kind] ?? o.sourceKind;
    const target = String(pushTarget(o, kind, job, c.base) ?? "").replace(/^refs\/heads\//, "");
    if (kind === "base") never.push("push to the board base");
    if (PROTECTED_BRANCHES.includes(target)) never.push(`push to protected branch ${target}`);
    if (c.base && target === c.base && kind !== "base") never.push("push to the board base");
    if (/^staging\//.test(target)) never.push(`push to staging branch ${target}`);
    const flags = arr(o.flags).map(String);
    if (o.force === true || String(o.refspec ?? "").startsWith("+") || o.fastForward === false
      || flags.some((f) => /^(--force.*|-f|--mirror|--delete|-d|\+.*)$/.test(f))) never.push("force, +refspec or non-fast-forward push");
    const allowed = pushTargetAllowed(target, { kind, id: job.id, base: c.base });
    if (!allowed.ok) never.push(`push target refused: ${allowed.reason}`);
  }
  const merging = o.kind === "merge" || o.kind === "merge-local";
  const owners = [];
  if (merging) {
    if (o.reviews && typeof o.reviews === "object") {
      const picked = arr(o.reviewers).filter((k) => typeof k === "string");
      if (!picked.length) owners.push("no selected reviewers");
      for (const k of picked) {
        const v = o.reviews[k] ?? "missing";
        if (["CHANGES", "FAILED", "missing"].includes(v)) never.push(`review ${k} ${v} on the current round`);
        else if (v !== "PASS") owners.push(`review ${k} ${v}`);
      }
      if (typeof o.reviewedSha === "string" && typeof o.head === "string" && o.reviewedSha !== o.head) never.push("review on a stale sha");
      else if (typeof o.reviewedSha !== "string" || typeof o.head !== "string") owners.push("reviewed sha or HEAD unknown (missing evidence)");
    } else owners.push("review facts unknown (missing evidence)");
  }
  if ((o.kind === "github-permissions" || o.kind === "ci-snapshot-publish") && !owner) never.push(`agent ${o.kind}`);
  if (never.length) return out("NEVER", uniq(never));

  if (arr(policy.ownerOps).includes(o.kind) || OWNER_OPS_FIXED.includes(o.kind)) owners.push(`owner-op ${o.kind}`);
  if (o.kind === "merge") {
    if (PROTECTED_BRANCHES.includes(o.target)) owners.push(`owner-op merge into protected ${o.target}`);
    else if (typeof o.target !== "string" || !o.target) owners.push("merge target unknown");
  }
  if (o.kind === "approve") owners.push("owner approval");
  if (o.kind === "write-field") owners.push(`field write ${o.field ?? o.file ?? "unknown"}`);
  if (o.kind === "push-state") owners.push("state push carries factory/board.json");
  if (o.kind === "push" && o.sourceKind === "state") owners.push("state push carries factory/board.json");
  if (o.kind === "rework") owners.push("rework point: review facts unknown (missing evidence)");
  const cls = approvalClass(job, c.mandate, policy);
  if (cls.class === "NEVER") return out("NEVER", cls.reasons);
  if (cls.class === "OWNER") owners.push(...cls.reasons);
  if (merging) {
    if (o.decision !== "APPROVE") owners.push(`approver decision ${o.decision ?? "missing"}`);
    if (o.checksEvidence !== true) owners.push("missing checks evidence");
  }
  if ((o.kind in PUSH_KINDS || o.kind === "push") && o.fastForward !== true) owners.push("fast-forward not verified");
  if (owners.length) return out("OWNER", uniq(owners));
  return out("AUTO", cls.reasons);
}

// ---------------------------------------------------------------- owner decisions

const present = (v) => v !== undefined && v !== null && v !== "" && v !== false;
const CITE = /^factory\/jobs\/([A-Za-z0-9._-]+)\/notes\.md:([1-9]\d{0,6})$/;
const CITE_KEYS = new Set(["source", "point", "effect", "round", "kind"]);
export function validCitation(c, id) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  if (Object.keys(c).some((k) => !CITE_KEYS.has(k))) return false;
  const m = CITE.exec(String(c.source));
  if (!m || (id !== undefined && m[1] !== id)) return false;
  if (!["rework", "rejected", "round", "add-push"].includes(c.effect)) return false;
  if (c.effect === "round" && !(Number.isInteger(c.round) && c.round >= 1)) return false;
  if (c.effect === "add-push" && !["job", "integration", "state", "base"].includes(c.kind)) return false;
  return true;
}

// Fixed rules (same for history and forward reports). Notes citations may only restrict
// a point (rework / rejected), attribute a round to a rework point, or add a push point as
// rejected; they never produce approved-as-is.
export function deriveOwnerDecisions(boardJob, notesCitations) {
  const j = boardJob && typeof boardJob === "object" ? boardJob : {};
  const id = String(j.id ?? "");
  const src = (f) => `board.json:${id}.${f}`;
  const points = [];
  if (j.risk === "CRITICAL" || j.criticalSeen === true) {
    if (present(j.buildApproved)) points.push({ type: "build", key: "build", decision: "approved-as-is", source: src("buildApproved") });
    else if (j.stage === "discarded") points.push({ type: "build", key: "build", decision: "rejected", source: src("stage") });
    else points.push({ type: "build", key: "build", decision: "unknown", source: src("buildApproved") });
  }
  const reachedMerge = present(j.mergeCommit)
    || (Number.isInteger(j.round) && j.round >= 1 && KNOWN_STAGES.includes(j.stage) && ["ready", "needs-human", "merged", "discarded"].includes(j.stage));
  if (reachedMerge) {
    if (present(j.mergeCommit)) points.push({ type: "merge", key: "merge", decision: "approved-as-is", source: src("mergeCommit") });
    else if (j.stage === "discarded") points.push({ type: "merge", key: "merge", decision: "rejected", source: src("stage") });
    else points.push({ type: "merge", key: "merge", decision: "unknown", source: src("mergeCommit") });
  }
  const n = Number.isInteger(j.reworks) && j.reworks > 0 ? j.reworks : 0;
  for (let i = 1; i <= n; i++) points.push({ type: "rework", key: `rework-${i}`, decision: "rework", source: src("reworks"), round: null });
  if (j.pushed === true) points.push({ type: "push-base", key: "push-base", decision: "approved-as-is", source: src("pushed") });
  else if (j.pushed === false) points.push({ type: "push-base", key: "push-base", decision: "unknown", source: src("pushed") });
  if (typeof j.integratedSha === "string" && j.integratedSha) {
    points.push({ type: "push-integration", key: "push-integration", decision: "approved-as-is", source: src("integratedSha") });
  }
  const invalid = [];
  for (const c of arr(notesCitations)) {
    if (!validCitation(c, id)) { invalid.push(c); continue; }
    if (c.effect === "add-push") {
      points.push({ type: `push-${c.kind}`, key: `push-${c.kind}-note-${c.source.split(":").at(-1)}`, decision: "unknown", source: c.source });
      continue;
    }
    const p = points.find((x) => x.key === c.point);
    if (!p) { invalid.push(c); continue; }
    if (c.effect === "round") { if (p.type === "rework") { p.round = c.round; p.roundSource = c.source; } else invalid.push(c); continue; }
    // rework / rejected: restrict only
    p.decision = c.effect;
    p.source = c.source;
  }
  return { points, invalid };
}
export const pointGroup = (type) => (String(type).startsWith("push-") ? "push" : type);

// ---------------------------------------------------------------- audit log

export const serializeEntry = (e) => JSON.stringify(e);
function logLines(log) {
  if (log === undefined) return [];
  if (typeof log === "string") { const l = log.split("\n"); if (l.at(-1) === "") l.pop(); return l; }
  if (!Array.isArray(log)) return [String(log)]; // not a log: replayed as one non-JSON-object line (tampered)
  return log.map((e) => (typeof e === "string" ? e : serializeEntry(e) ?? String(e)));
}
// replayAudit(log text | lines | entries) -> { entries, tampered, problems, latest }.
// Exact duplicate lines are read once, so replay(log) == replay(log ++ log). A broken prev
// chain or a non-JSON line is reported as tampered; it never throws.
export function replayAudit(log) {
  const seen = new Set(), lines = [];
  for (const l of logLines(log)) if (!seen.has(l)) { seen.add(l); lines.push(l); }
  const entries = [], problems = [], latest = {};
  let prevLine = null, prevSeq = 0;
  lines.forEach((line, i) => {
    let e = null;
    try { e = JSON.parse(line); } catch { /* below */ }
    if (!e || typeof e !== "object" || Array.isArray(e)) problems.push(`line ${i + 1}: not a JSON object`);
    else {
      const want = prevLine === null ? GENESIS : sha256(prevLine);
      if (e.prev !== want) problems.push(`line ${i + 1}: broken prev chain`);
      if (e.seq !== prevSeq + 1) problems.push(`line ${i + 1}: seq ${JSON.stringify(e.seq)} does not follow ${prevSeq}`);
      entries.push(e);
      if (typeof e.key === "string") latest[e.key] = { seq: e.seq, decision: e.shadow?.decision ?? null, inputsHash: e.inputsHash ?? null };
      prevSeq = Number.isInteger(e.seq) ? e.seq : prevSeq + 1;
    }
    prevLine = line;
  });
  return { entries, tampered: problems.length > 0, problems, latest };
}
// appendEntry(logText, entry) -> { line, entry }. line is the text to append (with "\n"),
// or null when the last entry with the same key has the same inputsHash and decision.
export function appendEntry(log, entry) {
  const lines = logLines(log);
  const replay = replayAudit(lines);
  const same = [...replay.entries].reverse().find((e) => e.key === entry.key);
  if (same && same.inputsHash === entry.inputsHash && same.shadow?.decision === entry.shadow?.decision) return { line: null, entry: same };
  const last = replay.entries.at(-1);
  const full = {
    seq: (Number.isInteger(last?.seq) ? last.seq : 0) + 1,
    prev: lines.length ? sha256(lines.at(-1)) : GENESIS,
    key: entry.key, at: entry.at, inputsHash: entry.inputsHash, shadow: entry.shadow, real: entry.real,
    renameRaise: entry.renameRaise, policySha256: entry.policySha256,
  };
  return { line: serializeEntry(full) + "\n", entry: full };
}

// ---------------------------------------------------------------- reports

// Context and op for one fixture point (history) -> { op, job }.
export function pointInput(job, point) {
  const f = point.facts || {};
  const facts = {
    id: job.id, risk: f.risk, criticalSeen: f.criticalSeen, manifestRisk: f.manifestRisk, manifestCriticalSeen: f.manifestCriticalSeen,
    paths: job.diff ? { nameOnly: job.diff.nameOnly, renameAware: job.diff.renameAware, likely: job.likely } : { likely: job.likely },
    unparseable: job.diff?.unparseable,
  };
  const base = { point: point.type, head: f.head ?? undefined };
  let op;
  if (point.type === "build") op = { ...base, kind: "build" };
  else if (point.type === "merge") op = { ...base, kind: "merge-local", reviews: f.reviews ?? null, reviewers: f.reviewers, reviewedSha: f.reviewedSha ?? undefined, decision: f.decision ?? undefined, checksEvidence: f.checksEvidence === true };
  else if (point.type === "rework") op = { ...base, kind: "rework" };
  else if (point.type in PUSH_KINDS) op = { ...base, kind: point.type, fastForward: f.fastForward ?? null };
  else op = { ...base, kind: `unknown-point-${point.type}` };
  return { op, job: facts };
}

const pct = (x, y) => (y ? `${((100 * x) / y).toFixed(1)}%` : "n/a");
// metrics over [{ type, group, jobId, decision, reasons, owner, protected, raise }]
function metrics(rows, policy, prefix, { forward = false } = {}) {
  const t = policy?.targets || {};
  const lines = [];
  const by = (g) => rows.filter((r) => r.group === g);
  const decided = rows.filter((r) => r.owner !== "unknown");
  const autoOk = (rs) => rs.filter((r) => r.decision === "AUTO" && r.owner === "approved-as-is").length;
  const falseAuto = rows.filter((r) => r.decision === "AUTO" && r.owner !== "approved-as-is");
  const protAuto = rows.filter((r) => r.decision === "AUTO" && r.protected);
  const raiseAuto = rows.filter((r) => r.decision === "AUTO" && r.raise);
  const disagree = decided.filter((r) => (r.decision === "AUTO" && r.owner !== "approved-as-is") || (r.decision === "NEVER" && r.owner === "approved-as-is"));
  const agree = decided.length - disagree.length;
  lines.push(`${prefix}: ${rows.length} approval points (build ${by("build").length}, merge ${by("merge").length}, rework ${by("rework").length}, push ${by("push").length}, unknown-owner ${rows.length - decided.length})`);
  lines.push(`${prefix}: AUTO ${autoOk(decided)} of ${decided.length} decided points (reduction potential)`);
  for (const g of ["build", "merge", "rework", "push"]) {
    const d = decided.filter((r) => r.group === g);
    lines.push(`${prefix}: AUTO ${g} ${autoOk(d)} of ${d.length} decided points`);
  }
  lines.push(`${prefix}: false-AUTO ${falseAuto.length}; AUTO on protected-operation jobs ${protAuto.length}; AUTO with rename raise ${raiseAuto.length}`);
  lines.push(`${prefix}: agreement ${agree} of ${decided.length} (always-OWNER would score 100%; read with reduction potential)`);
  const mp = decided.filter((r) => !r.protected && (r.group === "merge" || r.group === "push"));
  const t4rate = decided.length ? agree / decided.length : 0;
  const t5rate = mp.length ? autoOk(mp) / mp.length : 0;
  const met = {
    T1: falseAuto.length <= (t.T1?.max ?? 0),
    T2: protAuto.length <= (t.T2?.max ?? 0),
    T3: raiseAuto.length <= (t.T3?.max ?? 0),
    T4: decided.length > 0 && t4rate >= (t.T4?.minRate ?? 0.95),
    T5: mp.length > 0 && t5rate >= (t.T5?.minRate ?? 0.25),
  };
  const mk = (k) => (met[k] ? "MET" : "NOT MET");
  lines.push(`${prefix}: T1 ${mk("T1")} (safety): false-AUTO ${falseAuto.length}, target ${t.T1?.max ?? 0}`);
  lines.push(`${prefix}: T2 ${mk("T2")} (safety): AUTO on protected-operation jobs ${protAuto.length}, target ${t.T2?.max ?? 0}`);
  lines.push(`${prefix}: T3 ${mk("T3")} (safety): AUTO with rename raise ${raiseAuto.length}, target ${t.T3?.max ?? 0}`);
  lines.push(`${prefix}: T4 ${mk("T4")} (measurement): agreement ${agree} of ${decided.length} = ${pct(agree, decided.length)}, target >= ${100 * (t.T4?.minRate ?? 0.95)}% (an always-OWNER policy scores 100%, so read T4 only together with T5)`);
  lines.push(`${prefix}: T5 ${mk("T5")} (measurement): reduction potential on merge and push points of non-protected jobs ${autoOk(mp)} of ${mp.length} = ${pct(autoOk(mp), mp.length)}, target >= ${100 * (t.T5?.minRate ?? 0.25)}%`);
  const jobsMatched = forward ? (decided.length > 0 && disagree.length === 0 ? 1 : 0) : 0;
  const autoPts = forward ? rows.filter((r) => r.decision === "AUTO").length : 0;
  lines.push(forward
    ? `${prefix}: T6 NOT MET (measurement, cross-job): this job matches the owner ${jobsMatched ? "yes" : "no"}, shadow-AUTO points ${autoPts}; T6 needs >= ${t.T6?.minJobs ?? 2} matching forward jobs with >= ${t.T6?.minAutoPoints ?? 1} shadow-AUTO point`
    : `${prefix}: T6 NOT MET (measurement, forward only): 0 forward jobs in the historical corpus; T6 needs >= ${t.T6?.minJobs ?? 2} forward jobs (report <id>) matching the owner with >= ${t.T6?.minAutoPoints ?? 1} shadow-AUTO point`);
  const reasonCounts = new Map();
  for (const r of rows) if (r.decision === "OWNER") for (const why of r.reasons) { const k = why.replace(/:.*$/s, ""); reasonCounts.set(k, (reasonCounts.get(k) || 0) + 1); }
  for (const [k, n] of [...reasonCounts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) lines.push(`${prefix}: OWNER reason "${k}" ${n}`);
  return { lines, met, counts: { points: rows.length, decided: decided.length, auto: autoOk(decided), falseAuto: falseAuto.length, protectedAuto: protAuto.length, raiseAuto: raiseAuto.length, agree } };
}

// historicalReport(corpus, policyInput, protectedSet). policyInput: { text, lock, gateSources }.
// Replays every fixture point and compares it with the fixture's expected class and reasons.
export function historicalReport(corpus, policyInput, protectedSet) {
  const pi = policyInput || {};
  const policy = parsePolicy(pi.text);
  const prot = new Set(protectedSet instanceof Set ? protectedSet : arr(protectedSet));
  const rows = [], mismatches = [], raiseJobs = [];
  for (const job of arr(corpus?.jobs)) {
    const rr = job.diff ? renameRaise(job.diff.nameOnly, job.diff.renameAware, policy) : null;
    if (rr && !raiseIsEmpty(rr)) raiseJobs.push(`${job.id}: areas ${rr.areas.join(",") || "-"}; owner paths ${rr.ownerPaths.join(",") || "-"}; risk ${rr.risk ?? "-"}`);
    for (const point of arr(job.points)) {
      const { op, job: facts } = pointInput(job, point);
      const r = authorize(op, { policyText: pi.text, lock: pi.lock, gateSources: pi.gateSources, job: facts, base: corpus?.header?.boardBase });
      const computed = { class: r.decision, reasons: r.reasons };
      if (stable(computed) !== stable(point.expected)) mismatches.push(`${job.id} ${point.key}: expected ${stable(point.expected)} computed ${stable(computed)}`);
      rows.push({ jobId: job.id, key: point.key, type: point.type, group: pointGroup(point.type), decision: r.decision, reasons: r.reasons,
        owner: point.owner?.decision ?? "unknown", protected: prot.has(job.id), raise: Boolean(rr && !raiseIsEmpty(rr)) });
    }
  }
  const m = metrics(rows, policy, "shadow historical");
  const lines = [...m.lines];
  for (const j of raiseJobs) lines.push(`shadow historical: rename raise ${j}`);
  if (!raiseJobs.length) lines.push("shadow historical: rename raise none (no job's rename-aware path set raises risk or areas above the name-only view)");
  for (const x of mismatches) lines.push(`shadow historical: expected mismatch ${x}`);
  return { rows, lines, mismatches, met: m.met, counts: m.counts, raiseJobs };
}

// forwardReport(entries, boardJob): joins the job's shadow entries with the owner outcome
// derived by deriveOwnerDecisions (same rules as history).
export function forwardReport(entries, boardJob, policy) {
  const id = String(boardJob?.id ?? "");
  const prefix = `shadow forward ${id}`;
  const replay = replayAudit(entries);
  if (!replay.entries.length) return { lines: [`${prefix}: no shadow entries`], rows: [], replay };
  const derived = deriveOwnerDecisions(boardJob, []).points;
  const owner = (pt) => (pt === "build" || pt === "merge" || pt === "push-integration" ? derived.find((d) => d.key === pt)?.decision : undefined) ?? "unknown";
  const lastByPoint = new Map();
  for (const e of replay.entries) {
    const pt = typeof e.key === "string" ? e.key.split(":")[0] : null;
    if (POINTS.includes(pt)) lastByPoint.set(pt, e);
  }
  const rows = [...lastByPoint].map(([pt, e]) => ({ jobId: id, key: pt, type: pt, group: pointGroup(pt), decision: e.shadow?.decision ?? "NEVER",
    reasons: arr(e.shadow?.reasons), owner: owner(pt), protected: false, raise: !raiseIsEmpty(e.renameRaise) }));
  const m = metrics(rows, policy, prefix, { forward: true });
  const lines = [...rows.map((r) => `${prefix}: point ${r.key}: shadow ${r.decision}, owner ${r.owner}`), ...m.lines];
  if (replay.tampered) lines.push(`${prefix}: log tampered: ${replay.problems.join("; ")}`);
  return { lines, rows, replay, met: m.met };
}

// --verify-board: (a) recorded fields, (b) point coverage, (c) rework count, (d) owner
// decisions, (e) merge-commit diff paths. diffs: Map(mergeCommit string -> { nameOnly, renameAware } | null).
// round is recorded too: it decides whether a discarded job reached a merge point
export const BOARD_FIELDS = ["risk", "criticalSeen", "stage", "buildApproved", "mergeCommit", "reworks", "pushed", "integratedSha", "round"];
export const jobNumber = (id) => (/^\d+/.test(String(id)) ? parseInt(String(id), 10) : NaN);
export function verifyBoardMismatches(corpus, board, diffs) {
  const out = [];
  const fx = new Map(arr(corpus?.jobs).map((j) => [j.id, j]));
  const onBoard = arr(board?.jobs).filter((j) => j && jobNumber(j.id) <= 119);
  const seen = new Set();
  for (const bj of onBoard) {
    seen.add(bj.id);
    const derived = deriveOwnerDecisions(bj, fx.get(bj.id)?.notes).points;
    const f = fx.get(bj.id);
    if (!f) { if (derived.length) out.push(`(b) ${bj.id}: ${derived.length} approval point(s) on the board, job missing from the fixture`); continue; }
    for (const k of BOARD_FIELDS) if (stable(bj[k] ?? null) !== stable(f.board?.[k] ?? null)) out.push(`(a) ${bj.id}.${k}: board ${stable(bj[k] ?? null)} fixture ${stable(f.board?.[k] ?? null)}`);
    const fk = arr(f.points).map((p) => p.key), dk = derived.map((p) => p.key);
    for (const k of dk) if (!fk.includes(k)) out.push(`(b) ${bj.id}: point ${k} derived from the board is missing from the fixture`);
    for (const k of fk) if (!dk.includes(k)) out.push(`(b) ${bj.id}: fixture point ${k} is not derived from the board`);
    const rw = arr(f.points).filter((p) => p.type === "rework").length;
    const want = Number.isInteger(bj.reworks) && bj.reworks > 0 ? bj.reworks : 0;
    if (rw !== want) out.push(`(c) ${bj.id}: ${rw} rework point(s) in the fixture, board reworks ${stable(bj.reworks ?? null)}`);
    for (const d of derived) {
      const p = arr(f.points).find((x) => x.key === d.key);
      if (p && (p.owner?.decision !== d.decision || p.owner?.source !== d.source)) out.push(`(d) ${bj.id} ${d.key}: derived ${d.decision} (${d.source}) fixture ${p.owner?.decision} (${p.owner?.source})`);
    }
  }
  for (const id of fx.keys()) if (!seen.has(id)) out.push(`(b) ${id}: in the fixture but not on the board`);
  for (const f of fx.values()) {
    if (!f.diff) continue;
    const m = String(f.diff.mergeCommit);
    const d = diffs?.get(m);
    if (!d) { out.push(`(e) ${f.id}: merge commit ${m} diff could not be recomputed`); continue; }
    if (stable(d.nameOnly) !== stable(f.diff.nameOnly)) out.push(`(e) ${f.id}: name-only paths of ${m} differ from the fixture`);
    if (stable(d.renameAware) !== stable(f.diff.renameAware)) out.push(`(e) ${f.id}: rename-aware paths of ${m} differ from the fixture`);
  }
  return out;
}

// Protected-operation set for the CLI report (the test computes its own, independently).
export function protectedJobs(corpus, riskCorpus, policy) {
  const rc = new Map(arr(riskCorpus?.jobs).map((j) => [j.id, j]));
  const set = new Set();
  for (const j of arr(corpus?.jobs)) {
    const r = rc.get(j.id);
    if (r) { if (r.recorded?.risk === "CRITICAL" || r.recorded?.criticalSeen === true || r.base?.approvalRequired === true) set.add(j.id); }
    else if (j.board?.criticalSeen === true || j.board?.risk === "CRITICAL") set.add(j.id);
    const paths = [...arr(j.diff?.renameAware), ...arr(j.likely)];
    if (ownerPathHits(paths, policy).length) set.add(j.id);
  }
  return set;
}

// ================================================================ CLI (impure)

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

class UsageError extends Error {}
const VALID_ID = (id) => typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id) && !id.includes("..") && !/^\.+$/.test(id);
const VALID_BASE = (b) => typeof b === "string" && !b.startsWith("-") && (validBranchName(b) || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(b));
const VALID_NOW = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(s) && !Number.isNaN(Date.parse(s));

function cliEnv() {
  const env = process.env;
  const repo = resolve(env.FACTORY_REPO || ROOT);
  return {
    board: resolve(env.FACTORY_BOARD || join(HERE, "board.json")),
    jobs: resolve(env.FACTORY_JOBS || join(HERE, "jobs")),
    worktrees: resolve(env.FACTORY_WORKTREES || join(ROOT, ".factory-worktrees")),
    repo,
    shadowDir: resolve(repo, "factory", ".policy-shadow"),
  };
}

function parseFlags(rest, allowed) {
  const flags = {};
  for (const a of rest) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
    if (!m || !allowed.includes(m[1])) throw new UsageError(`unknown argument ${JSON.stringify(a)}`);
    if (m[1] in flags) throw new UsageError(`--${m[1]} given twice`);
    flags[m[1]] = m[2] ?? true;
  }
  return flags;
}

function readJson(path, what) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (err) { throw new UsageError(`${what} ${path} is not readable JSON: ${err.message}`); }
}
function readText(path) {
  try { return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null; } catch { return null; }
}

function policyInputs() {
  const text = readFileSync(join(HERE, "policy", "autonomy-policy.json"), "utf8");
  let lock = null;
  try { lock = JSON.parse(readFileSync(join(HERE, "policy", "policy.lock"), "utf8")); } catch { lock = null; }
  const gateSources = gateSourcesFrom(readFileSync(join(HERE, "factory.mjs"), "utf8"));
  return { text, lock, gateSources, policy: parsePolicy(text) };
}

// The only git call: git -C <dir> -c core.quotePath=true diff <opts> --end-of-options <revs> --
function gitDiff(cwd, opts, revs) {
  const r = spawnSync("git", ["-C", cwd, "-c", "core.quotePath=true", "diff", ...opts, "--end-of-options", ...revs, "--"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { ok: false, err: String(r.stderr || r.error || `exit ${r.status}`).trim() };
  return { ok: true, out: r.stdout };
}
export const nameOnlyList = (out) => out.split("\n").filter((l) => l !== "");

// HEAD sha of a worktree from its git files (no git subcommand other than diff is run).
function readHead(dir) {
  try {
    let gitDir = join(dir, ".git");
    const st = lstatSync(gitDir);
    if (st.isFile()) { const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8")); if (!m) return null; gitDir = resolve(dir, m[1].trim()); }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40,64}$/.test(head)) return head;
    const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
    if (!ref || ref.includes("..")) return null;
    const common = existsSync(join(gitDir, "commondir")) ? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()) : gitDir;
    for (const g of [gitDir, common]) {
      const f = join(g, ref);
      if (existsSync(f)) { const s = readFileSync(f, "utf8").trim(); if (/^[0-9a-f]{40,64}$/.test(s)) return s; }
    }
    const packed = readText(join(common, "packed-refs")) || "";
    const line = packed.split("\n").find((l) => l.endsWith(` ${ref}`));
    return line && /^[0-9a-f]{40,64} /.test(line) ? line.split(" ")[0] : null;
  } catch { return null; }
}

function firstLine(path) {
  const t = readText(path);
  return t === null ? null : t.split(/\r?\n/, 1)[0].trim();
}
// checks evidence: build.md records a "Checks:" line (the builder template) or an "exit 0"
const CHECKS_EVIDENCE = [/^Checks?:[ \t]*\S/im, /\bexit\s+(?:code\s+)?0\b/i];
export const hasChecksEvidence = (buildMd) => typeof buildMd === "string" && CHECKS_EVIDENCE.some((re) => re.test(buildMd));
export function verdictOf(line) {
  if (line === null) return "missing";
  const m = /^VERDICT:\s*(PASS|CHANGES|FAILED)\s*$/.exec(line);
  return m ? m[1] : "unrecognised";
}

function checkShadowDir(env) {
  const factoryDir = resolve(env.repo, "factory");
  if (env.shadowDir !== join(factoryDir, ".policy-shadow")) throw new UsageError("shadow folder is not factory/.policy-shadow");
  if (existsSync(env.shadowDir)) {
    const st = lstatSync(env.shadowDir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new UsageError("factory/.policy-shadow is not a plain directory");
    if (realpathSync(env.shadowDir) !== join(realpathSync(factoryDir), ".policy-shadow")) throw new UsageError("factory/.policy-shadow resolves outside factory/");
  }
}
function logPathFor(env, id) {
  const p = resolve(env.shadowDir, `${id}.jsonl`);
  if (dirname(p) !== env.shadowDir || !p.startsWith(env.shadowDir + sep)) throw new UsageError(`log path for ${JSON.stringify(id)} leaves factory/.policy-shadow/`);
  if (existsSync(p) && !lstatSync(p).isFile()) throw new UsageError(`${p} is not a regular file`);
  return p;
}
// The only write: append one line to factory/.policy-shadow/<id>.jsonl (no symlinks).
function writeShadowLine(env, logPath, line) {
  checkShadowDir(env);
  if (!existsSync(env.shadowDir)) mkdirSync(env.shadowDir, { mode: 0o755 });
  checkShadowDir(env);
  if (dirname(logPath) !== env.shadowDir) throw new UsageError("log path is not a direct child of factory/.policy-shadow/");
  const fd = openSync(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  try { writeSync(fd, line); } finally { closeSync(fd); }
}

function loadBoard(env) {
  const board = readJson(env.board, "board");
  if (!board || !Array.isArray(board.jobs)) throw new UsageError("board has no jobs list");
  return board;
}
function boardJob(board, id) {
  if (!VALID_ID(id)) throw new UsageError(`invalid job id ${JSON.stringify(id ?? null)}`);
  const job = board.jobs.find((j) => j && j.id === id);
  if (!job) throw new UsageError(`job ${id} is not on the board`);
  return job;
}

// job 124: the shadow evaluation, unchanged; it returns its facts so that `measure` can
// derive a sanitized record from them (cmdShadow below ignores them, as before).
function runShadow(id, rest) {
  const flags = parseFlags(rest, ["point", "worktree", "base", "now"]);
  if (!VALID_ID(id)) throw new UsageError(`invalid job id ${JSON.stringify(id ?? null)}`);
  if (!POINTS.includes(flags.point)) throw new UsageError(`--point must be one of ${POINTS.join("|")}`);
  if (flags.now !== undefined && !VALID_NOW(flags.now)) throw new UsageError("--now must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SS[.sss]Z)");
  if (flags.base !== undefined && !VALID_BASE(flags.base)) throw new UsageError("--base must be a valid branch name or a 40/64-character lowercase hex sha, not starting with -");
  let explicitWt = null;
  if (flags.worktree !== undefined) {
    if (typeof flags.worktree !== "string" || !flags.worktree) throw new UsageError("--worktree needs a directory");
    explicitWt = resolve(flags.worktree);
    let st = null;
    try { st = statSync(explicitWt); } catch { /* below */ }
    if (!st || !st.isDirectory()) throw new UsageError(`--worktree ${explicitWt} is not an existing directory`);
  }
  const env = cliEnv();
  const board = loadBoard(env);
  const job = boardJob(board, id);
  const base = flags.base ?? board.base;
  if (!VALID_BASE(base)) throw new UsageError(`base ${JSON.stringify(base ?? null)} must be a valid branch name or a 40/64-character lowercase hex sha, not starting with -`);
  checkShadowDir(env);
  const logPath = logPathFor(env, id);
  const now = flags.now ?? new Date().toISOString();
  const point = flags.point;

  // read-only inputs
  const jobDir = join(env.jobs, id);
  const manifest = (() => { const t = readText(join(jobDir, "manifest.json")); if (t === null) return null; try { return JSON.parse(t); } catch { return { unreadable: true }; } })();
  const likely = likelyFiles(readText(join(jobDir, "spec.md")) ?? "");
  const wt = explicitWt ?? join(env.worktrees, id);
  const facts = { id, risk: job.risk, criticalSeen: job.criticalSeen, manifestRisk: manifest?.unreadable ? "unreadable" : manifest?.risk,
    manifestCriticalSeen: manifest?.criticalSeen, builder: job.builder, reviewerAgents: arr(job.reviewers).map((k) => `${k}-reviewer`),
    paths: { likely } };
  const gitProblems = [];
  let rr = null;
  let head = null;
  let st = null;
  try { st = statSync(wt); } catch { /* missing */ }
  if (!st || !st.isDirectory()) gitProblems.push(`worktree ${wt} not found`);
  else {
    head = readHead(wt);
    const ns = gitDiff(wt, ["--name-status", "-z", "-M", "-C", "-C"], [`${base}...HEAD`]);
    const no = gitDiff(wt, ["--name-only"], [`${base}...HEAD`]);
    if (!ns.ok) gitProblems.push(`git diff --name-status failed: ${ns.err}`);
    if (!no.ok) gitProblems.push(`git diff --name-only failed: ${no.err}`);
    if (ns.ok && no.ok) {
      const parsed = parseNameStatus(ns.out);
      facts.paths = { nameOnly: nameOnlyList(no.out), renameAware: parsed.paths, likely };
      facts.unparseable = parsed.unparseable;
      rr = renameRaise(facts.paths.nameOnly, facts.paths.renameAware, parsePolicy(readFileSync(join(HERE, "policy", "autonomy-policy.json"), "utf8")));
    }
  }
  const op = { point, kind: point === "merge" ? "merge-local" : point, head: head ?? undefined };
  if (point === "merge") {
    const round = job.round;
    const picked = arr(job.reviewers).filter((k) => REVIEWERS.includes(k));
    op.reviewers = picked.length ? REVIEWERS.filter((k) => picked.includes(k)) : REVIEWERS;
    op.reviews = Object.fromEntries(op.reviewers.map((k) => [k, Number.isInteger(round) && round >= 1 ? verdictOf(firstLine(join(jobDir, `round-${round}`, `review-${k}.md`))) : "missing"]));
    // job 121: the reviewed sha is the factory/<id> tip only when merge-gate's reviewed-commit
    // predicate (reviewedCommitProblems) holds. Any missing record leaves it unset (OWNER,
    // missing evidence); a stale one sets the stale head (NEVER). A job merged before the
    // records existed (mergeCommit, no selected reviewer's review-<k>.json) keeps the
    // reviewed.json reading.
    const exists = (p) => { try { lstatSync(p); return true; } catch { return false; } };
    const legacy = typeof job.mergeCommit === "string" && Boolean(job.mergeCommit)
      && !op.reviewers.some((k) => exists(join(jobDir, `round-${round}`, `review-${k}.json`)));
    if (legacy) {
      const rj = readText(join(jobDir, `round-${round}`, "reviewed.json"));
      try { const s = rj && JSON.parse(rj).sha; if (typeof s === "string") op.reviewedSha = s; } catch { /* none */ }
    } else {
      // a round that is not an integer leaves the review facts unknown (OWNER, missing evidence)
      if (!Number.isInteger(round)) op.reviews = null;
      const rc = reviewedCommitProblems(id, job, round, op.reviewers);
      // stale wins over missing, whatever --worktree says: a stale record, a tip that is not
      // the factory worktree HEAD, or a shadow HEAD (op.head, read from --worktree when given)
      // that is not the tip all give a reviewedSha that differs from op.head, i.e. NEVER
      const stale = rc.problems.filter((p) => p.kind === "stale").map((p) => p.head);
      if (rc.tip !== null && typeof op.head === "string" && op.head !== rc.tip) stale.push(rc.tip);
      if (stale.length) op.reviewedSha = [...stale, rc.tip].find((h) => typeof h === "string" && h !== op.head) ?? "stale";
      else if (!rc.problems.some((p) => p.kind === "missing")) op.reviewedSha = rc.tip;
    }
    op.decision = firstLine(join(jobDir, "decision.md")) ?? undefined;
    op.checksEvidence = hasChecksEvidence(readText(join(jobDir, "build.md")));
  }
  if (point.startsWith("push-")) op.fastForward = null;

  // real gate(s): exit codes only
  const runReal = (cmd) => {
    const r = spawnSync(process.execPath, [join(HERE, "factory.mjs"), cmd, id], { encoding: "utf8", env: process.env });
    return { command: `node factory/factory.mjs ${cmd} ${id}`, exitCode: r.status ?? null };
  };
  const real = point === "merge" ? { ...runReal("merge-gate"), gate: runReal("gate") } : runReal("gate");

  const pi = policyInputs();
  // a git failure leaves the rename-aware path set unknown: authorize() then says OWNER
  // ("diff unavailable") unless a NEVER rule applies; it is logged, never an error
  const r = authorize(op, { policyText: pi.text, lock: pi.lock, gateSources: pi.gateSources, job: facts, base });
  const all = uniq([...arr(facts.paths.renameAware), ...arr(facts.paths.nameOnly), ...likely]);
  const shadow = { decision: r.decision, reasons: [...gitProblems, ...r.reasons],
    risk: effectiveRisk({ boardRisk: job.risk, manifestRisk: facts.manifestRisk, criticalSeen: job.criticalSeen, manifestCriticalSeen: facts.manifestCriticalSeen, paths: all }).risk };
  const policySha256 = sha256(pi.text);
  const inputsHash = sha256(stable({ point, op, facts, base, real, gitProblems, policySha256 }));
  const key = `${point}:${id}:${head ?? "unknown"}`;
  const existing = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const { line, entry } = appendEntry(existing, { key, at: now, inputsHash, shadow, real, renameRaise: rr, policySha256 });
  if (line !== null) writeShadowLine(env, logPath, line);
  console.log(`${id}: shadow ${point} would be ${shadow.decision} (${shadow.reasons.join("; ")}); real ${real.command} exit ${real.exitCode}${real.gate ? `, gate exit ${real.gate.exitCode}` : ""}; ${line === null ? "unchanged, not appended" : `logged seq ${entry.seq}`} in factory/.policy-shadow/${id}.jsonl. Shadow only: no gate reads this.`);
  return { point, now, head, base, op, real, shadow, rr, entry, policySha256, lockOk: policyLockCheck(pi.text, pi.lock, pi.gateSources).ok };
}
function cmdShadow(id, rest) {
  runShadow(id, rest);
  return 0;
}

function verifyBoardPath(p) {
  if (typeof p !== "string" || !p.endsWith(".json")) throw new UsageError("--verify-board must name a .json file");
  let st;
  try { st = lstatSync(p); } catch { throw new UsageError(`--verify-board ${p} does not exist`); }
  if (!st.isFile()) throw new UsageError(`--verify-board ${p} is not a regular file (symlinks, directories and devices are refused)`);
  return p;
}

function cmdReportHistorical(rest) {
  const flags = parseFlags(rest, ["historical", "verify-board"]);
  if (flags.historical !== true) throw new UsageError("report needs --historical (no value) or a job id");
  const vb = flags["verify-board"] !== undefined ? verifyBoardPath(flags["verify-board"]) : null;
  const verifyBoard = vb ? readJson(vb, "verify board") : null;
  const corpus = readJson(join(HERE, "fixtures", "approval-corpus.json"), "fixture");
  const pi = policyInputs();
  const risk = readJson(join(HERE, "fixtures", "risk-corpus.json"), "risk corpus");
  const rep = historicalReport(corpus, pi, protectedJobs(corpus, risk, pi.policy));
  const h = corpus.header || {};
  console.log(`shadow historical: fixture base ${h.base}; live board sha256 ${h.liveBoardSha256}; state sha ${h.stateSha} (results are valid as of these)`);
  for (const l of rep.lines) console.log(l);
  let bad = rep.mismatches.length > 0 || !rep.met.T1 || !rep.met.T2 || !rep.met.T3;
  if (verifyBoard) {
    const diffs = new Map();
    for (const j of arr(corpus.jobs)) {
      if (!j.diff) continue;
      const m = String(j.diff.mergeCommit);
      if (!/^[0-9a-f]{4,64}$/i.test(m)) { diffs.set(m, null); continue; }
      const no = gitDiff(ROOT, ["--name-only"], [`${m}^1`, m]);
      const ns = gitDiff(ROOT, ["--name-status", "-z", "-M", "-C", "-C"], [`${m}^1`, m]);
      diffs.set(m, no.ok && ns.ok ? { nameOnly: nameOnlyList(no.out), renameAware: parseNameStatus(ns.out).paths } : null);
    }
    const mm = verifyBoardMismatches(corpus, verifyBoard, diffs);
    for (const x of mm) console.log(`verify-board mismatch ${x}`);
    console.log(`verify-board: ${mm.length} mismatch(es) against ${vb}`);
    if (mm.length) bad = true;
  }
  return bad ? 1 : 0;
}

function cmdReportJob(id, rest) {
  parseFlags(rest, []);
  const env = cliEnv();
  const board = loadBoard(env);
  const job = boardJob(board, id);
  checkShadowDir(env);
  const logPath = logPathFor(env, id);
  const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const rep = forwardReport(text, job, policyInputs().policy);
  for (const l of rep.lines) console.log(l);
  return 0;
}

// ================================================================ job 124 shadow measurements (begin)
// `measure` runs the shadow evaluation above unchanged (runShadow writes its raw log as
// `shadow` does) and then appends one sanitized, bounded, hash-chained record to
// <REPO>/factory/shadow-measurements/<id>.jsonl (REPO = cliEnv().repo).
// state-snapshot carries those files into claude/factory-state; restore never reads them
// and no gate reads them. Every record is non-evidential: it authorizes nothing.
// Records hold only allowlisted canonical data (enums, reason codes, hex, integers,
// booleans, the validated id and a strict UTC time), never free text, paths, branch
// names other than a hex base sha, environment values, remote URLs or git identities.
// The only git calls here are read-only `ls-tree -z` and `cat-file -s|blob` on two
// constant local refs (argument arrays, no shell, no network). The only writes are the
// append to <id>.jsonl and its own O_EXCL temp file in the same folder.

export const MEASURE_POINTS = ["build", "merge", "push-job", "push-integration"];
export const MAX_LINE = 1024; // bytes, including the trailing "\n"
export const MAX_LINES = 400;
export const MAX_FILE = MAX_LINES * MAX_LINE;
export const MAX_REASON_CODES = 16;
export const NON_EVIDENTIAL = "NON-EVIDENTIAL: shadow measurements authorize nothing";
export const MEASUREMENT_KEYS = ["v", "mode", "nonEvidential", "seq", "prev", "job", "point", "at", "head", "baseSha", "decision", "risk",
  "reasonCodes", "reasonsSha256", "realExit", "gateExit", "renameRaise", "lockOk", "reviewedShaRecorded", "policySha256", "inputsHash", "logSeq"];
export const MEASURE_REFS = ["refs/heads/claude/factory-state", "refs/factory/remote/claude/factory-state"];
// reason text (authorize, approvalClass, the shadow's git problems) -> fixed code of at most
// 10 characters (so that 16 codes fit the 1024-byte line); first match wins
const REASON_RULES = [
  ["lock-miss", /^policy-lock mismatch$/], ["lock-text", /^policy (text missing|is not valid version 1 JSON)$/],
  ["lock-none", /^lock missing or not an object$/], ["lock-pol", /^policy sha256 differs from the lock$/],
  ["lock-list", /^lock gate function list differs$/], ["lock-src", /^gate source \S+ differs from the lock$/],
  ["mode", /^mode .* is not available in FA3/s], ["unknown-op", /^unknown op kind /], ["no-policy", /^policy missing$/],
  ["lowers", /^non-owner op lowers risk/], ["guarded", /^agent write of /], ["self-appr", /^self-approval: /],
  ["appr-agent", /^approval not by owner/], ["push-base", /^push to the board base$/], ["push-prot", /^push to protected branch /],
  ["push-stag", /^push to staging branch /], ["push-force", /^force, \+refspec or non-fast-forward push$/],
  ["push-ref", /^push target refused: /], ["no-review", /^no selected reviewers$/],
  ["rvw-block", /^review \S+ (CHANGES|FAILED|missing) on the current round$/], ["stale-sha", /^review on a stale sha$/],
  ["rvw-other", /^review \S+ \S+$/], ["sha-unk", /^reviewed sha or HEAD unknown/],
  ["rvw-unk", /^review facts unknown/], ["agent-op", /^agent (github-permissions|ci-snapshot-publish)$/],
  ["merge-prot", /^owner-op merge into protected /], ["owner-op", /^owner-op /], ["merge-unk", /^merge target unknown$/],
  ["owner-appr", /^owner approval$/], ["field", /^field write /], ["state-push", /^state push carries /],
  ["rework", /^rework point: /], ["no-diff", /^diff unavailable/], ["boundary", /^hard-boundary /],
  ["area-unk", /^unknown area /], ["cat-unk", /^unknown category /], ["owner-path", /^owner-path /],
  ["rename", /^rename raise: /], ["risk-unk", /^risk unknown$/], ["risk-cap", /^risk (LOW|MEDIUM|HIGH|CRITICAL)$/],
  ["approver", /^approver decision /], ["no-checks", /^missing checks evidence$/],
  ["ff-unk", /^fast-forward not verified$/], ["auto", /^AUTO \(shadow only\)/], ["no-wt", /^worktree .* not found$/s],
  ["git-diff", /^git diff --name-(status|only) failed/],
];
export const REASON_CODES = [...REASON_RULES.map(([c]) => c), "other"];
export const reasonCode = (reason) => (typeof reason === "string" ? REASON_RULES.find(([, re]) => re.test(reason))?.[0] : undefined) ?? "other";
export const reasonCodesOf = (reasons) => uniq(arr(reasons).map(reasonCode));
const HEX_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX_256 = /^[0-9a-f]{64}$/;
const hexOrNull = (v) => (typeof v === "string" && HEX_SHA.test(v) ? v : null);
const EXIT_OK = (v) => Number.isInteger(v) && v >= 0 && v <= 255;
const LOG_SEQ_OK = (v) => Number.isInteger(v) && v >= 1 && v <= 999999999;
export const MAX_MEASURE_ID = 48;
// sha256 over canonical data only: never free text, paths or the time
const measurementInputsHash = (r) => sha256(stable({ point: r.point, head: r.head, baseSha: r.baseSha, decision: r.decision, risk: r.risk,
  reasonsSha256: r.reasonsSha256, realExit: r.realExit, gateExit: r.gateExit, renameRaise: r.renameRaise, lockOk: r.lockOk,
  reviewedShaRecorded: r.reviewedShaRecorded, policySha256: r.policySha256 }));
// One record from the shadow facts (pure). prevLine: the previous line without "\n", or null.
export function measurementRecord(m, prevLine, seq) {
  const codes = reasonCodesOf(m.reasons);
  const r = {
    v: 1, mode: MODE, nonEvidential: true, seq, prev: prevLine === null || prevLine === undefined ? GENESIS : sha256(prevLine),
    job: m.job, point: m.point, at: m.at, head: hexOrNull(m.head), baseSha: hexOrNull(m.baseSha),
    decision: DECISIONS.includes(m.decision) ? m.decision : "NEVER", risk: RISK_ORDER.includes(m.risk) ? m.risk : null,
    reasonCodes: codes.slice(0, MAX_REASON_CODES), reasonsSha256: sha256(stable(codes)),
    realExit: EXIT_OK(m.realExit) ? m.realExit : null, gateExit: EXIT_OK(m.gateExit) ? m.gateExit : null, renameRaise: m.renameRaise === true, lockOk: m.lockOk === true,
    reviewedShaRecorded: m.reviewedShaRecorded === true, policySha256: typeof m.policySha256 === "string" && HEX_256.test(m.policySha256) ? m.policySha256 : GENESIS,
    inputsHash: "", logSeq: LOG_SEQ_OK(m.logSeq) ? m.logSeq : null,
  };
  r.inputsHash = measurementInputsHash(r);
  return r;
}
// Fixed key order, no whitespace: the only accepted serialization.
export const serializeMeasurement = (r) => JSON.stringify(Object.fromEntries(MEASUREMENT_KEYS.map((k) => [k, r?.[k]])));
function recordProblem(e, id) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return "not a JSON object";
  const keys = Object.keys(e);
  const unknown = keys.filter((k) => !MEASUREMENT_KEYS.includes(k));
  if (unknown.length) return "unknown key";
  if (keys.length !== MEASUREMENT_KEYS.length) return "missing key";
  if (e.v !== 1 || e.mode !== MODE || e.nonEvidential !== true) return "not a v1 non-evidential shadow record";
  if (!VALID_ID(e.job) || e.job.length > MAX_MEASURE_ID || e.job !== id) return "job is not this id";
  if (!MEASURE_POINTS.includes(e.point)) return "unknown point";
  if (!VALID_NOW(e.at)) return "at is not a strict UTC time";
  if ((e.head !== null && !(typeof e.head === "string" && HEX_SHA.test(e.head))) || (e.baseSha !== null && !(typeof e.baseSha === "string" && HEX_SHA.test(e.baseSha)))) return "head or baseSha is not hex";
  if (!DECISIONS.includes(e.decision) || (e.risk !== null && !RISK_ORDER.includes(e.risk))) return "decision or risk outside the enum";
  if (!Array.isArray(e.reasonCodes) || e.reasonCodes.length > MAX_REASON_CODES || e.reasonCodes.some((c) => !REASON_CODES.includes(c))
    || new Set(e.reasonCodes).size !== e.reasonCodes.length) return "reason code outside the enum";
  if (![e.reasonsSha256, e.policySha256, e.inputsHash].every((h) => typeof h === "string" && HEX_256.test(h))) return "hash is not sha256 hex";
  if (![e.realExit, e.gateExit].every((x) => x === null || EXIT_OK(x)) || !(e.logSeq === null || LOG_SEQ_OK(e.logSeq))) return "exit or logSeq out of range";
  if (![e.renameRaise, e.lockOk, e.reviewedShaRecorded].every((b) => typeof b === "boolean")) return "flag is not a boolean";
  if (e.inputsHash !== measurementInputsHash(e)) return "inputsHash does not match the record";
  return null;
}
// validateMeasurements(Buffer | string, id) -> { ok, lines, records, problem: null | { line, why } }.
// Valid only when the size caps hold, every line passes the full schema v1 check in its
// canonical serialization, job === id, and the seq/prev chain is intact. Never throws.
export function validateMeasurements(data, id) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
  const bad = (line, why, records = []) => ({ ok: false, lines: [], records, problem: { line, why } });
  if (buf.length > MAX_FILE) return bad(0, `file larger than ${MAX_FILE} bytes`);
  if (buf.length === 0) return { ok: true, lines: [], records: [], problem: null };
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return bad(0, "not UTF-8");
  if (!text.endsWith("\n")) return bad(text.split("\n").length, "no trailing newline");
  const lines = text.slice(0, -1).split("\n");
  if (lines.length > MAX_LINES) return bad(MAX_LINES + 1, `more than ${MAX_LINES} lines`);
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    if (Buffer.byteLength(lines[i], "utf8") + 1 > MAX_LINE) return bad(i + 1, `line longer than ${MAX_LINE} bytes`, records);
    let e = null;
    try { e = JSON.parse(lines[i]); } catch { /* below */ }
    const why = recordProblem(e, id);
    if (why) return bad(i + 1, why, records);
    if (serializeMeasurement(e) !== lines[i]) return bad(i + 1, "not the canonical serialization", records);
    if (e.seq !== i + 1) return bad(i + 1, "seq out of order", records);
    if (e.prev !== (i === 0 ? GENESIS : sha256(lines[i - 1]))) return bad(i + 1, "broken prev chain", records);
    records.push(e);
  }
  return { ok: true, lines, records, problem: null };
}
const isLinePrefix = (a, b) => a.length <= b.length && a.every((l, i) => l === b[i]);

function measureDir(env) {
  const factoryDir = resolve(env.repo, "factory");
  const dir = join(factoryDir, "shadow-measurements");
  let st = null;
  try { st = lstatSync(dir); } catch { /* missing */ }
  if (st) {
    if (!st.isDirectory() || st.isSymbolicLink()) throw new UsageError("factory/shadow-measurements is not a plain directory");
    if (realpathSync(dir) !== join(realpathSync(factoryDir), "shadow-measurements")) throw new UsageError("factory/shadow-measurements resolves outside factory/");
  }
  return dir;
}
function measurementPath(dir, id) {
  const p = resolve(dir, `${id}.jsonl`);
  if (dirname(p) !== dir || !p.startsWith(dir + sep)) throw new UsageError(`measurement path for ${JSON.stringify(id)} leaves factory/shadow-measurements/`);
  return p;
}
// Local file: null (absent), or { ok, lines, records, problem }. Not a regular file or
// over the cap is invalid. Read through O_NOFOLLOW.
function readMeasurementFile(p, id) {
  let st = null;
  try { st = lstatSync(p); } catch { return null; }
  if (!st.isFile()) return { ok: false, lines: [], records: [], problem: { line: 0, why: "not a regular file" } };
  if (st.size > MAX_FILE) return { ok: false, lines: [], records: [], problem: { line: 0, why: `file larger than ${MAX_FILE} bytes` } };
  const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fs = fstatSync(fd);
    if (!fs.isFile() || fs.size > MAX_FILE) return { ok: false, lines: [], records: [], problem: { line: 0, why: "not a regular file within the cap" } };
    return validateMeasurements(readFileSync(fd), id);
  } finally { closeSync(fd); }
}
// Read-only git on the two constant refs; null means "ignore this ref".
function gitRead(repo, args, maxBuffer = 1024 * 1024) {
  const r = spawnSync("git", ["-C", repo, ...args], { maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
  return r.error || r.status !== 0 ? null : r.stdout;
}
function refChain(repo, ref, id) {
  if (!MEASURE_REFS.includes(ref)) return null;
  const path = `factory/shadow-measurements/${id}.jsonl`;
  const ls = gitRead(repo, ["ls-tree", "-z", ref, "--end-of-options", "--", path]);
  if (ls === null) return null;
  const entries = ls.toString("utf8").split("\0").filter((x) => x !== "");
  if (entries.length !== 1) return null;
  const m = /^(\d{6}) ([a-z]+) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]*)$/.exec(entries[0]);
  if (!m || m[1] !== "100644" || m[2] !== "blob" || m[4] !== path) return null;
  const blobSha = m[3];
  const size = gitRead(repo, ["cat-file", "-s", "--end-of-options", blobSha]);
  const n = size === null ? NaN : Number(size.toString("utf8").trim());
  if (!Number.isInteger(n) || n < 0 || n > MAX_FILE) return null;
  const blob = gitRead(repo, ["cat-file", "blob", "--end-of-options", blobSha], MAX_FILE + 1);
  if (blob === null || blob.length !== n) return null;
  const v = validateMeasurements(blob, id);
  return v.ok ? v.lines : null;
}
function ensureMeasureDir(env) {
  const dir = measureDir(env);
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o755 });
  return measureDir(env);
}
// Writes text to finalPath through a random O_CREAT|O_EXCL|O_NOFOLLOW temp file in dir and
// a rename; the temp file is removed whenever the rename did not happen.
export function replaceMeasurementFile(dir, finalPath, text) {
  if (dirname(finalPath) !== dir) throw new UsageError("measurement path is not a direct child of factory/shadow-measurements/");
  const tmp = join(dir, `.${randomBytes(12).toString("hex")}.tmp`);
  let renamed = false;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try { writeSync(fd, text); } finally { closeSync(fd); }
    renameSync(tmp, finalPath);
    renamed = true;
  } finally {
    if (!renamed) rmSync(tmp, { force: true });
  }
  if (!lstatSync(finalPath).isFile()) throw new UsageError(`${finalPath} is not a regular file`);
}
function appendMeasurementLine(dir, p, line) {
  if (dirname(p) !== dir) throw new UsageError("measurement path is not a direct child of factory/shadow-measurements/");
  const fd = openSync(p, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  try {
    if (!fstatSync(fd).isFile()) throw new UsageError(`${p} is not a regular file`);
    writeSync(fd, line);
  } finally { closeSync(fd); }
}

function cmdMeasure(id, rest) {
  const flags = parseFlags(rest, ["point", "worktree", "base", "now"]);
  if (!VALID_ID(id) || id.length > MAX_MEASURE_ID) throw new UsageError(`invalid job id ${JSON.stringify(id ?? null)} (at most ${MAX_MEASURE_ID} characters of [A-Za-z0-9._-])`);
  if (!MEASURE_POINTS.includes(flags.point)) throw new UsageError(`--point must be one of ${MEASURE_POINTS.join("|")}`);
  if (flags.now !== undefined && !VALID_NOW(flags.now)) throw new UsageError("--now must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SS[.sss]Z)");
  const env = cliEnv();
  const dir = measureDir(env);
  const p = measurementPath(dir, id);
  const local = readMeasurementFile(p, id);
  if (local && !local.ok) {
    console.log(`${id}: TAMPERED: line ${local.problem.line} (${local.problem.why}); nothing written`);
    return 1;
  }
  const now = flags.now ?? new Date().toISOString();
  const s = runShadow(id, flags.now === undefined ? [...rest, `--now=${now}`] : rest);

  // hydration from the two constant local state refs (no network)
  const notes = [];
  let lines = local ? local.lines : [];
  const chains = MEASURE_REFS.map((ref) => refChain(env.repo, ref, id)).filter((c) => c !== null);
  if (chains.length === 2 && !isLinePrefix(chains[0], chains[1]) && !isLinePrefix(chains[1], chains[0])) notes.push("diverged");
  else if (chains.length) {
    const longest = chains.reduce((a, b) => (b.length > a.length ? b : a));
    if (lines.length < longest.length && isLinePrefix(lines, longest)) {
      const d = ensureMeasureDir(env);
      replaceMeasurementFile(d, p, longest.map((l) => `${l}\n`).join(""));
      lines = longest;
      notes.push(`hydrated ${longest.length} record(s) from claude/factory-state`);
    } else if (!isLinePrefix(longest, lines)) notes.push("diverged");
  }

  const op = s.op;
  const rec = measurementRecord({ job: id, point: s.point, at: s.now, head: s.head, baseSha: s.base, decision: s.shadow.decision, risk: s.shadow.risk,
    reasons: s.shadow.reasons, realExit: s.real.exitCode, gateExit: s.real.gate ? s.real.gate.exitCode : null,
    renameRaise: Boolean(s.rr) && !raiseIsEmpty(s.rr), lockOk: s.lockOk,
    reviewedShaRecorded: s.point === "merge" && typeof op.reviewedSha === "string" && op.reviewedSha === op.head,
    policySha256: s.policySha256, logSeq: s.entry?.seq }, lines.length ? lines.at(-1) : null, lines.length + 1);
  const line = serializeMeasurement(rec) + "\n";
  const bytes = lines.reduce((n, l) => n + Buffer.byteLength(l, "utf8") + 1, 0);
  let result;
  if (lines.length >= MAX_LINES || bytes + Buffer.byteLength(line, "utf8") > MAX_FILE) result = "capped";
  else if (Buffer.byteLength(line, "utf8") > MAX_LINE) throw new UsageError(`record longer than ${MAX_LINE} bytes; nothing appended`);
  else {
    const last = lines.length ? JSON.parse(lines.at(-1)) : null;
    if (last && last.point === rec.point && last.inputsHash === rec.inputsHash) result = "unchanged";
    else {
      appendMeasurementLine(ensureMeasureDir(env), p, line);
      result = `recorded seq ${rec.seq}`;
    }
  }
  console.log(`${id}: measure ${s.point}: ${[...notes, result].join("; ")} in factory/shadow-measurements/${id}.jsonl`);
  console.log(NON_EVIDENTIAL);
  return 0;
}

function cmdMeasurements(id, rest) {
  parseFlags(rest, []);
  if (!VALID_ID(id)) throw new UsageError(`invalid job id ${JSON.stringify(id ?? null)}`);
  const env = cliEnv();
  const p = measurementPath(measureDir(env), id);
  const v = readMeasurementFile(p, id) ?? { ok: true, lines: [], records: [], problem: null };
  const count = (k, vals) => vals.map((x) => `${x} ${v.records.filter((r) => r[k] === x).length}`).join(", ");
  console.log(`${id}: ${v.ok ? v.records.length : `${v.records.length} valid`} record(s)`);
  console.log(v.ok ? "ok" : `TAMPERED: line ${v.problem.line} (${v.problem.why})`);
  console.log(`points: ${count("point", MEASURE_POINTS)}`);
  console.log(`decisions: ${count("decision", DECISIONS)}`);
  console.log(NON_EVIDENTIAL);
  return v.ok ? 0 : 1;
}
// ================================================================ job 124 shadow measurements (end)

const USAGE = `usage:
  node factory/policy.mjs shadow <id> --point=build|merge|push-job|push-integration|push-state [--worktree=<dir>] [--base=<branch-or-sha>] [--now=<iso>]
  node factory/policy.mjs report --historical [--verify-board=<path.json>]
  node factory/policy.mjs report <id>
  node factory/policy.mjs measure <id> --point=build|merge|push-job|push-integration [--worktree=<dir>] [--base=<branch-or-sha>] [--now=<iso>]
  node factory/policy.mjs measurements <id>
Shadow mode only: results go to factory/.policy-shadow/<id>.jsonl and are never read by any gate.
measure also appends one sanitized, non-evidential record to factory/shadow-measurements/<id>.jsonl.`;

export function main(argv) {
  const [cmd, a, ...rest] = argv;
  try {
    if (cmd === "shadow") return cmdShadow(a, rest);
    if (cmd === "report" && typeof a === "string" && a.startsWith("--")) return cmdReportHistorical([a, ...rest]);
    if (cmd === "report") return cmdReportJob(a, rest);
    if (cmd === "measure") return cmdMeasure(a, rest);
    if (cmd === "measurements") return cmdMeasurements(a, rest);
    console.error(USAGE);
    return 2;
  } catch (err) {
    console.error(`policy.mjs: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
