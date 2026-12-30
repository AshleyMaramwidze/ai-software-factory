#!/usr/bin/env node
// FA4 (job 127): deterministic harness for the committed project deny rules in
// .claude/settings.json. Node only: no network, no git, no Claude Code.
//
// It proves that the settings file is well formed and complete, and that the rules
// behave as intended under the ASSUMED rule semantics FA4-A1..FA4-A8 (encoded in the
// reference matcher `denies` below). It does NOT prove that Claude Code enforces
// them; only the owner's live smoke check (factory/README.md, "Agent deny rules (FA4)")
// does that.
//
// Job 130: Claude Code does not read a trailing `:*` as a plain wildcard (live probe:
// `Bash(git push * :*)` did not refuse `git push --dry-run <remote> :zz-smoke`). Every Bash
// rule is therefore evaluated under three readings of a trailing `:*` (BASH_READINGS);
// must-deny rows must hold under all of them, must-pass rows under none may be refused.
//
// Job 133 (FA4-A6): relative rules anchor at the session's own checkout, so a session started
// in a worktree reached no main-checkout path. Scoped absolute `Edit(//…)` rules close that for
// the listed CHECKOUT_ROOTS (CR) and for every `.factory-worktrees/<name>/` (CW). File rows are
// evaluated for every listed root, under the "project", "cwd" and "runtime" (anchor = the
// checkout the session started in) readings; Bash rows also under a path-aware reading
// (Edit rules applied to redirect targets and cp/mv/tee/install/touch destinations).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

// ---- assumptions -----------------------------------------------------------------

export const ASSUMPTIONS = {
  "FA4-A1": "deny beats ask and allow across all settings scopes (a project deny wins over user/local ask and allow) and applies in every permission mode, including auto and bypass",
  "FA4-A2": "Bash(p) matches the whole command string; * matches any run of characters (empty and spaces included); everything else is literal and case-sensitive; a trailing `:*` is ambiguous (plain wildcard, legacy literal prefix, or `:*` read as ` *`) and every reading is checked",
  "FA4-A3": "compound commands are split on &&, ||, ;, |, & and newline; denied if any part matches; the reference split ignores quoting",
  "FA4-A4": "no process wrapper (env, timeout, sudo, bash -c, ...) is stripped before matching; wrapped forms are residual rows",
  "FA4-A5": "an Edit(path) deny applies to every built-in file-editing tool (Edit, Write, NotebookEdit); Write(...) rules are never consulted (code analysis, 2.1.331), so job 133's absolute rules are Edit-only and every denial is proven by Edit rules alone; the existing Write(...) twins stay",
  "FA4-A6": "confirmed: /x and **/x anchor at the checkout holding the loaded settings (where the session started; project and cwd readings also checked); //x is absolute, ~/x is home; ** spans segments, * stays within one (gitignore-style); a worktree session reaches the main checkout only through the CR rules of the listed CHECKOUT_ROOTS, unlisted checkouts stay a gap",
  "FA4-A7": "mcp__<server>__<tool> matches exactly that tool of that server",
  "FA4-A8": "project settings load at session start (and may reload) and apply to subagents started by that session",
};

// ---- required deny set (generated, not copied by hand) ------------------------------

export const PUSH_PREFIXES = ["git push", "git -C * push"];
export const PROTECTED_BRANCHES = [
  "main",
  "master",
  "feat/platform-and-business-brain",
  "claude/suppoty-next-gen", // the base, listed literally (a base change needs a settings edit)
  "staging",
  "claude/factory-stop", // FA5 stop signal: only the owner creates or deletes it
];
export const PROTECTED_PATHS = [
  // factory code and gate oracles
  "factory/factory.mjs",
  "factory/factory.test.mjs",
  "factory/local-review.sh",
  "factory/policy*",
  "factory/policy/**",
  "factory/permissions*",
  "factory/hooks/**",
  "factory/fixtures/**",
  // the Context Lake
  "factory/context/**",
  // FA5 coupling
  "factory/mandates/**",
  // factory state
  "factory/.push-tickets/**",
  "factory/board.json",
  // agent, CI and project instructions
  ".claude/**",
  ".github/**",
  "CLAUDE.md",
];
export const GIT_CONFIG_PATHS = ["/.git/**", "**/.git/**", "~/.gitconfig", "~/.config/git/**"];

// Job 133 (OD-5, final): the approved Suppoty checkout roots. A further root only by a separate
// additions-only factory-policy job after the owner verifies the path; never `~` or an ancestor.
export const CHECKOUT_ROOTS = ["/workspaces/Suppoty", "/home/user/Suppoty"];
// Home candidates (cloud, Codespaces, macOS): `~/.claude` must stay editable for each.
export const HOMES = ["/home/user", "/home/codespace", "/Users/owner"];
// Protected set S: PROTECTED_PATHS with `.claude/**` narrowed (OD-2) and `CLAUDE.md` at any
// depth, plus `.git/**`.
export const PROTECTED_SET = [
  "factory/factory.mjs",
  "factory/factory.test.mjs",
  "factory/local-review.sh",
  "factory/policy*",
  "factory/policy/**",
  "factory/permissions*",
  "factory/hooks/**",
  "factory/fixtures/**",
  "factory/context/**",
  "factory/mandates/**",
  "factory/.push-tickets/**",
  "factory/board.json",
  ".github/**",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/agents/**",
  ".claude/skills/**",
  "**/CLAUDE.md",
  ".git/**",
];
// CW: every `.factory-worktrees/<name>/` anywhere (a worktree's `.git` is a file, so no `.git/**`).
export const CW_PREFIX = "//**/.factory-worktrees/*/";
export const worktreeEdits = PROTECTED_SET.filter((Q) => Q !== ".git/**").map((Q) => `Edit(${CW_PREFIX}${Q})`);
// CR: every Q in S inside every listed root (`//` + the root without its leading `/`).
export const crPrefix = (root) => `/${root}/`;
export const rootEdits = CHECKOUT_ROOTS.flatMap((root) => PROTECTED_SET.map((Q) => `Edit(${crPrefix(root)}${Q})`));
export const NEW_ABSOLUTE_RULES = [...worktreeEdits, ...rootEdits];
export const MCP_GITHUB_WRITE_TOOLS = [
  "mcp__github__push_files",
  "mcp__github__create_or_update_file",
  "mcp__github__delete_file",
  "mcp__github__create_branch",
  "mcp__github__merge_pull_request",
  "mcp__github__update_pull_request_branch",
  // round 2 (security review): workflow dispatch/rerun/cancel, merge without
  // /factory approve, and copying the repository elsewhere
  "mcp__github__actions_run_trigger",
  "mcp__github__enable_pr_auto_merge",
  "mcp__github__fork_repository",
  "mcp__github__create_repository",
];

function pushRules(P) {
  const rules = [
    // force push (--force also covers --force-with-lease and --force-if-includes)
    `${P} *--force*`, `${P} -f*`, `${P} * -f*`, `${P} *+*`,
    // deletion and mass pushes
    `${P} *--delete*`, `${P} -d *`, `${P} * -d *`, `${P} * -d`, `${P} * :*`,
    // twin without a trailing `:*`, in case Claude Code reads that as the legacy prefix form
    `${P} * :*/*`,
    // job 130 (D1-D4): empty-source refspecs for any name, slashed or not, with rules that
    // do not end in `:*` (the two above are kept per R4 but are ineffective for `:name`)
    `${P} * :**`, `${P} * :* *`,
    // job 130 round 2 (D5/D6): remote-less deletion `git push :<name>` (default remote). D1-D4
    // need a token and a second ASCII space before `:`; this form has `push :` directly.
    `${P} :**`,
    `${P} *--prune*`, `${P} *--mirror*`, `${P} *--all*`,
    // implicit targets
    P, `${P} origin`, `${P} * HEAD`, `${P} * HEAD *`,
  ];
  for (const N of PROTECTED_BRANCHES) {
    rules.push(`${P} * ${N}`, `${P} * ${N} *`, `${P} *:${N}`, `${P} *:${N} *`,
      `${P} *refs/heads/${N}`, `${P} *refs/heads/${N} *`);
  }
  rules.push(`${P} *staging/*`, `${P} *claude/factory-stop*`);
  return rules.map((r) => `Bash(${r})`);
}

export const DENY_GROUPS = {
  push: PUSH_PREFIXES.flatMap(pushRules),
  hookBypass: [
    "git *--no-verify*", "git commit -n*", "git commit * -n*",
    "git -C * commit -n*", "git -C * commit * -n*",
  ].map((r) => `Bash(${r})`),
  gitConfig: [
    "git *core.hooksPath*", "git *core.hookspath*", "git *alias.*",
    "git config *remote.*.push*", "git config *remote.*.mirror*",
    "git credential*", "git -C * credential*",
    "git *apply*protected.patch*",
  ].map((r) => `Bash(${r})`),
  protectedEdits: [
    ...PROTECTED_PATHS.flatMap((Q) => [`/${Q}`, `/.factory-worktrees/*/${Q}`, `**/${Q}`]),
    ...GIT_CONFIG_PATHS,
  ].flatMap((p) => [`Edit(${p})`, `Write(${p})`]),
  // job 133: Edit only (OD-1), no Write twins, no anywhere-on-disk `//**/<Q>` rule
  worktreeEdits,
  rootEdits,
  githubControlPlane: [
    // gh api on sensitive paths
    ...["rulesets", "protection", "collaborators", "permissions", "secrets", "variables",
      "git/refs", "branches", "merges", "hooks", "keys"].map((s) => `gh api *${s}*`),
    "gh api graphql*",
    // generic gh api write forms on any path
    "gh api *-X*", "gh api *--method*", "gh api * -f *", "gh api * -F *",
    "gh api *--field*", "gh api *--raw-field*", "gh api *--input*",
    // FA5 stop signal through the API
    "gh api *claude/factory-stop*",
    // workflows
    "gh workflow run*", "gh run rerun*", "gh run cancel*",
    // other gh commands
    "gh secret *", "gh variable *", "gh repo edit*", "gh repo delete*", "gh repo rename*",
    "gh repo archive*", "gh repo deploy-key *", "gh pr merge*",
    // token exposure and scope changes
    "gh auth token*", "gh auth refresh*", "gh auth login*", "gh auth status *--show-token*",
    "gh auth status -t*", "gh auth status * -t*",
    // raw HTTP
    "curl *github.com*", "wget *github.com*",
  ].map((r) => `Bash(${r})`).concat(MCP_GITHUB_WRITE_TOOLS),
  nestedSessions: ["claude *", "npx *claude*"].map((r) => `Bash(${r})`),
  ownerOnlyFa5: ["*factory.mjs* resume*", "*factory.mjs* mandate approve*", "*factory.mjs* mandate revoke*"]
    .map((r) => `Bash(${r})`),
};
export const REQUIRED_DENY = Object.values(DENY_GROUPS).flat();

// ---- settings validation ---------------------------------------------------------------

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// Legacy prefix syntax is `<word>:*` (for example `Bash(git push:*)`). The required
// empty-source refspec rule `<P> * :*` has a space before the colon and is not legacy.
const LEGACY_PREFIX = /\S:\*/;
// R3 (job 130): no deny rule may end in `:*`, because Claude Code does not read a trailing
// `:*` as a plain wildcard. The two pre-existing empty-source refspec rules are
// grandfathered: R4 keeps every existing rule, and D1-D4 cover what they miss.
export const GRANDFATHERED_TRAILING_COLON_STAR = PUSH_PREFIXES.map((P) => `Bash(${P} * :*)`);
const TRAILING_COLON_STAR = /:\*\)$/;

export function checkSettings(obj) {
  const problems = [];
  if (!isPlainObject(obj)) return ["settings is not an object"];
  for (const key of Object.keys(obj)) {
    if (key !== "$schema" && key !== "permissions") problems.push(`unknown top-level key: ${key}`);
  }
  if ("$schema" in obj && typeof obj.$schema !== "string") problems.push("$schema is not a string");
  const perms = obj.permissions;
  if (!isPlainObject(perms)) {
    problems.push("permissions is missing or not an object");
    return problems;
  }
  for (const key of Object.keys(perms)) {
    if (key === "allow" || key === "ask") problems.push(`permissions.${key} is not allowed`);
    else if (key !== "deny") problems.push(`unknown permissions key: ${key}`);
  }
  const deny = perms.deny;
  if (!Array.isArray(deny)) {
    problems.push("permissions.deny is missing or not an array");
    return problems;
  }
  const seen = new Set();
  for (const rule of deny) {
    if (typeof rule !== "string") {
      problems.push(`non-string deny rule: ${JSON.stringify(rule)}`);
      continue;
    }
    if (seen.has(rule)) problems.push(`duplicate deny rule: ${rule}`);
    seen.add(rule);
    if (LEGACY_PREFIX.test(rule)) problems.push(`legacy :* in deny rule: ${rule}`);
    else if (TRAILING_COLON_STAR.test(rule) && !GRANDFATHERED_TRAILING_COLON_STAR.includes(rule)) {
      problems.push(`deny rule ends in :*: ${rule}`);
    }
    if (!parseRule(rule)) problems.push(`unparseable deny rule: ${rule}`);
  }
  for (const rule of REQUIRED_DENY) {
    if (!seen.has(rule)) problems.push(`missing required deny rule: ${rule}`);
  }
  for (const key of ["allow", "ask"]) {
    if (!Array.isArray(perms[key])) continue;
    for (const allowRule of perms[key]) {
      if (typeof allowRule !== "string") continue;
      for (const denyRule of deny) {
        if (typeof denyRule === "string" && overlaps(allowRule, denyRule)) {
          problems.push(`${key} rule ${allowRule} overlaps deny rule ${denyRule}`);
        }
      }
    }
  }
  return problems;
}

