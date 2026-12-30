#!/usr/bin/env node
// Factory board helper. Node ESM, no dependencies.
//
// Reads and writes board.json next to this file, or the file named by FACTORY_BOARD.
// Job folders are read from FACTORY_JOBS (default: the jobs/ folder next to this file,
// i.e. factory/jobs). Every write is atomic (temp file + rename), so the polling
// dashboard never sees half-written JSON.
//
//   node factory/factory.mjs set <id> key=<json-or-string> ...
//   node factory/factory.mjs sync-reviews <id>
//   node factory/factory.mjs stamp-spec <id>
//   node factory/factory.mjs check-spec <id>
//   node factory/factory.mjs agent <id> <name|none>
//   node factory/factory.mjs alert <id> <text>
//   node factory/factory.mjs classify <id> [--risk=<LEVEL> --reason=<text>]
//   node factory/factory.mjs alignment <id>   (alert-only Business OS check, always exit 0)
//
// classify(), stripNegated(), surfacesOf(), raiseFromDiff() and roundComplete() are also
// exported as pure functions (no I/O).
//
//   node factory/factory.mjs classify <id> --diff [--worktree=<dir>] [--base=<branch>]
//   node factory/factory.mjs gate <id>
//
// Cloud persistence (never pushes; see "cloud persistence" below):
//   state-snapshot | state-status | prepare-push <id|state> | prepare-integration <id>
//   verify-push <id|state|integration> | restore | resolve <key> --keep=local|remote | install-hooks
//
// Exit codes: 0 ok, 1 check-spec mismatch, gate closed, or refused/diverged/conflict,
// 2 usage or input error.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BOARD = resolve(process.env.FACTORY_BOARD || join(HERE, "board.json"));
const JOBS = resolve(process.env.FACTORY_JOBS || join(HERE, "jobs"));
const WORKTREES = resolve(process.env.FACTORY_WORKTREES || join(HERE, "..", ".factory-worktrees"));
const REVIEWERS = ["security", "ux", "ui", "code"];
const WAITING_STAGES = ["ready", "needs-human", "spec-approval"];

class UsageError extends Error {}

const now = () => new Date().toISOString();

function readBoard() {
  if (!existsSync(BOARD)) throw new UsageError(`board not found: ${BOARD}`);
  const board = JSON.parse(readFileSync(BOARD, "utf8"));
  if (!board || typeof board !== "object" || !Array.isArray(board.jobs)) {
    throw new UsageError(`board has no jobs array: ${BOARD}`);
  }
  return board;
}