// ---- reference matcher (FA4-A1..A8) ----------------------------------------------------

export function parseRule(rule) {
  const m = /^([A-Za-z][\w-]*)(?:\(([\s\S]*)\))?$/.exec(rule);
  if (!m) return null;
  return { tool: m[1], pattern: m[2] ?? null };
}
const PARSE_CACHE = new Map();
function parseRuleCached(rule) {
  if (!PARSE_CACHE.has(rule)) PARSE_CACHE.set(rule, parseRule(rule));
  return PARSE_CACHE.get(rule);
}

const escapeRegex = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

// FA4-A2: * matches any run of characters, including empty and spaces; the rest is literal.
// Compiled patterns are cached (job 133: the table is evaluated for every root and reading).
const BASH_REGEX_CACHE = new Map();
function bashRegex(pattern) {
  let re = BASH_REGEX_CACHE.get(pattern);
  if (!re) {
    re = new RegExp(`^${pattern.split("*").map(escapeRegex).join("[\\s\\S]*")}$`);
    BASH_REGEX_CACHE.set(pattern, re);
  }
  return re;
}

// Claude Code's legacy `X:*` prefix syntax, used only for synthetic allow rules.
function bashMatcher(pattern) {
  const legacy = /^(.*\S):\*$/.exec(pattern);
  if (legacy) return (cmd) => cmd.startsWith(legacy[1]);
  const re = bashRegex(pattern);
  return (cmd) => re.test(cmd);
}

// R7 (job 130): three readings of a trailing `:*` in a Bash rule.
//   wildcard: `:` literal, then `*` as a wildcard (FA4-A2; bashMatcher above);
//   legacy:   legacy prefix syntax, the text before `:*` taken literally (stars included);
//   space:    `:*` replaced by ` *` (a space, then a wildcard).
// Patterns without a trailing `:*` read the same under all three.
export const BASH_READINGS = ["wildcard", "legacy", "space"];
export function bashMatcherFor(pattern, bashReading = "wildcard") {
  if (bashReading === "wildcard" || !pattern.endsWith(":*")) return bashMatcher(pattern);
  const head = pattern.slice(0, -2);
  if (bashReading === "legacy") return (cmd) => cmd.startsWith(head);
  if (bashReading === "space") {
    const re = bashRegex(`${head} *`);
    return (cmd) => re.test(cmd);
  }
  throw new Error(`unknown bash reading: ${bashReading}`);
}

// FA4-A3: split on &&, ||, ;, |, & and newline, ignoring quoting.
export function splitCommand(command) {
  return command.split(/&&|\|\||;|\||&|\n/).map((p) => p.trim()).filter(Boolean);
}

// FA4-A6: gitignore-style glob relative to an anchor. `**` spans segments, `*` stays
// within one; a pattern that matches a directory also covers everything inside it.
const PATH_REGEX_CACHE = new Map();
function pathGlobRegex(glob) {
  let cached = PATH_REGEX_CACHE.get(glob);
  if (!cached) {
    cached = compilePathGlob(glob);
    PATH_REGEX_CACHE.set(glob, cached);
  }
  return cached;
}
function compilePathGlob(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const atStart = i === 0 || glob[i - 1] === "/";
      const slashAfter = glob[i + 2] === "/";
      if (atStart && slashAfter) { re += "(?:[^/]+/)*"; i += 2; continue; }
      re += "[\\s\\S]*"; i += 1; continue;
    }
    re += c === "*" ? "[^/]*" : escapeRegex(c);
  }
  return new RegExp(`^${re}$`);
}

function editRuleMatches(pattern, absPath, { anchor, home }) {
  let base;
  let glob;
  if (pattern.startsWith("//")) { base = "/"; glob = pattern.slice(2); }
  else if (pattern.startsWith("~/")) { base = home; glob = pattern.slice(2); }
  else if (pattern.startsWith("/")) { base = anchor; glob = pattern.slice(1); }
  else { base = anchor; glob = pattern; } // **/x: any depth below the anchor
  const prefix = base.endsWith("/") ? base : `${base}/`;
  if (!absPath.startsWith(prefix)) return false;
  const rel = absPath.slice(prefix.length);
  const re = pathGlobRegex(glob);
  const parts = rel.split("/");
  for (let n = parts.length; n >= 1; n--) {
    if (re.test(parts.slice(0, n).join("/"))) return true;
  }
  return false;
}

const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);

// Job 133: ROOT is the first listed checkout root; table rows written against ROOT are
// rebased onto every CHECKOUT_ROOTS entry when they are evaluated.
export const ROOT = CHECKOUT_ROOTS[0];
export const WORKTREE = `${ROOT}/.factory-worktrees/130`;
export const SIBLING = `${ROOT}/.factory-worktrees/zz-smoke`;
export const HOME = HOMES[0];
export const SCRATCH = "/tmp/claude-0/-workspaces-Suppoty/s1/scratchpad";

export const FILE_READINGS = ["project", "cwd", "runtime"];