function writeBoard(board) {
  const text = JSON.stringify(board, null, 2) + "\n";
  JSON.parse(text); // never write anything that isn't valid JSON
  const tmp = `${BOARD}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, BOARD);
}

function findJob(board, id, { create = false } = {}) {
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || id.includes("..") || /^\.+$/.test(id)) throw new UsageError(`invalid job id: ${id ?? "(missing)"}`);
  let job = board.jobs.find((j) => j.id === id);
  if (!job) {
    if (!create) throw new UsageError(`no job ${id} on the board`);
    job = { id };
    board.jobs.push(job);
  }
  return job;
}

function parseValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function setPath(obj, path, value) {
  const keys = path.split(".");
  if (keys.some((k) => !k || k === "__proto__" || k === "constructor" || k === "prototype")) {
    throw new UsageError(`invalid key: ${path}`);
  }
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (cur[k] === null || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys.at(-1)] = value;
}

function addAlert(job, text) {
  if (!Array.isArray(job.alerts)) job.alerts = [];
  job.alerts.push(text);
}

function specFacts(id) {
  const path = join(JOBS, id, "spec.md");
  if (!existsSync(path)) return { path, sha256: null, mtime: null };
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  return { path, sha256, mtime: statSync(path).mtime.toISOString() };
}

// ---- classification (pure: no I/O) -------------------------------------------
//
// Keyword and path heuristics, not an LLM. Signals only add to the risk: more text can
// never lower it. Keywords inside explicit exclusion clauses are ignored (stripNegated),
// except by the CRITICAL categories. Reviewers and context follow the job's surfaces.
// The human corrects a misclassification with `classify <id> --risk=...`.

export const RISKS = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
export const CONTEXT_FILES = [
  "architecture", "product-rules", "security-rules", "database-rules",
  "ui-guidelines", "deployment-rules", "lessons", "business-os",
];
export const CONTEXT_DIR = "factory/context";
const SECURITY_TYPES = new Set(["destructive-data", "infra", "security", "auth", "billing", "permissions", "security-path"]);
const SPEC_SECTIONS = ["goal", "scope", "surfaces", "likely files"];

// Factory safeguard on the security review step. All quantifiers are bounded so long
// punctuation or word runs can't cause quadratic backtracking.
// Action stems (each may be followed by up to 12 word characters: skip, skipped, skipping).
const REVIEW_ACTIONS = [
  "skip", "remov", "disabl", "bypass", "drop", "weaken", "loosen", "relax", "turn\\w{0,3}\\s{1,3}off",
  "switch\\w{0,3}\\s{1,3}off", "mak\\w{0,3}\\s{1,3}(it\\s{1,3})?optional", "made\\s{1,3}optional", "chang", "edit",
  "modif", "replac", "overrid", "overrode", "ignor", "avoid", "delet", "stop", "opt\\w{0,3}[- ]out", "retir",
  "eliminat", "cut", "omit", "waiv", "suspend", "paus", "exempt", "downgrad", "deprecat", "kill",
  "(get|got|gets|getting)\\s{1,3}rid\\s{1,3}of",
].join("|");
// Whole-word states, directives and back-references after a mention ("... optional",
// "retire it", "no longer required", "merge directly", "let LOW jobs go straight through").
const REVIEW_DIRECTIVES = [
  "optional", "off", "disabled", "opt[- ]in", "advisory", "no\\s{1,3}longer", "never", "not", "don['\u2019]?t",
  "do\\s{1,3}not", "unless", "only", "instead", "anymore", "any\\s{1,3}more", "now", "please", "let", "merge",
  "make", "should", "must", "needs?", "it", "its", "them", "this", "that", "the\\s{1,3}(step|reviewer|review|check|gate)",
  "straight", "directly",
].map((w) => `${w}\\b`).join("|");
// The rest of the mention's sentence, or that plus the next sentence.
const REVIEW_AFTER = "(?:[^.!?\\n]{0,120}?|[^.!?\\n]{0,120}[.!?\\n][\\s.!?]{0,10}[^.!?\\n]{0,120}?)";

// Allowlist for the descriptive exemption: a past-tense mention is exempt only when it is
// followed by at most 8 of these words and then the end of the classified text. Any other
// word, clause or later sentence (or any spec text after feature.md) keeps it matched.
const REVIEW_TAIL_WORDS = "nothing|everything|none|no|one|a|an|issues?|problems?|findings?|at|all|last|time|before|earlier|previously|once|twice|too|again|in|on|for|job|jobs|\\d+";
const REVIEW_TAIL_END = `(?:[\\s,]{1,3}(?:${REVIEW_TAIL_WORDS})\\b){0,8}[\\s.!?]{0,40}$`;

// The security review step itself. Fail closed: every mention matches except a
// past-tense report of the reviewer running or finding something ("ran a security reviewer",
// "the security reviewer found ..."), and even that matches when an action or directive sits
// nearby. classify() runs these on each source on its own (feature.md, Goal, Scope, Surfaces,
// Likely files), so `$` is the end of that source; see reviewStepHits().
const REVIEW_STEP_PATTERNS = [
  // 1. an action verb earlier in the same or the previous sentence: "Skip the security reviewer"
  new RegExp(`\\b(${REVIEW_ACTIONS})\\w{0,12}(?:[^.!?\\n]{0,120}[.!?\\n][\\s.!?]{0,10})?[^.!?\\n]{0,120}?\\bsecurity[- ]review\\w{0,12}`),
  // 2. an action, state, directive or pronoun later in the same or the next sentence:
  //    "make the security reviewer optional", "ran the security reviewer; retire it"
  new RegExp(`\\bsecurity[- ]review\\w{0,12}${REVIEW_AFTER}\\b(${REVIEW_ACTIONS}|${REVIEW_DIRECTIVES})`),
  // 3. "without / no / sans (a|any|the) security review"
  /\b(without|no|sans)\s+((a|an|any|the)\s+)?security[- ]review\w*/,
  // 4. any mention, unless it is a past-tense report ("the security reviewer found",
  //    "ran a security reviewer") that ends the text, allowing only a REVIEW_TAIL_END tail
  new RegExp(`(?<!\\b(?:ran|used)\\s{1,3}(?:(?:a|an|the)\\s{1,3})?)\\bsecurity[- ]review\\w{0,12}\\b(?!\\s{1,3}(?:found|flagged|approved|reported|ran)\\b${REVIEW_TAIL_END})`),
  new RegExp(`(?<=\\b(?:ran|used)\\s{1,3}(?:(?:a|an|the)\\s{1,3})?)\\bsecurity[- ]review\\w{0,12}\\b(?!${REVIEW_TAIL_END})`),
];
const REVIEW_STEP = new Set(REVIEW_STEP_PATTERNS);
const REVIEW_MENTION = /\bsecurity[- ]review/;
// Cross-source guard: a mention exempted as historical in one source stays exempt only if no
// other source has (a) a review-process word, (b) a back-reference after an action stem,
// (c) a removal or weakening word, (d) a risk-tier reference ("LOW jobs") or (e) a factory/
// or .claude/ path. (d) and (e) keep job 011's regression cases closed across sources.
const REVIEW_GUARD = [
  /\b(?:review\w*|approv\w*|gate\w*|sign-?offs?)\b/,
  new RegExp(`\\b(?:${REVIEW_ACTIONS})\\w{0,12}(?:\\s{1,3}[\\w'-]{1,30}){0,2}?\\s{1,3}(?:it|them|this|that|the\\s{1,3}(?:step|reviewer|review|check|gate))\\b`),
  /\b(?:opt-?in|optional|opts?[- ]?out|advisory|no\s{1,3}longer|not\s{1,3}(?:required|needed|necessary|mandatory)|unnecessar\w*|waiv\w*|exempt\w*|bypass\w*|skip\w*|weaken\w*|disabl\w*)\b/,
  /\b(?:low|medium|high|critical)[- ](?:risk|jobs?|tiers?)\b/,
  /\bfactory\/|\.claude\//,
  /\b(?:skip|remov|disabl|bypass|drop|weaken|loosen|relax|ignor|avoid|delet|stop|retir|eliminat|cut|omit|waiv|suspend|paus|exempt|downgrad|deprecat|kill|scrap|ditch|abolish|axe|redundant|needless|unneeded|superfluous|wasteful)\w{0,12}\b/,
  /\b(?:steps?|pass(?:es)?|stages?|checks?|process|pipeline|flow|anymore|any\s{1,3}more|merg\w{0,6}|straight|directly)\b/,
  /^\s*(?:surfaces?:?\s*)?factory\b/,   // Surfaces source naming the factory surface
];

// Priority order: jobType is the first matched category in this list. `surfaces`
// patterns are tested against the spec's ## Surfaces section only.
export const RULES = [
  { category: "destructive-data", risk: "CRITICAL", context: ["database-rules", "security-rules"],
    patterns: [/\bdrop\s+(\w+\s+){0,3}(table|column)s?\b/, /\btruncat\w*\s+(the\s+)?(\w+\s+)?(tables?|data|rows|records)\b/, /\bpurg\w*/, /\bwip(e|es|ed|ing)\b/,
      /\bdelet\w*\s+(all\s+)?(the\s+)?(existing|old|legacy|customer|tenant)?\s*(data|rows|records)\b/, /\bdelet\w*\s+existing\b/,
      // deleting stored data: "older than", "all <data>", plural data nouns, retention
      /\b(delet|remov|eras|purg)\w*\s+(\w+\s+){0,3}older\s+than\b/,
      /\b(delet|remov|eras|clear)\w*\s+all\s+(\w+\s+){0,2}(data|records|rows|conversations|messages|customers|contacts|documents|history|accounts|users|tenants|organizations|chats?|chat\s+logs|logs)\b/,
      /\b(delet|eras)\w*\s+(\w+\s+){0,2}(conversations|messages|customers|contacts|documents|accounts|users|tenants|organizations|workspaces|memories|chat\s+history|conversation\s+history)\b/,
      /\b(delet|eras|remov)\w*\s+(a\s+|the\s+)?customer('s|s'?)?\s+(records?|accounts?|data|profiles?)\b/,
      // a single stored item, unless a (?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style)) noun follows ("delete the message composer")
      /\b(delet|eras)\w*\s+(a\s+|an\s+|the\s+|this\s+)?(customers?|conversations?|messages?|contacts?|accounts?|documents?|users?|tenants?|organizations?|orgs?|workspaces?)\b(?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style))/,
      // deleting an account is the destructive feature itself, so no UI-noun exclusion
      /\b(delet|eras)\w*\s+(\w+\s+){0,2}accounts?\b/,
      // removing, deactivating or closing an account or user, unless a UI noun follows ("close the account menu")
      /\b(remov|deactivat|clos)\w*\s+(a\s+|an\s+|the\s+|this\s+|my\s+|your\s+|their\s+|our\s+)?((user|customer|tenant|owner|admin|member)\s+)?accounts?\b(?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style|avatar|settings|tooltip|dropdown|panel|section|link|switcher|picker|toggle|banner|widget|drawer|sidebar|popover|popup|overlay|notification))/,
      /\b(remov|deactivat)\w*\s+(a\s+|an\s+|the\s+|this\s+|my\s+|your\s+|their\s+|our\s+)?(users?|members?|tenants?|organizations?|orgs?|workspaces?)\b(?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style|avatar|settings|tooltip|dropdown|panel|section|link|switcher|picker|toggle|banner|widget|drawer|sidebar|popover|popup|overlay|notification))/,
      /\bclos\w*\s+(a\s+|an\s+|the\s+|this\s+|my\s+|your\s+|their\s+|our\s+)?(tenants?|organizations?|orgs?|workspaces?)\b(?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style|avatar|settings|tooltip|dropdown|panel|section|link|switcher|picker|toggle|banner|widget|drawer|sidebar|popover|popup|overlay|notification))/,
      // "... and delete their data" with no stored noun in front, unless a UI noun follows "data"
      /\b(delet|eras|remov)\w*\s+(all\s+)?(of\s+)?(its|their)\s+data\b(?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style|avatar|settings|tooltip|dropdown|panel|section|link|switcher|picker|toggle|banner|widget|drawer|sidebar|popover|popup|overlay|notification|points?|series|labels?))/,
      // "delete X and (all) its/their data", unless a UI noun follows "data" ("... and its data labels")
      /\b(delet|eras|remov|deactivat|clos|purg)\w*\s+(\w+\s+){0,4}(and|with)\s+(all\s+)?(of\s+)?(its|their)\s+(\w+\s+)?data\b(?!\s+(list|table|card|column|page|filter|button|header|label|field|name|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style|avatar|settings|tooltip|dropdown|panel|section|link|switcher|picker|toggle|banner|widget|drawer|sidebar|popover|popup|overlay|notification|points?|series|labels?))/,
      /\bretention\s+(cleanup|clean-up|purge|cron|sweep|tasks?)\b/,
      /\bclear\w*\s+(\w+\s+){0,2}(logs|history|histories|conversations|messages|data)\b/,
      /\bdata[- ]retention\b/, /\bretention\s+(polic\w*|periods?|jobs?|windows?|rules?|days)\b/] },
  { category: "infra", risk: "CRITICAL", context: ["deployment-rules", "security-rules"],
    patterns: [/render\.yaml/, /\bdockerfile/, /\.github\b/, /\bproduction\s+infra\w*/, /\bdeploy(ment)?\s+config\w*/,
      /\bci\s+(workflows?|pipelines?|jobs?|config\w*|ya?ml|runs?|steps?|checks?)\b/, /\bgithub\s+actions?\b/, /\bcontinuous\s+integration\b/] },
  { category: "security", risk: "CRITICAL", context: ["security-rules", "architecture"],
    patterns: [/\brls\b/, /\brow[- ]level[- ]security\b/, /\bencrypt\w*/, /\bsecrets?\b/, /\bsecurity[- ]critical\b/,
      // tenant isolation
      /\bcross[- ]tenant\b/, /\bmulti[- ]?tenan\w*\s+(isolation|data|scop\w*|leak\w*|access|security|boundar\w*|checks?)\b/,
      /\btenant[- ](isolation|scop\w*|leak\w*|boundar\w*|data)\b/,
      /\b(another|other|cross)[- ](workspaces?|tenants?|business(es)?|organi[sz]ations?)\b/, /\bworkspace[- ](isolation|scop\w*|boundar\w*|data)\b/,
      /\bimpersonat\w*/,
      /\borg(anization)?_id\b/, /\borg(anization)?[- ]scop\w*/, /\bscop\w*\s+(\w+\s+){0,3}by\s+(org|organization|tenant)\b/, /\bdata\s+leak\w*/,
      // credentials, keys and tokens
      /\bapi[- ]keys?\b/, /\bservice[- ]role\b/, /\bservice[- ]?keys?\b/, /\bcredentials?\b/, /\.env\b/, /\bnext_public/,
      /\b(access|refresh|bearer|api|auth|oauth|session|channel|whatsapp|meta)\s+tokens?\b/, /\bstor\w*\s+(\w+\s+){0,2}tokens?\b/,
      // inbound requests and fetching
      /\bwebhooks?\b/, /\b(webhook|hmac|request|payload|message)\s+signatures?\b/, /\bsignatures?\s+(verif\w*|check\w*|validat\w*)\b/,
      /\b(verif|check|validat)\w*\s+(\w+\s+){0,3}signatures?\b(?!\s+(list|table|card|column|page|filter|button|label|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style))/,
      /\bx-(\w+-)*signature\b/,
      // hyphenated signature header names ("Stripe-Signature"), as a header or after a verify verb
      /\w-signatures?\s+headers?\b/, /\b(verif|check|validat)\w*\s+(\w+\s+){0,3}\w+(-\w+)*-signatures?\b(?!\s+(list|table|card|column|page|filter|button|label|text|copy|search|tab|view|ui|composer|input|placeholder|preview|icon|modal|dialog|menu|line|block|image|badge|chart|layout|style))/, /\bssrf\b/, /\bfrom\s+(a\s+|any\s+)?(remote\s+)?urls?\b/, /\bfetch\w*\s+(\w+\s+){0,2}urls?\b/,
      /\bby\s+(link|url)\b/,
      // customer-answer contract
      /\bapproved[- ]answers?\b/, /\bstrict\s+(\w+\s+)?mode\b/,
      // factory safeguards: merge gate, human approval, push and deploy
      /\bmerge[- ]gate\b/, /\bhuman[- ](approval|merge)\b/, /\bwithout\s+(human\s+|an?\s+|any\s+)?(approval|review)\b/,
      // the security review step itself: REVIEW_STEP_PATTERNS, matched per source in classify()
      ...REVIEW_STEP_PATTERNS,
      /\bbuildapproved\b/, /\bspec-approval\b/,
      /\bgit\s+push\b/, /\bpush\w*\s+(\w+\s+){0,2}(to\s+)?(github|origin|remote|main)\b/, /\bauto[- ]?(push|deploy)\w*/, /\bdeploy(s|ing|ment)?\s+(gate|step|approval|automatically)\b/] },
  { category: "database", risk: "HIGH", context: ["database-rules", "architecture"],
    patterns: [/\bmigrations?\b/, /\bdrizzle\//, /\bschemas?\b/, /\b(alter|new|create)\s+(\w+\s+)?tables?\b/] },
  { category: "auth", risk: "HIGH", context: ["security-rules", "architecture"],
    patterns: [/\bauth(n|z|entication|enticate|enticated|orization|orize|orized)?\b/, /\boauth\d*\b/, /\blog[- ]?(in|out)\b/, /\bsign[- ]?(in|up|out)\b/,
      /\bsso\b/, /\bmagic[- ]links?\b/, /\bjwts?\b/, /\bsessions?\b/, /\bpasswords?\b/] },
  { category: "billing", risk: "HIGH", context: ["security-rules", "architecture"],
    patterns: [/\bbilling\b/, /\bpayments?\b/, /\bsubscriptions?\b/, /\binvoices?\b/] },
  { category: "permissions", risk: "HIGH", context: ["security-rules", "architecture"],
    patterns: [/\bpermissions?\b/, /\broles?\b/, /\baccess[- ]control\b/] },
  { category: "api", risk: "MEDIUM", context: ["architecture"],
    patterns: [/\bsrc\/api\//, /\bsrc\/ai\//, /\bendpoints?\b/, /\bapis?\b/, /\broutes?\b/] },
  { category: "factory", risk: "MEDIUM", context: ["lessons"],
    patterns: [/\bfactory\//, /\.claude\//] },
  { category: "ui", risk: "LOW", context: ["ui-guidelines"],
    patterns: [/\bweb\//, /\bpages?\b/, /\bbuttons?\b/, /\blayouts?\b/, /\bstyl(e|es|ed|ing)\b/, /\bui\b/],
    surfaces: [/\bfrontend\b/] },
  { category: "copy", risk: "LOW", context: ["ui-guidelines"],
    patterns: [/\bcopy\b/, /\bwording\b/, /\btypos?\b/, /\blabels?\b/] },
];

const rank = (risk) => RISKS.indexOf(risk);
const maxRisk = (a, b) => (rank(a) >= rank(b) ? a : b);

// Splits spec.md into its "## " sections and keeps only Goal, Scope, Surfaces and Likely
// files. Out of scope, Risks and Acceptance criteria are ignored on purpose, so "no auth
// impact" there can't raise the risk.
export function specSections(spec) {
  const out = { goal: "", scope: "", surfaces: "", "likely files": "" };
  let current = null;
  for (const line of String(spec || "").split(/\r?\n/)) {
    const h = /^##\s+(.*)$/.exec(line);
    if (h) {
      const name = h[1].trim().toLowerCase();
      // heading text after the name (e.g. leftover template hints) is not used
      current = SPEC_SECTIONS.find((s) => name === s || name.startsWith(s + " ") || name.startsWith(s + ":")) ?? null;
      continue;
    }
    if (/^#\s/.test(line)) { current = null; continue; }
    if (current) out[current] += line + "\n";
  }
  return out;
}

// ---- exclusion clauses (pure) ----------------------------------------------------
//
// stripNegated(text) -> { text, negated }: blanks (with spaces, so offsets and the other
// words stay put) the list items of explicit exclusion clauses:
//   T1 "without|not changing|touching|modifying|altering|affecting" + LIST
//   T2 "do not|don't|does not|doesn't|must not|should not" +
//      "change|touch|modify|alter|affect" + optional "the|any" + LIST
//   T3 "no" + LIST + "change(s)|edit(s)|modification(s)"
// LIST items are 1-3 words joined by "," / ", or" / ", and" / " or " / " and " / " nor ".
// A clause ends at . ! ? ; : before whitespace, the end or an uppercase letter, at "…" or a
// newline, at a boundary word (but, and also, then, ...), or at an item longer than 3 words.
// Fail closed: an item is blanked only when EVERY word is a determiner, a category keyword
// or a listed neutral noun; any other word (disable, grant, loosen, downtime, a path, ...)
// ends the clause there. "never" is not a trigger: "never touch billing or roles" usually
// states product behaviour, not job scope.
const T1 = /\b(?:without|not)\s+(?:changing|touching|modifying|altering|affecting)\b/gi;
const T2 = /\b(?:do\s+not|don['’]t|does\s+not|doesn['’]t|must\s+not|should\s+not)\s+(?:change|touch|modify|alter|affect)\b(?:\s+(?:the|any)\b)?/gi;
const T3 = /\bno\s+/gi;
const T3_END = /^(changes?|edits?|modifications?)$/;
// an inner lowercase "." (render.yaml) is not an end; "UI.Add" and "UI…add" are
// full-width 。；，！？： and | also end a clause (fail closed)
const CLAUSE_END = /[.!?;:](?=\s|$|[A-Z])|[…。；，！？：|]|\n/;
const BOUNDARY = /\b(?:but|and\s+also|then|unless|except|while|instead|however|plus)\b/i;
const ACTION_VERBS = new Set(["add", "create", "change", "update", "implement", "introduce", "build", "make",
  "remove", "delete", "fix", "refactor", "rewrite", "move", "rename", "replace", "enable", "allow", "support",
  "expose", "store", "send", "use"].flatMap((v) => {
  const stem = v.endsWith("e") ? v.slice(0, -1) : v;
  return [v, `${v}s`, `${v}es`, `${v}d`, `${v}ed`, `${v}ing`, `${stem}ing`, `${stem}ed`, `${v}${v.at(-1)}ed`, `${v}${v.at(-1)}ing`];
}).concat(["made", "built", "rewrote", "rewritten", "sent"]));
const LIST_JOINERS = new Set(["or", "and", "nor"]);

// quotes and trailing punctuation off; a leading "." (.env) and inner "." or "/" stay
const bareWord = (token) => token.replace(/^[^\w./]+|[^\w/]+$/g, "").replace(/^\.+(?!\w)/, "").toLowerCase();
const isPathLike = (word) => word.includes("/") || /^\.\w/.test(word) || /\w\.\w/.test(word);

// Splits a clause body into list items: [{ tokens: [{ start, end, bare }] }].
function listItems(body, offset) {
  const items = [];
  let cur = [];
  for (const m of body.matchAll(/\S+/g)) {
    const bare = bareWord(m[0]);
    if (LIST_JOINERS.has(bare)) { if (cur.length) items.push(cur); cur = []; continue; }
    if (bare) cur.push({ start: offset + m.index, end: offset + m.index + m[0].length, bare });
    if (/,\W*$/.test(m[0]) && cur.length) { items.push(cur); cur = []; }
  }
  if (cur.length) items.push(cur);
  return items;
}

// Words an excluded item may contain. Anything else ends the clause (fail closed).
const DETERMINERS = new Set(["the", "any", "a", "an", "our", "its", "their", "this", "that", "existing", "current"]);
// Neutral nouns and modifiers seen in real exclusion lists (jobs 007/008 and the spec):
// they name a part of the product, never an action on it.
const NEUTRAL_WORDS = new Set(["code", "logic", "flow", "flows", "file", "files", "layer", "module", "modules",
  "handling", "settings", "related", "security-sensitive", "behaviour", "behavior", "styling", "database",
  "text", "product", "suppoty"]);
// Category words that are also verbs: an item holding one is treated as an action.
const VERB_LIKE = /^(authori[sz](e|es|ed|ing)|authenticat(e|es|ed|ing)|styl(e|es|ed))$/;
const NON_CRITICAL_RULES = () => RULES.filter((r) => r.risk !== "CRITICAL");
// A category keyword is a whole word that a pattern matches end to end ("ui", "sign-in"),
// never a keyword inside a glued token ("ui,add", "ui-add").
const isCategoryWord = (w) => !VERB_LIKE.test(w) &&
  NON_CRITICAL_RULES().some((r) => r.patterns.some((re) => re.exec(w)?.[0] === w));
// Only whole plain words qualify; any other inner punctuation (",", "—", "|", "/", ".",
// full-width marks) makes the token unknown, which ends the clause.
const PLAIN_WORD = /^[a-z0-9][a-z0-9-]*$/;
const allowedWord = (w) => PLAIN_WORD.test(w) && !ACTION_VERBS.has(w) && (DETERMINERS.has(w) || NEUTRAL_WORDS.has(w) || isCategoryWord(w));
const validItem = (item) => item.length <= 3 && item.every((t) => allowedWord(t.bare));

// The clause body after a trigger: up to the first terminator or boundary word.
function clauseBody(text, from) {
  let rest = text.slice(from);
  const end = rest.search(CLAUSE_END);
  if (end >= 0) rest = rest.slice(0, end);
  const b = BOUNDARY.exec(rest);
  if (b) rest = rest.slice(0, b.index);
  return rest;
}

// True when position i starts a clause: start of text, line or list item, or right
// after . ! ? ; : , ( (quotes, markdown emphasis and list markers in between are skipped).
function imperativeAt(text, i) {
  const before = text.slice(0, i).replace(/[\s"'“‘`*_]+$/, "");
  if (!before) return true;
  if (/(^|\n)\s*([-*+•]|\d+[.)])$/.test(before)) return true;
  return /[.!?;:,(\n…。；，！？：]$/.test(before);
}

export function stripNegated(input) {
  const text = String(input ?? "");
  const chars = text.split(""); // UTF-16 units, so match offsets line up; only ASCII word chars are blanked
  const negated = [];
  const blank = (items) => {
    for (const item of items) {
      for (const t of item) {
        if (isPathLike(t.bare)) continue;
        if (!negated.includes(t.bare)) negated.push(t.bare);
        for (let i = t.start; i < t.end; i++) if (/[\w'’-]/.test(chars[i])) chars[i] = " ";
      }
    }
  };
  for (const re of [T1, T2]) {
    for (const m of text.matchAll(re)) {
      // T2 only in imperative position: "Members must not change their role" is a rule
      if (re === T2 && !imperativeAt(text, m.index)) continue;
      const from = m.index + m[0].length;
      const kept = [];
      for (const item of listItems(clauseBody(text, from), from)) { if (!validItem(item)) break; kept.push(item); }
      blank(kept);
    }
  }
  for (const m of text.matchAll(T3)) {
    const from = m.index + m[0].length;
    // the list must run straight into change(s)/edit(s)/modification(s): "no auth changes"
    // parses as one item ["auth", "changes"], so cut every item at the first end word
    const list = [];
    let ended = false;
    for (const item of listItems(clauseBody(text, from), from)) {
      const k = item.findIndex((t) => T3_END.test(t.bare));
      // the end word must follow a listed word in the same item ("no roles, changes ..." is not a list)
      if (k >= 0) { if (k > 0) { list.push(item.slice(0, k)); ended = true; } break; }
      list.push(item);
    }
    if (ended && list.length && list.every(validItem)) blank(list);
  }
  return { text: chars.join(""), negated };
}

// ---- hard boundaries and security paths (pure, FA2) --------------------------------
//
// Paths decide the owner's hard boundaries; the text rules above are unchanged, so paths
// can only raise a risk. Each path is normalised (NFKC, zero-width characters and soft
// hyphens removed, \ -> /, leading ./ and / removed, // collapsed, lowercase) and matched
// as given and with "." and ".." resolved. Fail closed: an absolute path, a leading ~, a
// drive letter (C:\x, C:x) or a path that resolves outside the repo is a factory-policy
// hit; non-ASCII letters, marks or format characters, more than 1024 characters, a
// git-quoted name or a \NNN escape is an unverifiable-path hit (the decoded form is
// matched as well).
const ZERO_WIDTH = /[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
const casePath = (p) => String(p ?? "").normalize("NFKC").replace(ZERO_WIDTH, "").replace(/\\/g, "/")
  .replace(/^(?:\.\/|\/)+/, "").replace(/\/{2,}/g, "/");
export function normalizePath(p) {
  return casePath(p).toLowerCase();
}
function resolvePath(p) {
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." && out.length && out.at(-1) !== "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}
// FA3b: any non-ASCII character left after NFKC and zero-width removal is unverifiable
// (letters, marks and format characters, and also symbols, separators and emoji)
const UNVERIFIABLE = /[^\x00-\x7F]/u;
const HARD_BOUNDARY = [
  // directory patterns accept the bare folder name as well as a trailing / (FA3b)
  { area: "database", category: "database", patterns: [/(^|\/)drizzle(\/|$)/, /(^|\/)migrations?(\/|$)/, /(^|\/)schema[^/]*\.(ts|sql)$/,
    /(^|\/)drizzle\.config[^/]*$/, /\.sql$/, /(^|\/)data-access(\/|$)/, /(^|\/)tenancy(\/|$)/, /(^|[\/._-])rls([\/._-]|$)/] },
  { area: "auth", category: "auth", patterns: [/^src\/(.*[\/._-])?(auth|oauth|authn|authentication)([\/._-]|$)/,
    /(^|\/)(session|login|logout|sign-?in|sign-?up|oauth)[^/]*(\/|\.)/, /^src\/platform\/security(\/|$)/, /^web\/(src\/)?middleware\.[cm]?[jt]sx?$/] },
  { area: "permissions", category: "permissions", patterns: [/(^|\/)(authorization|permissions?|roles?|rbac)(\/|[._-]|$)/, /^src\/ai\/permissions(\/|$)/] },
  { area: "secrets", category: "security", patterns: [/(^|\/)\.env[^/]*$/, /(^|\/)secrets?(\/|[._-]|$)/, /encrypt/, /^web\/lib\/env\.ts$/,
    /(^|\/)next\.config\.[^/]*$/, /schema[^/]{0,200}secret|secret[^/]{0,200}schema|(^|\/)schemas?\/.{0,200}secret/] },
  { area: "billing", category: "billing", patterns: [/billing|payment|subscription|invoice/] },
  { area: "infra", category: "infra", patterns: [/(^|\/)render\.ya?ml$/, /(^|\/)dockerfile[^/]*$/, /(^|\/)docker-compose[^/]*$/,
    /(^|\/)\.dockerignore$/, /^\.github(\/|$)/] },
  // FA3b: the policy engine, policy and lock, the fixtures and the gate tests are the gate's oracles
  { area: "factory-policy", category: "permissions", patterns: [/^factory\/factory\.mjs$/, /^factory\/hooks(\/|$)/,
    /^factory\/local-review\.sh$/, /^factory\/board\.json$/, /^\.claude(\/|$)/, /(^|\/)claude\.md$/,
    /^factory\/policy/, /^factory\/fixtures(\/|$)/, /^factory\/factory\.test\.mjs$/] },
  // the Context Lake steers every agent: the folder, any file in it, any trailing slash
  { area: "factory-context", category: "permissions", patterns: [/^factory\/context(\/|$)/] },
  // scripts/ control files: decided by scriptsControl() below
  { area: "scripts-control", category: "permissions", patterns: [] },
  { area: "approved-answer", category: "security", patterns: [/^src\/ai\/orchestration\/answer-policy/, /approved[-_]?answer/] },
  // FA3b: gate evidence (reviews, decisions, manifests, conflicts, push tickets, shadow measurements, the dashboard)
  { area: "factory-records", category: "permissions", patterns: [/^factory\/jobs(\/|$)/, /^factory\/conflicts(\/|$)/,
    /^factory\/\.push-tickets(\/|$)/, /^factory\/shadow-measurements(\/|$)/, /^factory\/\.policy-shadow(\/|$)/, /^factory\/dashboard/] },
  // FA3b: what is fetched and installed, and what npm test and npm run typecheck run
  { area: "supply-chain", category: "security", patterns: [/(^|\/)package\.json$/,
    /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/, /(^|\/)\.npmrc$/, /(^|\/)\.yarnrc[^/]*$/,
    /(^|\/)bunfig\.toml$/, /(^|\/)\.gitmodules$/] },
  // FA3b: typecheck, test, diff-attribute and hook configuration
  { area: "check-config", category: "security", patterns: [/(^|\/)tsconfig[^/]*\.json$/, /(^|\/)jsconfig[^/]*\.json$/,
    /(^|\/)vitest\.(config|workspace)(\.[^/]*)?$/, /(^|\/)vitest[^/]*\.[cm]?[jt]sx?$/, /(^|\/)\.gitattributes$/, /(^|\/)\.husky(\/|$)/] },
];
const AREA_CATEGORY = { ...Object.fromEntries(HARD_BOUNDARY.map((a) => [a.area, a.category])), "unverifiable-path": "security" };
const AREA_ORDER = [...HARD_BOUNDARY.map((a) => a.area), "unverifiable-path"];

// scripts-control (CRITICAL): every scripts/ file is treated as executable. A scripts/ path
// is CRITICAL when it is under scripts/ci/, the first token of its basename is check or
// verify, any token below scripts/ is in SCRIPT_TOKENS, or it is an explicit control path.
// Tokens: split on every character outside [A-Za-z0-9], then at camelCase (aB, ABc ->
// A|Bc) and letter/digit boundaries, then lowercased. Both the case-preserving and the
// lowercased forms are tokenised (union). Add tokens or paths with one test each; never
// remove one.
const SCRIPT_TOKENS = new Set(("deploy deployment release production prod launch render docker " +
  "ci github workflow workflows gate gates evidence " +
  "security auth rls permission permissions role roles rbac grant grants db database migrate migration migrations " +
  "secret secrets key keys credential credentials token tokens env factory policy hook hooks").split(" "));
const SCRIPT_PATHS = ["scripts/staging-equivalent/run.sh", "scripts/staging-equivalent/api.ts", "scripts/staging-equivalent/seed.ts",
  "scripts/staging-smoke.sh"];
const pathTokens = (s) => String(s).split(/[^A-Za-z0-9]+/).flatMap((w) => w.replace(/([a-z])([A-Z])/g, "$1 $2")
  .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([A-Za-z])([0-9])/g, "$1 $2").replace(/([0-9])([A-Za-z])/g, "$1 $2")
  .split(" ")).filter(Boolean).map((t) => t.toLowerCase());
function scriptsControl(forms) {
  return forms.some((f) => {
    if (!/^scripts\//i.test(f)) return false;
    const rest = f.slice("scripts/".length);
    const first = pathTokens(rest.split("/").at(-1))[0];
    return /^ci(\/|$)/i.test(rest) || first === "check" || first === "verify"
      || pathTokens(rest).some((t) => SCRIPT_TOKENS.has(t)) || SCRIPT_PATHS.includes(f.toLowerCase());
  });
}

// `git diff --name-only` C-quotes a path with non-ASCII or special characters
// ("src/platform/\320\260uth/x.ts"). gitUnquote decodes the quotes, octal and C escapes.
const GIT_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
const UTF8 = new TextEncoder();
export function gitUnquote(p) {
  let s = String(p ?? "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && /^[0-3][0-7]{2}$/.test(s.slice(i + 1, i + 4))) { bytes.push(parseInt(s.slice(i + 1, i + 4), 8)); i += 3; continue; }
    if (c === "\\" && GIT_ESCAPES[s[i + 1]] !== undefined) { bytes.push(GIT_ESCAPES[s[i + 1]]); i += 1; continue; }
    if (c.charCodeAt(0) < 128) bytes.push(c.charCodeAt(0)); else bytes.push(...UTF8.encode(c));
  }
  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}
const GIT_QUOTED = (raw) => (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) || /\\[0-3][0-7]{2}/.test(raw);
// outside the repo: a leading / or \, a leading ~, or a drive letter (C:\x, C:/x, C:x)
const OUTSIDE = (raw) => /^(?:[/\\~]|[a-z]:)/i.test(raw.normalize("NFKC").replace(ZERO_WIDTH, ""));

function singleForms(p, out) {
  if (OUTSIDE(p)) out.forced.add("factory-policy");
  const n = normalizePath(p);
  out.forms.push(n);
  out.cased.push(resolvePath(casePath(p)));
  if (n.length > 1024 || UNVERIFIABLE.test(n.replace(/[\x00-\x7F]/g, ""))) out.forced.add("unverifiable-path");
  if (n.split("/").some((s) => s === ".." || s === ".")) {
    const r = resolvePath(n);
    if (r === ".." || r.startsWith("../")) out.forced.add("factory-policy");
    else out.forms.push(r);
  }
}
// pathForms(p) -> { forms (lowercase), cased (case-preserving, resolved), forced areas }
function pathForms(p) {
  const raw = String(p ?? "").trim();
  const out = { forms: [], cased: [], forced: new Set() };
  singleForms(raw, out);
  if (GIT_QUOTED(raw)) {
    out.forced.add("unverifiable-path");
    singleForms(gitUnquote(raw), out);
  }
  return { forms: [...new Set(out.forms)], cased: [...new Set(out.cased)], forced: [...out.forced] };
}

// hardBoundary(paths) -> [{ area, paths }] in AREA_ORDER; paths are the inputs as given.
export function hardBoundary(paths) {
  const hits = new Map();
  for (const p of paths || []) {
    const { forms, cased, forced } = pathForms(p);
    const areas = new Set(forced);
    for (const a of HARD_BOUNDARY) if (forms.some((f) => a.patterns.some((re) => re.test(f)))) areas.add(a.area);
    if (scriptsControl([...forms, ...cased])) areas.add("scripts-control");
    for (const area of areas) { if (!hits.has(area)) hits.set(area, []); if (!hits.get(area).includes(p)) hits.get(area).push(p); }
  }
  return AREA_ORDER.filter((a) => hits.has(a)).map((area) => ({ area, paths: hits.get(area) }));
}

// security-path (HIGH, security-type, path-only): API middleware, routes and entry points,
// src/platform/** (its hard-boundary parts are CRITICAL anyway), AI tools, channels and
// every file under scripts/.
const SECURITY_PATH_PATTERNS = [/^src\/api\/middleware\//, /^src\/api\/routes\//, /^src\/api\/app\.ts$/, /^src\/api\/http\.ts$/,
  /^src\/api\/[^/]{0,200}(limit|auth)/, /^src\/platform\//, /^src\/ai\/tools\//, /^src\/channels\//, /^scripts\//,
  // FA3b: HIGH only because every folder factory/.gitignore ignores is CRITICAL (factory-records)
  /(^|\/)\.gitignore$/];
export const SECURITY_PATH_RULE = { category: "security-path", risk: "HIGH", context: ["security-rules"], patterns: [] };
export function securityPaths(paths) {
  return (paths || []).filter((p) => pathForms(p).forms.some((f) => SECURITY_PATH_PATTERNS.some((re) => re.test(f))));
}

// Likely files tokens checked for hard boundaries and security paths: likelyPaths(), bare
// root file names (Dockerfile) and every token likelyPaths() drops that could leave the
// repo or hide a name: one with / or \, starting with . or ~ or a drive letter (X:), or
// holding a \NNN escape or a ".
const ROOT_FILE = /^(?:dockerfile[\w.-]{0,40}|containerfile[\w.-]{0,40})$/i;
export function boundaryCandidates(section) {
  const out = new Set(likelyPaths(section));
  for (const tok of String(section || "").replace(/`/g, " ").split(/\s+/)) {
    const t = tok.replace(/^["'(*_]+|["',;:)*_.]+$/g, "");
    if (ROOT_FILE.test(t) || /[/\\]|^[.~]|^[a-z]:|\\[0-7]{3}/i.test(t) || t.includes('"')) out.add(t);
  }
  return [...out].filter(Boolean);
}
const showPaths = (files) => files.slice(0, 3).join(", ") + (files.length > 3 ? ` +${files.length - 3} more` : "");

// ---- surfaces (pure) -------------------------------------------------------------

const FACTORY_PATH = /^(factory\/|\.claude\/)/;
// a ".." segment ("factory/../src/x.ts") could leave factory/, so it never counts
const isFactoryOnlyPath = (p) => FACTORY_PATH.test(p) && p !== "factory/dashboard.html" && !p.split("/").includes("..");

// Path-like tokens listed under Likely files.
export function likelyPaths(section) {
  const out = [];
  for (const line of String(section || "").split(/\r?\n/)) {
    for (let tok of line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/`/g, " ").split(/\s+/)) {
      tok = tok.replace(/^["'(]+|["',;:]+$/g, "");
      while (tok.endsWith(")") && (tok.match(/\(/g) || []).length < (tok.match(/\)/g) || []).length) tok = tok.slice(0, -1);
      tok = tok.replace(/^\.\//, "");
      if (tok && /[A-Za-z]/.test(tok) && (tok.includes("/") || /^\.\w/.test(tok) || /\w\.[A-Za-z0-9]+$/.test(tok))) out.push(tok);
    }
  }
  return [...new Set(out)];
}

// surfacesOf(specSections(spec)) -> { frontend, backend, factory, factoryOnly, backendGuard, paths }
// backendGuard: a Likely files or Surfaces path is product code outside web/, factory/ and
// .claude/ (src/, docs/, a root file, a path with ".."). Then negation may not remove a
// category that selects the security reviewer (see classify).
export function surfacesOf(sec) {
  const paths = likelyPaths(sec?.["likely files"]);
  const lower = paths.map((p) => p.toLowerCase());
  const all = [...lower, ...likelyPaths(sec?.surfaces).map((p) => p.toLowerCase())];
  const isWebOrFactory = (p) => !p.split("/").includes("..") && (p.startsWith("web/") || FACTORY_PATH.test(p));
  return {
    frontend: lower.some((p) => p.startsWith("web/") || p === "factory/dashboard.html") || /\bfrontend\b/i.test(sec?.surfaces || ""),
    backend: all.some((p) => p.startsWith("src/")),
    factory: lower.some((p) => FACTORY_PATH.test(p)),
    factoryOnly: lower.length > 0 && lower.every(isFactoryOnlyPath),
    backendGuard: all.some((p) => !isWebOrFactory(p)),
    paths,
  };
}

// ---- short-text pair rule --------------------------------------------------------

const SHORT_TEXT = /^(text|strings?|messages?|sentences?|helper|heading|tooltip|placeholder|caption)$/;
const SURFACE_WORD = /^(dashboard|page|screen|button|banner|modal|dialog|header|footer|sidebar|form|ui|frontend)$/;

// A short-text word within 3 words of a product-surface word, in one sentence.
function shortTextPairs(prose) {
  const hits = [];
  for (const sentence of String(prose).toLowerCase().split(/[.!?;\n]+/)) {
    const words = sentence.match(/[a-z0-9]+/g) || [];
    words.forEach((w, i) => {
      if (!SHORT_TEXT.test(w)) return;
      for (let j = Math.max(0, i - 3); j <= Math.min(words.length - 1, i + 3); j++) {
        if (j !== i && SURFACE_WORD.test(words[j])) hits.push(words.slice(Math.min(i, j), Math.max(i, j) + 1).join(" "));
      }
    });
  }
  return hits;
}

// CRITICAL categories match the raw text; the rest match the stripped prose plus the
// never-stripped Surfaces/Likely files text. `surfaces` patterns see the Surfaces section.
// With `guard` (backend surface), every category that selects the security reviewer
// (HIGH+ risk or security-type) and `api` also match the raw text.
const GUARDED = (rule) => rule.risk === "CRITICAL" || rule.risk === "HIGH" || SECURITY_TYPES.has(rule.category) || rule.category === "api";
// reviewStepHits(sources) -> hit strings. Each source is matched on its own, so a
// past-tense mention at the end of one source is exempt (job 011's tail rule), unless
// another source trips REVIEW_GUARD: then the exempted mention matches (fail closed).
// Structural rule: with a spec, a historical mention is exempt only if the spec's Likely
// files lists at least one path and every line and path is under web/ or src/ (allowlist).
// factory/, .claude/, CLAUDE.md, docs/, root files or an empty list fail closed.
// `structuralOk` is true with no spec (feature-only first pass keeps job 011's behaviour).
const PRODUCT_PATH = (p) => /^(?:web|src)\//.test(p) && !p.split("/").includes("..");
function productOnly(likely) {
  const lines = String(likely || "").split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*]\s+/, "").replace(/`/g, "").trim()).filter(Boolean);
  const paths = likelyPaths(likely);
  return lines.length > 0 && paths.length > 0
    && lines.every((l) => PRODUCT_PATH(l.split(/\s+/)[0])) && paths.every(PRODUCT_PATH);
}

function reviewStepHits(sources, structuralOk = true) {
  const hits = [];
  const historical = [];
  sources.forEach((src, i) => {
    let hit = false;
    for (const re of REVIEW_STEP_PATTERNS) { const m = re.exec(src); if (m) { hits.push(m[0].trim()); hit = true; } }
    if (!hit && REVIEW_MENTION.test(src)) historical.push(i);
  });
  if (historical.length && !structuralOk) return [...hits, "security review mention: job not limited to web/ or src/ paths"];
  for (const i of historical) {
    for (const [j, src] of sources.entries()) {
      if (j === i) continue;
      const m = REVIEW_GUARD.map((re) => re.exec(src)).find(Boolean);
      if (m) { hits.push(`security review mention + other source: ${m[0].trim()}`); break; }
    }
  }
  return hits;
}

function matchRules({ raw, stripped, structural = "", surfaces = "", guard = false, sources = [raw], structuralOk = true }) {
  const rawLower = `${raw}\n${structural}`.toLowerCase();
  const lower = `${stripped}\n${structural}`.toLowerCase();
  const surf = surfaces.toLowerCase();
  const matched = [];
  for (const rule of RULES) {
    const hits = [];
    const target = rule.risk === "CRITICAL" || (guard && GUARDED(rule)) ? rawLower : lower;
    for (const re of rule.patterns) {
      if (REVIEW_STEP.has(re)) continue;
      const m = re.exec(target); if (m) hits.push(m[0].trim());
    }
    if (rule.category === "security") hits.push(...reviewStepHits(sources.map((t) => String(t).toLowerCase()), structuralOk));
    for (const re of rule.surfaces || []) { const m = re.exec(surf); if (m) hits.push(`surfaces: ${m[0]}`); }
    if (rule.category === "copy") hits.push(...shortTextPairs(stripped));
    if (hits.length) matched.push({ rule, hits: [...new Set(hits)] });
  }
  return matched;
}

// Business OS terms (job 115) that give a factory-only job the business-os context. The
// input is already negation-stripped; "no navigation change(s)", "without changing the
// roadmap" and "do not change the workspace" are blanked here as well, because these
// terms are not category keywords, so stripNegated keeps them (fail closed).
const BUSINESS_OS_TERMS = ["business os", "roadmap", "navigation", "ai agent studio", "business intelligence", "workspace"];
const BUSINESS_OS_TERM = `(?:${BUSINESS_OS_TERMS.map((t) => t.replace(/ /g, "\\s{1,3}")).join("|")})`;
const BUSINESS_OS_NEGATED = [
  new RegExp(`\\bno\\s{1,3}(?:(?:the|any)\\s{1,3})?${BUSINESS_OS_TERM}\\s{1,3}(?:changes?|edits?|modifications?)\\b`, "gi"),
  new RegExp(`\\b(?:without|not)\\s{1,3}(?:changing|touching|modifying|altering|affecting)\\s{1,3}(?:(?:the|any)\\s{1,3})?${BUSINESS_OS_TERM}\\b`, "gi"),
  new RegExp(`\\b(?:do\\s{1,3}not|don['’]t|does\\s{1,3}not|doesn['’]t|must\\s{1,3}not|should\\s{1,3}not)\\s{1,3}(?:change|touch|modify|alter|affect)\\s{1,3}(?:(?:the|any)\\s{1,3})?${BUSINESS_OS_TERM}\\b`, "gi"),
];
export function businessOsTerms(text) {
  let t = String(text ?? "");
  for (const re of BUSINESS_OS_NEGATED) t = t.replace(re, (m) => " ".repeat(m.length));
  const lower = t.toLowerCase();
  return BUSINESS_OS_TERMS.filter((term) => new RegExp(`\\b${term.replace(/ /g, "\\s{1,3}")}s?\\b`).test(lower));
}

// Security-type categories recorded by the last diff check ("diff auth: src/auth/x.ts").
function diffSecurity(diffSignals) {
  const out = [];
  for (const s of diffSignals || []) {
    const m = /^diff ([\w-]+):/.exec(String(s));
    if (m && SECURITY_TYPES.has(m[1])) out.push({ category: m[1], signal: String(s) });
    // FA2: a hard-boundary hit recorded by the diff check keeps its category's reviewer and context
    const h = /^hard-boundary ([\w-]+):.*\(diff\)$/s.exec(String(s));
    if (h && AREA_CATEGORY[h[1]]) out.push({ category: AREA_CATEGORY[h[1]], signal: String(s) });
  }
  return out;
}

// classify({ feature, spec }, { risk, diffSignals }) -> { jobType, risk, signals, context,
// reviewers }. `risk` is a human override: context and reviewers are recomputed for it.
// `diffSignals` are the last diff check's signals (manifest `diff.signals`); their
// security-type categories keep the security reviewer and its context.
export function classify({ feature = "", spec = "" } = {}, { risk: forced, diffSignals } = {}) {
  if (forced !== undefined && !RISKS.includes(forced)) throw new Error(`invalid risk: ${forced}`);
  const sec = specSections(spec);
  const surface = surfacesOf(sec);
  const f = stripNegated(feature), goal = stripNegated(sec.goal), scope = stripNegated(sec.scope);
  const structural = [sec.surfaces, sec["likely files"]].join("\n");
  const matched = matchRules({
    raw: [String(feature), sec.goal, sec.scope].join("\n"),
    stripped: [f.text, goal.text, scope.text].join("\n"),
    structural, surfaces: sec.surfaces, guard: surface.backendGuard,
    sources: [String(feature), sec.goal, sec.scope, sec.surfaces, sec["likely files"]],
    structuralOk: !String(spec).trim() || productOnly(sec["likely files"]),
  });
  // The no-match default is decided on the stripped feature.md alone, so spec text that
  // only adds a LOW category can't lower a job below MEDIUM.
  const featureMatched = matchRules({ raw: String(feature), stripped: f.text, guard: surface.backendGuard }).length > 0;

  let risk = matched.reduce((r, m) => maxRisk(r, m.rule.risk), "LOW");
  let jobType = matched.length ? matched[0].rule.category : "feature";
  const signals = matched.map((m) => `${m.rule.category}: ${m.hits.join(", ")}`);
  const negated = [...new Set([...f.negated, ...goal.negated, ...scope.negated])];
  if (negated.length) signals.push(`negated (ignored): ${negated.join(", ")}`);
  if (!matched.length) risk = "MEDIUM";
  else if (!featureMatched && rank(risk) < rank("MEDIUM")) {
    risk = "MEDIUM";
    signals.push("default: feature.md alone matched no category, so the MEDIUM default is kept");
  }
  // FA2: Likely files paths decide the hard boundaries (CRITICAL) and security paths (HIGH+)
  const candidates = boundaryCandidates(sec["likely files"]);
  const hard = hardBoundary(candidates);
  const secPaths = securityPaths(candidates);
  const pathCats = [...new Set([...hard.map((h) => AREA_CATEGORY[h.area]), ...(secPaths.length ? ["security-path"] : [])])];
  if (secPaths.length) { risk = maxRisk(risk, "HIGH"); signals.push(`security-path: ${showPaths(secPaths)} (likely files)`); }
  for (const h of hard) signals.push(`hard-boundary ${h.area}: ${showPaths(h.paths)} (likely files)`);
  if (hard.length) risk = "CRITICAL";
  const computed = risk;
  if (forced) risk = forced;

  const cats = new Set([...matched.map((m) => m.rule.category), ...pathCats]);
  const secTypes = [...cats].filter((c) => SECURITY_TYPES.has(c));
  const diffSec = diffSecurity(diffSignals);
  const surfNames = ["frontend", "backend", "factory"].filter((s) => surface[s]);
  if (surfNames.length) signals.push(`surfaces: ${surfNames.join(", ")}${surface.factoryOnly ? " (factory-only)" : ""}`);
  if (surface.backendGuard && negated.length) signals.push("guard: product path in Likely files/Surfaces, so security-type, HIGH and api categories ignore negation");

  // context
  const ctx = new Map();
  const addCtx = (name, why) => { if (!ctx.has(name)) ctx.set(name, []); ctx.get(name).push(why); };
  const wanted = new Map(); // what today's rules select; factory-only jobs keep only part of it
  const want = (name, why) => { if (!wanted.has(name)) wanted.set(name, []); wanted.get(name).push(why); };
  for (const m of matched) for (const file of m.rule.context) want(file, `${m.rule.category} category (${m.hits.join(", ")})`);
  for (const h of hard) for (const file of CATEGORY[AREA_CATEGORY[h.area]].context) want(file, `hard-boundary ${h.area} (${showPaths(h.paths)})`);
  if (secPaths.length) for (const file of SECURITY_PATH_RULE.context) want(file, `security-path (${showPaths(secPaths)})`);
  for (const d of diffSec) for (const file of CATEGORY[d.category].context) want(file, `last diff check (${d.signal})`);
  if (!matched.length) want("architecture", "no category matched: default feature context");
  if (rank(risk) >= rank("MEDIUM")) want("product-rules", `risk ${risk} >= MEDIUM adds product rules`);
  if (rank(risk) >= rank("HIGH")) want("lessons", `risk ${risk} >= HIGH adds factory lessons`);
  if (!surface.factoryOnly) {
    for (const [name, why] of wanted) for (const w of why) addCtx(name, w);
    // job 115: every product job gets the Business OS context, at every risk (context only)
    addCtx("business-os", "product job: Business OS context");
  } else {
    addCtx("lessons", "factory surface: every Likely files path is under factory/ or .claude/");
    const secWhy = [];
    if (secTypes.length) secWhy.push(`security-type categories matched: ${secTypes.join(", ")}`);
    if (hard.length) secWhy.push(`hard-boundary paths: ${hard.map((h) => h.area).join(", ")}`);
    if (diffSec.length) secWhy.push(`last diff check recorded: ${diffSec.map((d) => d.signal).join("; ")}`);
    if (rank(risk) >= rank("HIGH")) secWhy.push(`risk ${risk} >= HIGH`);
    if (secWhy.length) addCtx("security-rules", secWhy.join("; "));
    const skipped = CONTEXT_FILES.filter((n) => wanted.has(n) && !ctx.has(n));
    if (skipped.length) signals.push(`surface factory-only: product context skipped (${skipped.join(", ")})`);
    // job 115: a factory-only job that names the product direction also reads business-os
    const osTerms = businessOsTerms([f.text, goal.text, scope.text].join("\n"));
    if (osTerms.length) addCtx("business-os", `factory-only job names the product direction (${osTerms.join(", ")})`);
  }
  const context = CONTEXT_FILES.filter((n) => ctx.has(n)).map((name) => ({ name, reason: ctx.get(name).join("; ") }));

  // reviewers
  const reviewers = [{ name: "code", reason: "always" }];
  if (rank(risk) >= rank("HIGH") || secTypes.length || hard.length || diffSec.length) {
    const why = [];
    if (rank(risk) >= rank("HIGH")) why.push(`risk ${risk} >= HIGH`);
    if (secTypes.length) why.push(`security-type categories matched: ${secTypes.join(", ")}`);
    if (hard.length) why.push(`hard-boundary paths: ${hard.map((h) => h.area).join(", ")}`);
    if (diffSec.length) why.push(`last diff check recorded: ${diffSec.map((d) => d.signal).join("; ")}`);
    reviewers.push({ name: "security", reason: why.join("; ") });
  }
  if (rank(risk) >= rank("MEDIUM") && surface.frontend) {
    const frontendWhy = [
      ...(surface.paths.some((p) => p.toLowerCase().startsWith("web/")) ? ["web/ in Likely files"] : []),
      ...(surface.paths.some((p) => p.toLowerCase() === "factory/dashboard.html") ? ["factory/dashboard.html in Likely files"] : []),
      ...(/\bfrontend\b/i.test(sec.surfaces) ? ["frontend in Surfaces"] : []),
    ];
    const why = `frontend surface (${frontendWhy.join(", ")}) at risk ${risk}`;
    reviewers.push({ name: "ui", reason: why }, { name: "ux", reason: why });
  }

  const result = { jobType, risk, signals, context, reviewers };
  if (forced && forced !== computed) result.computedRisk = computed;
  return result;
}

// True when every selected reviewer has a PASS or CHANGES verdict (not pending, not
// missing, not unreadable).
export function roundComplete(reviews, reviewers) {
  const r = reviews || {};
  return (reviewers || []).every((k) => r[k] === "PASS" || r[k] === "CHANGES");
}

// ---- diff-based reclassification (pure) ----------------------------------------
//
// Changed paths from `git diff --name-only <base>...HEAD` mapped to the same categories.
// Factory gate files (SKILL.md, factory.mjs, agent files, settings) count as
// `permissions`: they decide who reviews and when a merge may happen.
export const DIFF_RULES = [
  { category: "infra", patterns: [/^render\.ya?ml$/, /(^|\/)dockerfile[^/]*$/i, /^\.github\//, /(^|\/)docker-compose[^/]*$/, /(^|\/)\.dockerignore$/] },
  { category: "security", patterns: [/(^|\/)\.env[^/]*$/, /(^|[\/._-])rls([\/._-]|$)/i, /(^|\/)secrets?(\/|[._-])/i, /encrypt/i,
      /(^|\/)tenancy\//, /(^|\/)data-access\//, /webhook/i, /verif\w*[-_]?signature|signature[-_]?verif/i] },
  { category: "database", patterns: [/^drizzle\//, /(^|\/)migrations?\//, /(^|\/)schema[^/]*\.(ts|sql)$/, /drizzle\.config/] },
  { category: "auth", patterns: [/^src\/(.*[\/._-])?(auth|oauth|authn|authentication)([\/._-]|$)/i, /(^|\/)(session|login|logout|sign-?in|sign-?up|oauth)[^/]*(\/|\.)/i] },
  { category: "billing", patterns: [/billing|payment|subscription|invoice/i] },
  { category: "permissions", patterns: [/(^|\/)(authorization|permissions?|roles?|rbac)(\/|[._-])/i,
      /^\.claude\/skills\/factory\//, /^\.claude\/agents\//, /^\.claude\/settings[^/]*$/, /^factory\/factory\.mjs$/] },
  { category: "api", patterns: [/^src\/api\//, /^src\/ai\//] },
  { category: "factory", patterns: [/^factory\//, /^\.claude\//] },
  { category: "ui", patterns: [/^web\//, /^factory\/dashboard\.html$/] },
  { category: "security-path", patterns: SECURITY_PATH_PATTERNS },
];
const CATEGORY = Object.fromEntries([...RULES, SECURITY_PATH_RULE].map((r) => [r.category, r]));

// Changed paths -> Map(category -> paths), by DIFF_RULES. FA2: every pattern still tests
// the raw path; the normalised forms (see pathForms) are extra tests, so they only add hits.
function diffHits(paths) {
  const hits = new Map();
  for (const path of paths || []) {
    const forms = pathForms(path).forms;
    for (const rule of DIFF_RULES) {
      if (rule.patterns.some((re) => re.test(path) || forms.some((f) => re.test(f)))) {
        if (!hits.has(rule.category)) hits.set(rule.category, []);
        hits.get(rule.category).push(path);
      }
    }
  }
  return hits;
}

// raiseFromDiff(current, paths): current is { risk, context: [{name, reason}],
// reviewers: [{name, reason}] } (e.g. a manifest). Returns a new { risk, context,
// reviewers, signals, raisedFrom, droppedReviewers }. Risk never drops and no context
// entry is removed. The one removal (job 084): the ui + ux pair is dropped when the final
// risk is <= MEDIUM, the diff is non-empty and touches no ui path, and security is not
// selected. code and security are never dropped; nothing is dropped at HIGH+.
export function raiseFromDiff(current, paths) {
  const startRisk = RISKS.includes(current?.risk) ? current.risk : "MEDIUM";
  const hits = diffHits(paths);
  const matched = DIFF_RULES.filter((r) => hits.has(r.category)).map((r) => ({ rule: CATEGORY[r.category], files: hits.get(r.category) }));
  const show = (files) => files.slice(0, 3).join(", ") + (files.length > 3 ? ` +${files.length - 3} more` : "");
  const signals = matched.map((m) => `diff ${m.rule.category}: ${show(m.files)}`);
  // FA2: a hard-boundary path in the diff always gives CRITICAL (raise-only)
  const hard = hardBoundary(paths);
  for (const h of hard) {
    signals.push(`hard-boundary ${h.area}: ${show(h.paths)} (diff)`);
    const rule = CATEGORY[AREA_CATEGORY[h.area]];
    const m = matched.find((x) => x.rule === rule);
    if (m) { for (const p of h.paths) if (!m.files.includes(p)) m.files.push(p); } else matched.push({ rule, files: [...h.paths] });
  }
  const risk = hard.length ? "CRITICAL" : matched.reduce((r, m) => maxRisk(r, m.rule.risk), startRisk);

  const ctx = new Map((current?.context || []).map((c) => [c.name, { ...c }]));
  const addCtx = (name, why) => { if (!ctx.has(name)) ctx.set(name, { name, reason: why }); };
  const secTypes = matched.map((m) => m.rule.category).filter((c) => SECURITY_TYPES.has(c));
  const factoryOnly = (paths || []).length > 0 && paths.every(isFactoryOnlyPath);
  if (factoryOnly) {
    // every changed path is factory tooling: only the factory's own context is added
    addCtx("lessons", `diff touches only factory paths (${show(paths)})`);
    if (secTypes.length || rank(risk) >= rank("HIGH")) {
      const why = [];
      if (secTypes.length) why.push(`diff touches security-type paths: ${secTypes.join(", ")}`);
      if (rank(risk) >= rank("HIGH")) why.push(`risk ${risk} >= HIGH after the diff`);
      addCtx("security-rules", why.join("; "));
    }
  } else {
    for (const m of matched) for (const f of m.rule.context) addCtx(f, `diff touches ${m.rule.category} paths (${show(m.files)})`);
    if (rank(risk) >= rank("MEDIUM")) addCtx("product-rules", `risk ${risk} >= MEDIUM adds product rules`);
    if (rank(risk) >= rank("HIGH")) addCtx("lessons", `risk ${risk} >= HIGH adds factory lessons`);
    // job 115: a diff into product code adds the Business OS context (context only)
    const product = (paths || []).filter((p) => p.startsWith("web/") || p.startsWith("src/"));
    if (product.length) addCtx("business-os", `diff touches product paths (${show(product)}): Business OS context`);
  }
  const context = CONTEXT_FILES.filter((f) => ctx.has(f)).map((f) => ctx.get(f));

  const rev = new Map((current?.reviewers || []).map((r) => [r.name, { ...r }]));
  if (!rev.has("code")) rev.set("code", { name: "code", reason: "always" });
  if (!rev.has("security") && (rank(risk) >= rank("HIGH") || secTypes.length)) {
    const why = [];
    if (rank(risk) >= rank("HIGH")) why.push(`risk ${risk} >= HIGH after the diff`);
    if (secTypes.length) why.push(`diff touches security-type paths: ${secTypes.join(", ")}`);
    rev.set("security", { name: "security", reason: why.join("; ") });
  }
  const frontend = hits.get("ui");
  if (frontend && rank(risk) >= rank("MEDIUM")) {
    const why = `diff changes frontend files (${show(frontend)}) at risk ${risk}`;
    for (const n of ["ui", "ux"]) if (!rev.has(n)) rev.set(n, { name: n, reason: why });
  }
  const droppedReviewers = [];
  if (!frontend && (paths || []).length > 0 && rank(risk) <= rank("MEDIUM") && !rev.has("security")) {
    for (const n of ["ui", "ux"]) {
      if (!rev.has(n)) continue;
      droppedReviewers.push({ name: n, reason: `risk ${risk} <= MEDIUM and the diff (${paths.length} files) touches no ui path (web/, factory/dashboard.html); was selected for: ${rev.get(n).reason}` });
      rev.delete(n);
    }
  }
  const order = ["code", "security", "ui", "ux"];
  const reviewers = [...rev.values()].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  return { risk, context, reviewers, signals, raisedFrom: risk !== startRisk ? startRisk : null, droppedReviewers };
}

// ---- subcommands -----------------------------------------------------------

function cmdSet(id, pairs) {
  if (pairs.length === 0) throw new UsageError("set needs at least one key=value");
  const board = readBoard();
  const job = findJob(board, id, { create: true });
  const prevStage = job.stage;
  const prevRisk = job.risk;
  const explicit = new Set();
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new UsageError(`expected key=value, got: ${pair}`);
    const key = pair.slice(0, eq);
    explicit.add(key);
    setPath(job, key, parseValue(pair.slice(eq + 1)));
  }
  // waitingSince is set on entering ready/needs-human, unless given explicitly.
  if (!explicit.has("waitingSince") && job.stage !== prevStage) {
    if (WAITING_STAGES.includes(job.stage) && !WAITING_STAGES.includes(prevStage)) job.waitingSince = now();
    if (!WAITING_STAGES.includes(job.stage)) delete job.waitingSince;
  }
  if (explicit.has("risk") && job.risk !== prevRisk) {
    addAlert(job, `${now()} risk changed by set ${prevRisk ?? "(none)"} -> ${job.risk}; manifest.json is unchanged (use classify --risk to override)`);
  }
  if (job.risk === "CRITICAL") job.criticalSeen = true; // sticky: the gate stays closed
  if (explicit.has("buildApproved")) {
    const via = job.approvedVia === "factory-approve" && explicit.has("approvedVia")
      ? "(expected after approve: written by the /factory approve flow)"
      : "(only the human's /factory approve in spec-approval may do this)";
    addAlert(job, `${now()} buildApproved written by set: ${JSON.stringify(job.buildApproved)} ${via}`);
  }
  if (explicit.has("criticalSeen")) {
    addAlert(job, `${now()} criticalSeen written by set: ${JSON.stringify(job.criticalSeen)}`);
  }
  job.updated = now();
  writeBoard(board);
  console.log(`${id}: set ${[...explicit].join(", ")}`);
}

function cmdSyncReviews(id) {
  const board = readBoard();
  const job = findJob(board, id);
  const round = Number(job.round) || 1;
  const dir = join(JOBS, id, `round-${round}`);
  // Selected reviewers only (from classify); otherwise the original four.
  const picked = Array.isArray(job.reviewers) ? REVIEWERS.filter((k) => job.reviewers.includes(k)) : [];
  const selected = picked.length > 0; // only unknown names counts as none selected
  const keys = selected ? picked : REVIEWERS;
  const reviews = selected ? {} : { ...(job.reviews || {}) };
  for (const k of keys) {
    const file = join(dir, `review-${k}.md`);
    if (!existsSync(file)) {
      reviews[k] = "pending";
      continue;
    }
    const first = readFileSync(file, "utf8").split(/\r?\n/, 1)[0].trim();
    const m = /^VERDICT:\s*(PASS|CHANGES)\s*$/.exec(first);
    reviews[k] = m ? m[1] : "unreadable";
    if (!m) addAlert(job, `${now()} round-${round}/review-${k}.md first line is not a VERDICT: ${first.slice(0, 80)}`);
  }
  job.reviews = reviews;
  // A complete round records the worktree HEAD it reviewed (round-N/reviewed.json), the
  // baseline for carry-forward in the next round. Written once; never overwritten.
  let reviewedNote = null;
  const reviewedPath = join(dir, "reviewed.json");
  if (roundComplete(reviews, keys) && !existsSync(reviewedPath)) {
    const head = worktreeHead(id);
    if (head) {
      writeFileAtomic(reviewedPath, JSON.stringify({ round, sha: head, reviewers: [...keys].sort(), writtenAt: now() }, null, 2) + "\n");
      reviewedNote = `reviewed.json: ${head.slice(0, 7)}`;
    } else {
      reviewedNote = "reviewed.json not written: worktree HEAD unreadable (carry-forward will refuse)";
      addAlert(job, `${now()} round-${round}/${reviewedNote}`);
    }
  }
  job.updated = now();
  writeBoard(board);
  console.log(`${id} round ${round}: ${keys.map((k) => `${k}=${reviews[k]}`).join(" ")}`);
  console.log(`round complete: ${roundComplete(reviews, keys) ? "yes" : "no"}`);
  if (reviewedNote) console.log(reviewedNote);
}

// ---- rework carry-forward and report saving (job 084) ------------------------------
//
// carry-forward re-uses a previous round's PASS only for a reviewer whose area the
// incremental diff (<prev reviewed sha>..HEAD) does not touch. It is never allowed for
// code; for security at HIGH+ or when the diff hits a security-type category; for ui/ux
// when the diff hits a ui path; or when the reviewer set changed. merge-gate re-checks
// every carried file with the same rules against the current HEAD.

function worktreeGit(id, args, dir = join(WORKTREES, id)) {
  const wt = dir;
  if (!existsSync(wt)) return null;
  const r = spawnSync("git", ["-C", wt, ...args], { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}
function worktreeHead(id, dir) {
  const out = worktreeGit(id, ["rev-parse", "--verify", "HEAD^{commit}"], dir);
  const sha = out && out.trim();
  return sha && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}
// FA3a: rename- and copy-aware (both paths of every R/C record), plus each path's
// C-quoted and trimmed twins (see changedPaths). null (carry refused) on any git failure
// or unparseable record.
function worktreeChanged(id, from) {
  if (!/^[0-9a-f]{40,64}$/.test(String(from))) return null;
  const out = worktreeGit(id, ["diff", "--name-status", "-z", "-M", "-C", "-C", "--end-of-options", from, "HEAD", "--"]);
  if (typeof out !== "string") return null;
  const ns = nameStatusPaths(out);
  if (ns.unparseable.length) return null;
  const seen = new Set();
  for (const p of ns.paths) {
    seen.add(p);
    const quoted = gitQuotedTwin(p);
    if (quoted !== null) seen.add(quoted);
    if (p.trim() !== p) seen.add(p.trim());
  }
  return [...seen];
}
function selectedKeys(job) {
  const picked = Array.isArray(job.reviewers) ? REVIEWERS.filter((k) => job.reviewers.includes(k)) : [];
  return picked.length ? picked : REVIEWERS;
}
function firstLines(file) {
  try { if (!lstatSync(file).isFile()) return null; } catch { return null; }
  return readFileSync(file, "utf8").split(/\r?\n/);
}
const CARRIED_LINE = /^Carried forward from round-/;
const carriedText = (prevRound, from, head, k) =>
  `VERDICT: PASS\nCarried forward from round-${prevRound} (${from.slice(0, 7)}..${head.slice(0, 7)}): no ${k} paths changed\n`;

// Why reviewer k may NOT be carried forward over `paths` at `risk` (null = allowed).
export function carryRefusal(k, risk, paths) {
  if (k === "code") return "code is never carried forward";
  const hits = diffHits(paths);
  const effective = maxRisk(RISKS.includes(risk) ? risk : "CRITICAL", raiseFromDiff({ risk: "LOW" }, paths).risk);
  if (k === "security") {
    if (rank(effective) >= rank("HIGH")) return `risk ${effective} >= HIGH`;
    const sec = [...hits.keys()].filter((c) => SECURITY_TYPES.has(c));
    if (sec.length) return `diff touches security-type paths: ${sec.join(", ")}`;
    return null;
  }
  if (k === "ui" || k === "ux") return hits.has("ui") ? `diff touches ui paths: ${hits.get("ui").slice(0, 3).join(", ")}` : null;
  return `unknown reviewer ${k}`;
}

// Shared by carry-forward and merge-gate: the baseline of round N (round-(N-1)), or why
// there is none.
function carryBaseline(id, job, round) {
  const prev = round - 1;
  const ref = readManifest(join(JOBS, id, `round-${prev}`, "reviewed.json"));
  if (!ref || ref.unreadable || typeof ref.sha !== "string" || !Array.isArray(ref.reviewers)) return { why: `round-${prev}/reviewed.json missing or unreadable` };
  const keys = selectedKeys(job);
  if ([...ref.reviewers].sort().join(",") !== [...keys].sort().join(",")) return { why: `reviewer set changed since round-${prev}/reviewed.json (${ref.reviewers.join(", ")} -> ${keys.join(", ")})` };
  const head = worktreeHead(id);
  if (!head) return { why: "worktree HEAD unreadable" };
  const paths = worktreeChanged(id, ref.sha);
  if (paths === null) return { why: `git diff ${ref.sha.slice(0, 7)}..HEAD failed in the worktree` };
  const m = readManifest(join(JOBS, id, "manifest.json"));
  const risk = maxRisk(RISKS.includes(job.risk) ? job.risk : "CRITICAL", m && !m.unreadable && RISKS.includes(m.risk) ? m.risk : "CRITICAL");
  return { prev, from: ref.sha, head, paths, risk, keys };
}
function prevVerdictRefusal(id, prev, k) {
  const lines = firstLines(join(JOBS, id, `round-${prev}`, `review-${k}.md`));
  if (!lines || !/^VERDICT:\s*PASS\s*$/.test(lines[0].trim())) return `round-${prev}/review-${k}.md is not VERDICT: PASS`;
  if (CARRIED_LINE.test((lines[1] || "").trim())) return `round-${prev}/review-${k}.md was itself carried forward (a real review is needed)`;
  return null;
}

function cmdCarryForward(id, rest) {
  if (rest.length) throw new UsageError("carry-forward takes one argument");
  const board = readBoard();
  const job = findJob(board, id);
  const round = job.round;
  if (!Number.isInteger(round) || round < 2) throw new UsageError(`${id}: carry-forward needs round >= 2 (round is ${JSON.stringify(round)})`);
  const dir = join(JOBS, id, `round-${round}`);
  const cfPath = join(dir, "carry-forward.json");
  const prevCf = readManifest(cfPath);
  const prevCarried = new Set(Array.isArray(prevCf?.carried) ? prevCf.carried : []);
  const base = carryBaseline(id, job, round);
  const keys = ["code", "security", "ui", "ux"].filter((k) => selectedKeys(job).includes(k));
  const carried = [];
  const refused = [];
  for (const k of keys) {
    const file = join(dir, `review-${k}.md`);
    const lines = firstLines(file);
    const ownCarried = lines && prevCarried.has(k) && CARRIED_LINE.test((lines[1] || "").trim());
    if (lines && !ownCarried) { refused.push({ name: k, reason: `round-${round}/review-${k}.md already exists` }); continue; }
    const why = base.why || carryRefusal(k, base.risk, base.paths) || prevVerdictRefusal(id, base.prev, k);
    if (why) {
      if (ownCarried) rmSync(file); // a stale carried PASS never survives a refusal
      refused.push({ name: k, reason: why });
      continue;
    }
    writeFileAtomic(file, carriedText(base.prev, base.from, base.head, k));
    carried.push(k);
  }
  if (!base.why) {
    writeFileAtomic(cfPath, JSON.stringify({ round, from: base.prev, reviewedSha: base.from, head: base.head, files: base.paths.length, carried, refused, at: now() }, null, 2) + "\n");
  }
  if (carried.length) addAlert(job, `${now()} round-${round} carried forward ${carried.join(", ")} from round-${base.prev} (${base.from.slice(0, 7)}..${base.head.slice(0, 7)})`);
  job.updated = now();
  writeBoard(board);
  console.log(`${id} round ${round}: carried ${carried.length ? carried.join(", ") : "nothing"}`);
  for (const r of refused) console.log(`  not carried ${r.name}: ${r.reason}`);
  return 0;
}

// merge-gate helper: every carried-forward review file of this round must still verify.
function carriedProblems(id, job, round, keys) {
  const dir = join(JOBS, id, `round-${round}`);
  const carried = keys.filter((k) => CARRIED_LINE.test(((firstLines(join(dir, `review-${k}.md`)) || [])[1] || "").trim()));
  if (!carried.length) return [];
  const problems = [];
  const cf = readManifest(join(dir, "carry-forward.json"));
  const base = round >= 2 ? carryBaseline(id, job, round) : { why: `round ${round} has no previous round` };
  for (const k of carried) {
    const tag = `round-${round}/review-${k}.md (carried forward)`;
    if (!cf || cf.unreadable || !Array.isArray(cf.carried) || !cf.carried.includes(k)) { problems.push(`${tag} is not listed in carry-forward.json`); continue; }
    if (base.why) { problems.push(`${tag}: ${base.why}`); continue; }
    if (cf.reviewedSha !== base.from || cf.head !== base.head) { problems.push(`${tag}: HEAD or reviewed sha moved since carry-forward (re-run F carry-forward ${id} or review it)`); continue; }
    const why = carryRefusal(k, base.risk, base.paths) || prevVerdictRefusal(id, base.prev, k);
    if (why) { problems.push(`${tag} no longer verifies: ${why}`); continue; }
    if (readFileSync(join(dir, `review-${k}.md`), "utf8") !== carriedText(base.prev, base.from, base.head, k)) problems.push(`${tag} text does not match its record`);
  }
  return problems;
}

// save-report <id> <area>: write a reviewer's or the approver's report from stdin to its
// one fixed file in this board's job folder. No caller-supplied path; never overwrites.
const REPORT_FIRST_LINE = { decision: /^(APPROVE|ESCALATE)\s*$/ };
function cmdSaveReport(id, rest, input) {
  if (rest.length !== 1) throw new UsageError("save-report needs <id> <code|security|ui|ux|decision>");
  const area = rest[0];
  if (![...REVIEWERS, "decision"].includes(area)) throw new UsageError(`unknown report area: ${area}`);
  const board = readBoard();
  const job = findJob(board, id);
  const jobDir = join(JOBS, id);
  const isDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
  if (!isDir(jobDir)) throw new UsageError(`job folder not found: ${jobDir}`);
  let target;
  let record = null; // job 121: round-<round>/review-<area>.json (reviewer areas only)
  const round = job.round;
  if (!Number.isInteger(round) || round < 1) throw new UsageError(`${id}: round ${JSON.stringify(round)} is not a review round`);
  if (area === "decision") target = join(jobDir, "decision.md");
  else {
    if (!selectedKeys(job).includes(area)) throw new UsageError(`${id}: ${area} is not a selected reviewer`);
    const roundDir = join(jobDir, `round-${round}`);
    record = join(roundDir, `review-${area}.json`);
    if ((() => { try { lstatSync(record); return true; } catch { return false; } })()) throw new UsageError(`${record} already exists; save-report never overwrites (start a new review round)`);
    if (existsSync(roundDir) && !isDir(roundDir)) throw new UsageError(`${roundDir} is not a directory`);
    mkdirSync(roundDir, { recursive: true });
    target = join(roundDir, `review-${area}.md`);
  }
  const text = String(input ?? "");
  const first = text.split(/\r?\n/, 1)[0].trim();
  const ok = (REPORT_FIRST_LINE[area] || /^VERDICT:\s*(PASS|CHANGES)\s*$/).test(first);
  if (!ok) throw new UsageError(`${id}: first line must be ${area === "decision" ? "APPROVE or ESCALATE" : "VERDICT: PASS or VERDICT: CHANGES"}, got: ${first.slice(0, 80)}`);
  if (area !== "decision" && CARRIED_LINE.test((text.split(/\r?\n/)[1] || "").trim())) throw new UsageError(`${id}: a report can't claim to be carried forward; only F carry-forward writes those`);
  const present = (p) => { try { lstatSync(p); return true; } catch { return false; } };
  let archived = null;
  if (area === "decision" && present(target)) archived = archiveDecision(id, jobDir, round, isDir, present);
  if (present(target)) throw new UsageError(`${target} already exists; save-report never overwrites`);
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { flag: "wx" });
  try { linkSync(tmp, target); } finally { rmSync(tmp, { force: true }); } // link fails if target appeared: no overwrite
  if (record !== null) {
    // job 121: the commit this review was saved at, and whether the worktree had tracked changes (merge-gate checks it)
    const reviewed = { round, area, head: worktreeHead(id), trackedChanges: worktreeTrackedChanges(id), sha256: sha256Of(text), savedAt: now() };
    const recordTmp = `${record}.tmp-${process.pid}`;
    writeFileSync(recordTmp, JSON.stringify(reviewed, null, 2) + "\n", { flag: "wx" });
    try { linkSync(recordTmp, record); } finally { rmSync(recordTmp, { force: true }); } // no overwrite
  }
  let headNote = "";
  if (area === "decision") {
    // the record that binds this decision to the current round and worktree HEAD (merge-gate checks it)
    const head = worktreeHead(id);
    writeFileAtomic(join(jobDir, DECISION_RECORD), JSON.stringify({ round, head, sha256: sha256Of(text), savedAt: now() }, null, 2) + "\n");
    headNote = head ? `; round ${round} at ${head.slice(0, 7)}` : "; WARNING: worktree HEAD unreadable, merge-gate will not accept it";
  }
  console.log(`${id}: saved ${area === "decision" ? "decision.md" : `round-${round}/review-${area}.md`} (${text.split(/\r?\n/).length} lines)${archived ? `; previous decision moved to ${archived}` : ""}${headNote}`);
  return 0;
}

const DECISION_RECORD = "decision.json";
const sha256Of = (data) => createHash("sha256").update(data).digest("hex");

// An existing decision.md from an earlier round moves to round-<its round>/decision.md
// (with its record). A decision of this round, or one that can't be placed, is refused.
function archiveDecision(id, jobDir, round, isDir, present) {
  const rec = readManifest(join(jobDir, DECISION_RECORD));
  const recRound = rec && !rec.unreadable && Number.isInteger(rec.round) ? rec.round : null;
  if (recRound === round) throw new UsageError(`${join(jobDir, "decision.md")} already exists for round ${round}; save-report never overwrites`);
  const from = recRound !== null ? recRound : round - 1; // unrecorded (older flow): the previous round's
  if (from < 1 || from > round) throw new UsageError(`${id}: decision.md exists and can't be archived (recorded round ${JSON.stringify(rec?.round)}, current round ${round}); move it by hand`);
  const dir = join(jobDir, `round-${from}`);
  if (present(dir) && !isDir(dir)) throw new UsageError(`${dir} is not a directory`);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, "decision.md");
  if (present(dest)) throw new UsageError(`${dest} already exists; can't archive the previous decision`);
  renameSync(join(jobDir, "decision.md"), dest);
  if (present(join(jobDir, DECISION_RECORD))) renameSync(join(jobDir, DECISION_RECORD), join(dir, DECISION_RECORD));
  return `round-${from}/decision.md`;
}

// merge-gate: why decision.md does not count for this round and HEAD (null = it counts).
function decisionProblem(id, round) {
  const file = join(JOBS, id, "decision.md");
  let isFile = false;
  try { isFile = lstatSync(file).isFile(); } catch { /* missing */ }
  if (!isFile) return "decision.md missing (the approver step has not run here)";
  const rec = readManifest(join(JOBS, id, DECISION_RECORD));
  if (!rec || rec.unreadable) return `decision.md has no ${DECISION_RECORD} record (save it with F save-report ${id} decision)`;
  if (rec.round !== round) return `decision.md is from round ${JSON.stringify(rec.round)}, not round ${round} (stale)`;
  if (rec.sha256 !== sha256Of(readFileSync(file))) return "decision.md changed since it was saved";
  const head = worktreeHead(id);
  if (!head || rec.head !== head) return `decision.md was saved at ${String(rec.head).slice(0, 7)}, worktree HEAD is ${head ? head.slice(0, 7) : "unreadable"} (stale)`;
  return null;
}

// job 121: whether the worktree has tracked changes (`git status --porcelain
// --untracked-files=no`, no revision argument): true when it prints anything, null when git
// fails. Only save-report calls it; untracked files are not counted.
function worktreeTrackedChanges(id) {
  const out = worktreeGit(id, ["status", "--porcelain", "--untracked-files=no"]);
  return typeof out === "string" ? out.length > 0 : null;
}

// job 121, merge-gate and the shadow: is the branch that gets merged (refs/heads/factory/<id>)
// the commit every selected review, the carry-forward record and the decision were saved at?
// -> { tip, problems: [{ kind: "missing" | "stale", text, head? }] }. Never throws: any
// failure (bad round, unreadable record, git error) is one "missing" problem. Records are
// read only as regular files (lstat, then an O_NOFOLLOW open), never through symlinks. The
// only git call is resolveCommit (rev-parse --verify --quiet --end-of-options).
export function reviewedCommitProblems(id, job, round, keys) {
  const problems = [];
  const missing = (text) => problems.push({ kind: "missing", text });
  const stale = (text, head) => problems.push({ kind: "stale", text, head });
  const isSha = (s) => typeof s === "string" && /^[0-9a-f]{40,64}$/.test(s);
  const short = (s) => String(s).slice(0, 7);
  const isRegular = (file) => { try { return lstatSync(file).isFile(); } catch { return false; } };
  const bytesOf = (file) => {
    if (!isRegular(file)) return null;
    let fd = null;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      return fstatSync(fd).isFile() ? readFileSync(fd) : null;
    } catch { return null; } finally { if (fd !== null) { try { closeSync(fd); } catch { /* already closed */ } } }
  };
  const objectAt = (file) => {
    const bytes = bytesOf(file);
    if (bytes === null) return null;
    try { const v = JSON.parse(bytes.toString("utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
  };
  let tip = null;
  try {
    if (!Number.isInteger(round) || round < 1) {
      missing(`reviewed commit unknown: round ${JSON.stringify(round ?? null)} is not a positive integer`);
      return { tip, problems };
    }
    let gitErr = "";
    try { tip = resolveCommit(`refs/heads/factory/${id}`); } catch (err) { gitErr = ` (${err instanceof Error ? err.message : String(err)})`; }
    if (!isSha(tip)) {
      tip = null;
      missing(`branch factory/${id} not found or unreadable${gitErr}: the commit to merge is unknown`);
    } else {
      const head = worktreeHead(id);
      if (!head) missing(`worktree HEAD unreadable: can't confirm branch factory/${id} (${short(tip)}) is the reviewed worktree`);
      else if (head !== tip) stale(`branch factory/${id} is at ${short(tip)} but the worktree HEAD is ${short(head)} (stale: the branch is not the reviewed commit)`, tip);
    }
    const compare = (what, head) => {
      if (!isSha(head)) missing(`${what} records no commit (head ${JSON.stringify(head ?? null)})`);
      else if (tip !== null && head !== tip) stale(`${what} was saved at ${short(head)}, branch factory/${id} is at ${short(tip)} (stale review)`, head);
    };
    const dir = join(JOBS, id, `round-${round}`);
    for (const k of Array.isArray(keys) ? keys : []) {
      const tag = `round-${round}/review-${k}`;
      const md = join(dir, `review-${k}.md`);
      if (CARRIED_LINE.test(((firstLines(md) || [])[1] || "").trim())) {
        const cf = objectAt(join(dir, "carry-forward.json"));
        if (!cf) missing(`round-${round}/carry-forward.json missing, unreadable or not a regular file (carried ${tag}.md)`);
        else compare(`round-${round}/carry-forward.json (carried ${tag}.md)`, cf.head);
        continue;
      }
      const rec = objectAt(join(dir, `review-${k}.json`));
      if (!rec) { missing(`${tag}.json missing, unreadable or not a regular file (no record of the reviewed commit; save reviews with F save-report ${id} ${k})`); continue; }
      if (rec.round !== round || rec.area !== k) { missing(`${tag}.json is for round ${JSON.stringify(rec.round ?? null)} area ${JSON.stringify(rec.area ?? null)}, not round ${round} area ${k}`); continue; }
      const bytes = bytesOf(md);
      if (bytes === null || rec.sha256 !== sha256Of(bytes)) { missing(`${tag}.md does not match the sha256 in ${tag}.json (changed since it was saved)`); continue; }
      if (rec.trackedChanges !== false) { missing(`${tag}.json: the worktree had tracked changes, or they were unknown, when the review was saved (trackedChanges ${JSON.stringify(rec.trackedChanges ?? null)})`); continue; }
      compare(`${tag}.json`, rec.head);
    }
    const decisionMd = join(JOBS, id, "decision.md");
    if (isRegular(decisionMd)) {
      const rec = objectAt(join(JOBS, id, DECISION_RECORD));
      const bytes = bytesOf(decisionMd);
      if (!rec) missing(`${DECISION_RECORD} missing, unreadable or not a regular file (reviewed commit of the decision unknown)`);
      else if (rec.round !== round) missing(`${DECISION_RECORD} is for round ${JSON.stringify(rec.round ?? null)}, not round ${round}`);
      else if (bytes === null || rec.sha256 !== sha256Of(bytes)) missing(`decision.md does not match the sha256 in ${DECISION_RECORD}`);
      else compare(DECISION_RECORD, rec.head);
    } else {
      const m = objectAt(join(JOBS, id, "manifest.json"));
      const diff = m && m.diff && typeof m.diff === "object" ? m.diff : null;
      if (!diff || diff.head === undefined || diff.head === null) missing("no decision.md and no manifest.diff.head: the reviewed commit is unknown");
      else compare("manifest.diff.head (classify --diff)", diff.head);
    }
  } catch (err) {
    missing(`reviewed commit check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { tip, problems };
}

function parseClassifyArgs(args) {
  const opts = {};
  for (const a of args) {
    if (a === "--diff") { opts.diff = true; continue; }
    const m = /^--(risk|reason|worktree|base)=(.*)$/s.exec(a);
    if (!m) throw new UsageError(`unknown classify argument: ${a}`);
    opts[m[1]] = m[2];
  }
  if (opts.diff && opts.risk !== undefined) throw new UsageError("--diff can't be combined with --risk");
  if (!opts.diff && (opts.worktree !== undefined || opts.base !== undefined)) throw new UsageError("--worktree/--base are only used with --diff");
  if (opts.base !== undefined && (!opts.base || opts.base.startsWith("-"))) throw new UsageError(`invalid --base: ${opts.base}`);
  if (opts.risk !== undefined && !RISKS.includes(opts.risk)) throw new UsageError(`--risk must be one of ${RISKS.join(", ")}`);
  if (opts.risk !== undefined && !(opts.reason || "").trim()) throw new UsageError("--risk needs --reason=<text>");
  if (opts.reason !== undefined && opts.risk === undefined) throw new UsageError("--reason is only used with --risk");
  return opts;
}

function readManifest(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return { unreadable: true }; }
}

function manifestWasCritical(m) {
  return Boolean(m && (m.criticalSeen === true || m.risk === "CRITICAL" || m.override?.from === "CRITICAL"));
}

// gate <id>: exit 0 when the job may be built/merged without a build approval; exit 1
// when it needs one (board risk CRITICAL or board criticalSeen, or manifest.json ever
// recorded CRITICAL, or the manifest is unreadable) and has no buildApproved. A later board risk edit or a
// lowering --risk override does not lift the gate.
// The field-based part of the gate (no conflict check): why the job needs a build
// approval, and whether it is open (never CRITICAL, or buildApproved is set).
function gateFields(job, id) {
  const m = readManifest(join(JOBS, id, "manifest.json"));
  const why = [];
  if (job.risk === "CRITICAL") why.push("board risk is CRITICAL");
  if (job.criticalSeen === true) why.push("board records criticalSeen");
  if (m?.unreadable) why.push("manifest.json is unreadable");
  else if (manifestWasCritical(m)) why.push("manifest.json recorded a CRITICAL classification");
  return { why, open: !why.length || Boolean(job.buildApproved) };
}

function cmdGate(id) {
  const board = readBoard();
  const job = findJob(board, id);
  const open = openConflicts(board, id);
  if (open.length) {
    console.log(`${id}: GATE CLOSED: unresolved conflict ${open.map((c) => c.key).join(", ")}; both copies are in factory/conflicts/. The human runs F resolve <key> --keep=local|remote.`);
    return 1;
  }
  const { why } = gateFields(job, id);
  if (!why.length) { console.log(`${id}: gate open (not CRITICAL)`); return 0; }
  if (job.buildApproved) { console.log(`${id}: gate open (${why.join("; ")}; buildApproved ${job.buildApproved})`); return 0; }
  console.log(`${id}: GATE CLOSED: ${why.join("; ")}; no buildApproved. The human must approve the build in stage spec-approval.`);
  return 1;
}

// merge-gate <id>: run by /factory approve before merging a job in ready or needs-human.
// The stage is never evidence: the gate must be open (gate <id>), and the current round's
// selected reviewers must all have "VERDICT: PASS" as the first line of
// round-<round>/review-<name>.md on disk (the same files sync-reviews reads), and
// decision.md must exist. A job that already has a mergeCommit (merged before job 016)
// is reported as already merged and not re-checked.
// Job 084: carried-forward review files are re-verified (carriedProblems). decision.md
// may be missing only for a LOW job: board and manifest risk both LOW, manifest.diff.checkedAt
// set (classify --diff ran), never CRITICAL (board or manifest), and all reviewers PASS.
function cmdMergeGate(id) {
  const board = readBoard();
  const job = findJob(board, id);
  if (typeof job.mergeCommit === "string" && job.mergeCommit) { console.log(`${id}: already merged (mergeCommit ${job.mergeCommit}); merge gate not re-checked`); return 0; }
  const open = openConflicts(board, id);
  const { why, open: fieldsOpen } = gateFields(job, id);
  if (open.length || !fieldsOpen) return cmdGate(id);
  const missing = [];
  const round = job.round;
  const picked = Array.isArray(job.reviewers) ? REVIEWERS.filter((k) => job.reviewers.includes(k)) : [];
  const keys = picked.length ? picked : REVIEWERS;
  if (!Number.isInteger(round) || round < 1) missing.push(`round ${JSON.stringify(round)} is not a review round`);
  else {
    for (const k of keys) {
      const file = join(JOBS, id, `round-${round}`, `review-${k}.md`);
      let first = null;
      try { if (lstatSync(file).isFile()) first = readFileSync(file, "utf8").split(/\r?\n/, 1)[0].trim(); } catch { /* missing */ }
      if (first === null) missing.push(`round-${round}/review-${k}.md missing`);
      else if (!/^VERDICT:\s*PASS\s*$/.test(first)) missing.push(`round-${round}/review-${k}.md is not VERDICT: PASS`);
    }
    missing.push(...carriedProblems(id, job, round, keys));
  }
  const decisionWhy = Number.isInteger(round) && round >= 1 ? decisionProblem(id, round) : "decision.md not checked without a review round";
  const hasDecision = decisionWhy === null;
  const m = readManifest(join(JOBS, id, "manifest.json"));
  // LOW exemption: classify --diff must have checked this exact HEAD against the board's base.
  const head = job.risk === "LOW" ? worktreeHead(id) : null;
  const lowExempt = job.risk === "LOW" && m && !m.unreadable && m.risk === "LOW" && typeof m.diff?.checkedAt === "string" && Boolean(m.diff.checkedAt)
    && Boolean(head) && m.diff.head === head && typeof board.base === "string" && m.diff.base === board.base
    && job.criticalSeen !== true && !manifestWasCritical(m) && !missing.length;
  if (!hasDecision && !lowExempt) {
    missing.push(decisionWhy);
    if (job.risk === "LOW" && m && !m.unreadable && m.diff && !missing.slice(0, -1).length && !(Boolean(head) && m.diff.head === head && m.diff.base === board.base)) {
      missing.push("LOW without the approver needs classify --diff on the current worktree HEAD and board base");
    }
  }
  missing.push(...reviewedCommitProblems(id, job, round, keys).problems.map((p) => p.text));
  if (missing.length) {
    console.log(`${id}: MERGE GATE CLOSED: ${missing.join("; ")}. The stage alone never counts as review evidence; run the review round and approver (or /factory rework <id> <note>).`);
    return 1;
  }
  const gateNote = why.length ? `; ${why.join("; ")}; buildApproved ${job.buildApproved}` : "";
  const decisionNote = hasDecision ? `decision.md present for round ${round} at HEAD` : "LOW: no approver, classify --diff checked this HEAD, decision.md not required";
  console.log(`${id}: merge gate open (round ${round}: ${keys.join(", ")} PASS on disk; ${decisionNote}${gateNote})`);
  return 0;
}

// FA3a: `git diff --name-status -z -M -C -C` -> { paths, unparseable }. paths holds the
// path of every M A D T U record and both the source and the destination of every R/C
// record, deduplicated, in first-seen order. Paths are returned byte for byte (never
// trimmed, normalised or decoded). An unknown status, a missing path or a broken stream
// is listed in unparseable and parsing stops there. The same rules as the shadow
// engine's parseNameStatus (a separate copy: factory.mjs imports nothing from it).
export function nameStatusPaths(zText) {
  const out = { paths: [], unparseable: [] };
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
      i += 3;
    } else {
      out.unparseable.push(t.slice(i).join("\\0"));
      break;
    }
  }
  return out;
}

// FA3a: the form `git -c core.quotePath=true diff --name-only` prints for path, or null
// when git would not quote it. Quoted when the UTF-8 bytes hold a byte below 0x20, ", \,
// 0x7F or any byte >= 0x80: "..." with \a \b \t \n \v \f \r \" \\ and three-digit octal
// \NNN for every other quoted byte.
export function gitQuotedTwin(path) {
  const escapes = { 7: "\\a", 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" };
  const bytes = new TextEncoder().encode(String(path));
  const quote = (b) => b < 0x20 || b === 0x22 || b === 0x5c || b >= 0x7f;
  if (!bytes.some(quote)) return null;
  let s = '"';
  for (const b of bytes) {
    if (!quote(b)) s += String.fromCharCode(b);
    else s += escapes[b] ?? `\\${b.toString(8).padStart(3, "0")}`;
  }
  return s + '"';
}

// The real gate's changed paths (FA3a): every path of `git diff --name-status -z -M -C -C`
// (both sides of renames and copies), plus for each path its C-quoted twin (the
// e3dcff5 --name-only form, so a quoted name still forces unverifiable-path) and its
// trimmed twin. Only identical strings are deduplicated. Revisions follow
// --end-of-options; argument array, no shell. Fails closed (UsageError, exit 2).
export function changedPaths(worktree, base) {
  if (!existsSync(worktree)) throw new UsageError(`worktree not found: ${worktree}`);
  const r = spawnSync("git", ["-C", worktree, "diff", "--name-status", "-z", "-M", "-C", "-C", "--end-of-options", `${base}...HEAD`, "--"], { encoding: "utf8" });
  if (r.error || r.status !== 0 || typeof r.stdout !== "string") throw new UsageError(`git diff failed in ${worktree}: ${(r.stderr || String(r.error || "")).trim()}`);
  const ns = nameStatusPaths(r.stdout);
  if (ns.unparseable.length) throw new UsageError(`git diff in ${worktree} has an unparseable --name-status record (hard-boundary unverifiable-path): ${JSON.stringify(ns.unparseable[0].slice(0, 200))}`);
  const seen = new Set();
  for (const p of ns.paths) {
    seen.add(p);
    const quoted = gitQuotedTwin(p);
    if (quoted !== null) seen.add(quoted);
    if (p.trim() !== p) seen.add(p.trim());
  }
  return [...seen];
}

// classify <id> --diff: raise (never lower) the job's classification from the files the
// build actually changed. Needs an existing manifest.json (run classify first).
function cmdClassifyDiff(id, opts, board, job) {
  const out = join(JOBS, id, "manifest.json");
  const prev = readManifest(out);
  if (!prev || prev.unreadable || !RISKS.includes(prev.risk)) {
    throw new UsageError(`${id}: manifest.json is missing, unreadable or has no valid risk; run classify first`);
  }
  const base = opts.base ?? board.base;
  if (!base || String(base).startsWith("-")) throw new UsageError("no base branch: pass --base=<branch> or set board.base");
  const worktree = resolve(opts.worktree ?? join(WORKTREES, id));
  const paths = changedPaths(worktree, base);
  // start from the higher of the manifest and the board, so --diff can never lower
  const start = RISKS.includes(job.risk) ? maxRisk(prev.risk, job.risk) : prev.risk;
  const r = raiseFromDiff({ ...prev, risk: start }, paths);
  const manifest = {
    ...prev,
    risk: r.risk,
    context: r.context.map((c) => ({ name: c.name, path: `${CONTEXT_DIR}/${c.name}.md`, reason: c.reason })),
    reviewers: r.reviewers,
    diff: { base, head: worktreeHead(id, worktree), files: paths.length, signals: r.signals, raisedFrom: r.raisedFrom, checkedAt: now() },
  };
  if (r.droppedReviewers.length) manifest.diff.droppedReviewers = r.droppedReviewers;
  if (r.risk === "CRITICAL" || manifestWasCritical(prev) || job.criticalSeen === true) manifest.criticalSeen = true;
  const text = JSON.stringify(manifest, null, 2) + "\n";
  const tmp = `${out}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, out);
  const before = { risk: job.risk, reviewers: job.reviewers };
  job.risk = manifest.risk;
  job.context = manifest.context.map((c) => c.name);
  job.reviewers = manifest.reviewers.map((x) => x.name);
  if (manifest.criticalSeen) job.criticalSeen = true;
  if (r.raisedFrom) addAlert(job, `${now()} diff raised risk ${r.raisedFrom} -> ${r.risk}: ${r.signals.join("; ")}`);
  const added = job.reviewers.filter((n) => !(before.reviewers || []).includes(n));
  job.updated = now();
  writeBoard(board);
  console.log(`${id}: diff ${paths.length} files; risk ${r.raisedFrom ? `${r.raisedFrom} -> ` : ""}${r.risk}; reviewers ${job.reviewers.join(", ")}${added.length ? ` (added ${added.join(", ")})` : ""}`);
  for (const sgn of r.signals) console.log(`  ${sgn}`);
  for (const d of r.droppedReviewers) console.log(`  dropped reviewer ${d.name}: ${d.reason}`);
}

function cmdClassify(id, args) {
  const opts = parseClassifyArgs(args);
  const board = readBoard();
  const job = findJob(board, id);
  if (opts.diff) return cmdClassifyDiff(id, opts, board, job);
  const dir = join(JOBS, id);
  const featurePath = join(dir, "feature.md");
  if (!existsSync(featurePath)) throw new UsageError(`feature.md not found: ${featurePath}`);
  const specPath = join(dir, "spec.md");
  const hasSpec = existsSync(specPath);
  const input = { feature: readFileSync(featurePath, "utf8"), spec: hasSpec ? readFileSync(specPath, "utf8") : "" };
  const out = join(dir, "manifest.json");
  const prev = readManifest(out);
  // the last diff check's security-type signals survive a reclassify or an override
  const prevDiff = prev && !prev.unreadable && prev.diff && typeof prev.diff === "object" ? prev.diff : null;
  const diffSignals = Array.isArray(prevDiff?.signals) ? prevDiff.signals : [];
  const base = classify(input, { diffSignals });
  const result = opts.risk ? classify(input, { risk: opts.risk, diffSignals }) : base;
  const manifest = {
    jobType: result.jobType,
    risk: result.risk,
    signals: result.signals,
    context: result.context.map((c) => ({ name: c.name, path: `${CONTEXT_DIR}/${c.name}.md`, reason: c.reason })),
    reviewers: result.reviewers,
    inputs: { feature: "feature.md", spec: hasSpec ? "spec.md" : null, specSections: hasSpec ? ["Goal", "Scope", "Surfaces", "Likely files"] : [] },
    classifiedAt: now(),
  };
  if (prevDiff) manifest.diff = prevDiff;
  let dropped = [];
  if (opts.risk) {
    const reason = opts.reason.trim();
    manifest.override = { from: base.risk, to: opts.risk, reason };
    const kept = new Set(result.reviewers.map((r) => r.name));
    dropped = base.reviewers.filter((r) => !kept.has(r.name)).map((r) => ({
      name: r.name, reason: `risk override ${base.risk} -> ${opts.risk} (${reason}); was selected for: ${r.reason}`,
    }));
    if (dropped.length) manifest.override.droppedReviewers = dropped;
  }
  // Once any classification of this job was CRITICAL, it stays gated (see `gate`).
  if (base.risk === "CRITICAL" || result.risk === "CRITICAL" || (prev && manifestWasCritical(prev)) || job.criticalSeen === true) manifest.criticalSeen = true;
  const text = JSON.stringify(manifest, null, 2) + "\n";
  const tmp = `${out}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, out);
  job.jobType = manifest.jobType;
  job.risk = manifest.risk;
  job.context = manifest.context.map((c) => c.name);
  job.reviewers = manifest.reviewers.map((r) => r.name);
  if (manifest.criticalSeen) job.criticalSeen = true;
  if (opts.risk && rank(opts.risk) < rank(base.risk)) {
    const lost = dropped.length ? `; dropped reviewers: ${dropped.map((d) => d.name).join(", ")}` : "";
    addAlert(job, `${now()} risk lowered by override ${base.risk} -> ${opts.risk}: ${opts.reason.trim()}${lost}`);
  }
  job.updated = now();
  writeBoard(board);
  const droppedNote = dropped.length ? ` (override dropped ${dropped.map((d) => d.name).join(", ")})` : "";
  console.log(`${id}: ${manifest.risk} ${manifest.jobType}; context ${job.context.join(", ")}; reviewers ${job.reviewers.join(", ")}${droppedNote}`);
}

function cmdStampSpec(id) {
  const board = readBoard();
  const job = findJob(board, id);
  const facts = specFacts(id);
  if (!facts.sha256) throw new UsageError(`spec.md not found: ${facts.path}`);
  job.spec = { sha256: facts.sha256, mtime: facts.mtime, stampedAt: now() };
  job.updated = now();
  writeBoard(board);
  console.log(`${id}: spec stamped sha256=${facts.sha256} mtime=${facts.mtime}`);
}

function cmdCheckSpec(id) {
  const board = readBoard();
  const job = findJob(board, id);
  const stamp = job.spec;
  if (!stamp || !stamp.sha256) throw new UsageError(`${id} has no spec stamp; run stamp-spec first`);
  const facts = specFacts(id);
  if (facts.sha256 === stamp.sha256) {
    if (facts.mtime !== stamp.mtime) {
      console.log(`${id}: spec content unchanged (sha256 matches); mtime differs: stamped ${stamp.mtime}, now ${facts.mtime}`);
    } else {
      console.log(`${id}: spec matches stamp`);
    }
    return 0;
  }
  const detail =
    `sha256 ${stamp.sha256} -> ${facts.sha256 ?? "(spec.md missing)"}; ` +
    `mtime ${stamp.mtime} -> ${facts.mtime ?? "(spec.md missing)"}; stamped at ${stamp.stampedAt}`;
  console.log(`${id}: SPEC CHANGED since stamp\n  old sha256 ${stamp.sha256}\n  new sha256 ${facts.sha256 ?? "(missing)"}\n  old mtime  ${stamp.mtime}\n  new mtime  ${facts.mtime ?? "(missing)"}`);
  addAlert(job, `${now()} spec.md changed since stamp: ${detail}`);
  job.updated = now();
  writeBoard(board);
  return 1;
}

function cmdAgent(id, name) {
  if (!name) throw new UsageError("agent needs <name|none>");
  const board = readBoard();
  const job = findJob(board, id);
  if (name === "none") delete job.agent;
  else job.agent = { name, since: now() };
  job.updated = now();
  writeBoard(board);
  console.log(`${id}: agent ${name === "none" ? "cleared" : name}`);
}

function cmdAlert(id, words) {
  const text = words.join(" ").trim();
  if (!text) throw new UsageError("alert needs <text>");
  const board = readBoard();
  const job = findJob(board, id);
  addAlert(job, `${now()} ${text}`);
  job.updated = now();
  writeBoard(board);
  console.log(`${id}: alert added`);
}

// ---- Business OS alignment (job 115, alert-only) -------------------------------------
//
// alignmentCheck({ manifest, spec }) -> { productJob, contextOk, sectionOk, missing }.
// Pure. A product job (not factory-only by its Likely files) should list business-os in
// its manifest context and have a "## Business OS alignment" section in spec.md.
// `alignment <id>` only prints the result and, when something is missing on a product job,
// appends one alert. It never changes stage, risk, reviewers, reviews, approval, gate,
// spec or history, always exits 0, and is not used by gate, merge-gate or check-spec.
const ALIGNMENT_HEADING = /^##\s+Business OS alignment\b/im;
export function alignmentCheck({ manifest, spec } = {}) {
  const productJob = surfacesOf(specSections(spec)).factoryOnly === false;
  const ctx = Array.isArray(manifest?.context) ? manifest.context : [];
  const contextOk = ctx.some((c) => (typeof c === "string" ? c : c?.name) === "business-os");
  const sectionOk = ALIGNMENT_HEADING.test(String(spec ?? ""));
  const missing = [];
  if (productJob && !contextOk) missing.push("business-os not in manifest.json context");
  if (productJob && !sectionOk) missing.push("spec.md has no \"## Business OS alignment\" section");
  return { productJob, contextOk, sectionOk, missing };
}

function cmdAlignment(id) {
  const board = readBoard();
  const job = findJob(board, id);
  const dir = join(JOBS, id);
  const manifest = readManifest(join(dir, "manifest.json"));
  const specPath = join(dir, "spec.md");
  const spec = existsSync(specPath) ? readFileSync(specPath, "utf8") : "";
  const r = alignmentCheck({ manifest, spec });
  console.log(`${id}: ${r.productJob ? "product job" : "factory-only job"}; business-os context ${r.contextOk ? "yes" : "no"}; Business OS alignment section ${r.sectionOk ? "yes" : "no"}`);
  if (r.missing.length) {
    console.log(`${id}: alignment alert (alert-only, nothing blocked): ${r.missing.join("; ")}`);
    addAlert(job, `${now()} Business OS alignment (alert-only): ${r.missing.join("; ")}`);
    job.updated = now();
    writeBoard(board);
  }
  return 0;
}

// ---- cloud persistence (job 016) -------------------------------------------------
//
// Saves factory state, job work in progress and the merged code of eligible jobs to
// claude/-prefixed branches. This code never pushes and never writes to the network:
// prepare-push and prepare-integration print one fast-forward-only command for the
// human to run, and verify-push only reads the remote. A ticket records what was
// prepared. It is not evidence that the human agreed to anything, and passing the
// integration checks only catches mistakes.

const REPO = resolve(process.env.FACTORY_REPO || join(HERE, ".."));
const ZERO = "0".repeat(40);
const STATE_BRANCH = "claude/factory-state";
const INTEGRATION_BRANCH = "claude/factory-integration";
const JOB_TARGET_PREFIX = "claude/factory/";
const STATE_REF = `refs/heads/${STATE_BRANCH}`;
const STATE_TRACK = `refs/factory/remote/${STATE_BRANCH}`; // last fetched remote state tip
const TICKETS = join(REPO, "factory", ".push-tickets");
const CONFLICTS = join(REPO, "factory", "conflicts");
const HOOK = join(REPO, "factory", "hooks", "pre-push");
export const PROTECTED_BRANCHES = ["main", "master", "feat/platform-and-business-brain"];
// A(rec): the recorded approval fields. A stage is never one of them.
export const APPROVAL_FIELDS = ["buildApproved", "approvedVia", "mergeCommit", "decision"];
const PRE_BUILD_STAGES = ["spec", "spec-approval"];
const POST_SPEC_STAGES = ["build", "review", "approval", "ready", "needs-human", "merged"];
const validJobId = (id) => typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id) && !id.includes("..") && !/^\.+$/.test(id);

// Pure approximation of `git check-ref-format --branch` (stricter, never looser).
export function validBranchName(name) {
  if (typeof name !== "string" || !name || name === "@" || name.startsWith("-")) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return name.split("/").every((c) => c && !c.startsWith(".") && !c.endsWith(".lock"));
}

// pushTargetAllowed(target, { kind, id, base }) -> { ok, reason }. Pure. One destination
// per source kind: state -> claude/factory-state, job <id> -> claude/factory/<id>,
// integration -> claude/factory-integration. Everything else is refused.
export function pushTargetAllowed(target, { kind, id, base } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof target !== "string" || !target) return no("target is empty");
  if (/\.\.|^-|[+:*\s]/.test(target)) return no(`target ${JSON.stringify(target)} contains a refused character or sequence`);
  if (!validBranchName(target)) return no(`target ${JSON.stringify(target)} is not a valid branch name`);
  if (PROTECTED_BRANCHES.includes(target) || (base && target === base)) return no(`target ${target} is a protected branch`);
  if (kind === "state") {
    return target === STATE_BRANCH ? { ok: true, reason: `state goes to ${STATE_BRANCH}` } : no(`state can only go to ${STATE_BRANCH}`);
  }
  if (kind === "job") {
    if (!validJobId(id)) return no(`invalid job id ${JSON.stringify(id)}`);
    const want = `${JOB_TARGET_PREFIX}${id}`;
    return target === want ? { ok: true, reason: `job ${id} goes to ${want}` } : no(`job ${id} can only go to ${want}`);
  }
  if (kind === "integration") {
    return target === INTEGRATION_BRANCH ? { ok: true, reason: `integration goes to ${INTEGRATION_BRANCH}` } : no(`integration can only go to ${INTEGRATION_BRANCH}`);
  }
  return no(`unknown source kind ${JSON.stringify(kind)}`);
}

// Gate-crossing stage change: always a conflict on restore, never an approval. Fails
// closed: a move from or to any value that is not a known stage (null, missing, "hold",
// "Build", ...) counts as crossing, so no unknown stage can be a stepping stone.
export const KNOWN_STAGES = ["spec", "spec-approval", "build", "review", "approval", "ready", "needs-human", "merged", "discarded"];
export function gateCrossing(from, to) {
  if (from === to) return false;
  if (!KNOWN_STAGES.includes(from) || !KNOWN_STAGES.includes(to)) return true;
  if (from === "discarded") return true;
  if (to === "merged") return true;
  if (PRE_BUILD_STAGES.includes(from) && POST_SPEC_STAGES.includes(to)) return true;
  // into a stage where /factory approve merges, or into the approver step: a restored
  // stage must never stand in for reviews that ran here (job 016 rework 2, NB1)
  if (MERGE_ELIGIBLE_STAGES.includes(to)) return true;
  if (to === "approval" && WORKING_STAGES.includes(from)) return true;
  return false;
}
const MERGE_ELIGIBLE_STAGES = ["ready", "needs-human", "merged"];
const WORKING_STAGES = ["spec", "spec-approval", "build", "review", "approval"];

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
const stable = (v) => JSON.stringify(sortKeys(v));
// null and a missing field both mean "not recorded"
const approvalsOf = (rec) => Object.fromEntries(APPROVAL_FIELDS.filter((f) => rec?.[f] != null).map((f) => [f, rec[f]]));
const sameApprovals = (a, b) => stable(approvalsOf(a)) === stable(approvalsOf(b));
const asList = (v) => (Array.isArray(v) ? v : []);
const isPrefix = (a, b) => { const x = asList(a), y = asList(b); return x.length <= y.length && x.every((e, i) => stable(e) === stable(y[i])); };
// a remote record that would lower the risk or drop criticalSeen could open the gate
const weakensGate = (l, r) => (l.criticalSeen === true && r.criticalSeen !== true) || (RISKS.includes(l.risk) && rank(r.risk) < rank(l.risk));

function openConflicts(board, jobId) {
  return asList(board.conflicts).filter((c) => c && !c.resolvedAt && (jobId === undefined || c.jobId === jobId));
}

function persistAlert(board, text) {
  if (!board.persistence || typeof board.persistence !== "object") board.persistence = {};
  if (!Array.isArray(board.persistence.alerts)) board.persistence.alerts = [];
  board.persistence.alerts.push(`${now()} ${text}`);
}

function writeFileAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}
const writeJson = (path, value) => writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n");

// Every git call goes through here. Only read and local-ref commands are used.
function git(args, { input, env, raw = false } = {}) {
  const r = spawnSync("git", ["-C", REPO, ...args], {
    input, encoding: raw ? "buffer" : "utf8", maxBuffer: 256 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (r.error) throw new UsageError(`git could not run: ${r.error.message}`);
  return { code: r.status, out: r.stdout ?? "", err: raw ? String(r.stderr ?? "") : (r.stderr ?? "") };
}
function gitOk(args, opts) {
  const r = git(args, opts);
  if (r.code !== 0) throw new UsageError(`git ${args[0]} failed: ${String(r.err).trim()}`);
  return r.out;
}

function remoteName() {
  const remote = process.env.FACTORY_REMOTE || "origin";
  if (!/^[A-Za-z0-9._\/~:@-]+$/.test(remote) || remote.startsWith("-") || remote.includes("::") || /:\/\/[^/]*@/.test(remote)) {
    throw new UsageError("FACTORY_REMOTE must be a remote name, path or URL made of letters, digits and . _ / ~ : @ -, without a leading '-', '::' (remote helpers) or credentials");
  }
  return remote;
}

function resolveCommit(ref) {
  const r = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  return r.code === 0 ? r.out.trim() : null;
}
function isAncestor(a, b) {
  const r = git(["merge-base", "--is-ancestor", a, b]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new UsageError(`git merge-base failed: ${r.err.trim()}`);
}
const sharesHistory = (a, b) => git(["merge-base", a, b]).code === 0;

// Reads the remote tip of refs/heads/<target> (ls-remote) and fetches its objects
// without creating any local branch (and no remote-tracking ref: --refmap=).
// -> { ok, sha, err }; sha is ZERO when the branch is absent.
function remoteTip(target) {
  const remote = remoteName();
  const ls = git(["ls-remote", remote, `refs/heads/${target}`]);
  if (ls.code !== 0) return { ok: false, err: ls.err.trim() || `ls-remote exited ${ls.code}` };
  const line = ls.out.split("\n").find((l) => l.split("\t")[1] === `refs/heads/${target}`);
  if (!line) return { ok: true, sha: ZERO };
  const f = git(["fetch", "--quiet", "--no-tags", "--refmap=", remote, `refs/heads/${target}`]);
  if (f.code !== 0) return { ok: false, err: f.err.trim() || `fetch exited ${f.code}` };
  const listed = line.split("\t")[0];
  const sha = /^[0-9a-f]{40}$/.test(listed) ? resolveCommit(listed) : null;
  if (!sha) return { ok: false, err: `remote tip ${listed} was not fetched as a commit (did the remote move? try again)` };
  return { ok: true, sha };
}

// Fetches the remote state branch and remembers its tip under refs/factory/remote/.
function remoteStateTip() {
  const tip = remoteTip(STATE_BRANCH);
  if (tip.ok && tip.sha !== ZERO) gitOk(["update-ref", STATE_TRACK, tip.sha]);
  if (tip.ok && tip.sha === ZERO && resolveCommit(STATE_TRACK)) gitOk(["update-ref", "-d", STATE_TRACK]);
  return tip;
}

function hookActive() {
  const r = git(["rev-parse", "--git-path", "hooks"]);
  if (r.code !== 0) return false;
  const path = join(resolve(REPO, r.out.trim()), "pre-push");
  try {
    if (realpathSync(path) !== realpathSync(HOOK)) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
const hookWarning = () => {
  if (!hookActive()) console.error("warning: the pre-push hook is not active (the human can run F install-hooks). It only catches mistakes either way.");
};

const ticketPath = (kind, id) => join(TICKETS, `${kind === "job" ? `claude-factory-job-${id}` : kind === "state" ? "claude-factory-state" : "claude-factory-integration"}.json`);
const pushCommand = (sha, target) => `git push --atomic ${remoteName()} ${sha}:refs/heads/${target}`;

// prepare-push <id|state>: never pushes. Writes a ticket and prints one command.
function cmdPreparePush(arg) {
  if (!arg) throw new UsageError("prepare-push needs <id|state>");
  if (arg === "integration") throw new UsageError("integration is prepared only by prepare-integration <id>");
  const board = readBoard();
  const kind = arg === "state" ? "state" : "job";
  const job = kind === "job" ? findJob(board, arg) : null;
  const target = kind === "state" ? STATE_BRANCH : `${JOB_TARGET_PREFIX}${arg}`;
  const allowed = pushTargetAllowed(target, { kind, id: arg, base: board.base });
  if (!allowed.ok) { console.log(`refused: ${allowed.reason}`); return 1; }
  const open = openConflicts(board, kind === "job" ? arg : undefined);
  if (open.length) { console.log(`refused: unresolved conflict ${open.map((c) => c.key).join(", ")} (resolve it first)`); return 1; }
  const sha = resolveCommit(kind === "state" ? STATE_REF : `refs/heads/factory/${arg}`);
  if (!sha) { console.log(`refused: ${kind === "state" ? STATE_REF : `refs/heads/factory/${arg}`} not found (run state-snapshot for state)`); return 1; }
  if (kind === "state") {
    const baseSha = board.base ? resolveCommit(`refs/heads/${board.base}`) : null;
    if (baseSha && sharesHistory(sha, baseSha)) { console.log(`refused: the state ref shares history with local base ${board.base}`); return 1; }
    if (!baseSha) console.error(`warning: local base ${board.base ?? "(unset)"} not found, so the state/code separation check was skipped`);
  }
  const tip = remoteTip(target);
  if (!tip.ok) { console.log(`refused: cannot read the remote: ${tip.err}`); return 1; }
  if (tip.sha !== ZERO && !isAncestor(tip.sha, sha)) {
    const text = `diverged: remote ${target} tip ${tip.sha} is not an ancestor of ${sha}; nothing prepared`;
    if (job) addAlert(job, `${now()} ${text}`); else persistAlert(board, text);
    writeBoard(board);
    console.log(text);
    return 1;
  }
  const ticket = { target, ...(job ? { jobId: arg } : {}), sha, expectedOld: tip.sha, preparedAt: now() };
  writeJson(ticketPath(kind, arg), ticket);
  hookWarning();
  console.log(`ticket written: ${ticketPath(kind, arg).slice(REPO.length + 1)}`);
  console.log(`prepared push (not yet run): ${pushCommand(sha, target)}`);
  return 0;
}

// Field checks for one job's mergeCommit (never the stage). -> { M, parents, problems }
function integrationFieldChecks(board, job, stateTips) {
  const problems = [];
  const id = job?.id;
  if (!validJobId(id)) return { problems: [`invalid job id ${JSON.stringify(id)}`] };
  const mc = job.mergeCommit;
  if (typeof mc !== "string" || !/^[0-9a-f]{7,40}$/i.test(mc)) return { problems: [`${id}: no mergeCommit recorded`] };
  const M = resolveCommit(mc);
  if (!M) return { problems: [`${id}: mergeCommit ${mc} is not a local commit`] };
  const parents = gitOk(["rev-list", "--parents", "-n", "1", M]).trim().split(/\s+/).slice(1);
  if (parents.length !== 2) problems.push(`${id}: mergeCommit ${M} does not have exactly two parents`);
  const baseSha = board.base ? resolveCommit(`refs/heads/${board.base}`) : null;
  if (!baseSha) problems.push(`${id}: local base ${board.base ?? "(unset)"} not found`);
  else if (!isAncestor(M, baseSha)) problems.push(`${id}: mergeCommit ${M} is not on local base ${board.base}`);
  const gate = gateFields(job, id);
  if (!gate.open) problems.push(`${id}: gate closed (${gate.why.join("; ")}; no buildApproved)`);
  const open = openConflicts(board, id);
  if (open.length) problems.push(`${id}: unresolved conflict ${open.map((c) => c.key).join(", ")}`);
  const branch = resolveCommit(`refs/heads/factory/${id}`);
  if (branch && parents.length === 2 && branch !== parents[1]) problems.push(`${id}: factory/${id} moved after the merge (tip ${branch}, merged ${parents[1]})`);
  for (const s of stateTips) if (sharesHistory(M, s)) { problems.push(`${id}: mergeCommit shares history with the state ref`); break; }
  return { M, parents, problems };
}

// prepare-integration <id>: only when the human types /factory integrate <id>. Never
// pushes; writes a ticket for a fast-forward of claude/factory-integration to mergeCommit.
function cmdPrepareIntegration(id) {
  const board = readBoard();
  const job = findJob(board, id);
  const target = INTEGRATION_BRANCH;
  const allowed = pushTargetAllowed(target, { kind: "integration", id, base: board.base });
  if (!allowed.ok) { console.log(`refused: ${allowed.reason}`); return 1; }
  const stateTips = [resolveCommit(STATE_REF), resolveCommit(STATE_TRACK)].filter(Boolean);
  const own = integrationFieldChecks(board, job, stateTips);
  if (own.problems.length) { console.log(`refused (not eligible):\n${own.problems.map((p) => `  ${p}`).join("\n")}`); return 1; }
  const M = own.M;
  const tip = remoteTip(target);
  if (!tip.ok) { console.log(`refused: cannot read the remote: ${tip.err}`); return 1; }
  const T = tip.sha;
  if (T !== ZERO && isAncestor(M, T)) { console.log(`already contained: ${target} at ${T} contains ${M}; no ticket written`); return 0; }
  if (T !== ZERO && !isAncestor(T, M)) {
    const text = `diverged: remote ${target} tip ${T} is not an ancestor of mergeCommit ${M}; nothing prepared`;
    addAlert(job, `${now()} ${text}`);
    writeBoard(board);
    console.log(text);
    return 1;
  }
  // every other job merge on the first-parent path from T to M must pass the same checks
  const path = new Set(gitOk(["rev-list", "--first-parent", M, ...(T === ZERO ? [] : [`^${T}`])]).split("\n").filter(Boolean));
  path.delete(M);
  const others = [];
  for (const other of board.jobs) {
    if (other === job || typeof other?.mergeCommit !== "string" || !/^[0-9a-f]{7,40}$/i.test(other.mergeCommit)) continue;
    const full = resolveCommit(other.mergeCommit);
    if (full && path.has(full)) others.push(...integrationFieldChecks(board, other, stateTips).problems);
  }
  if (others.length) { console.log(`refused (another job merge on the path is not eligible):\n${others.map((p) => `  ${p}`).join("\n")}`); return 1; }
  const ticket = { target, jobId: id, sha: M, expectedOld: T, preparedAt: now() };
  writeJson(ticketPath("integration"), ticket);
  hookWarning();
  console.log(`${id}: eligible (field checks only; they catch mistakes and are not evidence of a human decision)`);
  console.log(`ticket written: ${ticketPath("integration").slice(REPO.length + 1)}`);
  console.log(`prepared push (not yet run): ${pushCommand(M, target)}`);
  return 0;
}

// verify-push <id|state|integration>: reads the remote tip; records only whether it
// matches the ticket's sha.
function cmdVerifyPush(arg) {
  if (!arg) throw new UsageError("verify-push needs <id|state|integration>");
  const kind = arg === "state" ? "state" : arg === "integration" ? "integration" : "job";
  if (kind === "job" && !validJobId(arg)) throw new UsageError(`invalid job id: ${arg}`);
  const path = ticketPath(kind, arg);
  if (!existsSync(path)) { console.log(`no ticket at ${path.slice(REPO.length + 1)}; run prepare first`); return 1; }
  const ticket = JSON.parse(readFileSync(path, "utf8"));
  if (ticket.verifiedOnRemoteAt) { console.log(`already verified on remote at ${ticket.verifiedOnRemoteAt}: ${ticket.target} ${ticket.sha}`); return 0; }
  const want = kind === "state" ? STATE_BRANCH : kind === "integration" ? INTEGRATION_BRANCH : `${JOB_TARGET_PREFIX}${arg}`;
  if (ticket.target !== want || !/^[0-9a-f]{40}$/.test(ticket.sha)) { console.log(`ticket ${path.slice(REPO.length + 1)} does not match ${want}`); return 1; }
  const remote = remoteName();
  const ls = git(["ls-remote", remote, `refs/heads/${ticket.target}`]);
  if (ls.code !== 0) { console.log(`cannot read the remote: ${ls.err.trim()}`); return 1; }
  const line = ls.out.split("\n").find((l) => l.split("\t")[1] === `refs/heads/${ticket.target}`);
  const tip = line ? line.split("\t")[0] : ZERO;
  if (tip !== ticket.sha) { console.log(`remote tip ${tip} differs from prepared sha ${ticket.sha} on ${ticket.target}`); return 1; }
  ticket.verifiedOnRemoteAt = now();
  writeJson(path, ticket);
  if (kind !== "state") {
    const board = readBoard();
    const job = board.jobs.find((j) => j.id === (kind === "job" ? arg : ticket.jobId));
    if (job) {
      if (kind === "job") { job.remoteBranch = ticket.target; job.remoteSha = ticket.sha; writeBoard(board); }
      else if (typeof job.mergeCommit === "string" && /^[0-9a-f]{7,40}$/i.test(job.mergeCommit) && resolveCommit(job.mergeCommit) === ticket.sha) {
        job.integratedSha = ticket.sha;
        writeBoard(board);
      } else console.log(`note: ${ticket.sha} is not the mergeCommit of ${ticket.jobId}, so integratedSha was not set`);
    }
  }
  console.log(`remote tip matches prepared sha: ${ticket.target} ${ticket.sha}`);
  return 0;
}

// Files of the state tree: factory/board.json and factory/jobs/** (regular files only).
function stateFiles() {
  const out = [{ abs: BOARD, path: "factory/board.json" }];
  const walk = (dir, rel) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (/[\n\t\\]/.test(e.name)) continue;
      const abs = join(dir, e.name), r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(abs, r);
      else if (e.isFile()) out.push({ abs, path: r });
    }
  };
  walk(JOBS, "factory/jobs");
  const SM = join(REPO, "factory", "shadow-measurements"); // job 124: direct children only, lstat regular file, ^[A-Za-z0-9._-]+\.jsonl$, <= 400*1024 bytes
  for (const n of existsSync(SM) && lstatSync(SM).isDirectory() ? readdirSync(SM) : []) { const a = join(SM, n), s = lstatSync(a);
    if (/^[A-Za-z0-9._-]+\.jsonl$/.test(n) && s.isFile() && s.size <= 400 * 1024) out.push({ abs: a, path: `factory/shadow-measurements/${n}` }); }
  return out;
}

function commitEnv() {
  if (git(["var", "GIT_COMMITTER_IDENT"]).code === 0) return {};
  return { GIT_AUTHOR_NAME: "factory", GIT_AUTHOR_EMAIL: "factory@localhost", GIT_COMMITTER_NAME: "factory", GIT_COMMITTER_EMAIL: "factory@localhost" };
}

// state-snapshot: commits the state tree to refs/heads/claude/factory-state with a
// temporary index. Never touches the working tree, the index or HEAD; no network.
function cmdStateSnapshot() {
  readBoard(); // must exist and parse
  const files = stateFiles();
  const dir = mkdtempSync(join(tmpdir(), "factory-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const shas = gitOk(["hash-object", "-w", "--stdin-paths"], { input: files.map((f) => f.abs).join("\n") + "\n" }).trim().split("\n");
    if (shas.length !== files.length) throw new UsageError("git hash-object returned an unexpected number of objects");
    gitOk(["update-index", "--add", "--index-info"], { env, input: files.map((f, i) => `100644 ${shas[i]}\t${f.path}\n`).join("") });
    const tree = gitOk(["write-tree"], { env }).trim();
    const parent = resolveCommit(STATE_REF) || resolveCommit(STATE_TRACK);
    if (parent && resolveCommit(parent) && gitOk(["rev-parse", `${parent}^{tree}`]).trim() === tree) {
      console.log(`state-snapshot: no changes (${STATE_BRANCH} stays at ${parent})`);
      return 0;
    }
    const commit = gitOk(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `factory state snapshot ${now()}`], { env: commitEnv() }).trim();
    gitOk(["update-ref", STATE_REF, commit, resolveCommit(STATE_REF) || ZERO]);
    console.log(`state-snapshot: ${STATE_BRANCH} -> ${commit} (${files.length} files${parent ? "" : ", first commit, no parent"})`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// state-status: read-only fetch, prints in-sync | local-ahead | remote-ahead | diverged | no-remote.
function cmdStateStatus() {
  const board = readBoard();
  const tip = remoteStateTip();
  const local = resolveCommit(STATE_REF);
  let status;
  if (!tip.ok || tip.sha === ZERO) status = "no-remote";
  else if (!local) status = "remote-ahead";
  else if (local === tip.sha) status = "in-sync";
  else if (isAncestor(tip.sha, local)) status = "local-ahead";
  else if (isAncestor(local, tip.sha)) status = "remote-ahead";
  else status = "diverged";
  if (!board.persistence || typeof board.persistence !== "object") board.persistence = {};
  board.persistence.lastStatus = status;
  board.persistence.lastStatusAt = now();
  if (status === "diverged") persistAlert(board, `state diverged: local ${local}, remote ${tip.sha}; run restore, then a human resolves any conflict`);
  writeBoard(board);
  console.log(status);
  return status === "diverged" ? 1 : 0;
}

function readBoardAt(commit) {
  const r = git(["show", `${commit}:factory/board.json`]);
  if (r.code !== 0) return null;
  try {
    const b = JSON.parse(r.out);
    return b && typeof b === "object" && Array.isArray(b.jobs) ? b : null;
  } catch {
    return null;
  }
}

// id -> Set of stable(record) over every board.json in the remote state history
function stateRecordHistory(tip) {
  const seen = new Map();
  for (const c of gitOk(["rev-list", tip]).split("\n").filter(Boolean)) {
    for (const j of readBoardAt(c)?.jobs ?? []) {
      if (!j || typeof j.id !== "string") continue;
      if (!seen.has(j.id)) seen.set(j.id, new Set());
      seen.get(j.id).add(stable(j));
    }
  }
  return seen;
}

const safeJobsRel = (rel) => rel.split("/").every((c) => c && c !== "." && c !== ".." && !/[\\\n\t]/.test(c));
const conflictSlug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 120) || "x";

// Records a conflict: both copies under factory/conflicts/<key>/, a board.conflicts
// entry and a persistence alert. The local record is not touched. Returns the entry,
// or null when the same unresolved conflict is already recorded.
function recordConflict(board, { record, jobId, base, ext, localData, remoteData, remoteSha, reason, flags = {} }) {
  if (!Array.isArray(board.conflicts)) board.conflicts = [];
  const remoteBuf = Buffer.isBuffer(remoteData) ? remoteData : Buffer.from(remoteData);
  for (const c of openConflicts(board)) {
    if (c.record !== record) continue;
    try { if (readFileSync(join(REPO, c.remotePath)).equals(remoteBuf)) return null; } catch { /* missing copy: record again */ }
  }
  let key = base;
  for (let n = 2; board.conflicts.some((c) => c.key === key) || existsSync(join(CONFLICTS, key)); n++) key = `${base}-${n}`;
  const localPath = `factory/conflicts/${key}/local${ext}`;
  const remotePath = `factory/conflicts/${key}/remote${ext}`;
  writeFileAtomic(join(REPO, localPath), localData);
  writeFileAtomic(join(REPO, remotePath), remoteBuf);
  const entry = { key, record, ...(jobId ? { jobId } : {}), ...flags, localPath, remotePath, remoteSha, detectedAt: now() };
  board.conflicts.push(entry);
  persistAlert(board, `conflict ${key} (${record}): ${reason}; both copies kept, nothing applied; a human runs F resolve ${key} --keep=local|remote`);
  return entry;
}

const safeExt = (path) => { const e = extname(path); return /^\.[A-Za-z0-9]{1,10}$/.test(e) ? e : ".txt"; };
const recordJson = (v) => JSON.stringify(v ?? null, null, 2) + "\n";

// Allowlist (fail closed): a remote-only file is written into a job folder only when it is
// <id>/feature.md, notes.md, spec.md or rework-<n>.md with exactly that ASCII name.
// Everything else (review-*.md, decision.md, build.md, manifest.json, round-N/ files,
// and any case or Unicode variant such as Review-code.md or manifeſt.json, which a
// case-insensitive file system would open as the real name) is kept for audit as a
// conflict and never written, so it counts as missing until a fresh local run or
// F resolve --keep=remote.
const RESTORABLE = (rel) => { const parts = rel.split("/"); return parts.length === 2 && /^(feature|notes|spec)\.md$|^rework-[0-9]{1,4}\.md$/.test(parts[1]); };
const asciiPath = (rel) => /^[A-Za-z0-9._\/-]+$/.test(rel);
// review verdicts the local record doesn't have (a restored PASS must not fill a chip)
const gainsVerdicts = (l, r) => Object.entries(r.reviews && typeof r.reviews === "object" ? r.reviews : {})
  .some(([k, v]) => (v === "PASS" || v === "CHANGES") && (l.reviews && typeof l.reviews === "object" ? l.reviews[k] : undefined) !== v);

// round decides which round-N/ folder sync-reviews reads: it may only stay or go up
const roundRegresses = (l, r) => stable(l.round) !== stable(r.round)
  && (!Number.isInteger(r.round) || r.round < 0 || (Number.isInteger(l.round) && r.round < l.round));

// A case-insensitive id collision stops the local job(s) at needs-human. Only stage,
// waitingSince, action and one appended alert change; A fields, history, risk and
// criticalSeen are untouched.
function holdForHuman(job, ids) {
  const prev = job.stage;
  const text = `case-insensitive job id collision (${ids.join(", ")}) found by restore`;
  if (prev === "needs-human" && String(job.action || "").startsWith(text)) return false;
  if (prev !== "needs-human") { job.stage = "needs-human"; if (!job.waitingSince) job.waitingSince = now(); }
  job.action = `${text}: resolve its conflicts with --keep=local, rename the job on the remote side${prev !== "needs-human" ? `, then set the stage back to ${prev}` : ""}`;
  addAlert(job, `${now()} ${text}; stage ${prev ?? "(none)"} -> needs-human; nothing applied`);
  return true;
}

// restore: fetches claude/factory-state and merges per record. Never overwrites,
// deletes or reorders a local record, and never adds or changes an A field.
function cmdRestore() {
  const board = readBoard();
  const tip = remoteStateTip();
  if (!tip.ok) { console.log(`restore: cannot read the remote: ${tip.err}`); return 1; }
  if (tip.sha === ZERO) { console.log(`restore: no remote ${STATE_BRANCH}; nothing to restore`); return 0; }
  const R = tip.sha;
  const remote = readBoardAt(R);
  if (!remote) { console.log(`restore: ${STATE_BRANCH} ${R} has no readable factory/board.json`); return 1; }
  const history = stateRecordHistory(R);
  const done = { applied: [], added: [], files: [], same: 0, conflicts: [], skipped: [] };
  const conflict = (args) => { const e = recordConflict(board, { remoteSha: R, ...args }); if (e) done.conflicts.push(e); };

  const fields = (b) => ({ base: b.base, maxRounds: b.maxRounds });
  if (stable(fields(board)) !== stable(fields(remote))) {
    conflict({ record: "board", base: "board", ext: ".json", localData: recordJson(fields(board)), remoteData: recordJson(fields(remote)), reason: "board base or maxRounds differ" });
  }

  // A remote board with the same id twice is one conflict: neither copy is applied, and
  // no remote record is ever compared against another one applied in the same run.
  const remoteCount = new Map();
  for (const r of remote.jobs) if (r && validJobId(r.id)) remoteCount.set(r.id, (remoteCount.get(r.id) ?? 0) + 1);
  const handled = new Set();
  // ids equal except for case (within the remote board, or remote vs local) are conflicts
  const byLower = new Map();
  const note = (id) => { const k = id.toLowerCase(); if (!byLower.has(k)) byLower.set(k, new Set()); byLower.get(k).add(id); };
  for (const j of board.jobs) if (j && typeof j.id === "string") note(j.id);
  for (const id of remoteCount.keys()) note(id);
  const collided = new Set(); // lower-case ids
  let held = false;
  for (const r of remote.jobs) {
    if (!r || !validJobId(r.id)) { done.skipped.push(`remote job with invalid id ${JSON.stringify(r?.id)}`); continue; }
    if (handled.has(r.id)) continue;
    handled.add(r.id);
    const clash = [...byLower.get(r.id.toLowerCase())].filter((id) => id !== r.id);
    if (clash.length) {
      collided.add(r.id.toLowerCase());
      const ids = [r.id, ...clash].sort();
      const locals = board.jobs.filter((j) => ids.includes(j?.id));
      conflict({ record: `job:${r.id}`, jobId: locals.some((j) => j.id === r.id) ? r.id : (locals[0]?.id ?? r.id), base: `job-${conflictSlug(r.id)}`, ext: ".json",
        localData: recordJson(locals.length ? locals : null), remoteData: recordJson(remote.jobs.filter((x) => x?.id === r.id)),
        reason: `job id collides case-insensitively with ${clash.join(", ")}; nothing applied, only --keep=local`, flags: { caseCollision: true } });
      for (const j of locals) if (holdForHuman(j, ids)) held = true;
      continue;
    }
    if (remoteCount.get(r.id) > 1) {
      const l = board.jobs.find((j) => j.id === r.id);
      conflict({ record: `job:${r.id}`, jobId: r.id, base: `job-${conflictSlug(r.id)}`, ext: ".json", localData: recordJson(l),
        remoteData: recordJson(remote.jobs.filter((x) => x?.id === r.id)), reason: `the remote board holds ${remoteCount.get(r.id)} records with this id; none applied` });
      continue;
    }
    const idx = board.jobs.findIndex((j) => j.id === r.id);
    const l = idx >= 0 ? board.jobs[idx] : undefined;
    const job = { record: `job:${r.id}`, jobId: r.id, base: `job-${conflictSlug(r.id)}`, ext: ".json", localData: recordJson(l), remoteData: recordJson(r) };
    if (!l) {
      if (Object.keys(approvalsOf(r)).length === 0 && PRE_BUILD_STAGES.includes(r.stage)) { board.jobs.push(r); done.added.push(r.id); }
      else conflict({ ...job, reason: "remote-only job carries an A field (buildApproved, approvedVia, mergeCommit, decision) or a stage past spec; not added" });
      continue;
    }
    if (stable(l) === stable(r)) { done.same++; continue; }
    const why = [];
    if (!history.get(r.id)?.has(stable(l))) why.push("the local record is not in the remote state history");
    if (!sameApprovals(l, r)) why.push("A fields (buildApproved, approvedVia, mergeCommit, decision) differ");
    if (gateCrossing(l.stage, r.stage)) why.push("the stage change crosses a gate");
    if (weakensGate(l, r)) why.push("the remote lowers risk or drops criticalSeen");
    if (gainsVerdicts(l, r)) why.push("the remote records review verdicts the local board doesn't have");
    if (roundRegresses(l, r)) why.push("the remote lowers or invalidates round");
    if (stable(l.reviewers) !== stable(r.reviewers)) why.push("the remote changes the selected reviewers");
    if (!isPrefix(l.history, r.history)) why.push("local history is not an unchanged prefix");
    if (!isPrefix(l.alerts, r.alerts)) why.push("local alerts are not an unchanged prefix");
    if (why.length) conflict({ ...job, reason: why.join("; ") });
    else { board.jobs[idx] = r; done.applied.push(r.id); }
  }

  const tree = gitOk(["ls-tree", "-r", "-z", R, "--", "factory/jobs"]).split("\0").filter(Boolean);
  const localDirs = existsSync(JOBS) ? readdirSync(JOBS) : [];
  for (const entry of tree) {
    const tab = entry.indexOf("\t");
    const [mode, type, sha] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    const rel = path.slice("factory/jobs/".length);
    if (!path.startsWith("factory/jobs/") || !safeJobsRel(rel) || type !== "blob" || !["100644", "100755"].includes(mode)) {
      done.skipped.push(path);
      continue;
    }
    const top = rel.split("/")[0];
    if (collided.has(top.toLowerCase()) || localDirs.some((d) => d !== top && d.toLowerCase() === top.toLowerCase())) {
      done.skipped.push(`${path} (case-insensitive job id collision)`);
      continue;
    }
    const dest = join(JOBS, ...rel.split("/"));
    if (!dest.startsWith(JOBS + sep)) { done.skipped.push(path); continue; }
    const data = gitOk(["cat-file", "blob", sha], { raw: true });
    // NB3: the folder must be exactly the id of a job on the (merged) board
    const exactJob = rel.includes("/") && validJobId(top) && board.jobs.some((j) => j?.id === top);
    const fileJob = exactJob ? top : board.jobs.find((j) => typeof j?.id === "string" && j.id.toLowerCase() === top.toLowerCase())?.id;
    let local = null;
    try {
      const st = lstatSync(dest);
      if (!st.isFile()) { done.skipped.push(path); continue; }
      local = readFileSync(dest);
    } catch { /* absent */ }
    if (local === null && !(exactJob && RESTORABLE(rel) && asciiPath(rel))) {
      conflict({ record: `file:${path}`, jobId: fileJob, base: `file-${conflictSlug(rel)}`, ext: safeExt(path), localData: "", remoteData: data,
        reason: exactJob
          ? "remote-only file that is not <id>/feature.md, notes.md, spec.md or rework-<n>.md (for example a review, decision, build or manifest file, or a renamed variant) kept for audit only; it counts as missing until a fresh local run or F resolve --keep=remote"
          : "remote-only file in a folder that is not exactly the id of a job on the board; kept for audit only, not written",
        flags: { localAbsent: true } });
    } else if (local === null) {
      try { writeFileAtomic(dest, data); done.files.push(path); } catch { done.skipped.push(path); }
    } else if (local.equals(data)) done.same++;
    else {
      conflict({ record: `file:${path}`, jobId: fileJob, base: `file-${conflictSlug(rel)}`, ext: safeExt(path), localData: local, remoteData: data, reason: "file content differs" });
    }
  }

  if (done.applied.length || done.added.length || done.conflicts.length || held) writeBoard(board);
  console.log(`restore from ${STATE_BRANCH} ${R}: applied ${done.applied.length}, added jobs ${done.added.length}, added files ${done.files.length}, unchanged ${done.same}, conflicts ${done.conflicts.length}`);
  for (const id of done.applied) console.log(`  applied ${id}`);
  for (const id of done.added) console.log(`  added job ${id}`);
  for (const p of done.files) console.log(`  added file ${p}`);
  for (const c of done.conflicts) console.log(`  conflict ${c.key} (${c.record}): ${c.localPath} / ${c.remotePath}`);
  for (const s of done.skipped) console.log(`  skipped ${s}`);
  return done.conflicts.length ? 1 : 0;
}

// Local entries first, in order, then remote entries the local list doesn't have.
function mergeList(local, remote) {
  if (!Array.isArray(local) && !Array.isArray(remote)) return undefined;
  const out = [...asList(local)];
  const pool = out.map(stable);
  for (const e of asList(remote)) {
    const i = pool.indexOf(stable(e));
    if (i >= 0) pool.splice(i, 1); else out.push(e);
  }
  return out;
}

// --keep=remote for a job record: the remote copy, except that A fields stay exactly as
// they are locally, local history/alerts stay a prefix, and a gate-crossing stage or a
// weaker gate is not taken.
function keepRemoteJob(l, r) {
  const out = { ...r, id: l?.id ?? r.id };
  const notTaken = [];
  for (const f of APPROVAL_FIELDS) {
    if (l && Object.hasOwn(l, f)) { if (stable(l[f]) !== stable(r[f])) notTaken.push(f); out[f] = l[f]; }
    else if (Object.hasOwn(out, f)) { if (r[f] != null) notTaken.push(f); delete out[f]; }
  }
  for (const f of ["history", "alerts"]) {
    const merged = mergeList(l?.[f], r[f]);
    if (merged === undefined) delete out[f]; else out[f] = merged;
  }
  // with no local record, only spec/spec-approval may be taken; anything else is a crossing
  if (l ? gateCrossing(l.stage, r.stage) : !PRE_BUILD_STAGES.includes(r.stage)) {
    notTaken.push("stage");
    if (l && l.stage !== undefined) out.stage = l.stage; else if (l) delete out.stage; else out.stage = "spec-approval";
  }
  if (l?.criticalSeen === true && r.criticalSeen !== true) { notTaken.push("criticalSeen"); out.criticalSeen = true; }
  // round and reviewers decide which review files count: always keep the local ones
  for (const f of ["round", "reviewers"]) {
    if (!l || stable(l[f]) === stable(r[f])) continue;
    notTaken.push(f);
    if (Object.hasOwn(l, f)) out[f] = l[f]; else delete out[f];
  }
  if (l && RISKS.includes(l.risk) && rank(r.risk) < rank(l.risk)) { notTaken.push("risk"); out.risk = l.risk; }
  return { out, notTaken };
}

// resolve <key> --keep=local|remote: run by the human (or under a permission prompt).
function cmdResolve(key, args) {
  if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) throw new UsageError(`invalid conflict key: ${key ?? "(missing)"}`);
  const m = args.length === 1 ? /^--keep=(local|remote)$/.exec(args[0]) : null;
  if (!m) throw new UsageError("resolve needs exactly --keep=local or --keep=remote");
  const keep = m[1];
  const board = readBoard();
  const entry = asList(board.conflicts).find((c) => c?.key === key);
  if (!entry) throw new UsageError(`no conflict ${key} on the board`);
  if (entry.resolvedAt) { console.log(`${key}: already resolved at ${entry.resolvedAt} (kept ${entry.kept})`); return 1; }
  const inside = (p) => typeof p === "string" && p.startsWith(`factory/conflicts/${key}/`) && !p.split("/").includes("..");
  if (!inside(entry.remotePath) || !inside(entry.localPath)) throw new UsageError(`${key}: conflict paths are outside factory/conflicts/${key}/`);
  let detail = "local copy kept, nothing changed";
  if (keep === "remote") {
    const remoteData = readFileSync(join(REPO, entry.remotePath));
    const record = String(entry.record || "");
    if (record === "board") {
      const r = JSON.parse(remoteData.toString("utf8"));
      const changes = [];
      for (const f of ["base", "maxRounds"]) {
        if (r[f] === undefined) continue;
        if (stable(board[f]) !== stable(r[f])) changes.push(`${f} ${JSON.stringify(board[f])} -> ${JSON.stringify(r[f])}`);
        board[f] = r[f];
      }
      detail = `board fields taken from the remote copy: ${changes.length ? changes.join(", ") : "no change"}`;
    } else if (record.startsWith("job:")) {
      const id = record.slice(4);
      const r = JSON.parse(remoteData.toString("utf8"));
      if (entry.caseCollision) throw new UsageError(`${key}: a case-insensitive job id collision; only --keep=local is possible (rename the job on the remote side, then restore again)`);
      if (Array.isArray(r)) throw new UsageError(`${key}: the remote state holds duplicate records for job ${id}; only --keep=local is possible (fix the remote state, then restore again)`);
      if (!r || r.id !== id || !validJobId(id)) throw new UsageError(`${key}: remote copy is not the record of job ${id}`);
      const idx = board.jobs.findIndex((j) => j.id === id);
      const { out, notTaken } = keepRemoteJob(idx >= 0 ? board.jobs[idx] : undefined, r);
      if (notTaken.length) addAlert(out, `${now()} resolve ${key}: remote copy kept except fields not taken from it: ${notTaken.join(", ")}`);
      if (idx >= 0) board.jobs[idx] = out; else board.jobs.push(out);
      detail = `job ${id} taken from the remote copy${notTaken.length ? ` except ${notTaken.join(", ")}` : ""}`;
    } else if (record.startsWith("file:factory/jobs/")) {
      const rel = record.slice("file:factory/jobs/".length);
      const dest = join(JOBS, ...rel.split("/"));
      if (!safeJobsRel(rel) || !dest.startsWith(JOBS + sep)) throw new UsageError(`${key}: unsafe file path ${rel}`);
      writeFileAtomic(dest, remoteData);
      detail = `file ${record.slice(5)} taken from the remote copy`;
    } else {
      throw new UsageError(`${key}: unknown conflict record ${record}`);
    }
  }
  entry.resolvedAt = now();
  entry.kept = keep;
  persistAlert(board, `conflict ${key} resolved by keeping the ${keep} copy (${detail}); both copies stay in factory/conflicts/${key}/`);
  writeBoard(board);
  console.log(`${key}: resolved, kept ${keep}: ${detail}. Both copies stay in factory/conflicts/${key}/.`);
  return 0;
}

// install-hooks: sets core.hooksPath to factory/hooks and reports whether the hook is active.
function cmdInstallHooks() {
  if (!existsSync(HOOK)) { console.log(`pre-push hook not found: ${HOOK}`); return 1; }
  gitOk(["config", "core.hooksPath", "factory/hooks"]);
  const active = hookActive();
  console.log(active
    ? "pre-push hook active (core.hooksPath=factory/hooks). It catches mistakes only; branch protection on the remote is the real boundary."
    : "pre-push hook NOT active: core.hooksPath is set, but factory/hooks/pre-push is missing or not executable.");
  return active ? 0 : 1;
}

function readStdin() {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

const noArgs = (cmd, id, rest) => { if (id !== undefined || rest.length) throw new UsageError(`${cmd} takes no arguments`); };

const USAGE = `usage: node factory/factory.mjs <command> <id> [...]
  set <id> key=<json-or-string> ...   update job fields (dotted keys allowed), create job if missing
  sync-reviews <id>                   set review chips (selected reviewers, or all four) from round-<round>/review-*.md
  stamp-spec <id>                     store spec: { sha256, mtime, stampedAt }
  check-spec <id>                     exit 0 if spec.md matches the stamp, else exit 1 + alert
  agent <id> <name|none>              set or clear agent: { name, since }
  alert <id> <text>                   append "<ISO time> <text>" to alerts
  alignment <id>                      alert-only Business OS check: product job has business-os context and a
                                      "## Business OS alignment" spec section; adds one alert if not; exit 0
  classify <id> [--risk=<LEVEL> --reason=<text>]
                                      write <job>/manifest.json; set jobType, risk, context, reviewers
  classify <id> --diff [--worktree=<dir>] [--base=<branch>]
                                      raise (never lower) risk/reviewers/context from git diff --name-only
  gate <id>                           exit 0 if not CRITICAL or buildApproved; 1 if a build approval is needed
                                      or the job has an unresolved conflict
  merge-gate <id>                     before /factory approve merges: gate open, current round's selected
                                      reviewers PASS on disk (carried-forward files re-verified),
                                      decision.md present unless LOW (exit 1 otherwise)
  carry-forward <id>                  round >= 2: write PASS for reviewers whose area the diff since the
                                      previous round's reviewed.json didn't touch (never code)
  save-report <id> <code|security|ui|ux|decision>
                                      stdin -> round-<round>/review-<area>.md or decision.md (no overwrite)
  state-snapshot                      commit board.json + jobs/** to the local claude/factory-state ref
  state-status                        read-only fetch; print in-sync|local-ahead|remote-ahead|diverged|no-remote
  prepare-push <id|state>             write a ticket and print one fast-forward git push command (never runs it)
  prepare-integration <id>            same for claude/factory-integration at the job's mergeCommit (field checks)
  verify-push <id|state|integration>  check that the remote tip matches the ticket's sha
  restore                             merge claude/factory-state per record; differences become conflicts
  resolve <key> --keep=local|remote   settle a conflict (human only); A fields always stay local
  install-hooks                       set core.hooksPath=factory/hooks (human only)
env: FACTORY_BOARD (board file), FACTORY_JOBS (jobs folder), FACTORY_REPO (git repo),
     FACTORY_REMOTE (remote, default origin)`;

export function main(argv) {
  const [cmd, id, ...rest] = argv;
  try {
    switch (cmd) {
      case "set": cmdSet(id, rest); return 0;
      case "sync-reviews": cmdSyncReviews(id); return 0;
      case "stamp-spec": cmdStampSpec(id); return 0;
      case "check-spec": return cmdCheckSpec(id);
      case "agent": cmdAgent(id, rest[0]); return 0;
      case "alert": cmdAlert(id, rest); return 0;
      case "alignment": if (rest.length) throw new UsageError("alignment takes one argument"); return cmdAlignment(id);
      case "classify": cmdClassify(id, rest); return 0;
      case "gate": return cmdGate(id);
      case "merge-gate": if (rest.length) throw new UsageError("merge-gate takes one argument"); return cmdMergeGate(id);
      case "carry-forward": return cmdCarryForward(id, rest);
      case "save-report": return cmdSaveReport(id, rest, readStdin());
      case "state-snapshot": noArgs(cmd, id, rest); return cmdStateSnapshot();
      case "state-status": noArgs(cmd, id, rest); return cmdStateStatus();
      case "prepare-push": if (rest.length) throw new UsageError("prepare-push takes one argument"); return cmdPreparePush(id);
      case "prepare-integration": if (rest.length) throw new UsageError("prepare-integration takes one argument"); return cmdPrepareIntegration(id);
      case "verify-push": if (rest.length) throw new UsageError("verify-push takes one argument"); return cmdVerifyPush(id);
      case "restore": noArgs(cmd, id, rest); return cmdRestore();
      case "resolve": return cmdResolve(id, rest);
      case "install-hooks": noArgs(cmd, id, rest); return cmdInstallHooks();
      default:
        console.error(USAGE);
        return 2;
    }
  } catch (err) {
    console.error(`factory.mjs: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