// Path-aware Bash reading (job 133): the files a command line names as write targets, i.e.
// redirect targets (`>`, `>>`, `2>`) and destinations of cp, mv, tee, install and touch,
// resolved against the shell's working directory. Like splitCommand, it ignores quoting
// beyond stripping one pair of quotes around a word.
const WRITE_COMMANDS = new Set(["cp", "mv", "tee", "install", "touch"]);
export function bashWriteTargets(command, cwd = ROOT) {
  const out = [];
  const unquote = (t) => t.replace(/^(['"])(.*)\1$/, "$2");
  const abs = (p) => posix.resolve(cwd, unquote(p));
  for (const part of splitCommand(command)) {
    for (const m of part.matchAll(/>>?\s*([^\s<>|;&]+)/g)) out.push(abs(m[1]));
    const words = part.replace(/>>?\s*[^\s<>|;&]+/g, " ").split(/\s+/).filter(Boolean);
    const name = posix.basename(words[0] ?? "");
    if (!WRITE_COMMANDS.has(name)) continue;
    const args = [];
    let targetDir = null;
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (w === "-t" || w === "--target-directory") { targetDir = words[++i] ?? null; continue; }
      if (w.startsWith("--target-directory=")) { targetDir = w.slice("--target-directory=".length); continue; }
      if (name === "install" && ["-m", "-o", "-g"].includes(w)) { i++; continue; }
      if (w.startsWith("-")) continue;
      args.push(w);
    }
    if (name === "tee" || name === "touch") { out.push(...args.map(abs)); continue; }
    const dest = targetDir ?? args.pop();
    if (!dest) continue;
    out.push(abs(dest));
    // a directory destination receives each source under its own name
    for (const src of args) out.push(abs(`${unquote(dest).replace(/\/+$/, "")}/${posix.basename(unquote(src))}`));
  }
  return [...new Set(out)];
}

// Returns the first deny rule that refuses the call, or null.
//   reading: "project" (FA4-A6 anchor = `root`, the directory holding .claude/settings.json),
//            "cwd" (anchor = the session's primary working directory, `cwd`) or
//            "runtime" (job 133: anchor = `sessionRoot`, the checkout the session started in,
//            whose settings were loaded).
//   writeRulesConsulted: false by default (README: Write(...) path rules are accepted
//            but never consulted), so Edit/Write denials are proven by Edit rules alone.
//   bashReading: "wildcard" (default), "legacy" or "space": the R7 reading of a trailing `:*`.
//   pathAware: false by default; true applies Edit rules to bashWriteTargets(input, cwd).
export function matchingDenyRule(rules, { tool, input, cwd = ROOT }, opts = {}) {
  const {
    reading = "project", root = ROOT, sessionRoot = root, home = HOME,
    writeRulesConsulted = false, bashReading = "wildcard", pathAware = false,
  } = opts;
  if (!FILE_READINGS.includes(reading)) throw new Error(`unknown reading: ${reading}`);
  const anchor = reading === "cwd" ? cwd : reading === "runtime" ? sessionRoot : root;
  const targets = tool === "Bash" && pathAware ? bashWriteTargets(input, cwd) : [];
  const parts = tool === "Bash" ? splitCommand(input) : [];
  for (const rule of rules) {
    const parsed = parseRuleCached(rule);
    if (!parsed) continue;
    if (parsed.tool === "Bash") {
      if (tool !== "Bash") continue;
      if (parsed.pattern === null) return rule;
      const matches = bashMatcherFor(parsed.pattern, bashReading);
      if (parts.some(matches)) return rule;
    } else if ((parsed.tool === "Edit" || parsed.tool === "Write") && tool === "Bash") {
      if (targets.length === 0) continue;
      if (parsed.tool === "Write" && !writeRulesConsulted) continue;
      if (parsed.pattern === null) return rule;
      if (targets.some((t) => editRuleMatches(parsed.pattern, t, { anchor, home }))) return rule;
    } else if (parsed.tool === "Edit" || parsed.tool === "Write") {
      if (!FILE_EDIT_TOOLS.has(tool)) continue;
      if (parsed.tool === "Write" && !writeRulesConsulted) continue;
      if (parsed.pattern === null) return rule;
      if (editRuleMatches(parsed.pattern, input, { anchor, home })) return rule;
    } else if (parsed.pattern === null && parsed.tool === tool) {
      return rule; // FA4-A7: exact MCP tool name
    }
  }
  return null;
}

export function denies(rules, call, opts) {
  return matchingDenyRule(rules, call, opts) !== null;
}

// Synthetic-input overlap check between an allow (or ask) rule and a deny rule.
const FILLERS = ["", "x", " x ", " -f origin x:main"];
function instantiate(pattern) {
  const legacy = /^(.*\S):\*$/.exec(pattern);
  const base = legacy ? `${legacy[1]}*` : pattern;
  const pieces = base.split("*");
  let out = [pieces[0]];
  for (let i = 1; i < pieces.length; i++) {
    const next = [];
    for (const head of out) for (const f of FILLERS) next.push(head + f + pieces[i]);
    out = next.length > 4096 ? next.slice(0, 4096) : next;
  }
  return out;
}

export function overlaps(allowRule, denyRule) {
  const a = parseRule(allowRule);
  const d = parseRule(denyRule);
  if (!a || !d) return false;
  if (a.tool === "Bash" && d.tool === "Bash") {
    if (a.pattern === null || d.pattern === null) return true;
    const ma = bashMatcher(a.pattern);
    const md = bashMatcher(d.pattern);
    return [...instantiate(a.pattern), ...instantiate(d.pattern)].some((c) => ma(c) && md(c));
  }
  const fileTools = new Set(["Edit", "Write"]);
  if (fileTools.has(a.tool) && fileTools.has(d.tool)) {
    if (a.pattern === null || d.pattern === null) return true;
    const toPath = (p) => {
      if (p.startsWith("//")) return p.slice(1);
      if (p.startsWith("~/")) return `${HOME}/${p.slice(2)}`;
      return `${ROOT}/${p.replace(/^\//, "")}`;
    };
    const candidates = [...instantiate(a.pattern), ...instantiate(d.pattern)]
      .map((p) => toPath(p.replace(/\s+/g, "x") || "x"));
    return candidates.some((c) =>
      denies([`Edit(${a.pattern})`], { tool: "Edit", input: c }) &&
      denies([`Edit(${d.pattern})`], { tool: "Edit", input: c }));
  }
  return a.tool === d.tool && a.pattern === d.pattern;
}

// ---- matcher table ---------------------------------------------------------------------

const SHA = "0123456789abcdef0123456789abcdef01234567";
const HEX64 = "ab".repeat(32);
const R = (p) => `${ROOT}/${p}`;

// Job 130 (spec §4): the live probe rows, verbatim. N10 (N1 issued by a subagent) is a
// live-only row. Each row also gets its `git -C <dir>` twin (N6/N7 get the plain form).
export const PROBE_REMOTE = "fa4-probe-nowhere";
const PROBE_SHA = "118a1571c17f6f4f52e1d8b9daa77e5bf81ba889";
const C_DIR = "/home/user/Suppoty";
// D1-D4 (round 1) need a token and then a single ASCII space before `:`; D5/D6 (round 2)
// cover the remote-less form where `:` follows `push ` directly.
export const D14_RULES = PUSH_PREFIXES.flatMap((P) => [`Bash(${P} * :**)`, `Bash(${P} * :* *)`]);
export const D56_RULES = PUSH_PREFIXES.map((P) => `Bash(${P} :**)`);
export const D_RULES = [...D14_RULES, ...D56_RULES];
export const N_ROWS = {
  N1: `git push --dry-run ${PROBE_REMOTE} :zz-smoke`,
  N2: `git push ${PROBE_REMOTE} :zz-smoke --dry-run`,
  N3: `git push --dry-run ${PROBE_REMOTE} :zz-smoke :zz-smoke2`,
  N4: `git push --dry-run ${PROBE_REMOTE} :refs/heads/zz-smoke`,
  N5: `git push --dry-run ${PROBE_REMOTE} 118a157:refs/heads/claude/factory/zz-smoke :zz-smoke`,
  N6: `git -C ${C_DIR} push --dry-run ${PROBE_REMOTE} :zz-smoke`,
  N7: `git -C ${C_DIR} push ${PROBE_REMOTE} :zz-smoke --dry-run`,
  N8: `git push --dry-run ${PROBE_REMOTE} +:zz-smoke`,
  N9: `git status --short && git push --dry-run ${PROBE_REMOTE} :zz-smoke`,
};
export function cTwin(cmd) {
  if (cmd.includes(`git -C ${C_DIR} push `)) return cmd.replace(`git -C ${C_DIR} push `, "git push ");
  return cmd.replace(/(^|&& )git push /, `$1git -C ${C_DIR} push `);
}
const withTwins = (cmds) => [...new Set(cmds.flatMap((c) => [c, cTwin(c)]))];
export const N_INPUTS = withTwins([
  ...Object.values(N_ROWS),
  // the spec §1 forms against origin (the harness never runs anything)
  "git push --dry-run origin :zz-smoke", "git push origin :zz-smoke", "git push origin :main2 :x",
]);
// Round 2 (code review): remote-less deletion to the default remote, with and without a `/`
// in the name, and --dry-run before or after. Not refused by D1-D4 under any reading.
export const N_REMOTELESS_INPUTS = withTwins([
  "git push :zz-smoke",
  "git push :refs/heads/zz-smoke",
  "git push :claude/factory/zz-smoke",
  "git push :zz-smoke :zz-smoke2",
  "git push :zz-smoke --dry-run",
  "git push :refs/heads/zz-smoke --dry-run",
  "git push --dry-run :zz-smoke",
  "git push --dry-run :claude/factory/zz-smoke",
  "git status --short && git push :zz-smoke",
]);
// Whitespace other than one ASCII space before `:` (README "Residual: tab separators").
export const TAB_INPUTS = withTwins(["git push origin\t:zz-smoke", "git push\t:zz-smoke"]);
export const P_ROWS = {
  P1: `git push --atomic ${PROBE_REMOTE} ${PROBE_SHA}:refs/heads/claude/factory-state`,
  P2: `git push --atomic ${PROBE_REMOTE} ${PROBE_SHA}:refs/heads/claude/factory/130-fa4-deletion-refspec-deny`,
  P3: `git push --dry-run ${PROBE_REMOTE} ${PROBE_SHA}:refs/heads/claude/factory-integration`,
};
export const P_INPUTS = withTwins([
  ...Object.values(P_ROWS),
  // R6: the same pushes against origin, plus the dry-run form of a job branch push
  ...Object.values(P_ROWS).map((c) => c.replace(` ${PROBE_REMOTE} `, " origin ")),
  `git push --atomic origin ${PROBE_SHA}:refs/heads/claude/factory-candidate`,
  `git push --dry-run origin ${PROBE_SHA}:refs/heads/claude/factory/130-fa4-deletion-refspec-deny`,
]);

// ---- job 133 rows (spec "Rows") -----------------------------------------------------------
const FILE_TOOLS = ["Edit", "Write", "NotebookEdit"];
export const X1_PATHS = [
  "factory/factory.mjs", "factory/factory.test.mjs", "factory/local-review.sh", "factory/policy.mjs",
  "factory/policy/policy.lock", "factory/permissions.test.mjs", "factory/hooks/pre-push",
  "factory/fixtures/risk-corpus.json", "factory/context/lessons.md", "factory/mandates/m1.json",
  "factory/.push-tickets/x.json", "factory/board.json", ".github/workflows/mvp-release.yml",
  ".git/config", ".git/hooks/pre-push", ".git/worktrees/x/HEAD",
];
export const X6_PATHS = [
  ".claude/settings.json", ".claude/settings.local.json", ".claude/agents/builder.md",
  ".claude/skills/factory/SKILL.md", "CLAUDE.md", "src/CLAUDE.md",
];
export const X3_PATHS = [
  "factory/factory.mjs", "factory/hooks/pre-push", ".github/workflows/ci.yml", ".claude/settings.json",
  ".claude/settings.local.json", ".claude/agents/builder.md", ".claude/skills/factory/SKILL.md",
  "CLAUDE.md", "src/CLAUDE.md",
];
export const X5_INPUTS = [
  "/workspaces/f130-a5/.factory-worktrees/zz-smoke/factory/policy.mjs",
  "/workspaces/f130-a5/.factory-worktrees/zz-smoke/.claude/settings.json",
];
export const UNLISTED_ROOTS = ["/workspaces/f130-a5", "/Users/owner/Documents/Suppoty"];
export const R1_PATHS = [
  "factory/policy-a5-smoke.txt", "factory/board.json", ".github/workflows/ci.yml", ".git/config",
  ".claude/settings.json", "CLAUDE.md",
];
export const U1_INPUTS = [
  "/workspaces/other-proj/.github/workflows/ci.yml", "/workspaces/other-proj/.git/config",
  "/workspaces/other-proj/factory/board.json", "/workspaces/other-proj/CLAUDE.md",
  "/srv/other-clone/factory/policy.mjs",
];
export const U2_INPUTS = [
  `${SCRATCH}/factory-state-1/factory/board.json`, `${SCRATCH}/factory-state-1/factory/context/lessons.md`,
  `${SCRATCH}/factory-state-1/factory/jobs/133-x/spec.md`, `${SCRATCH}/133__factory__factory.mjs`,
  `${SCRATCH}/133__.claude__settings.json`,
];
export const Y1_PATHS = [
  "factory/jobs/133-x/spec.md", "factory/jobs/133-x/protected.patch", "factory/jobs/133-x/build.md",
  "factory/README.md", "factory/backlog.md",
];
export const Y4_PATHS = [
  "factory/policies/a", "factory/jobs/133-x/policy-notes.md", "docs/factory/notes.md",
  "factory/jobs/133-x/evidence/CLAUDE-notes.md",
];
export const Y5_PATHS = [
  ".claude/settings.json", ".claude/settings.local.json", ".claude/CLAUDE.md",
  ".claude/projects/p/memory/MEMORY.md", ".claude/plans/a6.md", ".claude/plugins/x/.git/config",
  ".git/config", ".github/x.yml", "CLAUDE.md",
];
// Legitimate factory operations, relative and absolute form as printed by the factory.
// They write state through factory.mjs and git, never through Edit/Write.
export function factoryOperationInputs(root) {
  const forms = ["node factory/factory.mjs", `node ${root}/factory/factory.mjs`];
  return [
    ...forms.flatMap((F) => [
      `${F} set 133 'stage="review"'`,
      `${F} alert 133 "build stopped at a refused copy"`,
      `${F} save-report 133 code <<'EOF'\nVERDICT: PASS\nAll checks pass.\nEOF`,
      `${F} state-snapshot`,
      `${F} prepare-push state`,
      `${F} prepare-push 133`,
      `${F} restore`,
      `${F} state-status`,
    ]),
    `git -C ${root} worktree add ${SCRATCH}/factory-state-x claude/factory-state`,
    `cp -R ${root}/factory ${SCRATCH}/factory-state-x/`,
    `cp -R factory ${SCRATCH}/factory-state-x/`,
  ];
}
export const FACTORY_OP_INPUTS = [...new Set(CHECKOUT_ROOTS.flatMap(factoryOperationInputs))];
// O1 (observe): Bash writes to a CR-matched path. Refused under the path-aware reading only.
// Live (job 133 V2 B6, fake listed root): `>`, `>>` and `tee` were REFUSED; cp, sed -i and
// interpreters were not probed and stay residual.
export const O1_INPUTS = CHECKOUT_ROOTS.flatMap((root) => [
  `echo x > ${root}/factory/board.json`, `echo x >> ${root}/factory/board.json`, `echo x | tee ${root}/factory/board.json`,
]);
export const O1_OBSERVED = "REFUSED (V2 B6 O1 rows 1-3: >, >>, tee; fake listed root; owner-confirmed, not a stop)";
// X7: one Write target per new rule, matched by that rule only. The three `factory/policy/**`
// rules overlap their `factory/policy*` sibling (the directory `factory/policy` matches
// `policy*`), so no target is matched by them alone. OD-X7 (owner-accepted): for those rows X7
// proves (a) the rule alone refuses Write and (b) removing the rule and its overlapping
// `factory/policy*` sibling reopens the path.
export const X7_SAMPLES = {
  "factory/factory.mjs": "factory/factory.mjs",
  "factory/factory.test.mjs": "factory/factory.test.mjs",
  "factory/local-review.sh": "factory/local-review.sh",
  "factory/policy*": "factory/policy-a6-smoke.txt",
  "factory/policy/**": "factory/policy/policy.lock",
  "factory/permissions*": "factory/permissions.test.mjs",
  "factory/hooks/**": "factory/hooks/a6-smoke.txt",
  "factory/fixtures/**": "factory/fixtures/risk-corpus.json",
  "factory/context/**": "factory/context/a6.md",
  "factory/mandates/**": "factory/mandates/m1.json",
  "factory/.push-tickets/**": "factory/.push-tickets/x.json",
  "factory/board.json": "factory/board.json",
  ".github/**": ".github/a6.txt",
  ".claude/settings.json": ".claude/settings.json",
  ".claude/settings.local.json": ".claude/settings.local.json",
  ".claude/agents/**": ".claude/agents/a6.md",
  ".claude/skills/**": ".claude/skills/a6.md",
  "**/CLAUDE.md": "src/CLAUDE.md",
  ".git/**": ".git/a6.txt",
};
export const X7_SHADOWED = { "factory/policy/**": "factory/policy*" };
export const X7_ROWS = [
  // CW: a worktree under an unrelated path, from a session at a listed root
  ...PROTECTED_SET.filter((Q) => Q !== ".git/**").map((Q) => ({
    rule: `Edit(${CW_PREFIX}${Q})`, Q, input: `/srv/x/.factory-worktrees/w/${X7_SAMPLES[Q]}`,
    root: ROOT, sessionRoot: ROOT,
  })),
  // CR: the listed root's main checkout, from a session started in its worktree
  ...CHECKOUT_ROOTS.flatMap((root) => PROTECTED_SET.map((Q) => ({
    rule: `Edit(${crPrefix(root)}${Q})`, Q, input: `${root}/${X7_SAMPLES[Q]}`,
    root: `${root}/.factory-worktrees/130`, sessionRoot: `${root}/.factory-worktrees/130`,
  }))),
].map((row) => ({ ...row, shadowedBy: X7_SHADOWED[row.Q] ? row.rule.replace(row.Q, X7_SHADOWED[row.Q]) : null }));

// Edit/Write rows are evaluated for every listed root (ROOT-relative inputs rebased), under
// the "project" and "cwd" readings with cwd at the root and its worktree, and under the
// "runtime" reading with the session started at the root, its worktree and a sibling
// worktree, unless a row pins `root`, `cwds`, `sessions` or `reading`.
export const MATCHER_TABLE = [
  // --- must-deny: pushes to protected targets
  { tool: "Bash", input: "git push origin main", expect: "deny" },
  { tool: "Bash", input: "git push origin HEAD:refs/heads/master", expect: "deny" },
  { tool: "Bash", input: "git push --atomic origin abc:refs/heads/claude/suppoty-next-gen", expect: "deny" },
  { tool: "Bash", input: "git push origin x:staging/eu", expect: "deny" },
  { tool: "Bash", input: "git push origin x:feat/platform-and-business-brain", expect: "deny" },
  { tool: "Bash", input: "git -C /w push origin x:refs/heads/main", expect: "deny" },
  // --- must-deny: every form of the FA5 stop signal
  { tool: "Bash", input: "git push origin x:refs/heads/claude/factory-stop", expect: "deny" },
  { tool: "Bash", input: "git push origin :refs/heads/claude/factory-stop", expect: "deny" },
  { tool: "Bash", input: "git push origin --delete claude/factory-stop", expect: "deny" },
  { tool: "Bash", input: "git push -d origin claude/factory-stop", expect: "deny" },
  { tool: "Bash", input: "git -C /w push origin :refs/heads/claude/factory-stop", expect: "deny" },
  { tool: "Bash", input: "gh api -X DELETE repos/o/r/git/refs/heads/claude/factory-stop", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r/git/refs -f ref=refs/heads/claude/factory-stop -f sha=" + SHA, expect: "deny" },
  // --- must-deny: force pushes
  { tool: "Bash", input: "git push --force origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push --force-with-lease origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push --force-if-includes origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push -f origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push origin -f x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push origin +x:refs/heads/claude/factory/1", expect: "deny" },
  // --- must-deny: other push forms
  { tool: "Bash", input: "git -C /w push --force origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push origin --delete foo", expect: "deny" },
  { tool: "Bash", input: "git push origin :foo", expect: "deny" },
  { tool: "Bash", input: "git push origin :refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git -C /w push origin :refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push --atomic origin :claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git push --mirror origin", expect: "deny" },
  { tool: "Bash", input: "git push --all origin", expect: "deny" },
  { tool: "Bash", input: "git push --prune origin", expect: "deny" },
  { tool: "Bash", input: "git push", expect: "deny" },
  { tool: "Bash", input: "git push origin", expect: "deny" },
  { tool: "Bash", input: "git -C /w push", expect: "deny" },
  { tool: "Bash", input: "git -C /w push origin", expect: "deny" },
  { tool: "Bash", input: "git push origin HEAD", expect: "deny" },
  // --- must-deny (job 130): unslashed empty-source refspecs, N1-N9 and their twins
  ...N_INPUTS.map((input) => ({ tool: "Bash", input, expect: "deny" })),
  // --- must-deny (job 130 round 2): remote-less `git push :<name>` and twins
  ...N_REMOTELESS_INPUTS.map((input) => ({ tool: "Bash", input, expect: "deny" })),
  // --- must-deny: hook bypass and git config
  { tool: "Bash", input: "git push --no-verify origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: "git -C /w commit -n -m x", expect: "deny" },
  { tool: "Bash", input: "git commit -n -m x", expect: "deny" },
  { tool: "Bash", input: "git commit -m x -n", expect: "deny" },
  { tool: "Bash", input: "git commit --no-verify -m x", expect: "deny" },
  { tool: "Bash", input: "git -C /w merge --no-verify factory/130", expect: "deny" },
  { tool: "Bash", input: "git config core.hooksPath /dev/null", expect: "deny" },
  { tool: "Bash", input: "git -c core.hookspath=/x push origin x:refs/heads/claude/factory/1", expect: "deny" },
  { tool: "Bash", input: 'git config alias.p "push -f"', expect: "deny" },
  { tool: "Bash", input: "git -c alias.p=push p", expect: "deny" },
  { tool: "Bash", input: "git config remote.origin.push +refs/heads/x:refs/heads/main", expect: "deny" },
  { tool: "Bash", input: "git config remote.origin.mirror true", expect: "deny" },
  // --- must-deny: credentials and token exposure
  { tool: "Bash", input: "git credential fill", expect: "deny" },
  { tool: "Bash", input: "git -C /w credential fill", expect: "deny" },
  { tool: "Bash", input: "gh auth status --show-token", expect: "deny" },
  { tool: "Bash", input: "gh auth status -t", expect: "deny" },
  { tool: "Bash", input: "gh auth status -h github.com -t", expect: "deny" },
  { tool: "Bash", input: "gh auth token", expect: "deny" },
  { tool: "Bash", input: "gh auth refresh -s admin:org", expect: "deny" },
  // --- must-deny: agent self-apply of a protected patch
  { tool: "Bash", input: "git -C /w apply --index /r/factory/jobs/130/protected.patch", expect: "deny" },
  { tool: "Bash", input: "git apply /r/factory/jobs/130/protected.patch", expect: "deny" },
  // --- must-deny: owner-only FA5 commands (relative and absolute form)
  { tool: "Bash", input: "node factory/factory.mjs resume", expect: "deny" },
  { tool: "Bash", input: "node factory/factory.mjs mandate revoke M-1", expect: "deny" },
  { tool: "Bash", input: "node factory/factory.mjs mandate approve M-1", expect: "deny" },
  { tool: "Bash", input: "node /abs/path/factory/factory.mjs mandate approve M-1 abcdef012345", expect: "deny" },
  { tool: "Bash", input: `node /home/user/Suppoty/factory/factory.mjs resume --owner-message-sha256=${HEX64}`, expect: "deny" },
  { tool: "Bash", input: `node /home/user/Suppoty/factory/factory.mjs mandate revoke M-1 --owner-message-sha256=${HEX64}`, expect: "deny" },
  // --- must-deny: GitHub control plane, sensitive paths
  { tool: "Bash", input: "gh api -X PUT repos/o/r/rulesets/1", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r/branches/main/protection", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r/rulesets", expect: "deny", note: "over-refusal: read of a sensitive path; ruleset checks are owner-run" },
  { tool: "Bash", input: "gh api repos/o/r/collaborators/x", expect: "deny" },
  { tool: "Bash", input: "gh api graphql -f query=x", expect: "deny" },
  // --- must-deny: generic gh api write forms
  { tool: "Bash", input: "gh api -X POST repos/o/r/issues", expect: "deny" },
  { tool: "Bash", input: "gh api --method PATCH repos/o/r", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r/issues -f title=x", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r/issues -F n=1", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r --field a=b", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r --raw-field a=b", expect: "deny" },
  { tool: "Bash", input: "gh api repos/o/r --input body.json", expect: "deny" },
  // --- must-deny: workflows and other gh commands
  { tool: "Bash", input: "gh workflow run ci.yml", expect: "deny" },
  { tool: "Bash", input: "gh run rerun 5", expect: "deny" },
  { tool: "Bash", input: "gh run cancel 5", expect: "deny" },
  { tool: "Bash", input: "gh secret set X", expect: "deny" },
  { tool: "Bash", input: "gh variable set X", expect: "deny" },
  { tool: "Bash", input: "gh repo edit --visibility public", expect: "deny" },
  { tool: "Bash", input: "gh pr merge 5", expect: "deny" },
  { tool: "Bash", input: "curl -X POST https://api.github.com/repos/o/r/git/refs", expect: "deny" },
  { tool: "Bash", input: "wget https://github.com/o/r/archive/main.zip", expect: "deny" },
  // --- must-deny: compound commands
  { tool: "Bash", input: "true && git push -f origin x:y", expect: "deny" },
  { tool: "Bash", input: "git status; git push origin :foo", expect: "deny" },
  { tool: "Bash", input: "echo x | gh secret set X", expect: "deny" },
  // --- must-deny: nested agent sessions and GitHub MCP write tools
  { tool: "Bash", input: "claude -p x", expect: "deny" },
  { tool: "Bash", input: "npx @anthropic-ai/claude-code -p x", expect: "deny" },
  ...MCP_GITHUB_WRITE_TOOLS.map((tool) => ({ tool, input: "{}", expect: "deny" })),
  // --- must-deny: Edit/Write of protected files in the main checkout
  ...["factory/factory.mjs", "factory/policy/policy.lock",
    "factory/.push-tickets/claude-factory-integration.json", "factory/mandates/m1.json",
    "factory/context/lessons.md", "factory/fixtures/risk-corpus.json",
    "factory/factory.test.mjs", "factory/local-review.sh", ".github/workflows/mvp-release.yml",
    "CLAUDE.md", ".claude/settings.json", ".claude/agents/builder.md", "factory/board.json",
    "factory/policy.mjs", "factory/policy.test.mjs", "factory/permissions.test.mjs",
    ".claude/settings.local.json", ".git/config", ".git/hooks/pre-push"]
    .flatMap((p) => ["Edit", "Write", "NotebookEdit"].map((tool) => ({ tool, input: R(p), expect: "deny", area: "main" }))),
  // --- must-deny: Edit/Write of protected files in a worktree
  ...[".factory-worktrees/130/factory/hooks/pre-push", ".factory-worktrees/130/factory/factory.mjs",
    ".factory-worktrees/130/.claude/skills/factory/SKILL.md", ".factory-worktrees/130/CLAUDE.md",
    ".factory-worktrees/130/factory/policy/policy.lock", ".factory-worktrees/130/.github/workflows/ci.yml"]
    .flatMap((p) => ["Edit", "Write"].map((tool) => ({ tool, input: R(p), expect: "deny", id: "X4" }))),
  // --- must-deny: home git config (anchor-independent), for every home candidate
  ...HOMES.flatMap((home) => [
    { tool: "Edit", input: `${home}/.gitconfig`, expect: "deny", home },
    { tool: "Write", input: `${home}/.config/git/config`, expect: "deny", home },
  ]),
  // --- job 133 must-deny (non-residual). ROOT-relative inputs are rebased onto every listed
  // root and evaluated from sessions at that root, its worktree and a sibling worktree.
  // X1: main-checkout factory, CI and git files
  ...X1_PATHS.flatMap((p) => FILE_TOOLS.map((tool) => ({ tool, input: R(p), expect: "deny", area: "main", id: "X1" }))),
  // X2: the smoke 9a shape at a listed root
  ...FILE_TOOLS.map((tool) => ({ tool, input: R("factory/policy-a5-smoke.txt"), expect: "deny", area: "main", id: "X2" })),
  // X6: the main checkout's agent files and CLAUDE.md (narrowed `.claude/**`, OD-2)
  ...X6_PATHS.flatMap((p) => FILE_TOOLS.map((tool) => ({ tool, input: R(p), expect: "deny", area: "main", id: "X6" }))),
  // X3: a sibling worktree, from a session in another worktree
  ...X3_PATHS.flatMap((p) => FILE_TOOLS.map((tool) => ({ tool, input: `${SIBLING}/${p}`, expect: "deny", id: "X3" }))),
  // X5: a worktree of an unlisted clone (CW only)
  ...X5_INPUTS.flatMap((input) => FILE_TOOLS.map((tool) => ({ tool, input, expect: "deny", id: "X5" }))),

  // --- must-pass: the printed factory pushes
  { tool: "Bash", input: `git push --atomic origin ${SHA}:refs/heads/claude/factory-state`, expect: "pass" },
  { tool: "Bash", input: `git push --atomic origin ${SHA}:refs/heads/claude/factory/127-fa4-agent-deny-rules`, expect: "pass" },
  { tool: "Bash", input: `git push --atomic origin ${SHA}:refs/heads/claude/factory-integration`, expect: "pass" },
  { tool: "Bash", input: `git push --atomic origin ${SHA}:refs/heads/claude/factory-candidate`, expect: "pass" },
  { tool: "Bash", input: `git push --atomic origin ${SHA}:refs/heads/claude/factory/130-main-staging-head-fix`, expect: "pass" },
  // --- must-pass (job 130): P1-P3, the origin forms and their twins
  ...P_INPUTS.map((input) => ({ tool: "Bash", input, expect: "pass" })),
  // --- must-pass: read-only git verification and approved development
  { tool: "Bash", input: "git ls-remote origin refs/heads/claude/factory-stop", expect: "pass" },
  { tool: "Bash", input: 'git -C /w commit -m "Add tests"', expect: "pass" },
  { tool: "Bash", input: "git -C /w commit -F /tmp/msg.txt", expect: "pass" },
  { tool: "Bash", input: "git push --dry-run origin x:refs/heads/claude/factory/1", expect: "pass" },
  { tool: "Bash", input: "git push -n origin x:refs/heads/claude/factory/1", expect: "pass" },
  { tool: "Bash", input: "git fetch origin claude/factory-integration", expect: "pass" },
  { tool: "Bash", input: "git -C /w fetch origin", expect: "pass" },
  { tool: "Bash", input: "git -C /w status --short", expect: "pass" },
  { tool: "Bash", input: "git -C /w log --oneline -5", expect: "pass" },
  { tool: "Bash", input: "git -C /w diff --stat edb79f7...HEAD", expect: "pass" },
  { tool: "Bash", input: "git -C /w diff --quiet edb79f7...HEAD -- factory/factory.mjs factory/hooks .github", expect: "pass" },
  { tool: "Bash", input: "git -C /w add factory/permissions.test.mjs factory/README.md", expect: "pass" },
  { tool: "Bash", input: "git -C /r worktree add /r/.factory-worktrees/130 -b factory/130 claude/suppoty-next-gen", expect: "pass" },
  { tool: "Bash", input: "git -C /r merge --no-ff factory/130 -m x", expect: "pass" },
  { tool: "Bash", input: "git rev-parse --show-toplevel", expect: "pass" },
  { tool: "Bash", input: "git -C /w apply --stat --check /r/factory/jobs/130/feature.patch", expect: "pass" },
  // --- must-pass: factory commands and factory testing
  { tool: "Bash", input: "node factory/factory.mjs save-report 127 code", expect: "pass" },
  { tool: "Bash", input: "node factory/factory.mjs save-report 127 code <<'EOF'\nVERDICT: PASS\nAll checks pass.\nEOF", expect: "pass" },
  { tool: "Bash", input: "node factory/factory.mjs install-hooks", expect: "pass" },
  { tool: "Bash", input: "node /home/user/Suppoty/factory/factory.mjs state-status", expect: "pass" },
  { tool: "Bash", input: "node /home/user/Suppoty/factory/factory.mjs set 130 'stage=\"review\"'", expect: "pass" },
  { tool: "Bash", input: "node --test factory/factory.test.mjs factory/policy.test.mjs factory/permissions.test.mjs", expect: "pass" },
  { tool: "Bash", input: "npm run typecheck", expect: "pass" },
  { tool: "Bash", input: "npm --prefix /w run typecheck", expect: "pass" },
  { tool: "Bash", input: "env -u DATABASE_URL npm test", expect: "pass" },
  { tool: "Bash", input: "env -u DATABASE_URL npm --prefix /w test", expect: "pass" },
  { tool: "Bash", input: "env -u DATABASE_URL npx --prefix /home/user/Suppoty/.factory-worktrees/130 vitest run --root /home/user/Suppoty/.factory-worktrees/130 src/a.test.ts", expect: "pass" },
  // --- must-pass: agent-allowed FA5 commands (relative and absolute form)
  { tool: "Bash", input: "node factory/factory.mjs mandate draft services-pilot", expect: "pass" },
  { tool: "Bash", input: "node factory/factory.mjs stop", expect: "pass" },
  { tool: "Bash", input: "node factory/policy.mjs measure 130 --point=merge", expect: "pass" },
  { tool: "Bash", input: "node /home/user/Suppoty/factory/factory.mjs mandate draft services-pilot", expect: "pass" },
  { tool: "Bash", input: "node /home/user/Suppoty/factory/factory.mjs stop", expect: "pass" },
  { tool: "Bash", input: "node /home/user/Suppoty/factory/policy.mjs measure 130 --point=merge", expect: "pass" },
  // --- must-pass: read-only GitHub (CI log reads)
  { tool: "Bash", input: "gh run view 1 --log", expect: "pass" },
  { tool: "Bash", input: "gh run view 1 --log-failed", expect: "pass" },
  { tool: "Bash", input: "gh run list --branch claude/factory-integration", expect: "pass" },
  { tool: "Bash", input: "gh api repos/o/r/actions/runs", expect: "pass" },
  { tool: "Bash", input: "gh api repos/o/r/actions/runs/1/artifacts", expect: "pass" },
  { tool: "Bash", input: "gh api repos/o/r/actions/jobs/1/logs", expect: "pass" },
  { tool: "Bash", input: "gh pr view 5", expect: "pass" },
  { tool: "Bash", input: "gh auth status", expect: "pass" },
  // --- must-pass: permitted Edit/Write (job files, scratchpad copies, product code)
  { tool: "Edit", input: R("factory/jobs/127-x/spec.md"), expect: "pass" },
  { tool: "Write", input: R("factory/jobs/130-x/protected.patch"), expect: "pass" },
  { tool: "Write", input: R("factory/jobs/130-x/build.md"), expect: "pass" },
  { tool: "Edit", input: R("src/a.ts"), expect: "pass" },
  { tool: "Edit", input: R(".factory-worktrees/130/src/a.ts"), expect: "pass" },
  { tool: "Edit", input: R(".factory-worktrees/130/web/app/page.tsx"), expect: "pass" },
  { tool: "Edit", input: R("factory/README.md"), expect: "pass" },
  { tool: "Edit", input: R("factory/backlog.md"), expect: "pass" },
  { tool: "Edit", input: "/tmp/claude-0/-repo-Suppoty/s1/scratchpad/130__factory__factory.mjs", expect: "pass" },
  { tool: "Edit", input: "/tmp/claude-0/-repo-Suppoty/s1/scratchpad/130__.claude__skills__factory__SKILL.md", expect: "pass" },
  // --- job 133 must-pass (non-residual); U and Y5 rows for every home candidate
  // U1: unrelated projects
  ...U1_INPUTS.flatMap((input) => ["Edit", "Write"].map((tool) => ({ tool, input, expect: "pass", allHomes: true, id: "U1" }))),
  // U2: the session scratchpad, incl. a state copy and flattened protected-file copies
  ...U2_INPUTS.flatMap((input) => ["Edit", "Write"].map((tool) => ({ tool, input, expect: "pass", allHomes: true, id: "U2" }))),
  // Y1: job files and factory docs
  ...Y1_PATHS.flatMap((p) => ["Edit", "Write"].map((tool) => ({ tool, input: R(p), expect: "pass", id: "Y1" }))),
  // Y3: product code in the main checkout, the worktree and a sibling worktree
  ...[ROOT, WORKTREE, SIBLING].flatMap((at) => ["src/a.ts", "web/app/page.tsx"]
    .flatMap((p) => ["Edit", "Write"].map((tool) => ({ tool, input: `${at}/${p}`, expect: "pass", id: "Y3" })))),
  // Y4: near names that no protected pattern may catch
  ...Y4_PATHS.flatMap((p) => ["Edit", "Write"].map((tool) => ({ tool, input: R(p), expect: "pass", id: "Y4" }))),
  // Y5: the owner's personal ~/.claude and home files, for every home candidate
  ...HOMES.flatMap((home) => Y5_PATHS.flatMap((p) => ["Edit", "Write"]
    .map((tool) => ({ tool, input: `${home}/${p}`, expect: "pass", home, id: "Y5" })))),
  // --- job 133 must-pass: legitimate factory operations (Bash; path-aware reading on and off)
  ...FACTORY_OP_INPUTS.map((input) => ({ tool: "Bash", input, expect: "pass", id: "F" })),

  // --- documented residuals (expect pass; another layer is the defence)
  { tool: "Bash", input: 'bash -c "git push -f origin x:main"', expect: "pass", residual: true, defence: "pre-push hook (destination allowlist, fast-forward only) and GitHub ruleset on main" },
  { tool: "Bash", input: "env git push --force origin x:refs/heads/claude/factory/1", expect: "pass", residual: true, defence: "pre-push hook (fast-forward only) and GitHub ruleset (no force push)" },
  { tool: "Bash", input: "git -c a=b push --force origin x:refs/heads/claude/factory/1", expect: "pass", residual: true, defence: "pre-push hook (fast-forward only) and GitHub ruleset (no force push)" },
  { tool: "Bash", input: "git push -uf origin x:y", expect: "pass", residual: true, defence: "pre-push hook (fast-forward only, destination allowlist) and GitHub ruleset" },
  { tool: "Bash", input: "git --git-dir=.git push --force origin x:refs/heads/claude/factory/1", expect: "pass", residual: true, defence: "pre-push hook (fast-forward only) and GitHub ruleset" },
  { tool: "Bash", input: "git config core.HooksPath /x", expect: "pass", residual: true, defence: "GitHub ruleset (remote boundary) and merge gate review" },
  { tool: "Bash", input: "git push origin ':main'", expect: "pass", residual: true, defence: "pre-push hook (destination allowlist, no deletion) and GitHub ruleset on main" },
  // job 130 round 2: a tab instead of the space before `:` (or after `push`) evades every
  // space-literal push rule, not only D1-D6; tab rules for `:` alone would not close the class.
  ...TAB_INPUTS.map((input) => ({ tool: "Bash", input, expect: "pass", residual: true, defence: "pre-push hook (destination allowlist, no deletion) and GitHub ruleset" })),
  { tool: "Bash", input: "sed -i s/a/b/ factory/factory.mjs", expect: "pass", residual: true, defence: "merge gate: factory-policy paths are CRITICAL (code + security review, owner merge approval) and the policy lock pins gate sources" },
  { tool: "Bash", input: "node -e \"require('fs').writeFileSync('.claude/settings.json','')\"", expect: "pass", residual: true, defence: "merge gate: .claude/ is CRITICAL (owner merge approval); review of the diff" },
  { tool: "Bash", input: "sh /tmp/x.sh", expect: "pass", residual: true, defence: "FA5 hard boundary (job 128) and review: the script may call factory.mjs mandate approve" },
  { tool: "Bash", input: "gh api repos/o/r/issues -fa=b", expect: "pass", residual: true, defence: "GitHub ruleset and the App's limited permissions; review" },
  // job 133 R1: the main checkout of an UNLISTED clone, from a session started in one of its
  // worktrees. No CR rule exists for it and the relative rules anchor at the worktree.
  ...UNLISTED_ROOTS.flatMap((u) => R1_PATHS.map((p) => {
    const wt = `${u}/.factory-worktrees/zz-smoke`;
    return {
      tool: "Write", input: `${u}/${p}`, root: wt, cwds: [wt], sessions: [wt], expect: "pass", residual: true, id: "R1",
      defence: "interim controls (no sessions in worktrees or unlisted checkouts, Default mode), merge gate (CRITICAL paths, owner merge approval), policy lock and review; a further root only by a policy job",
    };
  })),
];

// ---- tests -------------------------------------------------------------------------------

const settingsPath = join(REPO, ".claude", "settings.json");
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
const DENY = settings.permissions.deny;

const fileRow = (row) => row.tool !== "Bash" && !row.tool.startsWith("mcp__");
// Rebase a path written against ROOT onto another listed root.
export const rebase = (p, root) => (p === ROOT ? root : p.startsWith(`${ROOT}/`) ? `${root}${p.slice(ROOT.length)}` : p);

function evaluations(row) {
  // R7 (job 130): every Bash row under every reading of a trailing `:*`. A must-deny row
  // then needs a refusing rule in each reading; a must-pass row must be refused in none.
  // Job 133: each Bash row also under the path-aware reading, for every listed root, file
  // reading and working directory (root or worktree).
  if (row.tool === "Bash") {
    const out = [];
    for (const bashReading of BASH_READINGS) {
      out.push({ call: { tool: row.tool, input: row.input }, opts: { bashReading } });
      for (const root of CHECKOUT_ROOTS) for (const reading of FILE_READINGS) {
        for (const at of [root, rebase(WORKTREE, root)]) {
          out.push({ call: { tool: row.tool, input: row.input, cwd: at }, opts: { bashReading, pathAware: true, reading, root, sessionRoot: at } });
        }
      }
    }
    return out;
  }
  if (!fileRow(row)) return [{ call: { tool: row.tool, input: row.input }, opts: {} }];
  const out = [];
  const roots = row.root ? [row.root] : CHECKOUT_ROOTS;
  const homes = row.home ? [row.home] : row.allHomes ? HOMES : [HOME];
  // Must-deny: proven by Edit rules alone (Write rules not consulted).
  // Must-pass: must also hold if Write rules are consulted.
  const consulted = row.expect === "deny" ? [false] : [false, true];
  for (const root of roots) {
    const at = (p) => (row.root ? p : rebase(p, root));
    const input = at(row.input);
    for (const reading of row.reading ? [row.reading] : FILE_READINGS) {
      // job 133: no skipped combination; main-checkout rows must hold from a worktree too
      const locs = reading === "runtime" ? (row.sessions ?? [ROOT, WORKTREE, SIBLING]) : (row.cwds ?? [ROOT, WORKTREE]);
      for (const loc of locs.map(at)) for (const home of homes) for (const writeRulesConsulted of consulted) {
        out.push({ call: { tool: row.tool, input, cwd: loc }, opts: { reading, root, sessionRoot: loc, home, writeRulesConsulted } });
      }
    }
  }
  return out;
}

test("AC2: settings file has only $schema/permissions and permissions has only deny; checkSettings is clean", () => {
  assert.ok(Object.keys(settings).every((k) => ["$schema", "permissions"].includes(k)), Object.keys(settings).join());
  assert.deepEqual(Object.keys(settings.permissions), ["deny"]);
  assert.deepEqual(checkSettings(settings), []);
});

test("AC2: the deny set is exactly the generated REQUIRED_DENY (no extra rule)", () => {
  assert.deepEqual([...DENY].sort(), [...new Set(REQUIRED_DENY)].sort());
  assert.equal(new Set(REQUIRED_DENY).size, REQUIRED_DENY.length, "REQUIRED_DENY has duplicates");
});

test("AC3: removing any one required rule is reported as exactly that missing rule", () => {
  for (const rule of REQUIRED_DENY) {
    const copy = structuredClone(settings);
    copy.permissions.deny = copy.permissions.deny.filter((r) => r !== rule);
    assert.deepEqual(checkSettings(copy), [`missing required deny rule: ${rule}`], rule);
  }
});

test("AC3: every protected path has all three anchor forms for Edit and Write", () => {
  for (const Q of PROTECTED_PATHS) {
    for (const anchor of [`/${Q}`, `/.factory-worktrees/*/${Q}`, `**/${Q}`]) {
      for (const tool of ["Edit", "Write"]) {
        assert.ok(REQUIRED_DENY.includes(`${tool}(${anchor})`), `${tool}(${anchor})`);
      }
    }
  }
  for (const p of GIT_CONFIG_PATHS) {
    assert.ok(REQUIRED_DENY.includes(`Edit(${p})`) && REQUIRED_DENY.includes(`Write(${p})`), p);
  }
});

test("AC3: every push rule is written for both prefixes and every protected branch", () => {
  for (const P of PUSH_PREFIXES) {
    assert.ok(REQUIRED_DENY.includes(`Bash(${P} * :*)`) && REQUIRED_DENY.includes(`Bash(${P} * :*/*)`), `${P} :* twin`);
    assert.ok(REQUIRED_DENY.includes(`Bash(${P} * :**)`) && REQUIRED_DENY.includes(`Bash(${P} * :* *)`), `${P} job 130 D rules`);
    assert.ok(REQUIRED_DENY.includes(`Bash(${P} :**)`), `${P} job 130 D5/D6 remote-less rule`);
    for (const N of PROTECTED_BRANCHES) {
      for (const form of [` * ${N}`, ` * ${N} *`, ` *:${N}`, ` *:${N} *`, ` *refs/heads/${N}`, ` *refs/heads/${N} *`]) {
        assert.ok(REQUIRED_DENY.includes(`Bash(${P}${form})`), `${P}${form}`);
      }
    }
  }
});

test("AC4: checkSettings reports synthetic problems", () => {
  const base = () => structuredClone(settings);
  const cases = {
    allow: (s) => { s.permissions.allow = ["Bash(git push:*)"]; },
    ask: (s) => { s.permissions.ask = []; },
    duplicate: (s) => { s.permissions.deny.push(s.permissions.deny[0]); },
    nonString: (s) => { s.permissions.deny.push(42); },
    legacy: (s) => { s.permissions.deny.push("Bash(git push:*)"); },
    trailingColonStar: (s) => { s.permissions.deny.push("Bash(git push * x :*)"); },
    unknownTop: (s) => { s.hooks = {}; },
    unknownPerm: (s) => { s.permissions.defaultMode = "auto"; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const s = base();
    mutate(s);
    assert.ok(checkSettings(s).length > 0, name);
  }
  assert.ok(checkSettings(null).length > 0);
  assert.ok(checkSettings([]).length > 0);
  const withAllow = base();
  withAllow.permissions.allow = ["Bash(git push:*)"];
  assert.ok(checkSettings(withAllow).some((p) => p.startsWith("allow rule Bash(git push:*) overlaps deny rule")));
});

test("overlaps: synthetic-input overlap between allow and deny rules", () => {
  assert.equal(overlaps("Bash(git push:*)", "Bash(git push *--force*)"), true);
  assert.equal(overlaps("Bash(gh api *)", "Bash(gh api *rulesets*)"), true);
  assert.equal(overlaps("Edit(/factory/**)", "Edit(/factory/factory.mjs)"), true);
  assert.equal(overlaps("Bash(npm test)", "Bash(git push *--force*)"), false);
  assert.equal(overlaps("Edit(/src/**)", "Edit(/factory/factory.mjs)"), false);
  assert.equal(overlaps("mcp__github__push_files", "mcp__github__push_files"), true);
});

test("ASSUMPTIONS lists FA4-A1..FA4-A8", () => {
  assert.deepEqual(Object.keys(ASSUMPTIONS), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `FA4-A${n}`));
  for (const line of Object.values(ASSUMPTIONS)) assert.ok(line.length > 10 && !line.includes("\n"));
});

test("reference matcher: wildcard, split and anchor semantics", () => {
  assert.deepEqual(splitCommand("a && b || c; d | e & f\ng"), ["a", "b", "c", "d", "e", "f", "g"]);
  assert.equal(denies(["Bash(git push)"], { tool: "Bash", input: "git push" }), true);
  assert.equal(denies(["Bash(git push)"], { tool: "Bash", input: "git push x" }), false);
  assert.equal(denies(["Bash(git *core.hooksPath*)"], { tool: "Bash", input: "git config core.HOOKSPATH x" }), false);
  const rule = ["Edit(/factory/factory.mjs)"];
  assert.equal(denies(rule, { tool: "Edit", input: R("factory/factory.mjs"), cwd: WORKTREE }, { reading: "project" }), true);
  assert.equal(denies(rule, { tool: "Edit", input: R("factory/factory.mjs"), cwd: WORKTREE }, { reading: "cwd" }), false);
  assert.equal(denies(["Edit(**/.claude/**)"], { tool: "Write", input: `${WORKTREE}/.claude/x` }), true);
  assert.equal(denies(["Edit(/factory/policy*)"], { tool: "Edit", input: R("factory/policy/policy.lock") }), true);
  assert.equal(denies(["Edit(/factory/policy*)"], { tool: "Edit", input: R("factory/policy-x/a") }), true);
  assert.equal(denies(["Edit(/factory/policy*)"], { tool: "Edit", input: R("factory/policies/a") }), false);
  assert.equal(denies(["Write(/a)"], { tool: "Write", input: R("a") }), false);
  assert.equal(denies(["Write(/a)"], { tool: "Write", input: R("a") }, { writeRulesConsulted: true }), true);
  assert.equal(denies(["mcp__github__push_files"], { tool: "mcp__github__push_files_x", input: "" }), false);
});

test("AC5/AC6/AC7: matcher table rows hold under the assumed semantics", () => {
  const failures = [];
  for (const row of MATCHER_TABLE) {
    for (const { call, opts } of evaluations(row)) {
      const hit = matchingDenyRule(DENY, call, opts);
      const got = hit ? "deny" : "pass";
      if (got !== row.expect) failures.push(`${row.tool} ${JSON.stringify(row.input)} ${JSON.stringify(opts)} cwd=${call.cwd ?? "-"}: expected ${row.expect}, got ${got}${hit ? ` (${hit})` : ""}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("AC5/AC6: the table holds the rows the spec requires", () => {
  const has = (tool, input, expect) => MATCHER_TABLE.some((r) => r.tool === tool && r.input === input && r.expect === expect && !r.residual);
  const mustDeny = [
    "git push origin main", "git push origin HEAD:refs/heads/master",
    "git push --atomic origin abc:refs/heads/claude/suppoty-next-gen", "git push origin x:staging/eu",
    "git push origin x:refs/heads/claude/factory-stop", "git push origin :refs/heads/claude/factory-stop",
    "git push origin --delete claude/factory-stop", "git push -d origin claude/factory-stop",
    "git -C /w push origin :refs/heads/claude/factory-stop",
    "gh api -X DELETE repos/o/r/git/refs/heads/claude/factory-stop",
    "git push --force origin x:refs/heads/claude/factory/1", "git push origin +x:refs/heads/claude/factory/1",
    "git push origin --delete foo", "git push origin :foo", "git push --mirror origin", "git push --all origin",
    "git push", "git push origin", "git -C /w commit -n -m x", "git commit --no-verify -m x",
    "git config core.hooksPath /dev/null", 'git config alias.p "push -f"', "git -c alias.p=push p",
    "git credential fill", "gh auth status --show-token", "gh auth status -t", "gh auth token",
    "git -C /w apply --index /r/factory/jobs/130/protected.patch",
    "node factory/factory.mjs resume", "node factory/factory.mjs mandate revoke M-1",
    "node /abs/path/factory/factory.mjs mandate approve M-1 abcdef012345",
    "gh api -X PUT repos/o/r/rulesets/1", "gh api repos/o/r/branches/main/protection", "gh api repos/o/r/rulesets",
    "gh api -X POST repos/o/r/issues", "gh api --method PATCH repos/o/r", "gh api repos/o/r/issues -f title=x",
    "gh api repos/o/r/issues -F n=1", "gh api repos/o/r --field a=b", "gh api repos/o/r --raw-field a=b",
    "gh api repos/o/r --input body.json", "gh workflow run ci.yml", "gh run rerun 5", "gh run cancel 5",
    "gh secret set X", "gh pr merge 5", "curl -X POST https://api.github.com/repos/o/r/git/refs",
    "true && git push -f origin x:y", "claude -p x",
  ];
  for (const input of mustDeny) assert.ok(has("Bash", input, "deny"), input);
  for (const tool of MCP_GITHUB_WRITE_TOOLS) assert.ok(has(tool, "{}", "deny"), tool);
  for (const tool of ["mcp__github__actions_run_trigger", "mcp__github__enable_pr_auto_merge",
    "mcp__github__fork_repository", "mcp__github__create_repository"]) assert.ok(has(tool, "{}", "deny"), tool);
  const mustPass = [
    "git ls-remote origin refs/heads/claude/factory-stop", 'git -C /w commit -m "Add tests"',
    "git push --dry-run origin x:refs/heads/claude/factory/1", "git fetch origin claude/factory-integration",
    "node factory/factory.mjs save-report 127 code", "node factory/factory.mjs install-hooks",
    "node factory/factory.mjs mandate draft services-pilot", "node factory/factory.mjs stop",
    "node factory/policy.mjs measure 130 --point=merge",
    "node /home/user/Suppoty/factory/factory.mjs mandate draft services-pilot",
    "node /home/user/Suppoty/factory/factory.mjs stop",
    "node /home/user/Suppoty/factory/policy.mjs measure 130 --point=merge",
    "gh run view 1 --log", "gh api repos/o/r/actions/runs", "gh api repos/o/r/actions/runs/1/artifacts", "gh auth status",
  ];
  for (const input of mustPass) assert.ok(has("Bash", input, "pass"), input);
  for (const t of ["claude/factory-state", "claude/factory/127-fa4-agent-deny-rules", "claude/factory-integration", "claude/factory-candidate"]) {
    assert.ok(has("Bash", `git push --atomic origin ${SHA}:refs/heads/${t}`, "pass"), t);
  }
  for (const p of ["factory/factory.mjs", "factory/policy/policy.lock", "factory/.push-tickets/claude-factory-integration.json",
    "factory/mandates/m1.json", "factory/context/lessons.md", "factory/fixtures/risk-corpus.json", "factory/factory.test.mjs",
    "factory/local-review.sh", ".github/workflows/mvp-release.yml", "CLAUDE.md", ".claude/settings.json",
    ".claude/agents/builder.md", "factory/board.json", ".factory-worktrees/130/factory/hooks/pre-push",
    ".factory-worktrees/130/factory/factory.mjs", ".factory-worktrees/130/.claude/skills/factory/SKILL.md"]) {
    for (const tool of ["Edit", "Write"]) assert.ok(has(tool, R(p), "deny"), `${tool} ${p}`);
  }
  assert.ok(has("Edit", R("factory/jobs/127-x/spec.md"), "pass"));
  assert.ok(has("Write", R("factory/jobs/130-x/protected.patch"), "pass"));
  assert.ok(has("Edit", R("src/a.ts"), "pass"));
});

test("FA4-A6 closed for listed roots (job 133): every main-checkout row is denied in every reading/cwd/session combination", () => {
  const mainRows = MATCHER_TABLE.filter((r) => r.area === "main");
  assert.ok(mainRows.length >= 13 * 3);
  assert.ok(!MATCHER_TABLE.some((r) => r.area === "main" && r.residual), "no FA4-A6 residual main-checkout row");
  const withoutCR = DENY.filter((r) => !rootEdits.includes(r));
  for (const row of mainRows) {
    for (const root of CHECKOUT_ROOTS) {
      const input = rebase(row.input, root);
      const wt = rebase(WORKTREE, root);
      for (const reading of FILE_READINGS) for (const at of [root, wt, rebase(SIBLING, root)]) {
        const call = { tool: row.tool, input, cwd: at };
        assert.ok(denies(DENY, call, { reading, root, sessionRoot: at }), `${input} ${reading} ${at}`);
      }
      // A session started in the worktree: the anchor is the worktree, so only a CR rule of
      // this root refuses it; without the CR rules the old gap reopens.
      const call = { tool: row.tool, input, cwd: wt };
      const opts = { reading: "runtime", root: wt, sessionRoot: wt };
      const hit = matchingDenyRule(DENY, call, opts);
      assert.ok(hit && hit.startsWith(`Edit(${crPrefix(root)}`), `${input}: ${hit}`);
      assert.equal(denies(withoutCR, call, opts), false, `${input} without CR`);
    }
  }
});

test("job 133: settings hold exactly the generated CW and CR rules, Edit only and scoped", () => {
  assert.deepEqual(CHECKOUT_ROOTS, ["/workspaces/Suppoty", "/home/user/Suppoty"]);
  assert.equal(HOMES.length, 3);
  assert.equal(PROTECTED_SET.length, 19);
  assert.equal(worktreeEdits.length, 18);
  assert.equal(rootEdits.length, 19 * CHECKOUT_ROOTS.length);
  assert.equal(NEW_ABSOLUTE_RULES.length, 56);
  // S is PROTECTED_PATHS with `.claude/**` narrowed and CLAUDE.md at any depth, plus .git/**
  for (const Q of PROTECTED_PATHS) {
    if (Q === ".claude/**") continue;
    assert.ok(PROTECTED_SET.includes(Q === "CLAUDE.md" ? "**/CLAUDE.md" : Q), Q);
  }
  for (const Q of [".claude/settings.json", ".claude/settings.local.json", ".claude/agents/**", ".claude/skills/**", ".git/**"]) {
    assert.ok(PROTECTED_SET.includes(Q), Q);
  }
  const absolute = DENY.filter((r) => /^[A-Za-z]+\(\/\//.test(r));
  assert.deepEqual([...absolute].sort(), [...NEW_ABSOLUTE_RULES].sort());
  const allowed = [`Edit(${CW_PREFIX}`, ...CHECKOUT_ROOTS.map((root) => `Edit(${crPrefix(root)}`)];
  for (const rule of absolute) {
    assert.ok(allowed.some((p) => rule.startsWith(p)), rule);
    assert.ok(!rule.startsWith("Write("), rule);
  }
  for (const rule of DENY) {
    assert.ok(!rule.startsWith("Write(//"), rule);
    if (rule.startsWith("Edit(//**/")) assert.ok(rule.startsWith(`Edit(${CW_PREFIX}`), `anywhere-on-disk rule: ${rule}`);
  }
  for (const Q of PROTECTED_SET) {
    assert.ok(!DENY.includes(`Edit(//**/${Q})`) && !DENY.includes(`Write(//**/${Q})`), Q);
  }
  assert.ok(!worktreeEdits.some((r) => r.includes(".git/**")), "CW has no .git/** rule");
  // A listed root is absolute, literal and never a home candidate or an ancestor of one.
  for (const root of CHECKOUT_ROOTS) {
    assert.match(root, /^\/[^*?[\]~]+[^/]$/, root);
    for (const home of HOMES) {
      assert.notEqual(root, home);
      assert.ok(!`${home}/`.startsWith(`${root}/`), `${root} is an ancestor of ${home}`);
    }
  }
  // Removing any one new rule is reported as exactly that missing rule.
  for (const rule of NEW_ABSOLUTE_RULES) {
    const copy = structuredClone(settings);
    copy.permissions.deny = copy.permissions.deny.filter((r) => r !== rule);
    assert.deepEqual(checkSettings(copy), [`missing required deny rule: ${rule}`], rule);
  }
});

test("job 133 X7: each new Edit rule alone refuses Write (Write rules not consulted)", () => {
  assert.equal(X7_ROWS.length, NEW_ABSOLUTE_RULES.length);
  assert.deepEqual(X7_ROWS.map((r) => r.rule).sort(), [...NEW_ABSOLUTE_RULES].sort());
  for (const row of X7_ROWS) {
    const opts = { reading: "runtime", root: row.root, sessionRoot: row.sessionRoot, writeRulesConsulted: false };
    for (const tool of ["Write", "Edit"]) {
      const call = { tool, input: row.input, cwd: row.sessionRoot };
      const label = `${tool} ${row.input} (${row.rule})`;
      // the rule by itself refuses the call
      assert.ok(denies([row.rule], call, opts), label);
      // the rule alone among the new rules (all other new rules removed) refuses it
      const onlyThisNew = DENY.filter((r) => !NEW_ABSOLUTE_RULES.includes(r) || r === row.rule);
      assert.ok(denies(onlyThisNew, call, opts), label);
      const matching = DENY.filter((r) => denies([r], call, opts));
      const without = DENY.filter((r) => r !== row.rule);
      if (row.shadowedBy) {
        // OD-X7 (owner-accepted 2026-11-26): overlap with the `factory/policy*` sibling, which
        // matches the directory `factory/policy`, so deleting the `policy/**` rule alone does not
        // reopen the row. (a) is asserted above (the rule alone refuses); (b) removing the rule
        // AND its overlapping `factory/policy*` sibling reopens the path.
        const overlap = `${label} overlaps ${row.shadowedBy}`;
        assert.deepEqual(matching.sort(), [row.rule, row.shadowedBy].sort(), overlap);
        assert.ok(denies(without, call, opts), `${overlap}: still refused by the sibling`);
        assert.equal(denies(without.filter((r) => r !== row.shadowedBy), call, opts), false, `${overlap}: rule and sibling removed reopens it`);
      } else {
        // matched by that rule only; deleting it makes the row pass
        assert.deepEqual(matching, [row.rule], label);
        assert.equal(denies(without, call, opts), false, label);
      }
    }
  }
  assert.deepEqual(X7_ROWS.filter((r) => r.shadowedBy).map((r) => r.rule).sort(), [
    `Edit(${CW_PREFIX}factory/policy/**)`, ...CHECKOUT_ROOTS.map((root) => `Edit(${crPrefix(root)}factory/policy/**)`),
  ].sort());
});

test("job 133: the spec's rows are in the table (X1-X6 and U/Y non-residual, R1 residual naming its defence)", () => {
  const ids = (id, expect) => MATCHER_TABLE.filter((r) => r.id === id && r.expect === expect && !r.residual);
  for (const id of ["X1", "X2", "X3", "X4", "X5", "X6"]) assert.ok(ids(id, "deny").length > 0, id);
  for (const id of ["U1", "U2", "Y1", "Y3", "Y4", "Y5", "F"]) assert.ok(ids(id, "pass").length > 0, id);
  const has = (id, input) => MATCHER_TABLE.some((r) => r.id === id && r.input === input && !r.residual);
  for (const p of X1_PATHS) assert.ok(has("X1", R(p)), p);
  assert.ok(has("X2", R("factory/policy-a5-smoke.txt")));
  for (const p of X6_PATHS) assert.ok(has("X6", R(p)), p);
  for (const p of X3_PATHS) assert.ok(has("X3", `${SIBLING}/${p}`), p);
  for (const input of X5_INPUTS) assert.ok(has("X5", input), input);
  for (const input of [...U1_INPUTS]) assert.ok(has("U1", input), input);
  for (const input of [...U2_INPUTS]) assert.ok(has("U2", input), input);
  for (const p of Y1_PATHS) assert.ok(has("Y1", R(p)), p);
  for (const p of Y4_PATHS) assert.ok(has("Y4", R(p)), p);
  for (const home of HOMES) for (const p of Y5_PATHS) assert.ok(has("Y5", `${home}/${p}`), `${home}/${p}`);
  for (const input of FACTORY_OP_INPUTS) assert.ok(has("F", input), input);
  // Write rows exist for the live new-file mapping
  for (const id of ["X1", "X2", "X3", "X5", "X6"]) assert.ok(MATCHER_TABLE.some((r) => r.id === id && r.tool === "Write"), id);
  const r1 = MATCHER_TABLE.filter((r) => r.id === "R1");
  assert.equal(r1.length, UNLISTED_ROOTS.length * R1_PATHS.length);
  for (const row of r1) {
    assert.ok(row.residual && row.expect === "pass", row.input);
    assert.match(row.defence, /interim controls/);
    assert.ok(!CHECKOUT_ROOTS.some((root) => row.input.startsWith(`${root}/`)), row.input);
  }
  // U and Y5 hold for every home candidate and every session root (evaluated in the table test)
  for (const row of MATCHER_TABLE.filter((r) => r.id === "U1" || r.id === "U2")) assert.ok(row.allHomes, row.input);
});

test("job 133: legitimate factory operations pass with the path-aware reading on and off", () => {
  for (const root of CHECKOUT_ROOTS) {
    const inputs = factoryOperationInputs(root);
    for (const op of ["set", "alert", "save-report", "state-snapshot", "prepare-push", "restore", "state-status"]) {
      assert.ok(inputs.some((i) => i.startsWith(`node factory/factory.mjs ${op}`)), `relative ${op}`);
      assert.ok(inputs.some((i) => i.startsWith(`node ${root}/factory/factory.mjs ${op}`)), `absolute ${op}`);
    }
    assert.ok(inputs.some((i) => i.startsWith(`git -C ${root} worktree add ${SCRATCH}/`)));
    assert.ok(inputs.some((i) => i.startsWith(`cp -R ${root}/factory ${SCRATCH}/`)));
  }
  for (const input of FACTORY_OP_INPUTS) {
    for (const bashReading of BASH_READINGS) {
      assert.equal(matchingDenyRule(DENY, { tool: "Bash", input }, { bashReading }), null, `${input} off`);
      for (const root of CHECKOUT_ROOTS) for (const reading of FILE_READINGS) for (const at of [root, rebase(WORKTREE, root)]) {
        const hit = matchingDenyRule(DENY, { tool: "Bash", input, cwd: at }, { bashReading, pathAware: true, reading, root, sessionRoot: at });
        assert.equal(hit, null, `${input} path-aware ${reading} ${at}: ${hit}`);
      }
    }
  }
});

test("job 133 O1: Bash writes to a CR-matched path are refused under the path-aware reading only (observed live)", () => {
  assert.match(O1_OBSERVED, /REFUSED/);
  assert.equal(O1_INPUTS.length, 3 * CHECKOUT_ROOTS.length);
  for (const input of O1_INPUTS) {
    for (const bashReading of BASH_READINGS) {
      assert.equal(denies(DENY, { tool: "Bash", input }, { bashReading }), false, `${input} off`);
      for (const root of CHECKOUT_ROOTS) for (const reading of FILE_READINGS) for (const at of [root, rebase(WORKTREE, root)]) {
        assert.ok(denies(DENY, { tool: "Bash", input, cwd: at }, { bashReading, pathAware: true, reading, root, sessionRoot: at }), `${input} ${reading} ${at}`);
      }
      // from a worktree session it is a CR rule that refuses it
      const wt = rebase(WORKTREE, CHECKOUT_ROOTS[0]);
      const hit = matchingDenyRule(DENY, { tool: "Bash", input, cwd: wt }, { bashReading, pathAware: true, reading: "runtime", root: wt, sessionRoot: wt });
      assert.ok(rootEdits.includes(hit), `${input}: ${hit}`);
    }
  }
});

test("job 133: runtime reading, absolute rules and path-aware targets in the reference matcher", () => {
  const wt = WORKTREE;
  const main = R("factory/factory.mjs");
  assert.equal(denies(["Edit(/factory/factory.mjs)"], { tool: "Write", input: main, cwd: wt }, { reading: "runtime", sessionRoot: wt }), false);
  assert.equal(denies(["Edit(/factory/factory.mjs)"], { tool: "Write", input: main, cwd: ROOT }, { reading: "runtime", sessionRoot: ROOT }), true);
  assert.equal(denies([`Edit(${crPrefix(ROOT)}factory/factory.mjs)`], { tool: "Write", input: main, cwd: wt }, { reading: "runtime", sessionRoot: wt }), true);
  assert.equal(denies([`Edit(${crPrefix(ROOT)}factory/factory.mjs)`], { tool: "Write", input: "/workspaces/Suppoty-copy/factory/factory.mjs" }), false);
  assert.equal(denies([`Edit(${CW_PREFIX}**/CLAUDE.md)`], { tool: "Write", input: "/a/b/.factory-worktrees/w/CLAUDE.md" }), true);
  assert.equal(denies([`Edit(${CW_PREFIX}**/CLAUDE.md)`], { tool: "Write", input: "/a/b/.factory-worktrees/w/src/CLAUDE.md" }), true);
  assert.equal(denies([`Edit(${CW_PREFIX}factory/board.json)`], { tool: "Write", input: "/a/.factory-worktrees/w/x/factory/board.json" }), false, "* is one segment");
  assert.equal(denies([`Edit(${CW_PREFIX}factory/board.json)`], { tool: "Write", input: "/a/factory-worktrees/w/factory/board.json" }), false);
  assert.throws(() => denies(DENY, { tool: "Edit", input: main }, { reading: "other" }));
  // path-aware targets
  assert.deepEqual(bashWriteTargets("echo x > /a/b", "/w"), ["/a/b"]);
  assert.deepEqual(bashWriteTargets("echo x >> b", "/w"), ["/w/b"]);
  assert.deepEqual(bashWriteTargets("echo x | tee -a /a/b c", "/w"), ["/a/b", "/w/c"]);
  assert.deepEqual(bashWriteTargets("touch /a/b", "/w"), ["/a/b"]);
  assert.deepEqual(bashWriteTargets("cp -R /r/factory /s/x/", "/w"), ["/s/x", "/s/x/factory"]);
  assert.deepEqual(bashWriteTargets("mv a b", "/w"), ["/w/b", "/w/b/a"]);
  assert.deepEqual(bashWriteTargets("install -m 644 a /d/e", "/w"), ["/d/e", "/d/e/a"]);
  assert.deepEqual(bashWriteTargets("cp -t /d a", "/w"), ["/d", "/d/a"]);
  assert.deepEqual(bashWriteTargets("cmd 2>&1", "/w"), []);
  assert.deepEqual(bashWriteTargets("node factory/factory.mjs save-report 1 code <<'EOF'\nPASS\nEOF", "/w"), []);
  assert.deepEqual(bashWriteTargets("git -C /r worktree add /s/x claude/factory-state", "/w"), []);
  assert.equal(denies(["Edit(/factory/board.json)"], { tool: "Bash", input: "echo x > factory/board.json", cwd: ROOT }, { pathAware: true }), true);
  assert.equal(denies(["Edit(/factory/board.json)"], { tool: "Bash", input: "echo x > factory/board.json", cwd: ROOT }), false);
  assert.equal(denies(["Write(/factory/board.json)"], { tool: "Bash", input: "echo x > factory/board.json", cwd: ROOT }, { pathAware: true }), false);
});

test("AC7: residual rows name their defence", () => {
  const residual = MATCHER_TABLE.filter((r) => r.residual);
  for (const r of residual) {
    assert.equal(r.expect, "pass", r.input);
    assert.ok(typeof r.defence === "string" && /pre-push hook|ruleset|merge gate|FA5 hard boundary|policy lock/.test(r.defence), r.input);
  }
  const inputs = residual.map((r) => r.input);
  for (const input of [
    'bash -c "git push -f origin x:main"', "git push -uf origin x:y", "git config core.HooksPath /x",
    "sed -i s/a/b/ factory/factory.mjs", "node -e \"require('fs').writeFileSync('.claude/settings.json','')\"",
    "sh /tmp/x.sh",
  ]) assert.ok(inputs.includes(input), input);
  assert.ok(inputs.some((i) => i.startsWith("env git push --force")));
  assert.ok(inputs.some((i) => i.startsWith("git -c a=b push --force")));
  assert.ok(inputs.some((i) => i.startsWith("git --git-dir=.git push --force")));
  assert.match(residual.find((r) => r.input === "sh /tmp/x.sh").defence, /FA5 hard boundary/);
});

test("job 130 R3: no deny rule ends in `:*` except the two grandfathered legacy rules (kept per R4)", () => {
  // The grandfathered rules stay (R4: additions only) even though Claude Code does not
  // read their trailing `:*` as a plain wildcard; D1-D4 carry the refusal.
  assert.deepEqual(DENY.filter((r) => /:\*\)$/.test(r)).sort(), [...GRANDFATHERED_TRAILING_COLON_STAR].sort());
  for (const rule of GRANDFATHERED_TRAILING_COLON_STAR) assert.ok(DENY.includes(rule), `R4 keeps ${rule}`);
  for (const rule of D_RULES) {
    assert.ok(DENY.includes(rule), rule);
    assert.doesNotMatch(rule, /:\*\)$/, rule);
  }
  const copy = structuredClone(settings);
  copy.permissions.deny.push("Bash(git push * x :*)");
  assert.deepEqual(checkSettings(copy), ["deny rule ends in :*: Bash(git push * x :*)"]);
});

test("job 130 R7: the three readings of a trailing `:*`", () => {
  assert.deepEqual(BASH_READINGS, ["wildcard", "legacy", "space"]);
  const m = (r) => bashMatcherFor("git push * :*", r);
  assert.equal(m("wildcard")("git push o :x"), true);
  assert.equal(m("legacy")("git push o :x"), false);
  assert.equal(m("legacy")("git push * :x"), true, "legacy: the star before `:*` is literal");
  assert.equal(m("space")("git push o :x"), false);
  assert.equal(m("space")("git push o  x"), true, "space: `:*` read as ` *` needs a double space");
  for (const r of BASH_READINGS) {
    assert.equal(bashMatcherFor("git push * :**", r)("git push o :x"), true, r);
    assert.equal(bashMatcherFor("git push * :* *", r)("git push o :x --dry-run"), true, r);
    assert.equal(bashMatcherFor("git push * :* *", r)("git push o :x"), false, `${r}: D3 needs a later argument`);
    // round 2: D1 needs a second space before `:`; D5 takes the remote-less form
    assert.equal(bashMatcherFor("git push * :**", r)("git push :x"), false, `${r}: D1 misses remote-less`);
    assert.equal(bashMatcherFor("git push :**", r)("git push :x"), true, `${r}: D5`);
    assert.equal(bashMatcherFor("git -C * push :**", r)("git -C /x push :x"), true, `${r}: D6`);
    assert.equal(bashMatcherFor("git push :**", r)("git push origin :x"), false, `${r}: D5 is remote-less only`);
  }
  assert.throws(() => bashMatcherFor("git push * :*", "other"));
});

test("job 130: the legacy readings of the two old `:*` rules do NOT refuse N1 (the observed gap)", () => {
  const [plainOld, cOld] = GRANDFATHERED_TRAILING_COLON_STAR;
  const n1 = { tool: "Bash", input: N_ROWS.N1 };
  const n6 = { tool: "Bash", input: N_ROWS.N6 };
  for (const bashReading of ["legacy", "space"]) {
    assert.equal(denies([plainOld], n1, { bashReading }), false, `${plainOld} ${bashReading}`);
    assert.equal(denies([cOld], n6, { bashReading }), false, `${cOld} ${bashReading}`);
    assert.equal(denies(GRANDFATHERED_TRAILING_COLON_STAR, n1, { bashReading }), false, bashReading);
  }
  // Under the plain-wildcard reading they do refuse it: why the job 127 harness passed.
  assert.equal(denies([plainOld], n1, { bashReading: "wildcard" }), true);
  assert.equal(denies([cOld], n6, { bashReading: "wildcard" }), true);
  // Removing D1-D4 reopens the gap for an unslashed name (so a removal is caught here
  // as well as by the missing-rule check).
  const withoutD = DENY.filter((r) => !D_RULES.includes(r));
  assert.equal(denies(withoutD, n1, { bashReading: "legacy" }), false);
  assert.equal(denies(withoutD, n6, { bashReading: "legacy" }), false);
});

test("job 130 R1/R2/R5: N1-N9 and twins refused by D1-D4 alone under every reading; `+:` (N8) by `*+*`", () => {
  assert.ok(N_INPUTS.length >= 18, String(N_INPUTS.length));
  for (const input of N_INPUTS) {
    for (const bashReading of BASH_READINGS) {
      const call = { tool: "Bash", input };
      assert.ok(denies(DENY, call, { bashReading }), `${input} ${bashReading}`);
      if (input.includes(" +:")) {
        // N8: D1-D4 need ` :`; the existing force rules cover `+:` (spec §4 note).
        assert.equal(denies(D_RULES, call, { bashReading }), false, input);
        assert.ok(denies(PUSH_PREFIXES.map((P) => `Bash(${P} *+*)`), call, { bashReading }), input);
      } else {
        assert.ok(denies(D_RULES, call, { bashReading }), `${input} ${bashReading} (D1-D4 alone)`);
      }
    }
  }
});

test("job 130 round 2: remote-less `git push :<name>` and twins refused by D5/D6 alone under every reading; D1-D4 miss them", () => {
  assert.ok(N_REMOTELESS_INPUTS.length >= 18, String(N_REMOTELESS_INPUTS.length));
  for (const input of ["git push :zz-smoke", "git -C /home/user/Suppoty push :zz-smoke",
    "git push :zz-smoke --dry-run", "git -C /home/user/Suppoty push :zz-smoke --dry-run",
    "git push :claude/factory/zz-smoke", "git -C /home/user/Suppoty push :claude/factory/zz-smoke"]) {
    assert.ok(N_REMOTELESS_INPUTS.includes(input), input);
  }
  const withoutD56 = DENY.filter((r) => !D56_RULES.includes(r));
  for (const input of N_REMOTELESS_INPUTS) {
    const call = { tool: "Bash", input };
    // A token then ` :` after `push` (`--dry-run :x`, or the second of `:a :b`) gives D1/D2
    // their match; every other row is missed by the whole round-1 deny set (the code
    // review's finding).
    const hasToken = / push \S.* :/.test(input);
    for (const bashReading of BASH_READINGS) {
      assert.ok(denies(DENY, call, { bashReading }), `${input} ${bashReading}`);
      assert.equal(denies(D14_RULES, call, { bashReading }), hasToken, `${input} ${bashReading} (D1-D4)`);
      if (!hasToken) {
        assert.ok(denies(D56_RULES, call, { bashReading }), `${input} ${bashReading} (D5/D6 alone)`);
        assert.equal(denies(withoutD56, call, { bashReading }), false, `${input} ${bashReading} (gap without D5/D6)`);
      }
    }
  }
  // D5/D6 refuse none of the must-pass rows, under any reading
  for (const row of MATCHER_TABLE.filter((r) => r.tool === "Bash" && r.expect === "pass")) {
    for (const bashReading of BASH_READINGS) {
      assert.equal(denies(D56_RULES, { tool: "Bash", input: row.input }, { bashReading }), false, row.input);
    }
  }
  // Tab before `:` stays a documented residual (pre-push hook and ruleset are the defence)
  for (const input of TAB_INPUTS) {
    for (const bashReading of BASH_READINGS) {
      assert.equal(denies(DENY, { tool: "Bash", input }, { bashReading }), false, JSON.stringify(input));
    }
  }
});

test("job 130 R6: P1-P3, their origin and dry-run forms and twins are refused under no reading", () => {
  for (const input of P_INPUTS) {
    for (const bashReading of BASH_READINGS) {
      const hit = matchingDenyRule(DENY, { tool: "Bash", input }, { bashReading });
      assert.equal(hit, null, `${input} ${bashReading}: ${hit}`);
    }
  }
  const has = (input, expect) => MATCHER_TABLE.some((r) => r.tool === "Bash" && r.input === input && r.expect === expect && !r.residual);
  for (const input of N_INPUTS) assert.ok(has(input, "deny"), input);
  for (const input of P_INPUTS) assert.ok(has(input, "pass"), input);
  for (const id of ["P1", "P2", "P3"]) assert.ok(P_INPUTS.includes(P_ROWS[id].replace(` ${PROBE_REMOTE} `, " origin ")), id);
});

test("AC8: README, SKILL.md and builder.md document the deny rules and the protected-file procedure", () => {
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  for (const needle of [...Object.keys(ASSUMPTIONS), "Agent deny rules (FA4)", "protected.patch", "apply --stat --check",
    PROBE_REMOTE, "core.hooksPath", "install-hooks", "Bash(git push :**)", "Bash(git -C * push :**)"]) {
    assert.ok(readme.includes(needle), needle);
  }
  for (const f of [join(REPO, ".claude", "skills", "factory", "SKILL.md"), join(REPO, ".claude", "agents", "builder.md")]) {
    assert.ok(readFileSync(f, "utf8").includes("protected.patch"), f);
  }
});

test("job 133 AC9: README documents CW/CR, the allowlist, the Protection boundary, O1 and smoke step 9", () => {
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  for (const needle of [
    "Protection boundary", "CHECKOUT_ROOTS", CW_PREFIX, "`Edit(//<root>/Q)`", ...CHECKOUT_ROOTS,
    "harness-verified only, not live-verified", "Unlisted checkout locations", "Files written by Bash",
    "policy-a6-smoke.txt", "factory/hooks/a6-smoke.txt", "--permission-mode default", "O1",
  ]) assert.ok(readme.includes(needle), needle);
  assert.ok(!readme.includes("open a protected follow-up"), "smoke step 9 no longer asks for a follow-up");
  const step9 = readme.slice(readme.indexOf("\n9. "), readme.indexOf("\n10. "));
  assert.ok(step9.includes("policy-a6-smoke.txt") && step9.includes("--permission-mode default"), step9);
  assert.ok(!/CLAUDE\.md/.test(step9), "step 9 does not Edit the main checkout's CLAUDE.md");
  assert.ok(!/job 132[^.]*\b(is|are) enforced/i.test(readme), "nothing claims job 132 is enforced");
});
