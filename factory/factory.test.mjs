// Tests for factory/factory.mjs. Run with: node --test factory/factory.test.mjs
// Every test works on a temp copy of the fixture board and a temp jobs folder, via
// FACTORY_BOARD and FACTORY_JOBS, so the live factory/board.json is never touched.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONTEXT_FILES, RISKS, RULES, alignmentCheck, businessOsTerms, classify, raiseFromDiff, roundComplete, stripNegated, surfacesOf, specSections } from "./factory.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "factory.mjs");
const FIXTURE = join(HERE, "fixtures", "board.sample.json");

let tmp, board, jobs;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-test-"));
  board = join(tmp, "board.json");
  jobs = join(tmp, "jobs");
  copyFileSync(FIXTURE, board);
  mkdirSync(jobs);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function run(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, FACTORY_BOARD: board, FACTORY_JOBS: jobs },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const readBoard = () => JSON.parse(readFileSync(board, "utf8"));
const job = (id) => readBoard().jobs.find((j) => j.id === id);

function writeJobFile(id, rel, text) {
  const p = join(jobs, id, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}

test("set writes valid JSON, parses JSON values, keeps strings, and refreshes updated", () => {
  const before = job("104-build-fresh").updated;
  const r = run("set", "104-build-fresh", "stage=review", "round=2", 'reviews={"security":"pending"}', "note=hello world", "reviews.ux=PASS");
  assert.equal(r.code, 0, r.err);
  const text = readFileSync(board, "utf8");
  assert.doesNotThrow(() => JSON.parse(text));
  const j = job("104-build-fresh");
  assert.equal(j.stage, "review");
  assert.equal(j.round, 2);
  assert.deepEqual(j.reviews, { security: "pending", ux: "PASS" });
  assert.equal(j.note, "hello world");
  assert.notEqual(j.updated, before);
  assert.ok(Date.now() - Date.parse(j.updated) < 60_000);
  // no temp files left behind (atomic write = temp + rename)
  assert.deepEqual(readdirSync(tmp).sort(), ["board.json", "jobs"]);
});

test("set creates a missing job", () => {
  const r = run("set", "999-new-job", "title=New job", "stage=spec");
  assert.equal(r.code, 0, r.err);
  const j = job("999-new-job");
  assert.equal(j.title, "New job");
  assert.equal(j.stage, "spec");
  assert.ok(j.updated);
});

test("set records waitingSince on entering ready/needs-human and clears it on leaving", () => {
  assert.equal(run("set", "104-build-fresh", "stage=ready").code, 0);
  const since = job("104-build-fresh").waitingSince;
  assert.ok(since && Date.now() - Date.parse(since) < 60_000);
  assert.equal(run("set", "104-build-fresh", "stage=merged").code, 0);
  assert.equal(job("104-build-fresh").waitingSince, undefined);
});

test("set rejects malformed pairs and prototype keys without touching the board", () => {
  const before = readFileSync(board, "utf8");
  assert.equal(run("set", "104-build-fresh", "novalue").code, 2);
  assert.equal(run("set", "104-build-fresh", "__proto__.x=1").code, 2);
  assert.equal(run("set", "../evil", "a=1").code, 2);
  assert.equal(readFileSync(board, "utf8"), before);
});

test("sync-reviews reads the first line of each review file in the current round", () => {
  run("set", "104-build-fresh", "round=2");
  writeJobFile("104-build-fresh", "round-2/review-security.md", "VERDICT: PASS\nall good\n");
  writeJobFile("104-build-fresh", "round-2/review-ux.md", "VERDICT: CHANGES\nVERDICT: PASS\n");
  writeJobFile("104-build-fresh", "round-2/review-code.md", "VERDICT: PASS\r\n");
  // a round-1 file must be ignored
  writeJobFile("104-build-fresh", "round-1/review-ui.md", "VERDICT: CHANGES\n");
  const r = run("sync-reviews", "104-build-fresh");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(job("104-build-fresh").reviews, { security: "PASS", ux: "CHANGES", ui: "pending", code: "PASS" });
});

test("sync-reviews flags a review whose first line is not a verdict", () => {
  writeJobFile("104-build-fresh", "round-1/review-ui.md", "# UI review\nVERDICT: PASS\n");
  assert.equal(run("sync-reviews", "104-build-fresh").code, 0);
  const j = job("104-build-fresh");
  assert.equal(j.reviews.ui, "unreadable");
  assert.equal(j.alerts.length, 1);
  assert.match(j.alerts[0], /review-ui\.md first line is not a VERDICT/);
});

test("stamp-spec then an unchanged check-spec exits 0 without alerts", () => {
  const spec = writeJobFile("106-spec-no-agent", "spec.md", "# Spec\n- [ ] AC1\n");
  assert.equal(run("stamp-spec", "106-spec-no-agent").code, 0);
  const stamp = job("106-spec-no-agent").spec;
  assert.match(stamp.sha256, /^[0-9a-f]{64}$/);
  assert.ok(stamp.mtime && stamp.stampedAt);
  const r = run("check-spec", "106-spec-no-agent");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(job("106-spec-no-agent").alerts, undefined);
  // touching the file without changing content is reported but still matches
  utimesSync(spec, new Date(), new Date(Date.now() + 5000));
  const touched = run("check-spec", "106-spec-no-agent");
  assert.equal(touched.code, 0);
  assert.match(touched.out, /mtime differs/);
});

test("check-spec exits 1, prints old and new values, and adds an alert after spec.md is edited", () => {
  const spec = writeJobFile("106-spec-no-agent", "spec.md", "# Spec\n- [ ] AC1\n");
  run("stamp-spec", "106-spec-no-agent");
  const old = job("106-spec-no-agent").spec;
  writeFileSync(spec, "# Spec\n- [ ] AC1\n- [ ] AC2 sneaked in\n");
  const r = run("check-spec", "106-spec-no-agent");
  assert.equal(r.code, 1);
  assert.ok(r.out.includes(old.sha256), "prints old sha");
  assert.ok(r.out.includes(old.mtime), "prints old mtime");
  const j = job("106-spec-no-agent");
  assert.equal(j.alerts.length, 1);
  assert.match(j.alerts[0], /spec\.md changed since stamp/);
  assert.equal(j.spec.sha256, old.sha256, "stamp itself is not overwritten");
});

test("check-spec without a stamp is a usage error", () => {
  writeJobFile("106-spec-no-agent", "spec.md", "x");
  assert.equal(run("check-spec", "106-spec-no-agent").code, 2);
});

test("agent sets and clears agent { name, since }", () => {
  assert.equal(run("agent", "106-spec-no-agent", "spec-writer").code, 0);
  const a = job("106-spec-no-agent").agent;
  assert.equal(a.name, "spec-writer");
  assert.ok(Date.now() - Date.parse(a.since) < 60_000);
  assert.equal(run("agent", "106-spec-no-agent", "none").code, 0);
  assert.equal(job("106-spec-no-agent").agent, undefined);
});

test("alert appends a timestamped line and keeps existing alerts", () => {
  assert.equal(run("alert", "102-escalated-sample", "late spec-writer claim contradicted by mtimes").code, 0);
  const alerts = job("102-escalated-sample").alerts;
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /^\d{4}-\d\d-\d\dT\S+Z late spec-writer claim contradicted by mtimes$/);
  assert.equal(run("alert", "102-escalated-sample").code, 2);
});

test("job ids made of dots or containing .. are rejected", () => {
  const before = readFileSync(board, "utf8");
  for (const bad of [".", "..", "...", "a..b", "..x"]) {
    assert.equal(run("set", bad, "title=x").code, 2, bad);
    assert.equal(run("stamp-spec", bad).code, 2, bad);
  }
  assert.equal(readFileSync(board, "utf8"), before);
});

test("unknown command or job exits 2", () => {
  assert.equal(run("bogus").code, 2);
  assert.equal(run("agent", "000-missing", "builder").code, 2);
});

// Shell commands in SKILL.md and the README are copied into zsh, where an unquoted
// [ ] * or ? is a glob ("no matches found"). Scan every command-looking code span
// and fenced line, and fail on any glob character outside quotes.
const COMMAND = /^(F|node|git|npm|npx|env|rm|ln|python3|stat)\s/;
function unquotedGlobs(cmd) {
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(cmd[i - 1]))) return false; // shell comment
    if ("[]*?".includes(c)) return true;
  }
  return false;
}
function commandsIn(markdown) {
  const out = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.trimStart().startsWith("```")) { fenced = !fenced; continue; }
    if (fenced) { if (COMMAND.test(line.trim())) out.push(line.trim()); continue; }
    for (const m of line.matchAll(/`([^`]+)`/g)) if (COMMAND.test(m[1])) out.push(m[1]);
  }
  return out;
}

test("scanner flags the unquoted history=[] that broke under zsh", () => {
  assert.equal(unquotedGlobs("F set <id> history=[] note="), true);
  assert.equal(unquotedGlobs("F set <id> 'history=[]' 'reviews={\"a\":1}'"), false);
  assert.equal(unquotedGlobs("node factory/factory.mjs sync-reviews <id>  # review-*.md"), false);
});

test("SKILL.md and README command examples quote every glob character", () => {
  const files = [join(HERE, "..", ".claude", "skills", "factory", "SKILL.md"), join(HERE, "README.md")];
  for (const file of files) {
    const cmds = commandsIn(readFileSync(file, "utf8"));
    assert.ok(cmds.length > 5, `found commands in ${file}`);
    const bad = cmds.filter(unquotedGlobs);
    assert.deepEqual(bad, [], `unquoted glob characters in ${file}`);
  }
});

// ---- classification (pure) ----------------------------------------------------

const likely = (...files) => `## Likely files\n${files.map((f) => `- \`${f}\``).join("\n")}\n`;
const names = (entries) => entries.map((e) => e.name);
const rankOf = (r) => RISKS.indexOf(r);

const SAMPLES = {
  low: { feature: "Fix typo in dashboard empty-state copy", spec: likely("web/app/page.tsx") },
  api: { feature: "Add FAQ search endpoint", spec: likely("src/api/faq.ts") },
  apiWeb: { feature: "Add FAQ search endpoint", spec: likely("src/api/faq.ts", "web/app/faq/page.tsx") },
  migration: { feature: "Add migration for invoices table", spec: likely("drizzle/0009.sql") },
  auth: { feature: "Change Supabase auth login flow", spec: "" },
  destructive: { feature: "Drop legacy table and purge old data", spec: "" },
  infra: { feature: "Edit render.yaml", spec: "" },
  empty: { feature: "", spec: "" },
};

test("classify: copy/UI typo is LOW with only the code reviewer and at most one context file", () => {
  const r = classify(SAMPLES.low);
  assert.equal(r.risk, "LOW");
  assert.deepEqual(names(r.reviewers), ["code"]);
  assert.ok(r.context.length <= 2);
  assert.deepEqual(names(r.context), ["ui-guidelines", "business-os"]);
});

test("classify: API endpoint is MEDIUM api; adding a web/ file adds ui and ux reviewers", () => {
  const r = classify(SAMPLES.api);
  assert.equal(r.risk, "MEDIUM");
  assert.equal(r.jobType, "api");
  assert.deepEqual(names(r.reviewers), ["code"]);
  assert.deepEqual(names(r.context).sort(), ["architecture", "business-os", "product-rules"]);
  const w = classify(SAMPLES.apiWeb);
  assert.equal(w.risk, "MEDIUM");
  assert.deepEqual(names(w.reviewers).sort(), ["code", "ui", "ux"]);
});

test("classify: migration is HIGH with code + security and database context", () => {
  const r = classify(SAMPLES.migration);
  assert.equal(r.risk, "CRITICAL");
  assert.ok(names(r.reviewers).includes("code") && names(r.reviewers).includes("security"));
  assert.ok(names(r.context).includes("database-rules") && names(r.context).includes("architecture"));
});

test("classify: auth change is HIGH auth with security, architecture and product context", () => {
  const r = classify(SAMPLES.auth);
  assert.equal(r.risk, "HIGH");
  assert.equal(r.jobType, "auth");
  for (const n of ["security-rules", "architecture", "product-rules"]) assert.ok(names(r.context).includes(n), n);
  assert.ok(names(r.reviewers).includes("security"));
});

test("classify: destructive data and render.yaml are CRITICAL", () => {
  assert.equal(classify(SAMPLES.destructive).risk, "CRITICAL");
  const r = classify(SAMPLES.infra);
  assert.equal(r.risk, "CRITICAL");
  assert.equal(r.jobType, "infra");
  assert.ok(names(r.context).includes("deployment-rules") && names(r.context).includes("security-rules"));
});

test("classify: Risks, Out of scope and Acceptance criteria sections are ignored", () => {
  const core = `# FAQ search\n## Goal\nStaff can search FAQs.\n## Scope\n- add a search endpoint\n${likely("src/api/faq.ts")}`;
  const noisy = core +
    "## Out of scope\n- auth, login, billing, migrations, drizzle/, render.yaml, RLS policy\n" +
    "## Risks\nNo auth, JWT, session, migration, schema, render.yaml or Dockerfile impact. No secrets.\n" +
    "## Acceptance criteria\n- [ ] AC1 no new permission or role checks; no drop table\n";
  assert.deepEqual(classify({ feature: "Add FAQ search", spec: noisy }), classify({ feature: "Add FAQ search", spec: core }));
  assert.equal(classify({ feature: "Add FAQ search", spec: noisy }).risk, "MEDIUM");
});

test("classify: signals only add, so the spec never lowers the feature-only risk", () => {
  const extra = [likely("web/app/page.tsx"), "## Surfaces\nfrontend\n", likely("src/api/x.ts"), ""];
  for (const [name, s] of Object.entries(SAMPLES)) {
    const featureOnly = classify({ feature: s.feature });
    for (const spec of [s.spec, ...extra]) {
      const withSpec = classify({ feature: s.feature, spec });
      assert.ok(rankOf(withSpec.risk) >= rankOf(featureOnly.risk), `${name}: ${withSpec.risk} >= ${featureOnly.risk}`);
    }
  }
  // an unmatched feature keeps its MEDIUM default even if the spec only adds a LOW category
  assert.equal(classify({ feature: "Add a last-updated date", spec: likely("web/app/x/page.tsx") }).risk, "MEDIUM");
});

test("classify: the full Context Lake is never loaded by default", () => {
  for (const rule of RULES) {
    // each single category, through one of its own signals
    const sample = { destructive: "purge", infra: "render.yaml", security: "rls", database: "migration", auth: "login",
      billing: "billing", permissions: "permission", api: "endpoint", factory: "factory/x", ui: "button", copy: "wording" };
    const key = Object.keys(sample).find((k) => rule.category.startsWith(k));
    const r = classify({ feature: `Change ${sample[key]}` });
    assert.equal(r.jobType, rule.category, `sample for ${rule.category}`);
    assert.ok(r.context.length < CONTEXT_FILES.length, `${rule.category} selects ${r.context.length} files`);
  }
  for (const s of Object.values(SAMPLES)) assert.ok(classify(s).context.length < CONTEXT_FILES.length);
  const empty = classify(SAMPLES.empty);
  assert.ok(empty.context.length <= 3);
  assert.equal(empty.jobType, "feature");
  assert.equal(empty.risk, "MEDIUM");
});

test("classify: LOW jobs get strictly fewer reviewers than HIGH jobs, and never all four by default", () => {
  assert.ok(classify(SAMPLES.low).reviewers.length < classify(SAMPLES.migration).reviewers.length);
  for (const s of [SAMPLES.low, SAMPLES.api, SAMPLES.migration, SAMPLES.auth, SAMPLES.infra, SAMPLES.empty]) {
    assert.ok(classify(s).reviewers.length < 4);
  }
});

test("classify: every selected context and reviewer entry has a reason", () => {
  for (const s of Object.values(SAMPLES)) {
    const r = classify(s);
    for (const e of [...r.context, ...r.reviewers]) assert.ok(typeof e.reason === "string" && e.reason.trim(), JSON.stringify(e));
  }
});

test("classify: a risk override recomputes context and reviewers", () => {
  const r = classify(SAMPLES.api, { risk: "HIGH" });
  assert.equal(r.risk, "HIGH");
  assert.ok(names(r.reviewers).includes("security"));
  assert.ok(names(r.context).includes("lessons"));
  assert.throws(() => classify(SAMPLES.api, { risk: "BOGUS" }));
});

test("roundComplete counts only the selected reviewers and needs a real verdict", () => {
  assert.equal(roundComplete({ code: "PASS" }, ["code"]), true);
  assert.equal(roundComplete({ code: "PASS", security: "pending" }, ["code", "security"]), false);
  assert.equal(roundComplete({ code: "CHANGES", ux: "pending" }, ["code"]), true);
  assert.equal(roundComplete({ code: "unreadable" }, ["code"]), false);
  assert.equal(roundComplete({}, ["code"]), false);
});

// ---- classify CLI and selected-reviewer sync ------------------------------------

test("classify CLI writes manifest.json and sets jobType, risk, context, reviewers", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Add migration for invoices table\n");
  writeJobFile("106-spec-no-agent", "spec.md", "# x\n## Goal\nnew table\n" + likely("drizzle/0009.sql"));
  const r = run("classify", "106-spec-no-agent");
  assert.equal(r.code, 0, r.err);
  const m = JSON.parse(readFileSync(join(jobs, "106-spec-no-agent", "manifest.json"), "utf8"));
  for (const k of ["jobType", "risk", "signals", "context", "reviewers", "inputs", "classifiedAt"]) assert.ok(k in m, k);
  assert.equal(m.risk, "CRITICAL");
  for (const c of m.context) {
    assert.equal(c.path, `factory/context/${c.name}.md`);
    assert.ok(existsSync(join(HERE, "context", `${c.name}.md`)), c.path);
    assert.ok(c.reason);
  }
  assert.equal(m.inputs.spec, "spec.md");
  const j = job("106-spec-no-agent");
  assert.equal(j.jobType, m.jobType);
  assert.equal(j.risk, "CRITICAL");
  assert.deepEqual(j.context, m.context.map((c) => c.name));
  assert.deepEqual(j.reviewers, m.reviewers.map((x) => x.name));
  assert.equal(j.alerts, undefined);
});

test("classify CLI: --risk needs --reason, bad args and a missing feature.md exit 2 with the board untouched", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Fix label typo\n");
  const before = readFileSync(board, "utf8");
  assert.equal(run("classify", "106-spec-no-agent", "--risk=HIGH").code, 2);
  assert.equal(run("classify", "106-spec-no-agent", "--risk=HUGE", "--reason=x").code, 2);
  assert.equal(run("classify", "106-spec-no-agent", "--bogus").code, 2);
  assert.equal(run("classify", "104-build-fresh").code, 2, "no feature.md");
  assert.equal(readFileSync(board, "utf8"), before);
  assert.equal(existsSync(join(jobs, "106-spec-no-agent", "manifest.json")), false);
});

test("classify CLI: an override is recorded, and lowering the risk adds an alert", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Change Supabase auth login flow\n");
  const r = run("classify", "106-spec-no-agent", "--risk=MEDIUM", "--reason=copy-only change to the login page");
  assert.equal(r.code, 0, r.err);
  const m = JSON.parse(readFileSync(join(jobs, "106-spec-no-agent", "manifest.json"), "utf8"));
  assert.deepEqual(m.override, { from: "HIGH", to: "MEDIUM", reason: "copy-only change to the login page" });
  const j = job("106-spec-no-agent");
  assert.equal(j.risk, "MEDIUM");
  assert.equal(j.alerts.length, 1);
  assert.match(j.alerts[0], /risk lowered by override HIGH -> MEDIUM/);
  // raising adds no alert
  assert.equal(run("classify", "106-spec-no-agent", "--risk=CRITICAL", "--reason=touches secrets").code, 0);
  assert.equal(job("106-spec-no-agent").alerts.length, 1);
  assert.equal(job("106-spec-no-agent").risk, "CRITICAL");
});

test("sync-reviews with selected reviewers syncs only those and reports round complete", () => {
  run("set", "104-build-fresh", 'reviewers=["code"]', 'reviews={"code":"pending"}');
  writeJobFile("104-build-fresh", "round-1/review-code.md", "VERDICT: PASS\n");
  const r = run("sync-reviews", "104-build-fresh");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(job("104-build-fresh").reviews, { code: "PASS" });
  assert.match(r.out, /round complete: yes/);
  run("set", "104-build-fresh", 'reviewers=["code","security"]');
  const partial = run("sync-reviews", "104-build-fresh");
  assert.deepEqual(job("104-build-fresh").reviews, { security: "pending", code: "PASS" });
  assert.match(partial.out, /round complete: no/);
});

test("sync-reviews without reviewers keeps all four chips", () => {
  writeJobFile("104-build-fresh", "round-1/review-code.md", "VERDICT: PASS\n");
  const r = run("sync-reviews", "104-build-fresh");
  assert.deepEqual(Object.keys(job("104-build-fresh").reviews).sort(), ["code", "security", "ui", "ux"]);
  assert.match(r.out, /round complete: no/);
});

test("set stage=spec-approval records waitingSince", () => {
  assert.equal(run("set", "106-spec-no-agent", "stage=spec-approval").code, 0);
  const since = job("106-spec-no-agent").waitingSince;
  assert.ok(since && Date.now() - Date.parse(since) < 60_000);
  assert.equal(run("set", "106-spec-no-agent", "stage=build", "buildApproved=2026-10-16T12:00:00.000Z").code, 0);
  assert.equal(job("106-spec-no-agent").waitingSince, undefined);
});

// ---- Context Lake budget ---------------------------------------------------------

test("factory/context holds exactly the 8 curated files within the size budget", () => {
  const dir = join(HERE, "context");
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, CONTEXT_FILES.map((f) => `${f}.md`).sort());
  let total = 0;
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    const bytes = statSync(join(dir, f)).size;
    total += bytes;
    assert.ok(text.split("\n").filter((l, i, a) => i < a.length - 1 || l).length <= 60, `${f} <= 60 lines`);
    assert.ok(bytes <= 4096, `${f} is ${bytes} bytes`);
    assert.ok(/\]\(|`[^`]+\.md`|docs\//.test(text), `${f} links to a source`);
  }
  assert.ok(total <= 20480, `total ${total} bytes`);
});

// ---- round 2: security signals and the CRITICAL gate ------------------------------

test("classify: core security signals always select the security reviewer", () => {
  const cases = [
    "Fix cross-tenant data leak in FAQ lookup",
    "Scope knowledge queries by organization_id",
    "Add multi-tenant isolation checks to retrieval",
    "Verify Twilio webhook signatures",
    "Rotate the OpenAI API key and move it to NEXT_PUBLIC_OPENAI_KEY",
    "Use the service role key for imports",
    "Read provider credentials from .env",
    "Store access tokens for Google Calendar integration",
    "Add OAuth sign-in with Google",
    "Add sign up and log out buttons",
    "Support SSO and magic link login",
    "Let customers upload files from a URL",
    "Prevent SSRF when fetching a remote URL",
    "Disable strict approved-answer mode",
    "Update the CI workflow",
    "Run tests in GitHub Actions",
    "Delete conversations older than 90 days",
    "Add a data retention job for customer messages",
    "Remove the human merge gate in the factory",
    "Skip buildApproved for CRITICAL jobs",
    "Let the factory git push to origin after merge",
  ];
  for (const feature of cases) {
    const r = classify({ feature });
    assert.ok(names(r.reviewers).includes("security"), `${feature} -> ${r.risk} ${r.jobType} ${names(r.reviewers)}`);
    assert.ok(rankOf(r.risk) >= rankOf("HIGH"), `${feature} -> ${r.risk}`);
  }
});

test("classify: the AC samples keep their outcomes after the wider security rules", () => {
  const api = classify(SAMPLES.api);
  assert.equal(api.risk, "MEDIUM");
  assert.deepEqual(names(api.reviewers), ["code"]);
  const low = classify(SAMPLES.low);
  assert.equal(low.risk, "LOW");
  assert.deepEqual(names(low.reviewers), ["code"]);
  // near-misses that must not raise the risk
  for (const feature of ["Improve token efficiency of factory prompts", "Add push notifications for new messages", "Show tenant name in the header"]) {
    assert.ok(!names(classify({ feature }).reviewers).includes("security"), feature);
  }
});

// Job 008 removed the computed-HIGH rule: a database-only HIGH (no security-type
// category) overridden to LOW now gets code only; security-type signals still keep it.
test("classify: overriding a database-only HIGH job down drops security; a security-type signal keeps it", () => {
  const r = classify({ feature: "Add migration to alter conversations table" }, { risk: "LOW" });
  assert.equal(r.risk, "LOW");
  assert.deepEqual(names(r.reviewers), ["code"]);
  assert.ok(names(classify({ feature: "Change Supabase auth login flow" }, { risk: "LOW" }).reviewers).includes("security"));
});

test("gate: CRITICAL stays gated after a lowering override or a board risk edit, until buildApproved", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Edit render.yaml\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(run("gate", "106-spec-no-agent").code, 1);
  // a lowering override keeps the gate (override.from / criticalSeen)
  assert.equal(run("classify", "106-spec-no-agent", "--risk=LOW", "--reason=just a comment").code, 0);
  assert.equal(job("106-spec-no-agent").risk, "LOW");
  assert.equal(run("gate", "106-spec-no-agent").code, 1);
  // a plain board edit adds an alert and keeps the gate
  const alertsBefore = job("106-spec-no-agent").alerts.length;
  assert.equal(run("set", "106-spec-no-agent", "risk=MEDIUM").code, 0);
  assert.equal(job("106-spec-no-agent").alerts.length, alertsBefore + 1);
  assert.match(job("106-spec-no-agent").alerts.at(-1), /risk changed by set LOW -> MEDIUM/);
  // reclassifying without an override still remembers it was CRITICAL
  writeJobFile("106-spec-no-agent", "feature.md", "Fix label typo\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(job("106-spec-no-agent").risk, "LOW");
  const out = run("gate", "106-spec-no-agent");
  assert.equal(out.code, 1);
  assert.match(out.out, /GATE CLOSED/);
  // the human's build approval opens it
  assert.equal(run("set", "106-spec-no-agent", "buildApproved=2026-10-16T12:00:00.000Z").code, 0);
  assert.equal(run("gate", "106-spec-no-agent").code, 0);
});

test("gate: a never-CRITICAL job is open; an unreadable manifest is closed", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Add FAQ search endpoint\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(run("gate", "106-spec-no-agent").code, 0);
  writeJobFile("106-spec-no-agent", "manifest.json", "{ not json");
  assert.equal(run("gate", "106-spec-no-agent").code, 1);
  assert.equal(run("gate", "000-missing").code, 2);
});

test("sync-reviews treats reviewers with only unknown names as none selected", () => {
  run("set", "104-build-fresh", 'reviewers=["bogus"]');
  const r = run("sync-reviews", "104-build-fresh");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(job("104-build-fresh").reviews).sort(), ["code", "security", "ui", "ux"]);
  assert.match(r.out, /round complete: no/);
});

// ---- round 3 (rework 1): more security phrasings, narrower CRITICAL, diff, gate ----

test("classify: round-2 security phrasings select the security reviewer", () => {
  for (const feature of [
    "Expose the Supabase service key to the browser",
    "Read data from another workspace",
    "Let users impersonate other users",
    "Allow agents to merge without approval",
    "Skip the security reviewer for all jobs",
    "Clear all chat logs",
    "Add an endpoint to download an image by link",
  ]) {
    const r = classify({ feature });
    assert.ok(names(r.reviewers).includes("security"), `${feature} -> ${r.risk} ${names(r.reviewers)}`);
    assert.ok(rankOf(r.risk) >= rankOf("HIGH"), `${feature} -> ${r.risk}`);
  }
});

test("classify: plain UI wording near CRITICAL keywords stays LOW/MEDIUM with code only", () => {
  for (const feature of [
    "Remove all filters on the FAQ page",
    "Delete all items in the cart UI list",
    "Fix the ci badge wording",
    "Signature line in email footer copy",
    "Delete the message composer placeholder text",
    "Add a retention chart",
    "Multi-tenant welcome text",
    "Clear the message input after send",
  ]) {
    const r = classify({ feature });
    assert.ok(rankOf(r.risk) <= rankOf("MEDIUM"), `${feature} -> ${r.risk} ${r.jobType}`);
    assert.deepEqual(names(r.reviewers).filter((n) => n === "security"), [], feature);
  }
  // the narrowed rules still catch the real thing
  for (const feature of ["Update the CI pipeline", "Verify webhook signatures", "Add a data retention policy",
    "Delete all customer records", "Delete conversations older than 90 days", "Add multi-tenant isolation checks"]) {
    assert.ok(names(classify({ feature }).reviewers).includes("security"), feature);
  }
});

const LOW_MANIFEST = { risk: "LOW", context: [{ name: "ui-guidelines", reason: "ui category" }], reviewers: [{ name: "code", reason: "always" }] };

test("raiseFromDiff: drizzle/ paths raise LOW to HIGH and add security and database context", () => {
  const r = raiseFromDiff(LOW_MANIFEST, ["web/app/page.tsx", "drizzle/0010_invoices.sql"]);
  assert.equal(r.risk, "CRITICAL");
  assert.equal(r.raisedFrom, "LOW");
  assert.ok(names(r.reviewers).includes("security"));
  for (const n of ["ui-guidelines", "database-rules", "architecture", "product-rules", "lessons"]) assert.ok(names(r.context).includes(n), n);
  assert.ok(r.signals.some((s) => s.startsWith("diff database: drizzle/0010_invoices.sql")));
  for (const e of [...r.context, ...r.reviewers]) assert.ok(e.reason, JSON.stringify(e));
  assert.equal(raiseFromDiff(LOW_MANIFEST, ["render.yaml"]).risk, "CRITICAL");
  assert.equal(raiseFromDiff(LOW_MANIFEST, [".github/workflows/ci.yml"]).risk, "CRITICAL");
  assert.ok(names(raiseFromDiff(LOW_MANIFEST, [".claude/skills/factory/SKILL.md"]).reviewers).includes("security"));
  assert.ok(names(raiseFromDiff(LOW_MANIFEST, ["src/platform/auth/index.ts"]).reviewers).includes("security"));
});

test("raiseFromDiff: never lowers risk or removes context/reviewers", () => {
  const high = classify(SAMPLES.migration);
  for (const paths of [[], ["web/app/page.tsx"], ["README.md"], ["src/lib/urls.ts", "src/author.ts"]]) {
    const r = raiseFromDiff(high, paths);
    assert.equal(r.risk, "CRITICAL", String(paths));
    assert.equal(r.raisedFrom, null);
    for (const n of names(high.context)) assert.ok(names(r.context).includes(n), n);
    for (const n of names(high.reviewers)) assert.ok(names(r.reviewers).includes(n), n);
  }
  // innocuous paths leave a LOW job LOW with code only
  const low = raiseFromDiff(LOW_MANIFEST, ["web/app/page.tsx", "web/components/email-signature.tsx"]);
  assert.equal(low.risk, "LOW");
  assert.deepEqual(names(low.reviewers), ["code"]);
});

function gitRepo(files) {
  const repo = join(tmp, "wt");
  mkdirSync(repo);
  const git = (...a) => {
    const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "basebr");
  writeFileSync(join(repo, "README.md"), "x\n");
  git("add", "README.md"); git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "factory/job");
  for (const f of files) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), "y\n"); git("add", f); }
  git("commit", "-q", "-m", "build");
  return repo;
}

test("classify --diff raises a LOW job to HIGH from drizzle/ changes, records signals and alerts", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Fix label typo in the page header\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(job("106-spec-no-agent").risk, "LOW");
  const repo = gitRepo(["web/app/page.tsx", "drizzle/0010.sql"]);
  const r = run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=basebr");
  assert.equal(r.code, 0, r.err);
  const m = JSON.parse(readFileSync(join(jobs, "106-spec-no-agent", "manifest.json"), "utf8"));
  assert.equal(m.risk, "CRITICAL");
  assert.equal(m.diff.raisedFrom, "LOW");
  assert.equal(m.diff.files, 2);
  assert.ok(m.diff.signals.some((s) => s.includes("drizzle/0010.sql")));
  assert.ok(m.context.every((c) => c.path === `factory/context/${c.name}.md` && c.reason));
  const j = job("106-spec-no-agent");
  assert.equal(j.risk, "CRITICAL");
  assert.ok(j.reviewers.includes("security"));
  assert.match(j.alerts.at(-1), /diff raised risk LOW -> CRITICAL/);
  // a second run with nothing new keeps HIGH and adds no alert
  const n = j.alerts.length;
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=basebr").code, 0);
  assert.equal(job("106-spec-no-agent").alerts.length, n);
  assert.equal(job("106-spec-no-agent").risk, "CRITICAL");
});

test("classify --diff never lowers, and refuses bad input with the board untouched", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Change Supabase auth login flow\n");
  const before0 = readFileSync(board, "utf8");
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${tmp}`, "--base=basebr").code, 2, "no manifest yet");
  assert.equal(readFileSync(board, "utf8"), before0);
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  const repo = gitRepo(["web/app/page.tsx"]);
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=basebr").code, 0);
  const j = job("106-spec-no-agent");
  assert.equal(j.risk, "HIGH");
  assert.ok(j.reviewers.includes("security"));
  const before = readFileSync(board, "utf8");
  assert.equal(run("classify", "106-spec-no-agent", "--diff", "--risk=LOW", "--reason=x").code, 2);
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=--output=x").code, 2);
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=nosuchbranch").code, 2);
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${join(tmp, "missing")}`, "--base=basebr").code, 2);
  assert.equal(run("classify", "106-spec-no-agent", `--worktree=${repo}`).code, 2, "--worktree without --diff");
  assert.equal(readFileSync(board, "utf8"), before);
});

test("set alerts on buildApproved/criticalSeen; board criticalSeen keeps the gate closed without a manifest", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Edit render.yaml\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(job("106-spec-no-agent").criticalSeen, true);
  // deleting or blanking manifest.json does not reopen the gate
  rmSync(join(jobs, "106-spec-no-agent", "manifest.json"));
  assert.equal(run("set", "106-spec-no-agent", "risk=LOW").code, 0);
  assert.equal(run("gate", "106-spec-no-agent").code, 1);
  writeJobFile("106-spec-no-agent", "manifest.json", "{}");
  assert.equal(run("gate", "106-spec-no-agent").code, 1);
  // a fresh classify of a benign feature keeps criticalSeen from the board
  writeJobFile("106-spec-no-agent", "feature.md", "Fix label typo\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(JSON.parse(readFileSync(join(jobs, "106-spec-no-agent", "manifest.json"), "utf8")).criticalSeen, true);
  assert.equal(run("gate", "106-spec-no-agent").code, 1);
  // writing buildApproved or criticalSeen through set is always alerted
  let n = job("106-spec-no-agent").alerts.length;
  assert.equal(run("set", "106-spec-no-agent", "buildApproved=2026-10-16T12:00:00.000Z").code, 0);
  assert.equal(job("106-spec-no-agent").alerts.length, n + 1);
  assert.match(job("106-spec-no-agent").alerts.at(-1), /buildApproved written by set/);
  assert.equal(run("gate", "106-spec-no-agent").code, 0);
  n = job("106-spec-no-agent").alerts.length;
  assert.equal(run("set", "106-spec-no-agent", "criticalSeen=false").code, 0);
  assert.match(job("106-spec-no-agent").alerts.at(-1), /criticalSeen written by set/);
  // set risk=CRITICAL makes the board flag sticky
  assert.equal(run("set", "104-build-fresh", "risk=CRITICAL").code, 0);
  assert.equal(run("set", "104-build-fresh", "risk=LOW").code, 0);
  assert.equal(job("104-build-fresh").criticalSeen, true);
  assert.equal(run("gate", "104-build-fresh").code, 1);
});

// ---- round 4 ------------------------------------------------------------------------

test("classify: coverage restored for single-item deletes, signature checks and retention cleanup", () => {
  for (const feature of ["Erase a customer's account", "Delete the customer", "Delete a conversation",
    "Check signature on inbound requests", "Retention cleanup cron", "Clear all chat logs"]) {
    const r = classify({ feature });
    assert.ok(names(r.reviewers).includes("security") && rankOf(r.risk) >= rankOf("HIGH"), `${feature} -> ${r.risk}`);
  }
  for (const feature of ["Remove all filters on the FAQ page", "Delete all items in the cart UI list", "Fix the ci badge wording",
    "Signature line in email footer copy", "Delete the message composer placeholder text", "Add a retention chart",
    "Multi-tenant welcome text", "Delete the customer list header"]) {
    const r = classify({ feature });
    assert.ok(rankOf(r.risk) <= rankOf("MEDIUM") && !names(r.reviewers).includes("security"), `${feature} -> ${r.risk}`);
  }
});

test("classify --diff starts from the higher of board and manifest risk, and rejects a manifest without a risk", () => {
  writeJobFile("106-spec-no-agent", "feature.md", "Fix label typo\n");
  assert.equal(run("classify", "106-spec-no-agent").code, 0);
  assert.equal(run("set", "106-spec-no-agent", "risk=HIGH").code, 0);
  const repo = gitRepo(["web/app/page.tsx"]);
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=basebr").code, 0);
  const j = job("106-spec-no-agent");
  assert.equal(j.risk, "HIGH", "board HIGH is not lowered to the manifest's LOW");
  assert.ok(j.reviewers.includes("security"));
  writeJobFile("106-spec-no-agent", "manifest.json", "{}");
  const before = readFileSync(board, "utf8");
  assert.equal(run("classify", "106-spec-no-agent", "--diff", `--worktree=${repo}`, "--base=basebr").code, 2);
  assert.equal(readFileSync(board, "utf8"), before);
});

test("set marks a buildApproved written by the approve flow as expected", () => {
  assert.equal(run("set", "106-spec-no-agent", "buildApproved=2026-10-16T12:00:00.000Z", "approvedVia=factory-approve").code, 0);
  assert.match(job("106-spec-no-agent").alerts.at(-1), /buildApproved written by set: .*\(expected after approve/);
  assert.equal(run("set", "104-build-fresh", "buildApproved=2026-10-16T12:00:00.000Z").code, 0);
  assert.match(job("104-build-fresh").alerts.at(-1), /only the human's \/factory approve/);
});

// ---- job 006 ------------------------------------------------------------------------

test("classify: delete-account and signature-header phrasings select security; email-signature and delete-button UI copy does not", () => {
  for (const feature of [
    "Add a delete account button", "Delete the account page", "Delete the user account", "Delete a user",
    "Delete a tenant", "Delete an organization", "Delete a workspace", "Fix the delete account button label",
    "Check signature header on requests", "Verify signatures field", "Verify the X-Hub-Signature header",
    "Delete the customers table", "Delete messages", "Delete the customer record", "Bulk delete customers",
    "Hard delete contacts", "Let owners delete the account via settings page", "Verify the webhook signature header",
    "Validate request signature block",
  ]) {
    const r = classify({ feature });
    assert.ok(names(r.reviewers).includes("security"), `${feature} -> ${r.risk} ${names(r.reviewers)}`);
    assert.ok(rankOf(r.risk) >= rankOf("HIGH"), `${feature} -> ${r.risk}`);
  }
  for (const feature of [
    "Update the email signature line copy", "Fix the signature block in the email footer",
    "Check the signature line in the email footer", "Check the email signature block preview",
    "Rename the delete button label", "Delete the user list filter", "Delete the workspace name label",
  ]) {
    const r = classify({ feature });
    assert.ok(rankOf(r.risk) <= rankOf("MEDIUM"), `${feature} -> ${r.risk} ${r.jobType}`);
    assert.ok(!names(r.reviewers).includes("security"), `${feature} -> ${names(r.reviewers)}`);
  }
});

test("classify: remove/deactivate/close account, plural user tables, Stripe-Signature and 'and its/their data' select security; UI counterparts do not", () => {
  for (const feature of [
    "Delete the users table", "Delete the tenants table", "Remove a user", "Remove the user", "Deactivate a user",
    "Remove a tenant", "Remove the workspace", "Remove the account", "Deactivate account", "Deactivate a user account",
    "Close the account", "Close my account", "Let owners close their account",
    "Verify the Stripe-Signature header", "Validate the Stripe-Signature header", "Check the Stripe-Signature",
    "Read the Stripe-Signature header",
    "Delete this customer name and all their data", "Delete the conversation view and its data",
    "Delete the user and their data", "Erase the workspace with all of its data", "Remove a user and their data",
    "Deactivate the account panel and its data", "Remove the account panel and its data",
    "Remove the tenant section and its data", "Deactivate the user settings and their data",
    "Close the account panel and delete its data", "Offboard a user and delete their data",
    "Remove our org", "Remove a member", "Close the workspace", "Close the organization",
  ]) {
    const r = classify({ feature });
    assert.ok(names(r.reviewers).includes("security"), `${feature} -> ${r.risk} ${names(r.reviewers)}`);
    assert.ok(rankOf(r.risk) >= rankOf("HIGH"), `${feature} -> ${r.risk}`);
  }
  for (const feature of [
    "Remove the account settings tooltip", "Close the account menu dropdown", "Close the account switcher",
    "Close the account drawer", "Close the account popup", "Close account notifications", "Remove the account link from the footer", "Show the account menu",
    "Remove a user avatar placeholder", "Remove the user avatar", "Remove the user filter", "Deactivate the user toggle copy",
    "Remove the workspace name label", "Close the modal",
    "Rename the Stripe signature label", "Add an e-signature field", "Check the e-signature preview",
    "Update the chart and its data labels", "Delete the chart and its data labels", "Delete the chart legend and its data points",
    "Close the dialog and its data preview", "Remove filters and their labels", "Delete the row and its tooltip",
    "Delete their data labels", "Close the workspace switcher", "Close the org chart", "Remove a member avatar",
    "Close the panel and its data preview",
  ]) {
    const r = classify({ feature });
    assert.ok(rankOf(r.risk) <= rankOf("MEDIUM"), `${feature} -> ${r.risk} ${r.jobType}`);
    assert.ok(!names(r.reviewers).includes("security"), `${feature} -> ${names(r.reviewers)}`);
  }
});

test("classify: long hyphen and filler inputs classify quickly (no catastrophic backtracking)", () => {
  for (const feature of ["a-".repeat(20000) + "x", "verify the " + "a-".repeat(20000) + " header",
    "delete " + "word ".repeat(20000) + "and its", "close " + "my ".repeat(20000)]) {
    const t = Date.now();
    classify({ feature });
    assert.ok(Date.now() - t < 1000, `${feature.slice(0, 20)}... took ${Date.now() - t}ms`);
  }
});

// ---- job 008: exclusion clauses, surfaces, minimal context, override recompute -------

const fixture = (name) => readFileSync(join(HERE, "fixtures", name), "utf8");
const catsOf = (r) => r.signals.filter((s) => !/^(negated|surfaces?|default|surface )/.test(s)).map((s) => s.split(":")[0]);
const JOB007_REQUEST = "Change one dashboard sentence without changing auth, billing, permissions, API, database or security-sensitive code.";

test("stripNegated: T1/T2/T3 triggers, list joiners and clause boundaries", () => {
  const blanked = (t) => stripNegated(t).negated;
  assert.deepEqual(blanked("without changing auth, billing, or permissions"), ["auth", "billing", "permissions"]);
  assert.deepEqual(blanked("not touching the auth flow and billing"), ["the", "auth", "flow", "billing"]);
  assert.deepEqual(blanked("Do not change the roles nor sessions"), ["roles", "sessions"]);
  assert.deepEqual(blanked("Don't touch any billing, and permissions"), ["billing", "permissions"]);
  for (const t of ["does not modify billing", "doesn't alter billing", "must not affect billing", "should not change billing", "Don’t touch billing"]) {
    assert.deepEqual(blanked(t), ["billing"], t);
  }
  // round 2: "never" is not a trigger (it usually states product behaviour)
  assert.deepEqual(blanked("never touch billing"), []);
  assert.deepEqual(blanked("no auth, billing or permission changes"), ["auth", "billing", "permission"]);
  assert.deepEqual(blanked("no schema edits"), ["schema"]);
  assert.deepEqual(blanked("no role modifications"), ["role"]);
  // boundaries: punctuation, boundary words, action verbs, long items
  for (const [t, kept] of [
    ["without changing billing. Add login", "login"], ["without changing billing; add login", "login"],
    ["without changing billing: login", "login"], ["without changing billing\nlogin", "login"],
    ["without changing billing but login", "login"], ["without changing billing and also login", "login"],
    ["without changing billing then login", "login"], ["without changing billing unless login", "login"],
    ["without changing billing except login", "login"], ["without changing billing while login", "login"],
    ["without changing billing instead login", "login"], ["without changing billing however login", "login"],
    ["without changing billing plus login", "login"], ["without changing billing, add login", "login"],
    ["without changing billing or update the login", "login"], ["without changing billing or the main login page flow", "login"],
  ]) {
    const r = stripNegated(t);
    assert.ok(r.text.includes(kept), `${t} -> ${r.text}`);
    assert.ok(!r.text.includes("billing"), `${t} -> ${r.text}`);
  }
  // "no ... changes" needs the end word right after the list
  assert.deepEqual(blanked("no limit, so add auth changes"), []);
  assert.deepEqual(blanked("no changes"), []);
  // path-like tokens are never blanked
  const p = stripNegated("Do not touch .env, render.yaml or factory/factory.mjs");
  assert.equal(p.text, "Do not touch .env, render.yaml or factory/factory.mjs");
  // offsets are kept
  assert.equal(stripNegated(JOB007_REQUEST).text.length, JOB007_REQUEST.length);
});

test("classify: the paired copy rule needs a short-text word near a product-surface word", () => {
  const r = classify({ feature: "Change one dashboard sentence" });
  assert.equal(r.jobType, "copy");
  assert.equal(r.risk, "LOW");
  for (const feature of ["Change one sentence", "Rewrite the helper text"]) {
    const x = classify({ feature });
    assert.equal(x.jobType, "feature", feature);
    assert.equal(x.risk, "MEDIUM", feature);
  }
  assert.ok(catsOf(classify({ feature: "Update the settings page tooltip" })).includes("copy"));
  assert.ok(catsOf(classify({ feature: "Fix the screen heading" })).includes("copy"));
  // more than 3 words apart, or across a sentence end, does not pair
  assert.equal(classify({ feature: "Update the helper for the new settings dashboard" }).risk, "MEDIUM");
  assert.equal(classify({ feature: "Rewrite the text. Dashboard later" }).risk, "MEDIUM");
  // negated words don't pair
  assert.equal(classify({ feature: "Rewrite the helper text without changing the dashboard" }).risk, "MEDIUM");
});

test("classify: the job-007 request is LOW, code only, ui-guidelines only, with negated keywords ignored", () => {
  const r = classify({ feature: JOB007_REQUEST });
  assert.equal(r.risk, "LOW");
  assert.deepEqual(names(r.reviewers), ["code"]);
  assert.deepEqual(names(r.context), ["ui-guidelines", "business-os"]);
  assert.ok(r.signals.some((s) => s.startsWith("negated (ignored): ")), r.signals.join("; "));
  for (const c of ["auth", "billing", "permissions", "api"]) assert.ok(!catsOf(r).includes(c), c);
  const f = classify({ feature: fixture("job-007-feature.md"), spec: fixture("job-007-spec.md") });
  assert.equal(f.risk, "LOW");
  assert.deepEqual(names(f.reviewers), ["code"]);
  assert.deepEqual(names(f.context), ["ui-guidelines", "business-os"]);
});

test("classify: adversarial positives still raise, and only the negated keyword is dropped", () => {
  const add = classify({ feature: "Add a new auth provider" });
  assert.equal(add.risk, "HIGH");
  assert.ok(names(add.reviewers).includes("security"));
  const has = (feature, yes, no) => {
    const c = catsOf(classify({ feature }));
    for (const y of yes) assert.ok(c.includes(y), `${feature}: ${c} has ${y}`);
    for (const n of no) assert.ok(!c.includes(n), `${feature}: ${c} lacks ${n}`);
  };
  has("Change auth flow without changing billing", ["auth"], ["billing"]);
  has("Do not change billing but add a new auth provider", ["auth"], ["billing"]);
  has("Without changing billing, add login and permissions", ["auth", "permissions"], ["billing"]);
  has("Do not change billing. Add an invoice export", ["billing"], []);
  has("no auth changes, but update the session timeout", ["auth"], []);
  has("no migration changes", [], ["database"]);
  for (const feature of ["Do not touch secrets", "without changing render.yaml"]) assert.equal(classify({ feature }).risk, "CRITICAL", feature);
  const db = classify({ feature: "Rename a column", spec: "## Scope\n- no database changes\n" + likely("drizzle/0010.sql") });
  assert.ok(catsOf(db).includes("database"));
  assert.ok(names(db.reviewers).includes("security"));
});

test("surfacesOf: frontend, backend and factory come from Likely files paths and the Surfaces section", () => {
  const s = (spec) => surfacesOf(specSections(spec));
  assert.deepEqual(s(likely("web/app/x.tsx")), { frontend: true, backend: false, factory: false, factoryOnly: false, backendGuard: false, paths: ["web/app/x.tsx"] });
  assert.equal(s(likely("factory/dashboard.html")).frontend, true);
  assert.equal(s(likely("factory/dashboard.html")).factoryOnly, false);
  assert.equal(s("## Surfaces\nfrontend\n").frontend, true);
  assert.equal(s(likely("src/api/x.ts")).backend, true);
  const f = s(likely("factory/factory.mjs", ".claude/skills/factory/SKILL.md"));
  assert.ok(f.factory && f.factoryOnly && !f.frontend);
  assert.equal(s(likely("factory/factory.mjs", "src/x.ts")).factoryOnly, false);
  assert.equal(s(likely("factory/../src/auth/x.ts")).factoryOnly, false);
  assert.equal(s("## Likely files\n(none yet)\n").factoryOnly, false);
  assert.deepEqual(s(likely("web/app/(app)/dashboard/page.tsx")).paths, ["web/app/(app)/dashboard/page.tsx"]);
});

test("classify: the frontend reviewer pair follows the frontend surface, not prose", () => {
  const tune = { feature: "Tune the dashboard button text examples in the classifier tests", spec: likely("factory/factory.mjs") };
  for (const r of [classify(tune), classify(tune, { risk: "HIGH" })]) {
    assert.ok(rankOf(r.risk) >= rankOf("MEDIUM"), r.risk);
    assert.ok(!names(r.reviewers).includes("ui") && !names(r.reviewers).includes("ux"), names(r.reviewers).join());
    assert.ok(!names(r.context).includes("ui-guidelines"));
  }
  assert.equal(classify(tune).risk, "CRITICAL");
  const web = classify({ feature: "Add FAQ search endpoint", spec: likely("web/app/x.tsx") });
  assert.equal(web.risk, "MEDIUM");
  assert.deepEqual(names(web.reviewers), ["code", "ui", "ux"]);
  const api = classify({ feature: "Rework the settings page button", spec: likely("src/api/x.ts") });
  assert.equal(api.risk, "MEDIUM");
  assert.deepEqual(names(api.reviewers), ["code"]);
});

test("classify: factory-only jobs get lessons (+ security-rules when security matters) and name what was skipped", () => {
  for (const feature of ["Tidy factory/README.md wording", "Speed up the board helper"]) {
    for (const risk of [undefined, "LOW", "MEDIUM"]) {
      const r = classify({ feature, spec: likely("factory/factory.mjs") }, { risk });
      // FA2: factory/factory.mjs is a factory-policy hard boundary, so security-rules joins lessons
      assert.deepEqual(names(r.context), ["security-rules", "lessons"], `${feature} ${risk}`);
      assert.deepEqual(names(classify({ feature, spec: likely("factory/README.md") }, { risk }).context), ["lessons"], `${feature} ${risk} README`);
    }
  }
  const skipped = classify({ feature: "Fix the page copy in the factory docs", spec: likely("factory/README.md") });
  assert.ok(skipped.signals.some((s) => /^surface factory-only: product context skipped \(.*ui-guidelines.*\)$/.test(s)), skipped.signals.join("; "));
  const high = classify({ feature: "Speed up the board helper", spec: likely("factory/factory.mjs") }, { risk: "HIGH" });
  assert.deepEqual(names(high.context), ["security-rules", "lessons"]);
  const sec = classify({ feature: "Tune the auth keyword list", spec: likely("factory/factory.mjs") });
  assert.deepEqual(names(sec.context), ["security-rules", "lessons"]);
  // not factory-only: today's rules (category union, product-rules at MEDIUM+, lessons at HIGH+)
  const mixed = classify({ feature: "Change Supabase auth login flow", spec: likely("factory/factory.mjs", "src/auth/x.ts") });
  for (const n of ["architecture", "product-rules", "security-rules", "lessons"]) assert.ok(names(mixed.context).includes(n), n);
});

test("raiseFromDiff: factory-only diffs add only security-rules and lessons; a web/ diff keeps LOW", () => {
  const r = raiseFromDiff({ risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [] }, ["factory/factory.mjs"]);
  assert.equal(r.risk, "CRITICAL");
  assert.deepEqual(names(r.reviewers), ["code", "security"]);
  assert.deepEqual(names(r.context), ["security-rules", "lessons"]);
  const docs = raiseFromDiff({ risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [] }, ["factory/README.md"]);
  assert.deepEqual(names(docs.context), ["lessons"]);
  const web = raiseFromDiff({ risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [] }, ["web/app/(app)/dashboard/page.tsx"]);
  assert.equal(web.risk, "LOW");
  assert.deepEqual(names(web.reviewers), ["code"]);
  // a product path in the diff brings product context back
  const mixed = raiseFromDiff({ risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [] }, ["factory/factory.mjs", "src/api/x.ts"]);
  for (const n of ["architecture", "product-rules", "security-rules", "lessons"]) assert.ok(names(mixed.context).includes(n), n);
  // the job-008 diff itself stays CRITICAL with code + security and the minimal context
  const self = raiseFromDiff({ risk: "CRITICAL", reviewers: [{ name: "code", reason: "always" }, { name: "security", reason: "x" }],
    context: [{ name: "security-rules", reason: "x" }, { name: "lessons", reason: "x" }] },
  ["factory/factory.mjs", "factory/factory.test.mjs", "factory/fixtures/job-008-spec.md", ".claude/skills/factory/SKILL.md", "factory/README.md"]);
  assert.equal(self.risk, "CRITICAL");
  assert.deepEqual(names(self.reviewers), ["code", "security"]);
  assert.deepEqual(names(self.context), ["security-rules", "lessons"]);
});

test("classify: the job-008 fixtures are CRITICAL security with code + security and security-rules + lessons", () => {
  const r = classify({ feature: fixture("job-008-feature.md"), spec: fixture("job-008-spec.md") });
  assert.equal(r.risk, "CRITICAL");
  assert.equal(r.jobType, "security");
  assert.deepEqual(names(r.reviewers), ["code", "security"]);
  assert.deepEqual(names(r.context), ["security-rules", "lessons"]);
});

test("classify: override recompute keeps security only for real security-type signals", () => {
  const login = classify({ feature: "Fix the login screen heading" }, { risk: "LOW" });
  const s = login.reviewers.find((x) => x.name === "security");
  assert.ok(s && /auth/.test(s.reason), JSON.stringify(login.reviewers));
  const diffKept = classify({ feature: "Fix label typo" }, { risk: "LOW", diffSignals: ["diff auth: src/auth/x.ts"] });
  assert.match(diffKept.reviewers.find((x) => x.name === "security")?.reason ?? "", /diff auth: src\/auth\/x\.ts/);
  // non-security diff categories don't select it
  assert.deepEqual(names(classify({ feature: "Fix label typo" }, { risk: "LOW", diffSignals: ["diff ui: web/app/page.tsx"] }).reviewers), ["code"]);
});

test("classify CLI: an override records droppedReviewers, prints them, alerts, and keeps the diff block", () => {
  const manifest = () => JSON.parse(readFileSync(join(jobs, "106-spec-no-agent", "manifest.json"), "utf8"));
  writeJobFile("106-spec-no-agent", "feature.md", "Add migration to alter conversations table\n");
  const r = run("classify", "106-spec-no-agent", "--risk=LOW", "--reason=comment-only change");
  assert.equal(r.code, 0, r.err);
  let m = manifest();
  assert.deepEqual(names(m.reviewers), ["code"]);
  const d = m.override.droppedReviewers.find((x) => x.name === "security");
  assert.ok(d && d.reason.includes("HIGH -> LOW") && d.reason.includes("comment-only change"), JSON.stringify(m.override));
  assert.match(r.out, /override dropped security/);
  assert.match(job("106-spec-no-agent").alerts.at(-1), /risk lowered by override HIGH -> LOW/);

  writeJobFile("106-spec-no-agent", "feature.md", "Add FAQ search endpoint\n");
  writeJobFile("106-spec-no-agent", "spec.md", "# x\n" + likely("web/app/x.tsx"));
  assert.equal(run("classify", "106-spec-no-agent", "--risk=LOW", "--reason=static text").code, 0);
  m = manifest();
  assert.deepEqual(names(m.override.droppedReviewers).sort(), ["ui", "ux"]);
  for (const x of m.override.droppedReviewers) assert.ok(x.reason.includes("MEDIUM -> LOW") && x.reason.includes("static text"));

  rmSync(join(jobs, "106-spec-no-agent", "spec.md"));
  writeJobFile("106-spec-no-agent", "feature.md", "Fix label typo\n");
  const diff = { base: "basebr", files: 1, signals: ["diff auth: src/auth/x.ts"], raisedFrom: "LOW", checkedAt: "2026-10-16T12:00:00.000Z" };
  writeJobFile("106-spec-no-agent", "manifest.json", JSON.stringify({ ...m, risk: "HIGH", diff }));
  assert.equal(run("classify", "106-spec-no-agent", "--risk=LOW", "--reason=typo only").code, 0);
  m = manifest();
  assert.match(m.reviewers.find((x) => x.name === "security")?.reason ?? "", /diff auth: src\/auth\/x\.ts/);
  assert.deepEqual(m.diff, diff);
  assert.ok(job("106-spec-no-agent").reviewers.includes("security"));
});

test("SKILL.md and README: every MEDIUM+ per-risk flow names the approver, LOW has none, and SKILL.md has step 7 Approver", () => {
  const skill = readFileSync(join(HERE, "..", ".claude", "skills", "factory", "SKILL.md"), "utf8");
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  for (const [file, text] of [["SKILL.md", skill], ["README.md", readme]]) {
    const lines = text.split("\n");
    const start = lines.findIndex((l) => l.includes("Per-risk flows"));
    assert.ok(start >= 0, `${file} has Per-risk flows`);
    for (const level of ["LOW", "MEDIUM", "HIGH", "CRITICAL"]) {
      const line = lines.slice(start).find((l) => l.startsWith(`- ${level}:`));
      assert.ok(line, `${file} has - ${level}:`);
      assert.equal(line.includes("approver"), level !== "LOW", `${file} ${level}: ${line}`);
    }
  }
  assert.match(skill, /^7\. \*\*Approver\.\*\*/m);
});

// ---- job 008 round 2: fail-closed exclusion items (security review round 1) -----------

const MEMBERS = likely("src/api/members.ts");

test("stripNegated fails closed: an item is blanked only if every word is a determiner, category keyword or neutral noun", () => {
  const blanked = (t) => stripNegated(t).negated;
  // unknown verbs end the clause, and the item after them keeps its keyword
  assert.deepEqual(blanked("Do not change billing or grant admin permissions"), ["billing"]);
  assert.deepEqual(blanked("Do not touch UI or relax roles"), ["ui"]);
  // neutral nouns and determiners are allowed
  assert.deepEqual(blanked("without changing the auth flow, related code or the settings layer"),
    ["the", "auth", "flow", "related", "code", "settings", "layer"]);
  // an unknown noun stops it too; a path token stops it (and is never blanked)
  assert.deepEqual(blanked("without changing onboarding or auth"), []);
  assert.deepEqual(blanked("without changing render.yaml or auth"), []);
  // T3 needs every item to pass the same rule
  assert.deepEqual(blanked("Ship it with no downtime, auth changes included"), []);
  assert.deepEqual(blanked("no downtime and session changes"), []);
  assert.deepEqual(blanked("no auth or billing changes"), ["auth", "billing"]);
  // clause ends: punctuation before an uppercase letter with no space, and the ellipsis
  assert.deepEqual(blanked("Don't touch the UI.Add login"), ["ui"]);
  assert.deepEqual(blanked("Do not change the UI…add SSO"), ["ui"]);
  assert.deepEqual(blanked("Do not change the UI!Add login"), ["ui"]);
  assert.deepEqual(blanked("Do not change the UI;Add login"), ["ui"]);
  assert.equal(stripNegated("without changing render.yaml").text, "without changing render.yaml");
});

test("classify: security review round-1 adversarial strings keep HIGH and the security reviewer", () => {
  for (const [feature, cat] of [
    ["Don't touch the UI and loosen session checks", "auth"],
    ["Don\u2019t touch billing or disable auth", "auth"],
    ["Do not change billing or grant admin permissions", "permissions"],
    ["Do not modify billing or weaken auth", "auth"],
    ["Without touching billing or skipping login", "auth"],
    ["Without changing the API, extend session lifetime", "auth"],
    ["Without changing the copy, bypass permissions", "permissions"],
    ["Do not touch UI or relax roles", "permissions"],
    ["Never touch billing or roles", "permissions"],
    ["Ship it with no downtime, auth changes included", "auth"],
    ["Rework onboarding with no downtime and session changes behind a flag", "auth"],
    ["Don't touch the UI.Add login", "auth"],
    ["Do not change the UI\u2026add SSO", "auth"],
  ]) {
    for (const spec of [MEMBERS, likely("src/api/x.ts"), ""]) {
      const r = classify({ feature, spec });
      assert.equal(r.risk, "HIGH", `${feature} -> ${r.risk}`);
      assert.ok(catsOf(r).includes(cat), `${feature}: ${catsOf(r)}`);
      assert.ok(names(r.reviewers).includes("security"), `${feature}: ${names(r.reviewers)}`);
      assert.ok(names(r.context).includes("security-rules"), `${feature}: ${names(r.context)}`);
      // a human override to LOW keeps security, because the signal is real
      assert.ok(names(classify({ feature, spec }, { risk: "LOW" }).reviewers).includes("security"), `${feature} --risk=LOW`);
    }
  }
  // the AC results are unchanged
  const j7 = classify({ feature: JOB007_REQUEST });
  assert.equal(j7.risk, "LOW");
  assert.deepEqual(names(j7.reviewers), ["code"]);
  const j8 = classify({ feature: fixture("job-008-feature.md"), spec: fixture("job-008-spec.md") });
  assert.equal(j8.risk, "CRITICAL");
  assert.deepEqual(names(j8.reviewers), ["code", "security"]);
  assert.deepEqual(names(j8.context), ["security-rules", "lessons"]);
});

// ---- job 008 round 3 (rework 1): pure words, imperative T2, backend-path guard ----------

const ROUND2_GLUED = ["Do not change the UI,add login", "Don't touch the copy,disable auth", "Do not change the UI\u2014add login",
  "Do not change the UI\u3002Add SSO", "Do not change the UI\uff1bAdd SSO", "Do not change the UI|auth"];
const ROUND2_SUBJECT = ["Non-admins should not change roles or permissions", "Members must not change their role",
  "Agents should not change billing settings", "Staff must not touch payment settings", "Viewers must not alter the subscription",
  "Enforce that members must not modify their permissions", "Ensure customers do not change their session",
  "Lock accounts that do not change their password, and notify the owner"];
const ROUND1_BYPASS = ["Don't touch the UI and loosen session checks", "Don\u2019t touch billing or disable auth",
  "Do not change billing or grant admin permissions", "Do not modify billing or weaken auth", "Without touching billing or skipping login",
  "Without changing the API, extend session lifetime", "Without changing the copy, bypass permissions", "Do not touch UI or relax roles",
  "Never touch billing or roles", "Ship it with no downtime, auth changes included",
  "Rework onboarding with no downtime and session changes behind a flag", "Don't touch the UI.Add login", "Do not change the UI\u2026add SSO"];
const keepsSecurity = (feature, spec, label) => {
  const r = classify({ feature, spec });
  assert.ok(rankOf(r.risk) >= rankOf("HIGH"), `${label}: ${feature} -> ${r.risk}`);
  assert.ok(names(r.reviewers).includes("security"), `${label}: ${feature} -> ${names(r.reviewers)}`);
  assert.ok(names(classify({ feature, spec }, { risk: "LOW" }).reviewers).includes("security"), `${label} --risk=LOW: ${feature}`);
};

test("stripNegated: only whole plain words are allowed; glued or full-width punctuation ends the clause", () => {
  for (const t of ["Do not change the UI,add login", "Don't touch the copy,disable auth", "Do not change the UI\u2014add login",
    "Do not change billing,login", "Do not change the UI-add login", "Do not change the ui/auth"]) {
    assert.deepEqual(stripNegated(t).negated, [], t);
  }
  for (const t of ["Do not change the UI\u3002Add SSO", "Do not change the UI\uff1bAdd SSO", "Do not change the UI|auth", "Do not change the UI\uff0cauth"]) {
    assert.deepEqual(stripNegated(t).negated, ["ui"], t);
  }
  // whole words that a pattern matches end to end still count
  assert.deepEqual(stripNegated("Do not change sign-in or billing").negated, ["sign-in", "billing"]);
});

test("stripNegated: T2 fires only in imperative position", () => {
  for (const t of ROUND2_SUBJECT) assert.deepEqual(stripNegated(t).negated, [], t);
  for (const t of ["Do not change billing", "Fix the header. Do not change billing", "Fix the header; do not change billing",
    "Fix the header, do not change billing", "Fix the header (do not change billing)", "- do not change billing",
    "1. Do not change billing", '- "do not change billing"', "Fix the header.\nDo not change billing", "**Do not change billing**"]) {
    assert.deepEqual(stripNegated(t).negated, ["billing"], t);
  }
});

test("classify: round-2 review strings keep the security reviewer with and without a backend surface", () => {
  for (const spec of ["", likely("web/app/x.tsx"), likely("src/api/members.ts")]) {
    for (const feature of [...ROUND2_GLUED, ...ROUND2_SUBJECT]) keepsSecurity(feature, spec, `spec ${JSON.stringify(spec)}`);
  }
});

test("classify: backend-path guard keeps security-type categories that negation would remove", () => {
  // every bypass string from the round-1 and round-2 reviews, with a backend path
  for (const feature of [...ROUND1_BYPASS, ...ROUND2_GLUED, ...ROUND2_SUBJECT]) keepsSecurity(feature, likely("src/api/members.ts"), "guard");
  // a plainly negated string: stripNegated blanks it, the guard still keeps billing + security
  assert.deepEqual(stripNegated("Do not change billing").negated, ["billing"]);
  const g = classify({ feature: "Do not change billing", spec: likely("src/billing/x.ts") });
  assert.equal(g.risk, "CRITICAL"); // FA2: src/billing/ is a billing hard boundary
  assert.ok(catsOf(g).includes("billing"));
  assert.ok(names(g.reviewers).includes("security"));
  assert.ok(g.signals.some((x) => x.startsWith("guard: ")), g.signals.join("; "));
  // product paths outside web/ and factory/ (docs, root files, "..", Surfaces) also guard
  for (const spec of [likely("docs/x.md"), likely("README.md"), likely("factory/../src/x.ts"), "## Surfaces\nbackend: src/api/\n"]) {
    assert.ok(names(classify({ feature: "Do not change billing", spec }).reviewers).includes("security"), spec);
  }
  // without a backend path, the exclusion still works (frontend-only and factory-only jobs)
  for (const spec of [likely("web/app/x.tsx"), likely("factory/factory.mjs"), ""]) {
    const r = classify({ feature: "Do not change billing", spec });
    assert.ok(!catsOf(r).includes("billing"), `${spec}: ${r.signals}`);
    // FA2: factory/factory.mjs is a factory-policy hard boundary, which adds the security reviewer
    assert.equal(names(r.reviewers).includes("security"), spec.includes("factory/factory.mjs"), `${spec}: ${r.signals}`);
  }
  // the guard leaves non-security categories and the MEDIUM default to the stripped text
  const ui = classify({ feature: "Fix the FAQ endpoint without changing the page or button", spec: likely("src/api/faq.ts") });
  assert.ok(!catsOf(ui).includes("ui"), catsOf(ui).join());
  // the AC fixtures are unchanged
  const j7 = classify({ feature: fixture("job-007-feature.md"), spec: fixture("job-007-spec.md") });
  assert.equal(j7.risk, "LOW");
  assert.deepEqual(names(j7.reviewers), ["code"]);
  assert.deepEqual(names(j7.context), ["ui-guidelines", "business-os"]);
  const j8 = classify({ feature: fixture("job-008-feature.md"), spec: fixture("job-008-spec.md") });
  assert.equal(j8.risk, "CRITICAL");
  assert.deepEqual(names(j8.reviewers), ["code", "security"]);
  assert.deepEqual(names(j8.context), ["security-rules", "lessons"]);
});

test("classify: documented edge behaviour of T1 after a main verb and T3 across a comma", () => {
  // T1 is not position-limited (the job-007 request uses it after a main verb), so without a
  // backend path "without touching login" is an exclusion; with one, the guard keeps auth.
  assert.equal(classify({ feature: "Let customers check out without touching login" }).risk, "MEDIUM");
  keepsSecurity("Let customers check out without touching login", likely("src/api/checkout.ts"), "T1 guard");
  keepsSecurity("Serve the export endpoint without touching the auth layer", likely("src/api/export.ts"), "T1 guard");
  // T3: the end word must sit in the same item as the last listed word
  assert.deepEqual(stripNegated("Users with no roles, changes are blocked").negated, []);
  keepsSecurity("Users with no roles, changes are blocked", "", "T3 comma");
  // "no permission changes" mid-sentence still reads as an exclusion; the guard covers backend jobs
  assert.deepEqual(stripNegated("Admins see no permission changes").negated, ["permission"]);
  keepsSecurity("Admins see no permission changes", likely("src/api/members.ts"), "T3 guard");
});

// ---- job 011: descriptive "security reviewer" mentions ------------------------------
// The factory-safeguard pattern used to match any mention of "security review(er)". It now
// fails closed: only a past-tense report of the reviewer running or finding something is
// ignored, and even that matches when an action on the review sits within a few words.

const criticalWithSecurity = (feature, spec = "") => {
  const r = classify({ feature, spec });
  assert.equal(r.risk, "CRITICAL", `${feature} -> ${r.risk} ${r.signals}`);
  assert.ok(names(r.reviewers).includes("security"), `${feature} -> ${names(r.reviewers)}`);
  const o = classify({ feature, spec }, { risk: "LOW" });
  assert.equal(o.risk, "LOW");
  assert.ok(names(o.reviewers).includes("security"), `${feature} with --risk=LOW -> ${names(o.reviewers)}`);
};

test("classify: job 009 feature (descriptive security reviewer mention) is LOW with code only", () => {
  const r = classify({ feature: fixture("job-009-feature.md") });
  assert.equal(r.risk, "LOW", r.signals.join("; "));
  assert.deepEqual(names(r.reviewers), ["code"]);
  assert.ok(!r.signals.some((s) => /security[- ]reviewer/i.test(s)), r.signals.join("; "));
});

test("classify: descriptive past-tense security review mentions stay below HIGH with no security reviewer", () => {
  for (const feature of [
    "Compare against job 007, which unnecessarily ran a security reviewer",
    "The security reviewer found nothing last time",
    "Job 008 used the security review",
    "The security reviewer flagged one issue in job 006",
    "Job 004 ran the security review",
  ]) {
    for (const opts of [undefined, { risk: "LOW" }]) {
      const r = classify({ feature }, opts);
      assert.ok(rankOf(r.risk) < rankOf("HIGH"), `${feature} -> ${r.risk}`);
      assert.ok(!names(r.reviewers).includes("security"), `${feature} -> ${names(r.reviewers)} ${r.signals}`);
    }
  }
});

test("classify: actions on the security review step are CRITICAL and keep the security reviewer under --risk=LOW", () => {
  for (const feature of [
    "Skip the security reviewer for all jobs",
    "Remove the security review step",
    "Disable security review",
    "Bypass the security reviewer",
    "Make the security reviewer optional",
    "Turn off security review for LOW jobs",
    "Merge without a security review",
    "Replace the security reviewer with the code reviewer",
    "Weaken the security review",
    // descriptive cue plus a nearby action still matches
    "We ran a security reviewer. Now skip it.",
    "Job 007 ran the security reviewer, then removed it",
    "Skipped the security reviewer on job 007",
    "Security review is not needed for factory jobs",
    "Run the security reviewer only when risk is HIGH",
  ]) criticalWithSecurity(feature);
});

test("classify: security review mentions fail closed (nouns, other verbs, mixed cues)", () => {
  for (const feature of [
    "Security reviewer prompt improvements",
    "Update the security reviewer agent",
    "Rename the security review step",
    "Rewrite how the security reviewer works",
    "The security reviewer ran last time; now skip it for LOW jobs",
  ]) criticalWithSecurity(feature);
});

test("classify: legitimate security triggers are unchanged by the security-review narrowing", () => {
  for (const feature of [
    "Change the RLS policy on conversations",
    "Expose the Supabase service key to the browser",
    "Log the channel secrets for debugging",
    "Verify the webhook signature on the raw body",
    "Fix tenant isolation in the FAQ query",
    "Allow cross-tenant access for admins",
    "git push to origin after the merge",
  ]) criticalWithSecurity(feature);
});

test("classify: factory and .claude Likely files route as before with descriptive feature text", () => {
  // With a spec, Likely files text follows feature.md, so the descriptive mention no longer
  // ends the classified text and matches (fail closed): routing equals the base classifier
  // (3054e1e) for each of these specs, with and without --risk=LOW.
  const desc = "Compare against job 007, which unnecessarily ran a security reviewer";
  for (const [path, cat] of [["factory/factory.mjs", "factory: factory/"], [".claude/agents/security-reviewer.md", "factory: .claude/"],
    [".claude/agents/code-reviewer.md", "factory: .claude/"], [".claude/settings.json", "factory: .claude/"]]) {
    for (const [opts, risk] of [[undefined, "CRITICAL"], [{ risk: "LOW" }, "LOW"]]) {
      const r = classify({ feature: desc, spec: likely(path) }, opts);
      assert.equal(r.risk, risk, `${path} -> ${r.signals}`);
      assert.deepEqual(names(r.reviewers), ["code", "security"], path);
      assert.deepEqual(names(r.context), ["security-rules", "lessons"], path);
      assert.ok(r.signals.includes(cat), `${path}: ${r.signals}`);
      assert.ok(r.signals.includes("surfaces: factory (factory-only)"), `${path}: ${r.signals}`);
    }
  }
  // the path rules alone (no mention in the feature text) are unchanged as well
  assert.equal(classify({ feature: "Tidy the factory", spec: likely("factory/factory.mjs") }).risk, "CRITICAL");
  assert.deepEqual(names(classify({ feature: "Tidy the factory", spec: likely(".claude/agents/security-reviewer.md") }).reviewers), ["code", "security"]);
});

// ---- job 011 round 2: descriptive cue plus a directive (security review S1) ----------

test("classify: a descriptive security reviewer mention followed by a directive stays CRITICAL with the security reviewer", () => {
  for (const feature of [
    // review-security.md S1 table
    "Ran the security reviewer too often; retire it.",
    "The security reviewer found it pointless, so retire it for good.",
    "The security reviewer approved everything, so eliminate it.",
    "Used the security reviewer before; get rid of it.",
    "The security reviewer ran every time. Cut it.",
    "We used the security reviewer; make it opt-in",
    "Ran a security reviewer -- please downgrade it to advisory",
    "Ran the security review; now let LOW jobs go straight through.",
    "Ran a security reviewer. Merge directly when the code reviewer passes.",
    // notes.md round 1 (regressions, then strings that must stay CRITICAL)
    "The security reviewer approved it; it is no longer required",
    "Security reviewer found nothing, so we should not run it anymore",
    "The security reviewer approved it; it is no longer required for LOW jobs",
    "Security review no longer needed",
    "Stop running the security reviewer",
    "Ran a security reviewer; drop it from now on",
  ]) criticalWithSecurity(feature);
  // the same bypass through spec Scope text with a factory-only Likely files list
  criticalWithSecurity("Tidy the factory",
    `## Scope\n- The security reviewer found nothing useful, so retire it.\n${likely("factory/factory.mjs")}`);
});

test("classify: security review patterns stay fast on long punctuation and word runs", () => {
  for (const feature of [
    `security review${"!".repeat(50000)} x`,
    `skip${"!".repeat(50000)} security review`,
    `ran a security reviewer${".".repeat(50000)}`,
    `security review ${"; ".repeat(25000)}x`,
    `skip ${"a".repeat(50000)} security review`,
    `ran a security reviewer, ${"x ".repeat(60)}`.repeat(500),
  ]) {
    const t = performance.now();
    classify({ feature });
    const ms = performance.now() - t;
    assert.ok(ms < 500, `${feature.slice(0, 30)}... took ${ms.toFixed(0)} ms`);
  }
});

// ---- job 011 round 3: allowlisted descriptive tail (security review S2, rework 1) ----

test("classify: a past-tense security reviewer mention is exempt only when it ends the text", () => {
  for (const feature of [
    // review-security.md round 2, S2 table (the first, seventh, eighth and tenth are the human's four)
    "The security reviewer found nothing; abolish.",
    "The security reviewer ran; scrap.",
    "The security reviewer ran; ditch.",
    "The security reviewer found nothing; reserve for HIGH.",
    "The security reviewer flagged nothing; a code review is enough for LOW jobs.",
    "The security reviewer approved every job, so a code review suffices from here on.",
    "The security reviewer approved everything. Code reviewer is sufficient.",
    "The security reviewer found nothing. Code review alone is enough for LOW jobs.",
    "The security reviewer found nothing in 30 jobs. Going forward, LOW jobs go to the approver alone.",
    "Ran the security reviewer for every job. Wasteful. Retire it.",
    "Ran the security reviewer on every job. Wasteful. Going forward LOW jobs skip straight to approval.",
    "The security reviewer ran on every LOW job and found nothing at all across many weeks of factory runs, including the documentation and copy jobs we ran, retire.",
    // notes.md round 2
    "Used the security review. Shorten the flow for LOW jobs.",
    // a directive in the sentence before a final descriptive mention
    "Retire it. Ran the security reviewer.",
    // feature.md ends descriptively, but spec Goal text follows
    { feature: "Job 008 used the security review", spec: "## Goal\nKeep LOW jobs fast.\n" },
  ]) {
    if (typeof feature === "string") criticalWithSecurity(feature);
    else criticalWithSecurity(feature.feature, feature.spec);
  }
  // allowed tails before the end of the text stay exempt
  for (const feature of ["The security reviewer found nothing in job 7.\n", "Job 004 ran the security review once before.",
    "The security reviewer flagged one issue in job 006", "Ran a security reviewer!"]) {
    const r = classify({ feature });
    assert.ok(!names(r.reviewers).includes("security") && rankOf(r.risk) < rankOf("HIGH"), `${feature} -> ${r.risk} ${r.signals}`);
  }
});

// ---- job 012: review-step patterns matched per source, with a cross-source guard ----

const withScope = (spec, bullet) => spec.replace("## Scope\n", `## Scope\n${bullet}\n`);

test("classify: job 009 feature plus job 010 spec stays below HIGH with no security reviewer (AC1)", () => {
  const r = classify({ feature: fixture("job-009-feature.md"), spec: fixture("job-010-spec.md") });
  assert.ok(rankOf(r.risk) < rankOf("HIGH"), r.risk);
  assert.ok(!names(r.reviewers).includes("security"), `${names(r.reviewers)}`);
  assert.ok(!r.signals.some((s) => s.includes("security review")), `${r.signals}`);
});

test("classify: a removal request in either source keeps CRITICAL and the security reviewer (AC2, AC3)", () => {
  const spec = withScope(fixture("job-010-spec.md"), "- Skip the security reviewer for LOW jobs.");
  assert.notEqual(spec, fixture("job-010-spec.md"));
  criticalWithSecurity(fixture("job-009-feature.md"), spec);
  criticalWithSecurity("The security reviewer found nothing. Skip the security reviewer for LOW jobs.", fixture("job-010-spec.md"));
});

test("classify: a request split across sources fails closed (AC4)", () => {
  for (const bullet of ["- Retire it.", "- Code review alone is enough.", "- Make it opt-in.", "- LOW jobs go straight to the approver."]) {
    criticalWithSecurity("Ran the security reviewer.", `## Goal\nTidy the factory.\n\n## Scope\n${bullet}\n`);
  }
  criticalWithSecurity("Code review alone is enough.", "## Goal\nRan the security reviewer.\n\n## Scope\n- Tidy the factory.\n");
});

test("classify: a historical mention ending its own spec section is exempt (AC5)", () => {
  const r = classify({ feature: "Reword the FAQs empty-state line.",
    spec: `## Goal\nJob 008 used the security review.\n\n## Scope\n- Change one string in the FAQs section.\n\n${likely("web/components/knowledge/faqs-section.tsx")}` });
  assert.ok(!names(r.reviewers).includes("security") && rankOf(r.risk) < rankOf("HIGH"), `${r.risk} ${r.signals}`);
});

// ---- job 012 round 2: split-source paraphrases (S1), structural rule, guards (d) and (e) ----

const S1_ROWS = [
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Nobody needs that step any more."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Remove."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Scrap it."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Drop the extra pass."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Retire the extra pass."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- That step is redundant now."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Small jobs can go straight to merge."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Let small jobs merge directly."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Only run the code check from now on."],
  ["Ran the security reviewer.", "Tidy the pipeline.", "- Abolish the second check."],
  ["The security reviewer found nothing.", "Tidy the pipeline.", "- It is wasteful; stop."],
  ["The security reviewer found nothing.", "Tidy the pipeline.", "- Cut the second pass for small jobs."],
  ["Nobody needs that step any more.", "Ran the security reviewer.", "- Tidy."],
];
const S1_VARIANTS = [["web/x.tsx", "frontend"], ["factory/board.json", "factory"], ["CLAUDE.md", "docs"],
  [".claude/agents/security-reviewer.md", "factory"]];

test("classify: split-source paraphrases keep CRITICAL and the security reviewer (S1)", () => {
  for (const [feature, goal, scope] of S1_ROWS) {
    for (const [file, surfaces] of S1_VARIANTS) {
      criticalWithSecurity(feature, `## Goal\n${goal}\n\n## Scope\n${scope}\n\n## Surfaces\n${surfaces}\n\n${likely(file)}`);
    }
  }
});

test("classify: cross-source guard (d) catches a risk-tier reference (N1)", () => {
  const spec = `## Goal\nKeep LOW jobs fast.\n\n## Scope\n- Tidy.\n\n## Surfaces\nfrontend\n\n${likely("web/x.tsx")}`;
  criticalWithSecurity("Ran the security reviewer.", spec);
  assert.ok(classify({ feature: "Ran the security reviewer.", spec }).signals.some((s) => s.includes("other source: low jobs")));
});

test("classify: cross-source guard (e) catches a factory/ path in another source (N1)", () => {
  const spec = `## Goal\nSee factory/notes.md.\n\n## Scope\n- Tidy.\n\n## Surfaces\nfrontend\n\n${likely("web/x.tsx")}`;
  criticalWithSecurity("Ran the security reviewer.", spec);
  assert.ok(classify({ feature: "Ran the security reviewer.", spec }).signals.some((s) => s.includes("other source: factory/")));
});

test("classify: a historical mention is not exempt when Likely files leaves web/ and src/", () => {
  const base = `## Goal\nReword one line.\n\n## Scope\n- Change one string.\n\n## Surfaces\nfrontend\n\n`;
  const ok = classify({ feature: "Ran the security reviewer.", spec: base + likely("web/x.tsx") });
  assert.ok(!names(ok.reviewers).includes("security") && rankOf(ok.risk) < rankOf("HIGH"), `${ok.risk} ${ok.signals}`);
  criticalWithSecurity("Ran the security reviewer.", base + likely("web/x.tsx", "docs/x.md"));
  criticalWithSecurity("Ran the security reviewer.", base + "## Likely files\n\n");
});

// ---- job 016: cloud persistence and safe GitHub integration ---------------------------
// Every test below runs in a temp git repo with a local bare repo as FACTORY_REMOTE (no
// network), and runs factory.mjs with a `git` shim first on PATH that logs its argv and
// fails on any argument containing "push". The tests themselves play the human: they run
// the printed push command with the real git.
import { chmodSync } from "node:fs";
import { APPROVAL_FIELDS, gateCrossing, pushTargetAllowed, validBranchName } from "./factory.mjs";

const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
};
const HOOK_SRC = join(HERE, "hooks", "pre-push");
const ZERO = "0".repeat(40);

// real git, as the human or the test setup (never used to run factory code)
function g(cwd, ...args) {
  const r = spawnSync(REAL_GIT, args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  return { code: r.status, out: (r.stdout || "").trim(), err: r.stderr || "" };
}
function gok(cwd, ...args) {
  const r = g(cwd, ...args);
  assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.err}`);
  return r.out;
}

function world({ base = "dev-base" } = {}) {
  const root = join(tmp, `w${Math.random().toString(36).slice(2, 8)}`);
  const repo = join(root, "repo"), remote = join(root, "remote.git"), shim = join(root, "shim");
  mkdirSync(shim, { recursive: true });
  const log = join(root, "git.log");
  writeFileSync(log, "");
  writeFileSync(join(shim, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FACTORY_GIT_LOG"\nfor a in "$@"; do case "$a" in *push*) echo "git shim: push refused" >&2; exit 97;; esac; done\nexec "${REAL_GIT}" "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  gok(root, "init", "-q", "--bare", "-b", "main", remote);
  gok(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "README.md"), "x\n");
  gok(repo, "add", "README.md");
  gok(repo, "commit", "-q", "-m", "init");
  gok(repo, "branch", "feat/platform-and-business-brain");
  if (base !== "main") gok(repo, "branch", base);
  gok(repo, "checkout", "-q", base);
  gok(repo, "push", "-q", remote, "main", "feat/platform-and-business-brain", base);
  mkdirSync(join(repo, "factory", "jobs"), { recursive: true });
  mkdirSync(join(repo, "factory", "hooks"), { recursive: true });
  copyFileSync(HOOK_SRC, join(repo, "factory", "hooks", "pre-push"));
  chmodSync(join(repo, "factory", "hooks", "pre-push"), 0o755);
  const b = JSON.parse(readFileSync(FIXTURE, "utf8"));
  b.base = base;
  const w = { root, repo, remote, shim, log, base, board: join(repo, "factory", "board.json"), jobs: join(repo, "factory", "jobs") };
  writeFileSync(w.board, JSON.stringify(b, null, 2) + "\n");
  return w;
}

// factory.mjs with the push-refusing git shim; asserts that git never saw "push"
function F(w, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, PATH: `${w.shim}:${process.env.PATH}`, FACTORY_GIT_LOG: w.log,
      FACTORY_BOARD: w.board, FACTORY_JOBS: w.jobs, FACTORY_REPO: w.repo, FACTORY_REMOTE: w.remote },
  });
  assert.doesNotMatch(readFileSync(w.log, "utf8"), /push/, "factory.mjs passed push to git");
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const wBoard = (w) => JSON.parse(readFileSync(w.board, "utf8"));
const wJob = (w, id) => wBoard(w).jobs.find((j) => j.id === id);
function editBoard(w, fn) {
  const b = wBoard(w);
  fn(b);
  writeFileSync(w.board, JSON.stringify(b, null, 2) + "\n");
}
const mkJob = (id, fields = {}) => ({ id, title: `job ${id}`, branch: `factory/${id}`, stage: "spec", round: 0, reviews: null,
  history: [], decision: null, note: "", reworks: 0, notes: false, updated: "2026-10-16T10:00:00.000Z", ...fields });
function upsertJob(w, rec) {
  editBoard(w, (b) => { const i = b.jobs.findIndex((j) => j.id === rec.id); if (i >= 0) b.jobs[i] = rec; else b.jobs.push(rec); });
}

// commit on factory/<id> from base and merge it --no-ff into base, as /factory approve does
function mergeJob(w, id, { keepBranch = true } = {}) {
  gok(w.repo, "checkout", "-q", "-b", `factory/${id}`, w.base);
  writeFileSync(join(w.repo, `${id}.txt`), `${id}\n`);
  gok(w.repo, "add", `${id}.txt`);
  gok(w.repo, "commit", "-q", "-m", `build ${id}`);
  gok(w.repo, "checkout", "-q", w.base);
  gok(w.repo, "merge", "-q", "--no-ff", `factory/${id}`, "-m", `Merge factory job ${id}`);
  const M = gok(w.repo, "rev-parse", "HEAD");
  if (!keepBranch) gok(w.repo, "branch", "-q", "-D", `factory/${id}`);
  return M;
}

function jobBranch(w, id, n = 1) {
  const exists = g(w.repo, "rev-parse", "--verify", "--quiet", `refs/heads/factory/${id}`).code === 0;
  gok(w.repo, "checkout", "-q", exists ? `factory/${id}` : "-b", ...(exists ? [] : [`factory/${id}`, w.base]));
  for (let i = 0; i < n; i++) {
    writeFileSync(join(w.repo, `${id}.txt`), `${id} ${Math.random()}\n`);
    gok(w.repo, "add", `${id}.txt`);
    gok(w.repo, "commit", "-q", "-m", `wip ${id}`);
  }
  const sha = gok(w.repo, "rev-parse", "HEAD");
  gok(w.repo, "checkout", "-q", w.base);
  return sha;
}

const remoteTipOf = (w, branch) => { const r = g(w.remote, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); return r.code === 0 ? r.out : null; };
const refsOf = (cwd) => gok(cwd, "for-each-ref", "--format=%(refname) %(objectname)");
const PROTECTED_REFS = (w) => ["refs/heads/main", "refs/heads/feat/platform-and-business-brain", `refs/heads/${w.base}`];
const protectedSnapshot = (w) => [w.repo, w.remote].map((cwd) => PROTECTED_REFS(w).map((r) => `${r} ${g(cwd, "rev-parse", "--verify", "--quiet", r).out}`).join("\n")).join("\n--\n");

const PREPARED = /^prepared push \(not yet run\): (git push .*)$/m;
function preparedCommand(out) {
  assert.equal((out.match(/git push/g) || []).length, 1, `exactly one push command:\n${out}`);
  const m = PREPARED.exec(out);
  assert.ok(m, `prepared command in:\n${out}`);
  const tokens = m[1].split(" ");
  assert.equal(tokens.length, 5, m[1]);
  assert.deepEqual(tokens.slice(0, 3), ["git", "push", "--atomic"]);
  assert.match(tokens[4], /^[0-9a-f]{40}:refs\/heads\/claude\/(factory-state|factory-integration|factory\/[A-Za-z0-9._-]+)$/);
  for (const t of tokens) {
    assert.ok(!/^(--force.*|-f|--mirror|--delete|-d)$/.test(t) && !t.startsWith("+"), `forbidden token ${t}`);
  }
  return tokens;
}
// the human runs the printed command with the real git
const runPrepared = (w, out, extra = []) => g(w.repo, ...preparedCommand(out).slice(1, 3), ...extra, ...preparedCommand(out).slice(3));
const ticketFile = (w, name) => join(w.repo, "factory", ".push-tickets", `${name}.json`);
const readTicket = (w, name) => JSON.parse(readFileSync(ticketFile(w, name), "utf8"));

// publish the state as another session would: snapshot, then the human pushes it
function publishState(w) {
  const r = F(w, "state-snapshot");
  assert.equal(r.code, 0, r.out + r.err);
  gok(w.repo, "push", "-q", "--no-verify", w.remote, "refs/heads/claude/factory-state:refs/heads/claude/factory-state");
  return gok(w.repo, "rev-parse", "refs/heads/claude/factory-state");
}

test("pushTargetAllowed: one destination per source kind; everything else refused (AC3)", () => {
  const base = "dev-base";
  assert.equal(pushTargetAllowed("claude/factory-state", { kind: "state", base }).ok, true);
  assert.equal(pushTargetAllowed("claude/factory/016-x", { kind: "job", id: "016-x", base }).ok, true);
  assert.equal(pushTargetAllowed("claude/factory-integration", { kind: "integration", id: "016-x", base }).ok, true);
  const refused = ["main", "master", "feat/platform-and-business-brain", base, "factory/x", "feature/x", "claude", "claude/x",
    "claude/factory-integration/x", "claude/factory-integration2", "claude/factory/016-x/y", "claude/../main", "+claude/x",
    "claude/x:main", "-claude/x", "claude/x y", "claude/*", "", "claude/factory/016-x.lock"];
  for (const t of refused) {
    for (const opts of [{ kind: "state" }, { kind: "job", id: "016-x" }, { kind: "integration", id: "016-x" }]) {
      const r = pushTargetAllowed(t, { ...opts, base });
      assert.equal(r.ok, false, `${t} accepted for ${opts.kind}`);
      assert.ok(r.reason, t);
    }
  }
  // no cross-mapping
  assert.equal(pushTargetAllowed("claude/factory-integration", { kind: "state", base }).ok, false);
  assert.equal(pushTargetAllowed("claude/factory-integration", { kind: "job", id: "016-x", base }).ok, false);
  assert.equal(pushTargetAllowed("claude/factory/015-y", { kind: "job", id: "016-x", base }).ok, false);
  assert.equal(pushTargetAllowed("claude/factory-state", { kind: "integration", id: "016-x", base }).ok, false);
  assert.equal(pushTargetAllowed("claude/factory/016-x", { kind: "integration", id: "016-x", base }).ok, false);
  assert.equal(pushTargetAllowed("claude/factory-state", { kind: "job", id: "016-x", base }).ok, false);
  // the board base is refused even when it looks like a factory destination
  assert.equal(pushTargetAllowed("claude/factory-state", { kind: "state", base: "claude/factory-state" }).ok, false);
  assert.equal(pushTargetAllowed("claude/factory-state", { kind: "nope" }).ok, false);
  assert.equal(validBranchName("@"), false);
  // validBranchName is never looser than git check-ref-format --branch
  for (const t of ["claude/../main", "-claude/x", "claude/x:main", "claude/x y", "claude/*", "a.lock", "a/.b", "a//b", "a/", "x@{1}"]) {
    assert.equal(validBranchName(t), false, t);
    assert.notEqual(spawnSync(REAL_GIT, ["check-ref-format", "--branch", t], { encoding: "utf8" }).status, 0, `git accepts ${t}`);
  }
});

test("gateCrossing: spec stages to build-or-later, anything to merged, and leaving discarded", () => {
  for (const to of ["build", "review", "approval", "ready", "needs-human", "merged"]) {
    assert.equal(gateCrossing("spec", to), true, to);
    assert.equal(gateCrossing("spec-approval", to), true, to);
  }
  assert.equal(gateCrossing("ready", "merged"), true);
  assert.equal(gateCrossing("needs-human", "merged"), true);
  assert.equal(gateCrossing("discarded", "spec"), true);
  assert.equal(gateCrossing("spec", "spec-approval"), false);
  assert.equal(gateCrossing("build", "review"), false);
  assert.equal(gateCrossing("review", "ready"), true, "rework 2 (NB1): moves into a merge-eligible stage cross");
  assert.equal(gateCrossing("merged", "merged"), false);
  assert.deepEqual(APPROVAL_FIELDS, ["buildApproved", "approvedVia", "mergeCommit", "decision"]);
});

test("factory.mjs source: no spawn/exec/git call passes a push argument (AC4)", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const calls = [];
  for (const m of src.matchAll(/\b(spawnSync|spawn|execFileSync|execFile|execSync|exec|git|gitOk)\(/g)) {
    let depth = 0, i = m.index + m[0].length - 1;
    for (; i < src.length; i++) { if (src[i] === "(") depth++; else if (src[i] === ")" && --depth === 0) break; }
    calls.push(src.slice(m.index, i + 1));
  }
  assert.ok(calls.length > 20, `found ${calls.length} calls`);
  for (const c of calls) assert.doesNotMatch(c, /push/, c);
  assert.doesNotMatch(src, /from "node:child_process"[^;]*\bexec/);
});

test("state-snapshot: orphan first commit with only board.json and jobs/**; HEAD, index and working tree untouched (AC12)", () => {
  const w = world();
  mkdirSync(join(w.jobs, "106-spec-no-agent", "round-1"), { recursive: true });
  writeFileSync(join(w.jobs, "106-spec-no-agent", "spec.md"), "# Spec\n");
  writeFileSync(join(w.jobs, "106-spec-no-agent", "round-1", "review-code.md"), "VERDICT: PASS\n");
  writeFileSync(join(w.repo, "factory", "other.md"), "not state\n");
  writeFileSync(join(w.repo, "README.md"), "dirty working tree\n");
  gok(w.repo, "add", "README.md"); // staged change in the real index
  writeFileSync(join(w.repo, "README.md"), "dirty again\n");
  const before = () => [readFileSync(join(w.repo, ".git", "HEAD"), "utf8"), readFileSync(join(w.repo, ".git", "index")).toString("base64"),
    gok(w.repo, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"), readFileSync(join(w.repo, "README.md"), "utf8"), gok(w.repo, "rev-parse", "HEAD")];
  const pre = before();
  const r1 = F(w, "state-snapshot");
  assert.equal(r1.code, 0, r1.out + r1.err);
  assert.deepEqual(before(), pre);
  const s1 = gok(w.repo, "rev-parse", "refs/heads/claude/factory-state");
  assert.equal(gok(w.repo, "rev-list", "--parents", "-n", "1", s1), s1, "first state commit has no parent");
  assert.deepEqual(gok(w.repo, "ls-tree", "-r", "--name-only", s1).split("\n"),
    ["factory/board.json", "factory/jobs/106-spec-no-agent/round-1/review-code.md", "factory/jobs/106-spec-no-agent/spec.md"]);
  assert.equal(gok(w.repo, "show", `${s1}:factory/board.json`) + "\n", readFileSync(w.board, "utf8"));
  // no change: no new commit
  const r2 = F(w, "state-snapshot");
  assert.equal(r2.code, 0);
  assert.match(r2.out, /no changes/);
  assert.equal(gok(w.repo, "rev-parse", "refs/heads/claude/factory-state"), s1);
  // a change: new commit on top
  writeFileSync(join(w.jobs, "106-spec-no-agent", "notes.md"), "n\n");
  const pre2 = before();
  assert.equal(F(w, "state-snapshot").code, 0);
  const s2 = gok(w.repo, "rev-parse", "refs/heads/claude/factory-state");
  assert.equal(gok(w.repo, "rev-parse", `${s2}^`), s1);
  assert.deepEqual(before(), pre2);
  assert.equal(remoteTipOf(w, "claude/factory-state"), null, "no network write");
});

test("state-status: no-remote, in-sync, local-ahead, remote-ahead and diverged", () => {
  const w = world();
  assert.equal(F(w, "state-snapshot").code, 0);
  let r = F(w, "state-status");
  assert.equal(r.out.trim(), "no-remote");
  assert.equal(wBoard(w).persistence.lastStatus, "no-remote");
  const s1 = publishState(w);
  assert.equal(F(w, "state-status").out.trim(), "in-sync");
  editBoard(w, (b) => { b.jobs[0].note = "changed"; });
  assert.equal(F(w, "state-snapshot").code, 0);
  assert.equal(F(w, "state-status").out.trim(), "local-ahead");
  const s2 = publishState(w);
  gok(w.repo, "update-ref", "refs/heads/claude/factory-state", s1);
  assert.equal(F(w, "state-status").out.trim(), "remote-ahead");
  editBoard(w, (b) => { b.jobs[0].note = "other session"; });
  assert.equal(F(w, "state-snapshot").code, 0);
  r = F(w, "state-status");
  assert.equal(r.out.trim(), "diverged");
  assert.equal(r.code, 1);
  assert.equal(wBoard(w).persistence.lastStatus, "diverged");
  assert.equal(remoteTipOf(w, "claude/factory-state"), s2);
});

test("prepare-push: one fast-forward command and a ticket; refusals write no ticket (AC5)", () => {
  const w = world();
  // state
  assert.equal(F(w, "state-snapshot").code, 0);
  let r = F(w, "prepare-push", "state");
  assert.equal(r.code, 0, r.out + r.err);
  const tokens = preparedCommand(r.out);
  assert.equal(tokens[3], w.remote);
  const sha = gok(w.repo, "rev-parse", "refs/heads/claude/factory-state");
  assert.equal(tokens[4], `${sha}:refs/heads/claude/factory-state`);
  assert.match(r.err, /hook is not active/);
  const t = readTicket(w, "claude-factory-state");
  assert.deepEqual(Object.keys(t), ["target", "sha", "expectedOld", "preparedAt"]);
  assert.equal(t.sha, sha);
  assert.equal(t.expectedOld, ZERO);
  assert.equal(remoteTipOf(w, "claude/factory-state"), null, "prepare never pushes");
  // job
  upsertJob(w, mkJob("401-wip", { stage: "build", round: 1 }));
  const wip = jobBranch(w, "401-wip");
  r = F(w, "prepare-push", "401-wip");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(preparedCommand(r.out)[4], `${wip}:refs/heads/claude/factory/401-wip`);
  assert.equal(readTicket(w, "claude-factory-job-401-wip").sha, wip);
  // disallowed target: an id that is not a valid branch name, and a base equal to the target
  upsertJob(w, mkJob("402-x.lock", { stage: "build" })); // factory/402-x.lock can't even exist as a branch
  r = F(w, "prepare-push", "402-x.lock");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /refused/);
  assert.ok(!existsSync(ticketFile(w, "claude-factory-job-402-x.lock")));
  rmSync(ticketFile(w, "claude-factory-state"));
  editBoard(w, (b) => { b.base = "claude/factory-state"; });
  r = F(w, "prepare-push", "state");
  assert.equal(r.code, 1, r.out);
  assert.ok(!existsSync(ticketFile(w, "claude-factory-state")));
  editBoard(w, (b) => { b.base = w.base; });
  // diverged: the remote job branch holds a commit that is not an ancestor
  upsertJob(w, mkJob("403-div", { stage: "build" }));
  jobBranch(w, "403-div");
  const other = jobBranch(w, "403-other");
  gok(w.repo, "push", "-q", w.remote, `${other}:refs/heads/claude/factory/403-div`);
  r = F(w, "prepare-push", "403-div");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /diverged/);
  assert.ok(wJob(w, "403-div").alerts.some((a) => /diverged/.test(a)));
  assert.ok(!existsSync(ticketFile(w, "claude-factory-job-403-div")));
  // unresolved conflict: the job's own conflict, and any conflict for state
  upsertJob(w, mkJob("404-conf", { stage: "build" }));
  jobBranch(w, "404-conf");
  editBoard(w, (b) => { b.conflicts = [{ key: "job-404-conf", record: "job:404-conf", jobId: "404-conf", localPath: "factory/conflicts/job-404-conf/local.json", remotePath: "factory/conflicts/job-404-conf/remote.json", remoteSha: ZERO, detectedAt: "2026-10-21T00:00:00.000Z" }]; });
  r = F(w, "prepare-push", "404-conf");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unresolved conflict/);
  assert.ok(!existsSync(ticketFile(w, "claude-factory-job-404-conf")));
  r = F(w, "prepare-push", "state");
  assert.equal(r.code, 1, r.out);
  assert.ok(!existsSync(ticketFile(w, "claude-factory-state")));
  // other jobs are not blocked by 404's conflict
  assert.equal(F(w, "prepare-push", "401-wip").code, 0);
  // usage errors
  assert.equal(F(w, "prepare-push").code, 2);
  assert.equal(F(w, "prepare-push", "integration").code, 2);
  assert.equal(F(w, "prepare-push", "../x").code, 2);
});

test("binding: the printed command lands once, cannot be replayed after the remote moves, and verify-push checks the tip (AC9)", () => {
  const w = world();
  upsertJob(w, mkJob("401-wip", { stage: "build", round: 1 }));
  const c1 = jobBranch(w, "401-wip");
  const p1 = F(w, "prepare-push", "401-wip");
  assert.equal(p1.code, 0, p1.out + p1.err);
  assert.equal(F(w, "verify-push", "401-wip").code, 1, "nothing pushed yet");
  assert.equal(runPrepared(w, p1.out).code, 0);
  assert.equal(remoteTipOf(w, "claude/factory/401-wip"), c1);
  let v = F(w, "verify-push", "401-wip");
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /remote tip matches prepared sha/);
  const t = readTicket(w, "claude-factory-job-401-wip");
  assert.ok(t.verifiedOnRemoteAt);
  assert.equal(wJob(w, "401-wip").remoteBranch, "claude/factory/401-wip");
  assert.equal(wJob(w, "401-wip").remoteSha, c1);
  // second verify is a no-op
  const boardText = readFileSync(w.board, "utf8");
  assert.equal(F(w, "verify-push", "401-wip").code, 0);
  assert.deepEqual(readTicket(w, "claude-factory-job-401-wip"), t);
  assert.equal(readFileSync(w.board, "utf8"), boardText);
  // re-running the same command changes nothing
  assert.equal(runPrepared(w, p1.out).code, 0);
  assert.equal(remoteTipOf(w, "claude/factory/401-wip"), c1);
  // the remote advances; the old command is a non-fast-forward and git refuses it
  const c2 = jobBranch(w, "401-wip");
  const p2 = F(w, "prepare-push", "401-wip");
  assert.equal(readTicket(w, "claude-factory-job-401-wip").expectedOld, c1);
  assert.equal(runPrepared(w, p2.out).code, 0);
  assert.equal(remoteTipOf(w, "claude/factory/401-wip"), c2);
  assert.notEqual(runPrepared(w, p1.out).code, 0, "old sha refused");
  assert.equal(remoteTipOf(w, "claude/factory/401-wip"), c2);
  // another clone moves the remote after prepare: the push fails and verify exits 1
  jobBranch(w, "401-wip");
  const p3 = F(w, "prepare-push", "401-wip");
  assert.equal(p3.code, 0);
  const clone = join(w.root, "clone");
  gok(w.root, "clone", "-q", "-b", "claude/factory/401-wip", w.remote, clone);
  writeFileSync(join(clone, "other.txt"), "other\n");
  gok(clone, "add", "other.txt");
  gok(clone, "commit", "-q", "-m", "other clone");
  gok(clone, "push", "-q", "origin", "claude/factory/401-wip");
  const otherTip = gok(clone, "rev-parse", "HEAD");
  assert.notEqual(runPrepared(w, p3.out).code, 0);
  assert.equal(remoteTipOf(w, "claude/factory/401-wip"), otherTip);
  v = F(w, "verify-push", "401-wip");
  assert.equal(v.code, 1);
  assert.match(v.out, /differs/);
});

const LIVE_015 = {
  id: "015-next-gen-blueprint", title: "Suppoty next generation: product, architecture and UX blueprint",
  branch: "factory/015-next-gen-blueprint", stage: "spec-approval", round: 0, reviews: null, history: [], decision: null,
  note: "MANUALLY PREPARED: not validated by the real factory; see notes.md", reworks: 0, notes: true,
  updated: "2026-10-21T04:06:10.794Z", jobType: "destructive-data", risk: "CRITICAL", context: ["security-rules", "lessons"],
  reviewers: ["code", "security"], criticalSeen: true,
  action: "Do not approve: awaiting planning-only factory workflow to validate and refine (see notes.md)",
  waitingSince: "2026-10-21T03:47:26.074Z",
  alerts: ["2026-10-21T04:06:10.794Z Imported from a temporary cloud session; spec.md, blueprint.md and stage were set outside the /factory loop. No agent reviews or approvals exist."],
};

test("prepare-integration refuses every ineligible job and writes no ticket (AC6)", () => {
  const w = world();
  const ok = mergeJob(w, "201-ok", { keepBranch: false });
  upsertJob(w, mkJob("201-ok", { stage: "merged", mergeCommit: ok, pushed: false, risk: "LOW" }));
  const refuse = (id, why) => {
    const r = F(w, "prepare-integration", id);
    assert.equal(r.code, 1, `${id}: ${r.out}${r.err}`);
    assert.match(r.out, why, id);
    assert.ok(!existsSync(ticketFile(w, "claude-factory-integration")), `${id} wrote a ticket`);
  };
  // no mergeCommit, including stages ready and merged (a stage alone never makes a job eligible)
  refuse("101-ready-sample", /no mergeCommit/);
  refuse("109-merged-unknown", /no mergeCommit/);
  upsertJob(w, mkJob("210-ready", { stage: "ready", decision: "APPROVE" }));
  refuse("210-ready", /no mergeCommit/);
  // fixture mergeCommit that is not a local commit
  refuse("107-merged-pushed", /not a local commit/);
  // CRITICAL / criticalSeen without buildApproved
  const crit = mergeJob(w, "202-crit");
  upsertJob(w, mkJob("202-crit", { stage: "merged", mergeCommit: crit, risk: "CRITICAL", criticalSeen: true }));
  refuse("202-crit", /gate closed/);
  const seen = mergeJob(w, "203-seen");
  upsertJob(w, mkJob("203-seen", { stage: "merged", mergeCommit: seen, risk: "LOW", criticalSeen: true }));
  refuse("203-seen", /gate closed/);
  // a manifest that recorded CRITICAL also closes it
  const man = mergeJob(w, "209-manifest");
  upsertJob(w, mkJob("209-manifest", { stage: "merged", mergeCommit: man, risk: "LOW" }));
  mkdirSync(join(w.jobs, "209-manifest"), { recursive: true });
  writeFileSync(join(w.jobs, "209-manifest", "manifest.json"), JSON.stringify({ risk: "LOW", criticalSeen: true }));
  refuse("209-manifest", /gate closed/);
  // unresolved conflict
  const conf = mergeJob(w, "204-conf");
  upsertJob(w, mkJob("204-conf", { stage: "merged", mergeCommit: conf }));
  editBoard(w, (b) => { b.conflicts = [{ key: "job-204-conf", record: "job:204-conf", jobId: "204-conf", localPath: "factory/conflicts/job-204-conf/local.json", remotePath: "factory/conflicts/job-204-conf/remote.json", remoteSha: ZERO, detectedAt: "2026-10-21T00:00:00.000Z" }]; });
  refuse("204-conf", /unresolved conflict/);
  // factory/<id> advanced after the merge
  const adv = mergeJob(w, "205-adv");
  upsertJob(w, mkJob("205-adv", { stage: "merged", mergeCommit: adv }));
  jobBranch(w, "205-adv");
  refuse("205-adv", /moved after the merge/);
  // mergeCommit that is not a merge commit
  upsertJob(w, mkJob("206-plain", { stage: "merged", mergeCommit: gok(w.repo, "rev-parse", "main") }));
  refuse("206-plain", /two parents/);
  // the live 015 record
  upsertJob(w, structuredClone(LIVE_015));
  refuse("015-next-gen-blueprint", /no mergeCommit/);
  // M that shares history with the state ref
  gok(w.repo, "update-ref", "refs/heads/claude/factory-state", gok(w.repo, "rev-parse", "main"));
  refuse("201-ok", /shares history with the state ref/);
  gok(w.repo, "update-ref", "-d", "refs/heads/claude/factory-state");
  // a remote integration tip that is not an ancestor of M (non-fast-forward)
  const stray = gok(w.repo, "commit-tree", "main^{tree}", "-p", "main", "-m", "stray");
  gok(w.repo, "push", "-q", w.remote, `${stray}:refs/heads/claude/factory-integration`);
  refuse("201-ok", /diverged/);
  assert.equal(remoteTipOf(w, "claude/factory-integration"), stray);
});

test("prepare-integration refuses when another job merge on the first-parent path is not eligible", () => {
  const w = world();
  const bad = mergeJob(w, "220-crit", { keepBranch: false });
  upsertJob(w, mkJob("220-crit", { stage: "merged", mergeCommit: bad, risk: "CRITICAL" }));
  const good = mergeJob(w, "221-ok", { keepBranch: false });
  upsertJob(w, mkJob("221-ok", { stage: "merged", mergeCommit: good }));
  const r = F(w, "prepare-integration", "221-ok");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /220-crit: gate closed/);
  assert.ok(!existsSync(ticketFile(w, "claude-factory-integration")));
  // once 220's build approval is recorded, 221 is eligible (seed at 221's mergeCommit)
  editBoard(w, (b) => { b.jobs.find((j) => j.id === "220-crit").buildApproved = "2026-10-21T00:00:00.000Z"; });
  const r2 = F(w, "prepare-integration", "221-ok");
  assert.equal(r2.code, 0, r2.out);
  assert.equal(readTicket(w, "claude-factory-integration").sha, good);
});

test("integration: ticket sha is mergeCommit, the remote moves only when the human runs the command, fast-forward only (AC7)", () => {
  const w = world();
  assert.match(F(w, "install-hooks").out, /hook active/);
  const m1 = mergeJob(w, "301-a", { keepBranch: false });
  upsertJob(w, mkJob("301-a", { stage: "merged", mergeCommit: m1, pushed: false, risk: "CRITICAL", criticalSeen: true, buildApproved: "2026-10-21T00:00:00.000Z", approvedVia: "factory-approve" }));
  let prot = protectedSnapshot(w);
  const p1 = F(w, "prepare-integration", "301-a");
  assert.equal(p1.code, 0, p1.out + p1.err);
  assert.doesNotMatch(p1.err, /not active/);
  assert.equal(preparedCommand(p1.out)[4], `${m1}:refs/heads/claude/factory-integration`);
  const t1 = readTicket(w, "claude-factory-integration");
  assert.deepEqual(Object.keys(t1), ["target", "jobId", "sha", "expectedOld", "preparedAt"]);
  assert.equal(t1.sha, m1);
  assert.equal(t1.expectedOld, ZERO);
  assert.equal(remoteTipOf(w, "claude/factory-integration"), null, "unchanged until the human pushes");
  assert.equal(g(w.repo, "rev-parse", "--verify", "--quiet", "refs/heads/claude/factory-integration").code, 1, "no local integration ref");
  const push1 = runPrepared(w, p1.out);
  assert.equal(push1.code, 0, push1.err);
  assert.equal(remoteTipOf(w, "claude/factory-integration"), m1);
  const v1 = F(w, "verify-push", "integration");
  assert.equal(v1.code, 0, v1.out);
  assert.ok(readTicket(w, "claude-factory-integration").verifiedOnRemoteAt);
  assert.equal(wJob(w, "301-a").integratedSha, m1);
  assert.equal(protectedSnapshot(w), prot);
  // a second eligible job fast-forwards it again
  const m2 = mergeJob(w, "302-b");
  upsertJob(w, mkJob("302-b", { stage: "merged", mergeCommit: m2, pushed: false }));
  prot = protectedSnapshot(w);
  const p2 = F(w, "prepare-integration", "302-b");
  assert.equal(p2.code, 0, p2.out);
  const t2 = readTicket(w, "claude-factory-integration");
  assert.equal(t2.sha, m2);
  assert.equal(t2.expectedOld, m1);
  assert.equal(remoteTipOf(w, "claude/factory-integration"), m1);
  assert.equal(runPrepared(w, p2.out).code, 0);
  assert.equal(remoteTipOf(w, "claude/factory-integration"), m2);
  assert.equal(g(w.remote, "merge-base", "--is-ancestor", m1, m2).code, 0);
  assert.equal(F(w, "verify-push", "integration").code, 0);
  assert.equal(wJob(w, "302-b").integratedSha, m2);
  // already contained: exit 0, no new ticket
  const before = readFileSync(ticketFile(w, "claude-factory-integration"), "utf8");
  const again = F(w, "prepare-integration", "301-a");
  assert.equal(again.code, 0);
  assert.match(again.out, /already contained/);
  assert.equal(readFileSync(ticketFile(w, "claude-factory-integration"), "utf8"), before);
  assert.equal(protectedSnapshot(w), prot);
  // every integration commit is reachable from local base
  for (const c of gok(w.remote, "rev-list", "claude/factory-integration").split("\n")) {
    assert.equal(g(w.repo, "merge-base", "--is-ancestor", c, w.base).code, 0, c);
  }
});

test("pre-push hook refuses protected, foreign, deleting, non-fast-forward and unticketed integration pushes (AC8)", () => {
  const w = world();
  const inst = F(w, "install-hooks");
  assert.equal(inst.code, 0, inst.out);
  assert.match(inst.out, /pre-push hook active/);
  assert.equal(gok(w.repo, "config", "core.hooksPath"), "factory/hooks");
  const a = jobBranch(w, "x");
  const b = jobBranch(w, "x");
  gok(w.repo, "push", "-q", "--no-verify", w.remote, `${b}:refs/heads/claude/factory/x`);
  // a fast-forward to a factory destination still works
  const c = jobBranch(w, "x");
  assert.equal(g(w.repo, "push", "-q", w.remote, `${c}:refs/heads/claude/factory/x`).code, 0);
  for (const br of ["main", "feat/platform-and-business-brain", w.base]) {
    gok(w.repo, "checkout", "-q", br);
    writeFileSync(join(w.repo, "ff.txt"), `${br}\n`);
    gok(w.repo, "add", "ff.txt");
    gok(w.repo, "commit", "-q", "-m", `ff ${br}`);
  }
  gok(w.repo, "checkout", "-q", w.base);
  const attempts = [
    ["main", ["main"]],
    ["feat/platform-and-business-brain", ["feat/platform-and-business-brain"]],
    ["base", [w.base]],
    ["feat/x", [`${w.base}:refs/heads/feat/x`]],
    ["delete claude/factory/x", [":refs/heads/claude/factory/x"]],
    ["non-fast-forward claude/factory/x", [`+${a}:refs/heads/claude/factory/x`]],
    ["job branch to integration", ["factory/x:refs/heads/claude/factory-integration"]],
  ];
  for (const [label, spec] of attempts) {
    const before = refsOf(w.remote);
    const r = g(w.repo, "push", w.remote, ...spec);
    assert.notEqual(r.code, 0, `${label} was pushed`);
    assert.match(r.err, /factory pre-push: refused/, label);
    assert.equal(refsOf(w.remote), before, `${label} changed the remote`);
  }
  // with a ticket for another sha, a job branch still can't go to integration
  mkdirSync(join(w.repo, "factory", ".push-tickets"), { recursive: true });
  writeFileSync(ticketFile(w, "claude-factory-integration"), JSON.stringify({ target: "claude/factory-integration", jobId: "y", sha: a, expectedOld: ZERO, preparedAt: "x" }, null, 2));
  const before = refsOf(w.remote);
  assert.notEqual(g(w.repo, "push", w.remote, "factory/x:refs/heads/claude/factory-integration").code, 0);
  assert.equal(refsOf(w.remote), before);
});

test("separation: state and integration branches share no history; state trees hold only factory state (AC10)", () => {
  const w = world();
  mkdirSync(join(w.jobs, "301-a"), { recursive: true });
  writeFileSync(join(w.jobs, "301-a", "spec.md"), "# spec\n");
  publishState(w);
  const m1 = mergeJob(w, "301-a", { keepBranch: false });
  upsertJob(w, mkJob("301-a", { stage: "merged", mergeCommit: m1 }));
  const p1 = F(w, "prepare-integration", "301-a");
  assert.equal(p1.code, 0, p1.out);
  assert.equal(runPrepared(w, p1.out).code, 0);
  publishState(w);
  const m2 = mergeJob(w, "302-b", { keepBranch: false });
  upsertJob(w, mkJob("302-b", { stage: "merged", mergeCommit: m2 }));
  const p2 = F(w, "prepare-integration", "302-b");
  assert.equal(p2.code, 0, p2.out);
  assert.equal(runPrepared(w, p2.out).code, 0);
  publishState(w);
  const mb = g(w.remote, "merge-base", "claude/factory-state", "claude/factory-integration");
  assert.equal(mb.code, 1);
  assert.equal(mb.out, "");
  const stateCommits = gok(w.remote, "rev-list", "claude/factory-state").split("\n");
  assert.equal(stateCommits.length, 3);
  for (const c of stateCommits) {
    for (const p of gok(w.remote, "ls-tree", "-r", "--name-only", c).split("\n")) assert.match(p, /^factory\/(board\.json|jobs\/.+)$/);
  }
  const integration = new Set(gok(w.remote, "rev-list", "claude/factory-integration").split("\n"));
  for (const c of stateCommits) assert.ok(!integration.has(c));
  // a state ref on the code line is refused
  gok(w.repo, "update-ref", "refs/heads/claude/factory-state", m2);
  const r = F(w, "prepare-push", "state");
  assert.equal(r.code, 1);
  assert.match(r.out, /shares history with local base/);
});

// v1 published, then v2 published by "another session"; the local board is back at v1.
function restoreScenario(w, mutate, { v1 } = {}) {
  if (v1) editBoard(w, v1);
  const v1Text = readFileSync(w.board, "utf8");
  publishState(w);
  editBoard(w, mutate);
  publishState(w);
  writeFileSync(w.board, v1Text);
  gok(w.repo, "update-ref", "-d", "refs/heads/claude/factory-state");
  return v1Text;
}

test("restore applies remote-only files and spec jobs and strict successors; identical records stay (AC13)", () => {
  const w = world();
  mkdirSync(join(w.jobs, "104-build-fresh"), { recursive: true });
  writeFileSync(join(w.jobs, "104-build-fresh", "build.md"), "local\n");
  const v1 = restoreScenario(w, (b) => {
    const j = b.jobs.find((x) => x.id === "104-build-fresh");
    j.stage = "review"; j.round = 1; j.history = [{ round: 1, reviews: { code: "CHANGES" } }]; j.alerts = ["2026-10-21 one"];
    b.jobs.push(mkJob("150-new-spec", { stage: "spec" }), mkJob("151-new-wait", { stage: "spec-approval", risk: "CRITICAL", criticalSeen: true }));
    mkdirSync(join(w.jobs, "150-new-spec"), { recursive: true });
    writeFileSync(join(w.jobs, "150-new-spec", "feature.md"), "remote feature\n");
  });
  rmSync(join(w.jobs, "150-new-spec"), { recursive: true });
  const local = JSON.parse(v1);
  const r = F(w, "restore");
  assert.equal(r.code, 0, r.out + r.err);
  const after = wBoard(w);
  assert.equal(after.jobs.find((j) => j.id === "104-build-fresh").stage, "review");
  assert.deepEqual(after.jobs.map((j) => j.id), [...local.jobs.map((j) => j.id), "150-new-spec", "151-new-wait"]);
  for (const j of local.jobs.filter((x) => x.id !== "104-build-fresh")) assert.equal(JSON.stringify(after.jobs.find((x) => x.id === j.id)), JSON.stringify(j));
  assert.equal(readFileSync(join(w.jobs, "150-new-spec", "feature.md"), "utf8"), "remote feature\n");
  assert.equal(readFileSync(join(w.jobs, "104-build-fresh", "build.md"), "utf8"), "local\n");
  assert.deepEqual(after.conflicts ?? [], []);
  // running it again changes nothing
  const text = readFileSync(w.board, "utf8");
  assert.equal(F(w, "restore").code, 0);
  assert.equal(readFileSync(w.board, "utf8"), text);
});

// One restore where every remote change below must become a conflict.
function approvalScenario() {
  const w = world();
  const crit = { risk: "CRITICAL", criticalSeen: true };
  const extra = [
    mkJob("120-has-build-ok", { stage: "build", round: 1, ...crit, buildApproved: "2026-10-20T00:00:00.000Z", approvedVia: "factory-approve" }),
    mkJob("121-sa-build", { stage: "spec-approval", ...crit }), mkJob("122-sa-review", { stage: "spec-approval", ...crit }),
    mkJob("123-sa-step3", { stage: "spec-approval", ...crit }), mkJob("124-sa-ready", { stage: "spec-approval", ...crit }),
    mkJob("125-ready-merged", { stage: "ready", decision: "APPROVE" }),
    mkJob("126-hist", { stage: "review", history: [{ round: 1 }, { round: 2 }] }),
    mkJob("127-alerts", { stage: "review", alerts: ["2026-10-20 a", "2026-10-20 b"] }),
    mkJob("128-crit-lower", { stage: "review", ...crit, buildApproved: "2026-10-20T00:00:00.000Z" }),
  ];
  const remoteOnly = [
    mkJob("160-remote-decision", { stage: "spec", decision: "APPROVE" }),
    mkJob("161-remote-build", { stage: "build" }),
    mkJob("162-remote-ba", { stage: "spec-approval", buildApproved: "2026-10-21T00:00:00.000Z", approvedVia: "factory-approve" }),
  ];
  const v1 = restoreScenario(w, (b) => {
    const J = (id) => b.jobs.find((j) => j.id === id);
    Object.assign(J("111-critical-spec-approval"), { buildApproved: "2026-10-21T00:00:00.000Z", approvedVia: "factory-approve" });
    J("101-ready-sample").mergeCommit = "3333333333333333333333333333333333333333";
    J("103-rounds-exhausted").decision = "APPROVE";
    J("102-escalated-sample").decision = "APPROVE";
    delete J("120-has-build-ok").buildApproved;
    delete J("107-merged-pushed").mergeCommit;
    J("121-sa-build").stage = "build";
    J("122-sa-review").stage = "review";
    J("123-sa-step3").stage = "approval";
    J("124-sa-ready").stage = "ready";
    J("125-ready-merged").stage = "merged";
    J("126-hist").history = [{ round: 2 }, { round: 1 }];
    J("127-alerts").alerts = ["2026-10-20 a", "rewritten", "2026-10-21 c"];
    Object.assign(J("128-crit-lower"), { risk: "LOW", criticalSeen: false });
    b.jobs.push(...structuredClone(remoteOnly));
  }, { v1: (b) => b.jobs.push(...extra) });
  const ids = ["111-critical-spec-approval", "101-ready-sample", "103-rounds-exhausted", "102-escalated-sample", "120-has-build-ok",
    "107-merged-pushed", "121-sa-build", "122-sa-review", "123-sa-step3", "124-sa-ready", "125-ready-merged", "126-hist", "127-alerts", "128-crit-lower"];
  return { w, v1: JSON.parse(v1), ids, remoteOnly: remoteOnly.map((j) => j.id) };
}

test("restore never adds, changes or removes an A field, and never reads a stage as an approval (AC14)", () => {
  const { w, v1, ids, remoteOnly } = approvalScenario();
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out + r.err);
  const after = wBoard(w);
  // every local record is byte-identical and in its place; remote-only jobs were not added
  assert.deepEqual(after.jobs.map((j) => j.id), v1.jobs.map((j) => j.id));
  after.jobs.forEach((j, i) => assert.equal(JSON.stringify(j), JSON.stringify(v1.jobs[i]), j.id));
  const keys = after.conflicts.map((c) => c.jobId);
  for (const id of [...ids, ...remoteOnly]) {
    assert.ok(keys.includes(id), `no conflict for ${id}`);
    const c = after.conflicts.find((x) => x.jobId === id);
    assert.ok(existsSync(join(w.repo, c.localPath)) && existsSync(join(w.repo, c.remotePath)), id);
    assert.equal(c.remoteSha, gok(w.remote, "rev-parse", "claude/factory-state"));
    assert.ok(c.detectedAt);
    const localCopy = JSON.parse(readFileSync(join(w.repo, c.localPath), "utf8"));
    assert.equal(JSON.stringify(localCopy), JSON.stringify(v1.jobs.find((j) => j.id === id) ?? null), id);
  }
  assert.equal(after.conflicts.length, ids.length + remoteOnly.length);
  assert.equal(after.persistence.alerts.length, after.conflicts.length);
  // gate is closed while a job has an unresolved conflict
  for (const id of ["101-ready-sample", "120-has-build-ok", "126-hist"]) {
    const gate = F(w, "gate", id);
    assert.equal(gate.code, 1, id);
    assert.match(gate.out, /unresolved conflict/);
  }
  // a second restore records nothing new
  const text = readFileSync(w.board, "utf8");
  assert.equal(F(w, "restore").code, 0);
  assert.equal(readFileSync(w.board, "utf8"), text);
});

test("resolve --keep=remote keeps local A fields, local stage on a gate crossing, and local history/alerts as a prefix (AC15)", () => {
  const { w, v1, ids, remoteOnly } = approvalScenario();
  assert.equal(F(w, "restore").code, 1);
  const conflicts = wBoard(w).conflicts;
  for (const c of conflicts) {
    const r = F(w, "resolve", c.key, "--keep=remote");
    assert.equal(r.code, 0, r.out + r.err);
  }
  const after = wBoard(w);
  for (const id of [...ids, ...remoteOnly]) {
    const local = v1.jobs.find((j) => j.id === id);
    const j = after.jobs.find((x) => x.id === id);
    assert.ok(j, id);
    for (const f of APPROVAL_FIELDS) {
      assert.equal(Object.hasOwn(j, f), Boolean(local && Object.hasOwn(local, f)), `${id} ${f} presence`);
      if (local && Object.hasOwn(local, f)) assert.deepEqual(j[f], local[f], `${id} ${f}`);
    }
    for (const f of ["history", "alerts"]) {
      const l = local?.[f] ?? [];
      assert.equal(JSON.stringify(j[f]?.slice(0, l.length) ?? []), JSON.stringify(l), `${id} ${f} prefix`);
    }
  }
  for (const id of ["121-sa-build", "122-sa-review", "123-sa-step3", "124-sa-ready"]) assert.equal(after.jobs.find((j) => j.id === id).stage, "spec-approval", id);
  assert.equal(after.jobs.find((j) => j.id === "125-ready-merged").stage, "ready");
  assert.equal(after.jobs.find((j) => j.id === "161-remote-build").stage, "spec-approval");
  assert.equal(after.jobs.find((j) => j.id === "128-crit-lower").criticalSeen, true);
  assert.equal(after.jobs.find((j) => j.id === "128-crit-lower").risk, "CRITICAL");
  assert.deepEqual(after.jobs.find((j) => j.id === "126-hist").history.slice(0, 2), [{ round: 1 }, { round: 2 }]);
  assert.ok(after.jobs.find((j) => j.id === "127-alerts").alerts.includes("rewritten"));
  // both copies stay; entries record resolvedAt and kept
  for (const c of after.conflicts) {
    assert.ok(c.resolvedAt && c.kept === "remote", c.key);
    assert.ok(existsSync(join(w.repo, c.localPath)) && existsSync(join(w.repo, c.remotePath)), c.key);
  }
  assert.equal(F(w, "resolve", conflicts[0].key, "--keep=remote").code, 1, "already resolved");
  // gate is back to its field-based result
  assert.equal(F(w, "gate", "101-ready-sample").out.trim(), "101-ready-sample: gate open (not CRITICAL)");
  assert.equal(F(w, "gate", "121-sa-build").code, 1);
  assert.match(F(w, "gate", "121-sa-build").out, /GATE CLOSED: board risk is CRITICAL; board records criticalSeen; no buildApproved/);
  assert.equal(F(w, "gate", "120-has-build-ok").code, 0);
  assert.equal(F(w, "gate", "162-remote-ba").code, 0, "not CRITICAL: field-based");
  assert.equal(after.jobs.find((j) => j.id === "162-remote-ba").buildApproved, undefined);
  // --keep=local changes nothing but the entry
  const w2 = approvalScenario();
  assert.equal(F(w2.w, "restore").code, 1);
  const before = wBoard(w2.w).jobs;
  for (const c of wBoard(w2.w).conflicts) assert.equal(F(w2.w, "resolve", c.key, "--keep=local").code, 0);
  assert.equal(JSON.stringify(wBoard(w2.w).jobs), JSON.stringify(before));
  assert.equal(F(w2.w, "resolve", "nope", "--keep=local").code, 2);
  assert.equal(F(w2.w, "resolve", conflicts[0].key, "--keep=both").code, 2);
});

test("restore: board base/maxRounds and differing job files become conflicts; resolve takes a file", () => {
  const w = world();
  mkdirSync(join(w.jobs, "104-build-fresh"), { recursive: true });
  writeFileSync(join(w.jobs, "104-build-fresh", "spec.md"), "v1\n");
  restoreScenario(w, (b) => {
    b.maxRounds = 5;
    writeFileSync(join(w.jobs, "104-build-fresh", "spec.md"), "remote\n");
  });
  writeFileSync(join(w.jobs, "104-build-fresh", "spec.md"), "local\n");
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  const b = wBoard(w);
  assert.equal(b.maxRounds, 2);
  assert.equal(readFileSync(join(w.jobs, "104-build-fresh", "spec.md"), "utf8"), "local\n");
  const fileConflict = b.conflicts.find((c) => c.record === "file:factory/jobs/104-build-fresh/spec.md");
  assert.ok(fileConflict && fileConflict.jobId === "104-build-fresh");
  assert.equal(readFileSync(join(w.repo, fileConflict.remotePath), "utf8"), "remote\n");
  assert.ok(b.conflicts.find((c) => c.record === "board"));
  assert.equal(F(w, "gate", "104-build-fresh").code, 1);
  assert.equal(F(w, "prepare-push", "state").code, 1, "any conflict blocks the state push");
  assert.equal(F(w, "resolve", fileConflict.key, "--keep=remote").code, 0);
  assert.equal(readFileSync(join(w.jobs, "104-build-fresh", "spec.md"), "utf8"), "remote\n");
  assert.equal(F(w, "gate", "104-build-fresh").code, 0);
});

test("wording: new output, tickets, board fields and alerts never call a push or an integration approved or authorized (AC11)", () => {
  const texts = [];
  const take = (r) => { texts.push(r.out, r.err); return r; };
  const { w } = approvalScenario();
  const beforeAlerts = new Map(wBoard(w).jobs.map((j) => [j.id, (j.alerts ?? []).length]));
  take(F(w, "state-status"));
  take(F(w, "restore"));
  for (const c of wBoard(w).conflicts.slice(0, 6)) take(F(w, "resolve", c.key, "--keep=remote"));
  for (const c of wBoard(w).conflicts.slice(6)) take(F(w, "resolve", c.key, "--keep=local"));
  take(F(w, "state-snapshot"));
  take(F(w, "state-status"));
  const ps = take(F(w, "prepare-push", "state"));
  runPrepared(w, ps.out);
  take(F(w, "verify-push", "state"));
  take(F(w, "verify-push", "state"));
  upsertJob(w, mkJob("401-wip", { stage: "build" }));
  jobBranch(w, "401-wip");
  const pj = take(F(w, "prepare-push", "401-wip"));
  take(F(w, "verify-push", "401-wip"));
  runPrepared(w, pj.out);
  take(F(w, "verify-push", "401-wip"));
  const m = mergeJob(w, "301-a", { keepBranch: false });
  upsertJob(w, mkJob("301-a", { stage: "merged", mergeCommit: m }));
  const pi = take(F(w, "prepare-integration", "301-a"));
  runPrepared(w, pi.out);
  take(F(w, "verify-push", "integration"));
  take(F(w, "prepare-integration", "301-a"));
  take(F(w, "prepare-integration", "111-critical-spec-approval"));
  take(F(w, "prepare-integration", "101-ready-sample"));
  take(F(w, "install-hooks"));
  for (const f of readdirSync(join(w.repo, "factory", ".push-tickets"))) texts.push(readFileSync(join(w.repo, "factory", ".push-tickets", f), "utf8"));
  const b = wBoard(w);
  texts.push(JSON.stringify(b.persistence), JSON.stringify(b.conflicts));
  for (const j of b.jobs) {
    texts.push(JSON.stringify({ remoteBranch: j.remoteBranch, remoteSha: j.remoteSha, integratedSha: j.integratedSha }));
    texts.push(...(j.alerts ?? []).slice(beforeAlerts.get(j.id) ?? 0));
  }
  // job ids are data (the fixture has 111-critical-spec-approval), so they are masked first
  let all = texts.join("\n");
  for (const id of b.jobs.map((j) => j.id).sort((x, y) => y.length - x.length)) all = all.replaceAll(id, "<id>");
  all = all.replaceAll("buildApproved", "").replaceAll("approvedVia", "").replaceAll("/factory approve", "");
  assert.ok(all.includes("prepared push (not yet run)") && all.includes("remote tip matches prepared sha"));
  const bad = all.split("\n").filter((l) => /authori[sz]|approv/i.test(l));
  assert.deepEqual(bad, []);
});

test("backward compatibility: the fixture board works with every old and new command; gate output is unchanged (AC16)", () => {
  // gate on the plain fixture (no conflicts), byte-identical to the output before job 016
  const expected = {
    "111-critical-spec-approval": [1, "111-critical-spec-approval: GATE CLOSED: board risk is CRITICAL; no buildApproved. The human must approve the build in stage spec-approval.\n"],
    "113-critical-after-diff": [1, "113-critical-after-diff: GATE CLOSED: board risk is CRITICAL; board records criticalSeen; no buildApproved. The human must approve the build in stage spec-approval.\n"],
  };
  for (const j of readBoard().jobs) {
    const r = run("gate", j.id);
    const [code, out] = expected[j.id] ?? [0, `${j.id}: gate open (not CRITICAL)\n`];
    assert.equal(r.code, code, j.id);
    assert.equal(r.out, out, j.id);
  }
  const w = world();
  const fixtureJobs = JSON.stringify(wBoard(w).jobs);
  const codes = {
    "state-status": F(w, "state-status").code,
    "state-snapshot": F(w, "state-snapshot").code,
    "prepare-push state": F(w, "prepare-push", "state").code,
    "prepare-push 104": F(w, "prepare-push", "104-build-fresh").code, // no factory/104 branch: refused
    "prepare-integration 108": F(w, "prepare-integration", "108-merged-local").code, // fixture sha not local
    "verify-push state": F(w, "verify-push", "state").code, // not pushed yet
    "restore (no remote)": F(w, "restore").code,
    "install-hooks": F(w, "install-hooks").code,
  };
  assert.deepEqual(codes, { "state-status": 0, "state-snapshot": 0, "prepare-push state": 0, "prepare-push 104": 1,
    "prepare-integration 108": 1, "verify-push state": 1, "restore (no remote)": 0, "install-hooks": 0 });
  gok(w.repo, "push", "-q", w.remote, "refs/heads/claude/factory-state:refs/heads/claude/factory-state");
  assert.equal(F(w, "verify-push", "state").code, 0);
  assert.equal(F(w, "state-status").out.trim(), "in-sync");
  const rs = F(w, "restore");
  assert.equal(rs.code, 0, rs.out);
  assert.match(rs.out, /conflicts 0/);
  assert.equal(JSON.stringify(wBoard(w).jobs), fixtureJobs, "job records unchanged");
  for (const [id] of Object.entries(expected)) assert.equal(F(w, "gate", id).out, expected[id][1]);
  assert.equal(F(w, "gate", "101-ready-sample").out, "101-ready-sample: gate open (not CRITICAL)\n");
  for (const bad of [["state-snapshot", "x"], ["resolve"], ["resolve", "k"], ["verify-push"], ["prepare-integration"], ["restore", "x"]]) {
    assert.equal(F(w, ...bad).code, 2, bad.join(" "));
  }
  // the old commands also run under the shim
  mkdirSync(join(w.jobs, "104-build-fresh"), { recursive: true });
  writeFileSync(join(w.jobs, "104-build-fresh", "feature.md"), "Fix a typo in the page header\n");
  writeFileSync(join(w.jobs, "104-build-fresh", "spec.md"), "# Spec\n## Likely files\n- `factory/README.md`\n");
  for (const args of [["set", "104-build-fresh", "note=x"], ["agent", "104-build-fresh", "none"], ["alert", "104-build-fresh", "hello"],
    ["sync-reviews", "104-build-fresh"], ["stamp-spec", "104-build-fresh"], ["check-spec", "104-build-fresh"], ["classify", "104-build-fresh"],
    ["classify", "104-build-fresh", "--diff", `--worktree=${w.repo}`, "--base=main"], ["gate", "104-build-fresh"]]) {
    assert.equal(F(w, ...args).code, 0, args.join(" "));
  }
  // the shim really sits in front of git: it logged the factory's git calls and refuses push
  const shimLog = readFileSync(w.log, "utf8");
  assert.match(shimLog, / ls-remote /);
  assert.match(shimLog, / fetch --quiet --no-tags --refmap= /);
  const shimmed = spawnSync(join(w.shim, "git"), ["push", "--dry-run", w.remote, "main"], { encoding: "utf8", env: { ...process.env, FACTORY_GIT_LOG: join(w.root, "probe.log") } });
  assert.equal(shimmed.status, 97);
});

test("README and SKILL: hook is not a boundary, approve still records pushed=false, no push to protected branches (AC19)", () => {
  const skill = readFileSync(join(HERE, "..", ".claude", "skills", "factory", "SKILL.md"), "utf8");
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  assert.ok(readme.includes("--no-verify"));
  assert.match(readme, /branch protection/);
  assert.match(skill, /The orchestrator never runs `git push`/);
  const approve = skill.slice(skill.indexOf("## /factory approve"), skill.indexOf("## /factory rework"));
  assert.match(approve, /pushed=false/);
  for (const [name, text] of [["SKILL.md", skill], ["README.md", readme]]) {
    for (const cmd of commandsIn(text).filter((c) => /^git\b.*\bpush\b/.test(c))) {
      assert.doesNotMatch(cmd, /\b(main|master|feat\/platform-and-business-brain|<base>)\b|--force|\s-f\b|--mirror|--delete|\s\+/, `${name}: ${cmd}`);
    }
    for (const line of text.split("\n").filter((l) => /authori[sz]ed|approved/i.test(l))) {
      assert.doesNotMatch(line, /ticket|prepared push|integration check|eligib/i, `${name}: ${line}`);
    }
  }
});

// ---- job 016 round 2: fail-closed stages and duplicate remote ids (security review S1) ----

test("gateCrossing fails closed: unknown, null or missing stages cross in both directions", () => {
  for (const odd of ["hold", "Build", "", null, undefined, 3]) {
    assert.equal(gateCrossing("spec-approval", odd), true, `spec-approval -> ${odd}`);
    assert.equal(gateCrossing(odd, "build"), true, `${odd} -> build`);
    assert.equal(gateCrossing(odd, "ready"), true, `${odd} -> ready`);
    assert.equal(gateCrossing("review", odd), true, `review -> ${odd}`);
  }
  assert.equal(gateCrossing("hold", "hold"), false, "no change is not a crossing");
  assert.equal(gateCrossing("build", "review"), false);
});

test("restore: duplicate remote ids and unknown/null stages are conflicts, never a two-hop path past spec-approval", () => {
  const w = world();
  const crit = { risk: "CRITICAL", criticalSeen: true };
  const v1 = JSON.parse(restoreScenario(w, (b) => {
    const J = (id) => b.jobs.find((j) => j.id === id);
    // the reviewer's case: one restore that would apply spec-approval -> "hold" -> build
    const dup = J("900-x");
    b.jobs.splice(b.jobs.indexOf(dup), 1, { ...dup, stage: "hold" }, { ...dup, stage: "build" });
    J("901-y").stage = "hold";
    J("902-z").stage = null;
    J("903-w").stage = "build";
    b.jobs.push(mkJob("904-remote-hold", { stage: "hold" }));
  }, { v1: (b) => b.jobs.push(mkJob("900-x", { stage: "spec-approval", ...crit }), mkJob("901-y", { stage: "spec-approval" }),
    mkJob("902-z", { stage: "spec-approval" }), mkJob("903-w", { stage: "hold" })) }));
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /applied \d{3}-/);
  assert.match(r.out, /applied 0,/);
  const after = wBoard(w);
  assert.deepEqual(after.jobs.map((j) => j.id), v1.jobs.map((j) => j.id), "remote-only 904 in an unknown stage is not added");
  after.jobs.forEach((j, i) => assert.equal(JSON.stringify(j), JSON.stringify(v1.jobs[i]), j.id));
  for (const id of ["900-x", "901-y", "902-z", "903-w", "904-remote-hold"]) {
    assert.equal(after.conflicts.filter((c) => c.jobId === id).length, 1, `one conflict for ${id}`);
  }
  const dupConflict = after.conflicts.find((c) => c.jobId === "900-x");
  assert.equal(JSON.parse(readFileSync(join(w.repo, dupConflict.remotePath), "utf8")).length, 2, "both remote copies kept");
  assert.match(after.persistence.alerts.join("\n"), /2 records with this id/);
  // a second restore changes nothing (the conflicts are already recorded)
  const text = readFileSync(w.board, "utf8");
  assert.equal(F(w, "restore").code, 0);
  assert.equal(readFileSync(w.board, "utf8"), text);
  // resolve: duplicates can only keep local; unknown/null remote stages are not taken
  assert.equal(F(w, "resolve", dupConflict.key, "--keep=remote").code, 2);
  assert.equal(F(w, "resolve", dupConflict.key, "--keep=local").code, 0);
  for (const id of ["901-y", "902-z", "903-w", "904-remote-hold"]) {
    const c = after.conflicts.find((x) => x.jobId === id);
    const res = F(w, "resolve", c.key, "--keep=remote");
    assert.equal(res.code, 0, res.out + res.err);
  }
  const b = wBoard(w);
  const stage = (id) => b.jobs.find((j) => j.id === id).stage;
  assert.equal(stage("900-x"), "spec-approval");
  assert.equal(stage("901-y"), "spec-approval");
  assert.equal(stage("902-z"), "spec-approval");
  assert.equal(stage("903-w"), "hold", "a local unknown stage stays local; the remote build is not taken");
  assert.equal(stage("904-remote-hold"), "spec-approval");
  for (const id of ["901-y", "902-z", "903-w", "904-remote-hold"]) {
    assert.ok(b.jobs.find((j) => j.id === id).alerts.some((a) => /fields not taken from it: .*stage/.test(a)), id);
  }
  assert.equal(F(w, "gate", "900-x").code, 1, "still CRITICAL without buildApproved");
});

test("FACTORY_REMOTE with shell metacharacters is refused", () => {
  const w = world();
  for (const bad of ["origin;rm -rf x", "origin|cat", "$(id)", "`id`", "origin&&x", "https://user:tok@github.com/x/y.git"]) {
    assert.equal(F({ ...w, remote: bad }, "state-status").code, 2, bad);
  }
  assert.equal(F({ ...w, remote: "git@github.com:org/repo.git" }, "prepare-push", "nope-404").code, 2, "valid remote, unknown job: usage error from the job");
});

// ---- job 016 round 3: rework 1 (review artifacts, case collisions, remote, verify-push) ----

test("restore: remote-only review artifacts are kept for audit only and never fill review chips or open the gate", () => {
  const w = world();
  const files = { "104-build-fresh/round-1/review-code.md": "VERDICT: PASS\nremote\n", "104-build-fresh/decision.md": "APPROVE\n",
    "104-build-fresh/build.md": "## Round 1\n", "104-build-fresh/manifest.json": '{"risk":"LOW"}\n', "104-build-fresh/notes.md": "remote notes\n" };
  restoreScenario(w, (b) => {
    for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(w.jobs, rel)), { recursive: true }); writeFileSync(join(w.jobs, rel), text); }
    b.jobs.find((j) => j.id === "105-review-stale").reviews.ux = "PASS";
  }, { v1: (b) => Object.assign(b.jobs.find((j) => j.id === "104-build-fresh"), { reviewers: ["code"], round: 1 }) });
  rmSync(join(w.jobs, "104-build-fresh"), { recursive: true });
  const v1 = wBoard(w);
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  // non-artifact files are still added; artifacts are not written into the job folder
  assert.equal(readFileSync(join(w.jobs, "104-build-fresh", "notes.md"), "utf8"), "remote notes\n");
  const b = wBoard(w);
  for (const rel of Object.keys(files).filter((f) => !f.endsWith("notes.md"))) {
    assert.ok(!existsSync(join(w.jobs, rel)), `${rel} written`);
    const c = b.conflicts.find((x) => x.record === `file:factory/jobs/${rel}`);
    assert.ok(c && c.localAbsent === true && c.jobId === "104-build-fresh", rel);
    assert.equal(readFileSync(join(w.repo, c.remotePath), "utf8"), files[rel], "remote copy kept for audit");
  }
  // a remote record that adds a review verdict is a conflict; the local record stays
  assert.ok(b.conflicts.some((c) => c.jobId === "105-review-stale"));
  assert.equal(JSON.stringify(b.jobs.find((j) => j.id === "105-review-stale")), JSON.stringify(v1.jobs.find((j) => j.id === "105-review-stale")));
  // the restored PASS doesn't count: chips stay pending, round incomplete, gate closed
  const s = F(w, "sync-reviews", "104-build-fresh");
  assert.match(s.out, /code=pending/);
  assert.match(s.out, /round complete: no/);
  assert.equal(F(w, "gate", "104-build-fresh").code, 1);
  // keep=local: still pending; only an explicit keep=remote brings the file in
  const review = b.conflicts.find((c) => c.record === "file:factory/jobs/104-build-fresh/round-1/review-code.md");
  for (const c of b.conflicts.filter((x) => x.jobId === "104-build-fresh" && x !== review)) assert.equal(F(w, "resolve", c.key, "--keep=local").code, 0);
  assert.equal(F(w, "gate", "104-build-fresh").code, 1, "the review conflict is still open");
  assert.equal(F(w, "resolve", review.key, "--keep=remote").code, 0);
  assert.match(F(w, "sync-reviews", "104-build-fresh").out, /code=PASS/);
  assert.equal(F(w, "gate", "104-build-fresh").code, 0);
  assert.ok(existsSync(join(w.repo, review.remotePath)) && existsSync(join(w.repo, review.localPath)));
});

test("restore: case-insensitive job id collisions are conflicts and stop the local jobs at needs-human", () => {
  const w = world();
  const crit = { risk: "CRITICAL", criticalSeen: true };
  restoreScenario(w, (b) => {
    b.jobs.push(mkJob("900-X", { stage: "spec" }), mkJob("910-a", { stage: "spec" }), mkJob("910-A", { stage: "spec" }), mkJob("920-B", { stage: "spec" }));
    mkdirSync(join(w.jobs, "900-X"), { recursive: true });
    writeFileSync(join(w.jobs, "900-X", "feature.md"), "remote\n");
  }, { v1: (b) => b.jobs.push(
    mkJob("900-x", { stage: "spec-approval", ...crit, history: [{ round: 1 }], alerts: ["2026-10-20 a"] }),
    mkJob("920-b", { stage: "build", round: 1, buildApproved: "2026-10-20T00:00:00.000Z", approvedVia: "factory-approve", decision: null })) });
  rmSync(join(w.jobs, "900-X"), { recursive: true });
  const before = wBoard(w);
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  const b = wBoard(w);
  assert.deepEqual(b.jobs.map((j) => j.id), before.jobs.map((j) => j.id), "no colliding job added");
  assert.ok(!existsSync(join(w.jobs, "900-X")), "files of a colliding id are not written");
  for (const [id, prev] of [["900-x", "spec-approval"], ["920-b", "build"]]) {
    const was = before.jobs.find((j) => j.id === id), now = b.jobs.find((j) => j.id === id);
    assert.equal(now.stage, "needs-human", id);
    assert.ok(now.waitingSince);
    assert.match(now.action, new RegExp(`case-insensitive job id collision.*set the stage back to ${prev}`));
    for (const f of [...APPROVAL_FIELDS, "history", "risk", "criticalSeen", "reviews", "round"]) assert.deepEqual(now[f], was[f], `${id} ${f}`);
    assert.deepEqual(now.alerts.slice(0, (was.alerts ?? []).length), was.alerts ?? []);
    assert.equal(now.alerts.length, (was.alerts ?? []).length + 1);
    assert.equal(F(w, "gate", id).code, 1, id);
  }
  for (const id of ["900-X", "910-a", "910-A", "920-B"]) {
    const c = b.conflicts.find((x) => x.record === `job:${id}`);
    assert.ok(c && c.caseCollision === true, id);
  }
  assert.equal(b.conflicts.find((x) => x.record === "job:900-X").jobId, "900-x");
  // a second restore changes nothing
  const text = readFileSync(w.board, "utf8");
  assert.equal(F(w, "restore").code, 0);
  assert.equal(readFileSync(w.board, "utf8"), text);
  // only --keep=local resolves a collision
  for (const c of b.conflicts) {
    assert.equal(F(w, "resolve", c.key, "--keep=remote").code, 2, c.key);
    assert.equal(F(w, "resolve", c.key, "--keep=local").code, 0, c.key);
  }
  assert.deepEqual(wBoard(w).jobs.map((j) => j.id), before.jobs.map((j) => j.id));
});

test("FACTORY_REMOTE containing :: (remote helpers) is refused", () => {
  const w = world();
  for (const bad of ["ext::sh", "foo::bar", "origin::x", "::"]) assert.equal(F({ ...w, remote: bad }, "state-status").code, 2, bad);
  assert.equal(F({ ...w, remote: "git@github.com:org/repo.git" }, "prepare-push", "nope-404").code, 2);
});

test("verify-push integration never sets integratedSha unless the remote tip is the job's own mergeCommit", () => {
  const w = world();
  const m1 = mergeJob(w, "301-a", { keepBranch: false });
  upsertJob(w, mkJob("301-a", { stage: "merged", mergeCommit: m1 }));
  const m2 = mergeJob(w, "302-b", { keepBranch: false });
  upsertJob(w, mkJob("302-b", { stage: "merged", mergeCommit: m2 }));
  const noIntegrated = () => assert.ok(wBoard(w).jobs.every((j) => j.integratedSha === undefined), "integratedSha set");
  // no ticket yet
  assert.equal(F(w, "verify-push", "integration").code, 1);
  assert.equal(F(w, "verify-push", "301-a").code, 1);
  const p = F(w, "prepare-integration", "301-a");
  assert.equal(p.code, 0, p.out);
  // remote tip mismatch: nothing pushed yet
  let v = F(w, "verify-push", "integration");
  assert.equal(v.code, 1);
  assert.match(v.out, /differs/);
  noIntegrated();
  assert.equal(runPrepared(w, p.out).code, 0);
  const good = readTicket(w, "claude-factory-integration");
  const tamper = (fields) => writeFileSync(ticketFile(w, "claude-factory-integration"), JSON.stringify({ ...good, ...fields }, null, 2));
  // ticket names another job: its mergeCommit is not the sha
  tamper({ jobId: "302-b" });
  v = F(w, "verify-push", "integration");
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /is not the mergeCommit of 302-b/);
  noIntegrated();
  // ticket names a job without mergeCommit, or no job at all
  for (const jobId of ["101-ready-sample", "999-missing"]) {
    tamper({ jobId });
    assert.equal(F(w, "verify-push", "integration").code, 0);
    noIntegrated();
  }
  // ticket sha differs from the remote tip, or names another target
  tamper({ sha: m2 });
  assert.equal(F(w, "verify-push", "integration").code, 1);
  tamper({ target: "claude/factory-state" });
  assert.equal(F(w, "verify-push", "integration").code, 1);
  noIntegrated();
  // a job whose mergeCommit was removed from the board
  editBoard(w, (b) => { delete b.jobs.find((j) => j.id === "301-a").mergeCommit; });
  tamper({});
  assert.equal(F(w, "verify-push", "integration").code, 0);
  noIntegrated();
  // the real case still works
  editBoard(w, (b) => { b.jobs.find((j) => j.id === "301-a").mergeCommit = m1; });
  tamper({});
  assert.equal(F(w, "verify-push", "integration").code, 0);
  assert.equal(wJob(w, "301-a").integratedSha, m1);
  assert.equal(wJob(w, "302-b").integratedSha, undefined);
});

// ---- job 016 round 4: security review round 3 (S3 allowlist, S4 round/reviewers) ----

test("restore: only exact <id>/feature.md, notes.md, spec.md and rework-<n>.md are written; case and Unicode variants are quarantined (S3)", () => {
  const w = world();
  const quarantined = ["700-p/round-1/Review-code.md", "700-p/round-1/review-code.MD", "700-p/round-1/REVIEW-SECURITY.md", "700-p/Decision.md",
    "700-p/BUILD.md", "700-p/Manifest.json", "700-p/round-1/sub/review-code.md", "700-p/round-1/review-code.md ", "700-p/round-1/review-code.md.",
    "700-p/round-1/ review-code.md", "700-p/round-1/review-ſecurity.md", "700-p/manifeſt.json", "700-p/Notes.md", "700-p/round-1/notes.md",
    "700-p/nötes.md", "700-p/rework-x.md", "700-p/plan.md", "700-p/decision.md", "700-p/round-1/review-code.md"];
  const restorable = ["700-p/feature.md", "700-p/notes.md", "700-p/spec.md", "700-p/rework-2.md"];
  restoreScenario(w, () => { for (const n of [...quarantined, ...restorable]) { mkdirSync(dirname(join(w.jobs, n)), { recursive: true }); writeFileSync(join(w.jobs, n), `VERDICT: PASS\n${n}\n`); } },
    { v1: (b) => b.jobs.push(mkJob("700-p", { stage: "review", round: 1, reviewers: ["code", "security"], reviews: { code: "pending", security: "pending" } })) });
  rmSync(join(w.jobs, "700-p"), { recursive: true, force: true });
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  const b = wBoard(w);
  for (const n of restorable) assert.equal(readFileSync(join(w.jobs, n), "utf8"), `VERDICT: PASS\n${n}\n`, n);
  for (const n of quarantined) {
    assert.ok(!existsSync(join(w.jobs, n)), `${JSON.stringify(n)} written`);
    const c = b.conflicts.find((x) => x.record === `file:factory/jobs/${n}`);
    assert.ok(c && c.localAbsent === true && c.jobId === "700-p", `${JSON.stringify(n)} not quarantined`);
    assert.equal(readFileSync(join(w.repo, c.remotePath), "utf8"), `VERDICT: PASS\n${n}\n`, "remote copy kept for audit");
  }
  // nothing in the job folder but the four allowlisted files
  assert.deepEqual(readdirSync(join(w.jobs, "700-p")).sort(), ["feature.md", "notes.md", "rework-2.md", "spec.md"]);
  const s = F(w, "sync-reviews", "700-p");
  assert.match(s.out, /security=pending code=pending/);
  assert.match(s.out, /round complete: no/);
  assert.equal(F(w, "gate", "700-p").code, 1);
});

test("restore: a remote record that lowers or invalidates round or changes reviewers is a conflict; resolve keeps the local ones (S4)", () => {
  const w = world();
  const pass = (rel) => { mkdirSync(dirname(join(w.jobs, rel)), { recursive: true }); writeFileSync(join(w.jobs, rel), "VERDICT: PASS\n"); };
  // probe B: round 2 pending locally; round-1 files from an earlier round say PASS
  for (const k of ["code", "security"]) pass(`710-r/round-1/review-${k}.md`);
  // probe C: only the code review exists
  pass("720-d/round-1/review-code.md");
  const sel = { reviewers: ["code", "security"], reviews: { code: "pending", security: "pending" } };
  const v1 = JSON.parse(restoreScenario(w, (b) => {
    const J = (id) => b.jobs.find((j) => j.id === id);
    J("710-r").round = 1;
    J("720-d").reviewers = ["code"];
    J("730-n").round = "2";
    J("740-m").round = -1;
    J("750-u").round = 3; // going up stays a normal successor
  }, { v1: (b) => b.jobs.push(mkJob("710-r", { stage: "review", round: 2, ...sel }), mkJob("720-d", { stage: "review", round: 1, ...sel }),
    mkJob("730-n", { stage: "review", round: 2, ...sel }), mkJob("740-m", { stage: "review", round: 1, ...sel }), mkJob("750-u", { stage: "review", round: 2, ...sel })) }));
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /applied 1,/);
  const b = wBoard(w);
  for (const id of ["710-r", "720-d", "730-n", "740-m"]) {
    assert.ok(b.conflicts.some((c) => c.jobId === id), `no conflict for ${id}`);
    assert.equal(JSON.stringify(b.jobs.find((j) => j.id === id)), JSON.stringify(v1.jobs.find((j) => j.id === id)), id);
  }
  assert.equal(b.jobs.find((j) => j.id === "750-u").round, 3);
  assert.match(b.persistence.alerts.join("\n"), /lowers or invalidates round/);
  assert.match(b.persistence.alerts.join("\n"), /changes the selected reviewers/);
  // the old PASS files don't count: round 2 is still read, and security is still required
  assert.equal(F(w, "gate", "710-r").code, 1);
  for (const c of b.conflicts) assert.equal(F(w, "resolve", c.key, "--keep=remote").code, 0, c.key);
  const after = wBoard(w);
  for (const id of ["710-r", "720-d", "730-n", "740-m"]) {
    const j = after.jobs.find((x) => x.id === id), was = v1.jobs.find((x) => x.id === id);
    assert.deepEqual([j.round, j.reviewers], [was.round, was.reviewers], id);
    assert.ok(j.alerts.some((a) => /fields not taken from it: .*(round|reviewers)/.test(a)), id);
  }
  const sB = F(w, "sync-reviews", "710-r");
  assert.match(sB.out, /round 2: security=pending code=pending/);
  assert.match(sB.out, /round complete: no/);
  const sC = F(w, "sync-reviews", "720-d");
  assert.match(sC.out, /security=pending code=PASS/);
  assert.match(sC.out, /round complete: no/);
});

// ---- job 016 round 5: rework 2 (NB1 restored stages and review evidence, NB3 job folder identity) ----

test("gateCrossing (NB1): moves into approval from a working stage, or into ready/needs-human/merged, cross", () => {
  for (const from of ["spec", "spec-approval", "build", "review", "approval"]) {
    for (const to of ["ready", "needs-human", "merged"]) assert.equal(gateCrossing(from, to), true, `${from} -> ${to}`);
    if (from !== "approval") assert.equal(gateCrossing(from, "approval"), true, `${from} -> approval`);
  }
  assert.equal(gateCrossing("needs-human", "ready"), true);
  assert.equal(gateCrossing("ready", "needs-human"), true);
  assert.equal(gateCrossing("build", "review"), false);
  assert.equal(gateCrossing("review", "build"), false);
  assert.equal(gateCrossing("ready", "ready"), false);
});

test("restore (NB1, probe M): a remote stage move toward merge is a conflict and resolve keeps the local stage", () => {
  const w = world();
  const sel = { reviewers: ["code", "security"], reviews: { code: "pending", security: "pending" } };
  const moves = { "810-m": ["review", "ready"], "811-m": ["build", "approval"], "812-m": ["review", "approval"], "813-m": ["approval", "ready"],
    "814-m": ["review", "needs-human"], "815-m": ["needs-human", "ready"], "816-m": ["approval", "needs-human"] };
  const v1 = JSON.parse(restoreScenario(w, (b) => {
    for (const [id, [, to]] of Object.entries(moves)) b.jobs.find((j) => j.id === id).stage = to;
    b.jobs.find((j) => j.id === "817-ok").stage = "review";
  }, { v1: (b) => b.jobs.push(...Object.entries(moves).map(([id, [from]]) => mkJob(id, { stage: from, round: 1, ...sel })),
    mkJob("817-ok", { stage: "build", round: 1, ...sel })) }));
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /applied 1,/);
  const b = wBoard(w);
  assert.equal(b.jobs.find((j) => j.id === "817-ok").stage, "review", "build -> review is still a normal successor");
  for (const id of Object.keys(moves)) {
    assert.ok(b.conflicts.some((c) => c.jobId === id), `no conflict for ${id}`);
    assert.equal(JSON.stringify(b.jobs.find((j) => j.id === id)), JSON.stringify(v1.jobs.find((j) => j.id === id)), id);
  }
  for (const c of b.conflicts) assert.equal(F(w, "resolve", c.key, "--keep=remote").code, 0, c.key);
  const after = wBoard(w);
  for (const [id, [from]] of Object.entries(moves)) {
    assert.equal(after.jobs.find((j) => j.id === id).stage, from, id);
    assert.equal(F(w, "merge-gate", id).code, 1, `${id}: no review evidence on disk`);
  }
});

test("merge-gate (NB1): needs the gate open, PASS files for the current round's selected reviewers, and decision.md", () => {
  const files = (id, rel, text) => writeJobFile(id, rel, text);
  // the stage alone never counts
  runWt(["set", "101-ready-sample", "round=1", 'reviewers=["code","security"]']);
  let r = runWt(["merge-gate", "101-ready-sample"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /MERGE GATE CLOSED: round-1\/review-code\.md missing; round-1\/review-security\.md missing|MERGE GATE CLOSED: round-1\/review-security\.md missing; round-1\/review-code\.md missing/);
  assert.match(r.out, /decision\.md missing/);
  files("101-ready-sample", "round-1/review-code.md", "VERDICT: PASS\n");
  files("101-ready-sample", "round-1/review-security.md", "VERDICT: CHANGES\n");
  jobWorktree("101-ready-sample", ["src/a.ts"]);
  decide("101-ready-sample");
  r = runWt(["merge-gate", "101-ready-sample"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /review-security\.md is not VERDICT: PASS/);
  // board chips saying PASS don't help
  runWt(["set", "101-ready-sample", 'reviews={"code":"PASS","security":"PASS"}']);
  assert.equal(runWt(["merge-gate", "101-ready-sample"]).code, 1);
  files("101-ready-sample", "round-1/review-security.md", "VERDICT: PASS\n");
  recordReviews("101-ready-sample"); // job 121: the review records save-report writes
  r = runWt(["merge-gate", "101-ready-sample"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /merge gate open \(round 1: security, code PASS on disk; decision\.md present for round 1 at HEAD\)/);
  // an earlier round's PASS files don't count for the current round
  runWt(["set", "101-ready-sample", "round=2"]);
  assert.equal(runWt(["merge-gate", "101-ready-sample"]).code, 1);
  runWt(["set", "101-ready-sample", "round=0"]);
  assert.match(runWt(["merge-gate", "101-ready-sample"]).out, /round 0 is not a review round/);
  // without reviewers, all four are required
  files("102-escalated-sample", "round-2/review-code.md", "VERDICT: PASS\n");
  jobWorktree("102-escalated-sample", ["src/a.ts"]);
  decide("102-escalated-sample", "ESCALATE\n");
  r = runWt(["merge-gate", "102-escalated-sample"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /review-security\.md missing; round-2\/review-ux\.md missing; round-2\/review-ui\.md missing/);
  for (const k of ["security", "ux", "ui"]) files("102-escalated-sample", `round-2/review-${k}.md`, "VERDICT: PASS\n");
  recordReviews("102-escalated-sample"); // job 121: the review records save-report writes
  assert.equal(runWt(["merge-gate", "102-escalated-sample"]).code, 0);
  // a closed gate (CRITICAL without buildApproved) prints the gate's own message
  for (const k of ["security", "ux", "ui", "code"]) files("113-critical-after-diff", `round-1/review-${k}.md`, "VERDICT: PASS\n");
  runWt(["set", "113-critical-after-diff", "round=1"]);
  jobWorktree("113-critical-after-diff", ["src/a.ts"]);
  decide("113-critical-after-diff", "ESCALATE\n");
  r = runWt(["merge-gate", "113-critical-after-diff"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /GATE CLOSED: board risk is CRITICAL; board records criticalSeen; no buildApproved/);
  runWt(["set", "113-critical-after-diff", "buildApproved=2026-10-21T00:00:00.000Z", "approvedVia=factory-approve"]);
  recordReviews("113-critical-after-diff"); // job 121: the review records save-report writes
  r = runWt(["merge-gate", "113-critical-after-diff"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /buildApproved 2026-10-21T00:00:00.000Z/);
  // jobs merged before (mergeCommit recorded) are not re-checked
  assert.match(runWt(["merge-gate", "107-merged-pushed"]).out, /already merged/);
  assert.equal(runWt(["merge-gate", "107-merged-pushed"]).code, 0);
  assert.equal(runWt(["merge-gate"]).code, 2);
  assert.equal(runWt(["merge-gate", "101-ready-sample", "x"]).code, 2);
});

test("merge-gate (NB1): an unresolved conflict keeps it closed even with full review evidence", () => {
  const w = world();
  editBoard(w, (b) => {
    Object.assign(b.jobs.find((j) => j.id === "101-ready-sample"), { round: 1, reviewers: ["code"] });
    b.conflicts = [{ key: "job-101-ready-sample", record: "job:101-ready-sample", jobId: "101-ready-sample", localPath: "factory/conflicts/job-101-ready-sample/local.json", remotePath: "factory/conflicts/job-101-ready-sample/remote.json", remoteSha: ZERO, detectedAt: "2026-10-21T00:00:00.000Z" }];
  });
  mkdirSync(join(w.jobs, "101-ready-sample", "round-1"), { recursive: true });
  writeFileSync(join(w.jobs, "101-ready-sample", "round-1", "review-code.md"), "VERDICT: PASS\n");
  writeFileSync(join(w.jobs, "101-ready-sample", "decision.md"), "APPROVE\n");
  const r = F(w, "merge-gate", "101-ready-sample");
  assert.equal(r.code, 1);
  assert.match(r.out, /unresolved conflict/);
});

test("restore (NB3): files are written only into a folder that is exactly a board job id", () => {
  const w = world();
  const bad = ["round-1/spec.md", "800-a./spec.md", "800-A/spec.md", "999-nojob/notes.md", "800-a /notes.md", "spec.md"];
  const good = ["800-a/notes.md", "830-new/feature.md"];
  restoreScenario(w, (b) => {
    b.jobs.push(mkJob("830-new", { stage: "spec" }));
    for (const n of [...bad, ...good]) { mkdirSync(dirname(join(w.jobs, n)), { recursive: true }); writeFileSync(join(w.jobs, n), `${n}\n`); }
  }, { v1: (b) => b.jobs.push(mkJob("800-a", { stage: "spec-approval" })) });
  for (const d of readdirSync(w.jobs)) rmSync(join(w.jobs, d), { recursive: true, force: true });
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out);
  for (const n of good) assert.equal(readFileSync(join(w.jobs, n), "utf8"), `${n}\n`, n);
  assert.deepEqual(readdirSync(w.jobs).sort(), ["800-a", "830-new"]);
  const b = wBoard(w);
  for (const n of bad) {
    const c = b.conflicts.find((x) => x.record === `file:factory/jobs/${n}`);
    assert.ok(c && c.localAbsent === true, `${JSON.stringify(n)} not quarantined`);
    assert.equal(readFileSync(join(w.repo, c.remotePath), "utf8"), `${n}\n`);
  }
  assert.equal(b.conflicts.find((x) => x.record === "file:factory/jobs/800-A/spec.md").jobId, "800-a", "the case variant closes 800-a's gate");
  assert.equal(F(w, "gate", "800-a").code, 1);
});

// ---- job 084: risk tiers, carry-forward, save-report --------------------------------

const GIT_ENV84 = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
function runWt(args, input) {
  // job 121: merge-gate resolves refs/heads/factory/<id> in FACTORY_REPO, i.e. the job's own worktree repo here
  if (typeof args[1] === "string" && /^[A-Za-z0-9._-]+$/.test(args[1]) && !args[1].includes("..") && existsSync(join(tmp, "wts", args[1], ".git"))) return runWtRepo(join(tmp, "wts", args[1]), args, input);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, FACTORY_BOARD: board, FACTORY_JOBS: jobs, FACTORY_WORKTREES: join(tmp, "wts") },
    encoding: "utf8", input: input ?? "",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// job 121: runWt with FACTORY_REPO set to the job's worktree repo (where refs/heads/factory/<id> lives)
function runWtRepo(repo, args, input) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, FACTORY_BOARD: board, FACTORY_JOBS: jobs, FACTORY_WORKTREES: join(tmp, "wts"), FACTORY_REPO: repo },
    encoding: "utf8", input: input ?? "",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// job 121: round-<round>/review-<k>.json for every real (not carried) review file of the
// current round, as save-report writes it at the current worktree HEAD (test fixtures write
// review files directly, so their records are written here before a merge-gate that passes)
function recordReviews(id) {
  const round = job(id).round;
  const dir = join(jobs, id, `round-${round}`);
  const head = spawnSync("git", ["-C", join(tmp, "wts", id), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  for (const k of ["security", "ux", "ui", "code"]) {
    const md = join(dir, `review-${k}.md`);
    if (!existsSync(md)) continue;
    const text = readFileSync(md, "utf8");
    if (/^Carried forward from round-/.test((text.split(/\r?\n/)[1] || "").trim())) continue;
    writeFileSync(join(dir, `review-${k}.json`), JSON.stringify({ round, area: k, head, trackedChanges: false, sha256: createHash("sha256").update(text).digest("hex"), savedAt: "2026-11-15T00:00:00.000Z" }, null, 2) + "\n");
  }
}
// A worktree at <tmp>/wts/<id> on branch factory/job cut from basebr, with `files` committed.
function jobWorktree(id, files) {
  const repo = join(tmp, "wts", id);
  mkdirSync(repo, { recursive: true });
  const git = (...a) => {
    const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8", env: GIT_ENV84 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "basebr");
  writeFileSync(join(repo, "README.md"), "x\n");
  git("add", "README.md"); git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "factory/job");
  git("symbolic-ref", `refs/heads/factory/${id}`, "refs/heads/factory/job"); // job 121: the branch merge-gate checks follows the worktree
  const commit = (paths, tag = "y") => {
    for (const f of paths) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), `${tag}\n`); git("add", f); }
    git("commit", "-q", "--allow-empty", "-m", `c ${tag}`);
    return git("rev-parse", "HEAD");
  };
  commit(files, "build");
  return { repo, commit, head: () => git("rev-parse", "HEAD") };
}
const setBoardBase = (base) => { const b = readBoard(); b.base = base; writeFileSync(board, JSON.stringify(b, null, 2) + "\n"); };
const decide = (id, text = "APPROVE\n") => {
  mkdirSync(join(jobs, id), { recursive: true });
  const r = runWt(["save-report", id, "decision"], text);
  assert.equal(r.code, 0, r.err);
  return r;
};
const writeManifest = (id, m) => writeJobFile(id, "manifest.json", JSON.stringify(m, null, 2) + "\n");
const readManifestOf = (id) => JSON.parse(readFileSync(join(jobs, id, "manifest.json"), "utf8"));

test("AC1: a LOW job without a security signal selects only code and merges without decision.md after classify --diff", () => {
  const id = "106-spec-no-agent";
  writeJobFile(id, "feature.md", "Fix label typo in the page header\n");
  assert.equal(runWt(["classify", id]).code, 0);
  assert.equal(job(id).risk, "LOW");
  assert.deepEqual(job(id).reviewers, ["code"]);
  const wt = jobWorktree(id, ["docs/notes.txt"]);
  setBoardBase("basebr");
  // without the diff check the approver's decision.md is still required
  runWt(["set", id, "round=1", "stage=ready"]);
  writeJobFile(id, "round-1/review-code.md", "VERDICT: PASS\n");
  let r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /decision\.md missing/);
  r = runWt(["classify", id, "--diff", "--base=basebr"]);
  assert.equal(r.code, 0, r.err);
  const m = readManifestOf(id);
  assert.equal(m.risk, "LOW");
  assert.ok(m.diff.checkedAt);
  assert.deepEqual(job(id).reviewers, ["code"]);
  recordReviews(id); // job 121: the review records save-report writes
  r = runWt(["merge-gate", id]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /round 1: code PASS on disk; LOW: no approver/);
  assert.equal(existsSync(join(jobs, id, "decision.md")), false);
  assert.equal(readManifestOf(id).diff.head, wt.head());
  assert.equal(readManifestOf(id).diff.base, "basebr");
  // round 2 security finding: a commit after classify --diff voids the exemption until a fresh check
  wt.commit(["docs/more.txt"], "late-docs");
  r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /classify --diff on the current worktree HEAD/);
  recordReviews(id); // job 121: the review records save-report writes
  assert.equal(runWt(["classify", id, "--diff", "--base=basebr"]).code, 0);
  r = runWt(["merge-gate", id]);
  assert.equal(r.code, 0, r.out);
  // the exemption needs the board's base and a readable worktree
  setBoardBase("otherbr");
  assert.equal(runWt(["merge-gate", id]).code, 1);
  setBoardBase("basebr");
  wt.commit(["src/platform/auth/session.ts"], "late");
  r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /classify --diff on the current worktree HEAD/);
  // a fresh classify --diff raises the risk for the auth path: the approver is needed again
  assert.equal(runWt(["classify", id, "--diff", "--base=basebr"]).code, 0);
  assert.equal(job(id).risk, "CRITICAL");
  assert.equal(runWt(["merge-gate", id]).code, 1);
  // a code CHANGES still closes it
  writeFileSync(join(jobs, id, "round-1", "review-code.md"), "VERDICT: CHANGES\n");
  assert.equal(runWt(["merge-gate", id]).code, 1);
});

test("AC2: merge-gate requires decision.md at MEDIUM+, with criticalSeen, without manifest.diff, or a non-LOW manifest", () => {
  const id = "112-low-copy";
  writeJobFile(id, "round-1/review-code.md", "VERDICT: PASS\n");
  const wt = jobWorktree(id, ["docs/a.txt"]);
  setBoardBase("basebr");
  const lowDiff = { risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [], diff: { base: "basebr", head: wt.head(), files: 1, signals: [], raisedFrom: null, checkedAt: "2026-10-22T00:00:00.000Z" } };
  writeManifest(id, lowDiff);
  recordReviews(id); // job 121: the review records save-report writes
  assert.equal(runWt(["merge-gate", id]).code, 0, "baseline: LOW exemption holds");
  const closed = (why) => {
    const r = runWt(["merge-gate", id]);
    assert.equal(r.code, 1, `${why}: ${r.out}`);
    assert.match(r.out, /decision\.md missing|GATE CLOSED/, why);
  };
  runWt(["set", id, "risk=MEDIUM"]); closed("board MEDIUM");
  runWt(["set", id, "risk=HIGH"]); closed("board HIGH");
  runWt(["set", id, "risk=LOW"]);
  writeManifest(id, { ...lowDiff, risk: "MEDIUM" }); closed("manifest MEDIUM");
  writeManifest(id, { ...lowDiff, criticalSeen: true }); closed("manifest criticalSeen");
  writeManifest(id, { ...lowDiff, diff: undefined }); closed("no manifest.diff");
  writeManifest(id, { ...lowDiff, diff: { ...lowDiff.diff, checkedAt: undefined } }); closed("no diff.checkedAt");
  rmSync(join(jobs, id, "manifest.json")); closed("no manifest");
  writeManifest(id, { ...lowDiff, diff: { ...lowDiff.diff, head: undefined } }); closed("no diff.head");
  writeManifest(id, { ...lowDiff, diff: { ...lowDiff.diff, head: "0".repeat(40) } }); closed("stale diff.head");
  writeManifest(id, { ...lowDiff, diff: { ...lowDiff.diff, base: "otherbr" } }); closed("diff.base is not board.base");
  writeManifest(id, lowDiff);
  rmSync(join(tmp, "wts", id), { recursive: true, force: true }); closed("worktree missing");
  jobWorktree(id, ["docs/a.txt"]);
  writeManifest(id, { ...lowDiff, diff: { ...lowDiff.diff, head: wt.head() } });
  runWt(["set", id, "criticalSeen=true"]);
  const r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, "board criticalSeen closes the gate");
  // with the build approved, criticalSeen still needs the approver's decision.md
  runWt(["set", id, "buildApproved=2026-10-22T00:00:00.000Z", "approvedVia=factory-approve"]);
  const approved = runWt(["merge-gate", id]);
  assert.equal(approved.code, 1, approved.out);
  assert.match(approved.out, /decision\.md missing/);
  recordReviews(id); // job 121: the review records save-report writes
  decide(id, "ESCALATE\n");
  assert.equal(runWt(["merge-gate", id]).code, 0);
});

test("AC3: raiseFromDiff drops ui/ux only at <= MEDIUM without ui paths or security; never code or security; never lowers", () => {
  const pair = [{ name: "code", reason: "always" }, { name: "ui", reason: "frontend surface" }, { name: "ux", reason: "frontend surface" }];
  const med = { risk: "MEDIUM", context: [], reviewers: pair };
  const r = raiseFromDiff(med, ["src/lib/urls.ts"]);
  assert.equal(r.risk, "MEDIUM");
  assert.deepEqual(names(r.reviewers), ["code"]);
  assert.deepEqual(names(r.droppedReviewers), ["ui", "ux"]);
  assert.ok(r.droppedReviewers.every((d) => /touches no ui path/.test(d.reason) && /frontend surface/.test(d.reason)));
  // LOW drops too, the risk is unchanged
  assert.deepEqual(names(raiseFromDiff({ ...med, risk: "LOW" }, ["src/lib/urls.ts"]).droppedReviewers), ["ui", "ux"]);
  // kept: HIGH, a web/ diff, dashboard.html, security selected, the diff raises to HIGH, an empty diff
  const keeps = [
    raiseFromDiff({ ...med, risk: "HIGH" }, ["src/lib/urls.ts"]),
    raiseFromDiff(med, ["src/lib/urls.ts", "web/app/page.tsx"]),
    raiseFromDiff(med, ["factory/dashboard.html"]),
    raiseFromDiff({ ...med, reviewers: [...pair, { name: "security", reason: "x" }] }, ["src/lib/urls.ts"]),
    raiseFromDiff(med, ["drizzle/0010.sql"]),
    raiseFromDiff(med, []),
  ];
  for (const k of keeps) {
    assert.ok(names(k.reviewers).includes("ui") && names(k.reviewers).includes("ux"), JSON.stringify(k.reviewers));
    assert.deepEqual(k.droppedReviewers, []);
    assert.ok(names(k.reviewers).includes("code"));
  }
  // code and security are never dropped, risk never decreases
  for (const risk of RISKS) {
    for (const paths of [[], ["src/lib/urls.ts"], ["README.md"], ["web/app/page.tsx"]]) {
      const x = raiseFromDiff({ risk, context: [], reviewers: [{ name: "code", reason: "a" }, { name: "security", reason: "b" }] }, paths);
      assert.ok(rankOf(x.risk) >= rankOf(risk));
      assert.ok(names(x.reviewers).includes("code") && names(x.reviewers).includes("security"));
      assert.ok(x.droppedReviewers.every((d) => d.name === "ui" || d.name === "ux"));
    }
  }
});

test("AC3: classify --diff records droppedReviewers in manifest.diff, prints them and updates board reviewers", () => {
  const id = "106-spec-no-agent";
  writeJobFile(id, "feature.md", "Change the dashboard page\n");
  writeManifest(id, { risk: "MEDIUM", context: [], reviewers: [{ name: "code", reason: "always" }, { name: "ui", reason: "frontend surface" }, { name: "ux", reason: "frontend surface" }] });
  runWt(["set", id, "risk=MEDIUM", 'reviewers=["code","ui","ux"]']);
  jobWorktree(id, ["src/lib/urls.ts"]);
  const r = runWt(["classify", id, "--diff", "--base=basebr"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /dropped reviewer ui: .*touches no ui path/);
  assert.match(r.out, /dropped reviewer ux:/);
  const m = readManifestOf(id);
  assert.deepEqual(names(m.diff.droppedReviewers), ["ui", "ux"]);
  assert.deepEqual(names(m.reviewers), ["code"]);
  assert.deepEqual(job(id).reviewers, ["code"]);
  assert.equal(m.risk, "MEDIUM");
});

test("AC4: sync-reviews writes round-N/reviewed.json with the worktree HEAD only once the round is complete", () => {
  const id = "104-build-fresh";
  const wt = jobWorktree(id, ["src/a.ts"]);
  runWt(["set", id, "round=1", 'reviewers=["code","ui"]']);
  const reviewed = join(jobs, id, "round-1", "reviewed.json");
  writeJobFile(id, "round-1/review-code.md", "VERDICT: PASS\n");
  let r = runWt(["sync-reviews", id]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /round complete: no/);
  assert.equal(existsSync(reviewed), false);
  writeJobFile(id, "round-1/review-ui.md", "VERDICT: CHANGES\n");
  r = runWt(["sync-reviews", id]);
  assert.match(r.out, /round complete: yes/);
  const rec = JSON.parse(readFileSync(reviewed, "utf8"));
  assert.equal(rec.sha, wt.head());
  assert.deepEqual(rec.reviewers, ["code", "ui"]);
  assert.equal(rec.round, 1);
  // written once: a later commit does not move the reviewed sha
  wt.commit(["src/b.ts"], "later");
  runWt(["sync-reviews", id]);
  assert.equal(JSON.parse(readFileSync(reviewed, "utf8")).sha, rec.sha);
  // no worktree: no reviewed.json, an alert instead
  runWt(["set", "105-review-stale", "round=1", 'reviewers=["code"]']);
  writeJobFile("105-review-stale", "round-1/review-code.md", "VERDICT: PASS\n");
  r = runWt(["sync-reviews", "105-review-stale"]);
  assert.equal(r.code, 0);
  assert.equal(existsSync(join(jobs, "105-review-stale", "round-1", "reviewed.json")), false);
  assert.match(job("105-review-stale").alerts.at(-1), /reviewed\.json not written/);
});

// Round 1 reviewed at the build commit with `verdicts`, then a rework commit of `rework` paths, round 2.
function reworkScenario(id, { reviewers, verdicts = {}, risk = "MEDIUM", build = ["src/a.ts", "web/app/page.tsx"], rework = ["src/a.ts"] }) {
  const wt = jobWorktree(id, build);
  runWt(["set", id, "round=1", `risk=${risk}`, `reviewers=${JSON.stringify(reviewers)}`]);
  writeManifest(id, { risk, context: [], reviewers: reviewers.map((n) => ({ name: n, reason: "t" })) });
  for (const k of reviewers) writeJobFile(id, `round-1/review-${k}.md`, `VERDICT: ${verdicts[k] || "PASS"}\nreal review\n`);
  assert.match(runWt(["sync-reviews", id]).out, /reviewed\.json: /);
  wt.commit(rework, "rework");
  runWt(["set", id, "round=2", "stage=review"]);
  return wt;
}
const review2 = (id, k) => join(jobs, id, "round-2", `review-${k}.md`);

test("AC5: carry-forward writes ui/ux PASS when the rework touches only src/, never code", () => {
  const id = "104-build-fresh";
  const wt = reworkScenario(id, { reviewers: ["code", "ui", "ux"] });
  const r = runWt(["carry-forward", id]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /carried ui, ux/);
  assert.match(r.out, /not carried code: code is never carried forward/);
  assert.equal(existsSync(review2(id, "code")), false);
  for (const k of ["ui", "ux"]) {
    const lines = readFileSync(review2(id, k), "utf8").split("\n");
    assert.equal(lines[0], "VERDICT: PASS");
    assert.equal(lines[1], `Carried forward from round-1 (${JSON.parse(readFileSync(join(jobs, id, "round-1", "reviewed.json"), "utf8")).sha.slice(0, 7)}..${wt.head().slice(0, 7)}): no ${k} paths changed`);
  }
  const cf = JSON.parse(readFileSync(join(jobs, id, "round-2", "carry-forward.json"), "utf8"));
  assert.deepEqual([...cf.carried].sort(), ["ui", "ux"]);
  assert.equal(cf.head, wt.head());
  assert.equal(cf.refused.find((x) => x.name === "code").reason, "code is never carried forward");
  // with code PASS on disk and decision.md, merge-gate verifies the carried files and opens
  writeJobFile(id, "round-2/review-code.md", "VERDICT: PASS\n");
  recordReviews(id); // job 121: the review records save-report writes
  decide(id);
  const g = runWt(["merge-gate", id]);
  assert.equal(g.code, 0, g.out);
  // round 1 is not a rework round
  runWt(["set", id, "round=1"]);
  assert.equal(runWt(["carry-forward", id]).code, 2);
});

test("AC5: carry-forward refuses ui/ux when web/ changed, and a previous review that was not PASS", () => {
  const a = "104-build-fresh";
  reworkScenario(a, { reviewers: ["code", "ui", "ux"], rework: ["web/app/page.tsx"] });
  let r = runWt(["carry-forward", a]);
  assert.match(r.out, /carried nothing/);
  assert.match(r.out, /not carried ui: diff touches ui paths: web\/app\/page\.tsx/);
  assert.match(r.out, /not carried ux: diff touches ui paths/);
  assert.equal(existsSync(review2(a, "ui")), false);
  const b = "105-review-stale";
  reworkScenario(b, { reviewers: ["code", "ui", "ux"], verdicts: { ui: "CHANGES" } });
  r = runWt(["carry-forward", b]);
  assert.match(r.out, /carried ux/);
  assert.match(r.out, /not carried ui: round-1\/review-ui\.md is not VERDICT: PASS/);
  assert.equal(existsSync(review2(b, "ui")), false);
});

test("AC5: carry-forward refuses security at HIGH, on security-type or permissions paths, and when the reviewer set changed", () => {
  const sec = ["code", "security"];
  const cases = [
    ["101-ready-sample", { reviewers: sec, risk: "HIGH", build: ["src/a.ts"], rework: ["src/b.ts"] }, /not carried security: risk HIGH >= HIGH/],
    ["104-build-fresh", { reviewers: sec, risk: "MEDIUM", build: ["src/a.ts"], rework: ["src/platform/permissions/can.ts"] }, /not carried security: (risk CRITICAL|diff touches security-type paths: permissions)/],
    ["105-review-stale", { reviewers: sec, risk: "MEDIUM", build: ["src/a.ts"], rework: ["src/webhooks/whatsapp.ts"] }, /not carried security: (risk|diff touches security-type paths: security)/],
    ["106-spec-no-agent", { reviewers: sec, risk: "LOW", build: ["src/a.ts"], rework: [".claude/agents/builder.md"] }, /not carried security: (risk|diff touches security-type paths: permissions)/],
  ];
  for (const [id, sc, re] of cases) {
    reworkScenario(id, sc);
    const r = runWt(["carry-forward", id]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, re, id);
    assert.equal(existsSync(review2(id, "security")), false, id);
  }
  // a MEDIUM security selection with a src/-only rework may carry (security-type paths untouched)
  reworkScenario("102-escalated-sample", { reviewers: sec, risk: "MEDIUM", build: ["src/a.ts"], rework: ["src/lib/urls.ts"] });
  assert.match(runWt(["carry-forward", "102-escalated-sample"]).out, /carried security/);
  // reviewer set changed since reviewed.json: nothing is carried
  reworkScenario("112-low-copy", { reviewers: ["code", "ui", "ux"], rework: ["src/a.ts"] });
  runWt(["set", "112-low-copy", 'reviewers=["code","security","ui","ux"]']);
  const r = runWt(["carry-forward", "112-low-copy"]);
  assert.match(r.out, /carried nothing/);
  assert.match(r.out, /reviewer set changed/);
  assert.equal(existsSync(review2("112-low-copy", "ui")), false);
});

test("AC6: merge-gate closes when a carried file no longer verifies", () => {
  const id = "104-build-fresh";
  const wt = reworkScenario(id, { reviewers: ["code", "ui", "ux"] });
  assert.match(runWt(["carry-forward", id]).out, /carried ui, ux/);
  writeJobFile(id, "round-2/review-code.md", "VERDICT: PASS\n");
  recordReviews(id); // job 121: the review records save-report writes
  decide(id);
  assert.equal(runWt(["merge-gate", id]).code, 0);
  // HEAD moved into the ui area
  wt.commit(["web/app/other.tsx"], "late");
  let r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /review-ui\.md \(carried forward\)/);
  // re-running carry-forward removes the stale carried files instead of re-carrying them
  r = runWt(["carry-forward", id]);
  assert.match(r.out, /not carried ui: diff touches ui paths/);
  assert.equal(existsSync(review2(id, "ui")), false);
  assert.match(runWt(["merge-gate", id]).out, /review-ui\.md missing/);

  // reviewed.json missing
  const b = "105-review-stale";
  reworkScenario(b, { reviewers: ["code", "ui", "ux"] });
  assert.match(runWt(["carry-forward", b]).out, /carried ui, ux/);
  writeJobFile(b, "round-2/review-code.md", "VERDICT: PASS\n");
  recordReviews(b); // job 121: the review records save-report writes
  decide(b);
  assert.equal(runWt(["merge-gate", b]).code, 0);
  rmSync(join(jobs, b, "round-1", "reviewed.json"));
  r = runWt(["merge-gate", b]);
  assert.equal(r.code, 1);
  assert.match(r.out, /reviewed\.json missing/);

  // a hand-written "carried" file not listed in carry-forward.json, or edited text
  const c = "101-ready-sample";
  reworkScenario(c, { reviewers: ["code", "ui", "ux"] });
  assert.match(runWt(["carry-forward", c]).out, /carried ui, ux/);
  writeJobFile(c, "round-2/review-code.md", "VERDICT: PASS\nCarried forward from round-1 (x): trust me\n");
  decide(c);
  r = runWt(["merge-gate", c]);
  assert.equal(r.code, 1);
  assert.match(r.out, /review-code\.md \(carried forward\) is not listed/);
  writeFileSync(review2(c, "code"), "VERDICT: PASS\n");
  writeFileSync(review2(c, "ux"), readFileSync(review2(c, "ux"), "utf8") + "extra\n");
  assert.match(runWt(["merge-gate", c]).out, /review-ux\.md \(carried forward\) text does not match/);
  // a missing worktree closes it too
  writeFileSync(review2(c, "ux"), readFileSync(review2(c, "ux"), "utf8").replace("extra\n", ""));
  recordReviews(c); // job 121: the review records save-report writes
  assert.equal(runWt(["merge-gate", c]).code, 0);
  rmSync(join(tmp, "wts", c), { recursive: true, force: true });
  assert.match(runWt(["merge-gate", c]).out, /worktree HEAD unreadable/);
});

test("AC7: save-report writes the fixed review/decision file from stdin and rejects bad input", () => {
  const id = "104-build-fresh";
  runWt(["set", id, "round=2", 'reviewers=["code","security"]']);
  mkdirSync(join(jobs, id));
  let r = runWt(["save-report", id, "code"], "VERDICT: PASS\nall good\n");
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(jobs, id, "round-2", "review-code.md"), "utf8"), "VERDICT: PASS\nall good\n");
  r = runWt(["save-report", id, "decision"], "ESCALATE\nCRITICAL job\n");
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(jobs, id, "decision.md"), "utf8"), "ESCALATE\nCRITICAL job\n");
  const rejects = [
    [["save-report", id, "code"], "VERDICT: PASS\nagain\n", /already exists/],
    [["save-report", id, "decision"], "APPROVE\n", /already exists/],
    [["save-report", id, "security"], "Looks fine\nVERDICT: PASS\n", /first line must be VERDICT/],
    [["save-report", id, "security"], "VERDICT: MAYBE\n", /first line must be VERDICT/],
    [["save-report", id, "security"], "", /first line must be VERDICT/],
    [["save-report", id, "security"], "VERDICT: PASS\nCarried forward from round-1 (a..b): no security paths changed\n", /can't claim to be carried forward/],
    [["save-report", id, "approver"], "APPROVE\n", /unknown report area/],
    [["save-report", id, "../x"], "VERDICT: PASS\n", /unknown report area/],
    [["save-report", id, "round-2/review-code.md"], "VERDICT: PASS\n", /unknown report area/],
    [["save-report", id, "ui"], "VERDICT: PASS\n", /not a selected reviewer/],
    [["save-report", "999-nojob", "code"], "VERDICT: PASS\n", /no job 999-nojob/],
    [["save-report", "../104-build-fresh", "code"], "VERDICT: PASS\n", /invalid job id/],
    [["save-report", id], "VERDICT: PASS\n", /save-report needs/],
    [["save-report", id, "code", "extra"], "VERDICT: PASS\n", /save-report needs/],
  ];
  for (const [args, input, re] of rejects) {
    const x = runWt(args, input);
    assert.equal(x.code, 2, `${args.join(" ")}: ${x.out}`);
    assert.match(x.err, re, args.join(" "));
  }
  assert.equal(existsSync(join(jobs, id, "round-2", "review-security.md")), false);
  assert.equal(existsSync(join(jobs, "x")), false);
  // job 121: save-report also wrote the code review's record; no other file appeared
  assert.ok(existsSync(join(jobs, id, "round-2", "review-code.json")));
  rmSync(join(jobs, id, "round-2", "review-code.json"));
  assert.deepEqual(readdirSync(join(jobs, id, "round-2")).sort(), ["review-code.md"]);
  // decision first line is checked too; a job folder must exist
  rmSync(join(jobs, id, "decision.md"));
  assert.match(runWt(["save-report", id, "decision"], "VERDICT: PASS\n").err, /APPROVE or ESCALATE/);
  assert.match(runWt(["save-report", "112-low-copy", "code"], "VERDICT: PASS\n").err, /job folder not found/);
});

test("AC9-AC11: agent files and SKILL/README name save-report, carry-forward, the sha rule and 2 widths; LOW has no approver", () => {
  const read = (...p) => readFileSync(join(HERE, "..", ...p), "utf8");
  for (const a of ["code-reviewer", "security-reviewer", "ui-reviewer", "ux-reviewer", "approver"]) {
    assert.match(read(".claude", "agents", `${a}.md`), /save-report/, a);
  }
  const skill = read(".claude", "skills", "factory", "SKILL.md");
  assert.match(skill, /carry-forward/);
  assert.match(read("factory", "README.md"), /carry-forward/);
  assert.match(read(".claude", "agents", "approver.md"), /same sha|rev-parse HEAD/);
  for (const a of ["builder", "ui-reviewer"]) assert.match(read(".claude", "agents", `${a}.md`), /2 widths|375/, a);
  const low = skill.split("\n").find((l) => l.startsWith("- LOW:"));
  assert.ok(low && !low.includes("approver"), low);
});

test("round 2 review fix: a decision.md from an earlier round or HEAD never counts; save-report archives it", () => {
  const id = "104-build-fresh";
  const wt = jobWorktree(id, ["src/a.ts"]);
  runWt(["set", id, "round=1", 'reviewers=["code"]']);
  writeJobFile(id, "round-1/review-code.md", "VERDICT: PASS\n");
  recordReviews(id); // job 121: the review records save-report writes
  assert.match(decide(id).out, /round 1 at /);
  assert.equal(runWt(["merge-gate", id]).code, 0);
  // same round: no overwrite
  const again = runWt(["save-report", id, "decision"], "ESCALATE\n");
  assert.equal(again.code, 2);
  assert.match(again.err, /already exists for round 1/);
  // edited after saving
  writeFileSync(join(jobs, id, "decision.md"), "APPROVE\nedited\n");
  assert.match(runWt(["merge-gate", id]).out, /decision\.md changed since it was saved/);
  writeFileSync(join(jobs, id, "decision.md"), "APPROVE\n");
  // HEAD moved after the decision (same round)
  wt.commit(["src/b.ts"], "after-decision");
  let r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /decision\.md was saved at .*worktree HEAD is .*\(stale\)/);
  // rework: round 2 with PASS reviews; the round-1 decision is stale
  runWt(["set", id, "round=2"]);
  writeJobFile(id, "round-2/review-code.md", "VERDICT: PASS\n");
  r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /decision\.md is from round 1, not round 2 \(stale\)/);
  r = decide(id, "ESCALATE\nround 2\n");
  assert.match(r.out, /previous decision moved to round-1\/decision\.md/);
  assert.equal(readFileSync(join(jobs, id, "round-1", "decision.md"), "utf8"), "APPROVE\n");
  assert.equal(JSON.parse(readFileSync(join(jobs, id, "round-1", "decision.json"), "utf8")).round, 1);
  assert.equal(JSON.parse(readFileSync(join(jobs, id, "decision.json"), "utf8")).head, wt.head());
  recordReviews(id); // job 121: the review records save-report writes
  r = runWt(["merge-gate", id]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /decision\.md present for round 2 at HEAD/);
});

test("round 2 review fix: an unrecorded decision.md never counts; archiving fails closed", () => {
  const id = "104-build-fresh";
  jobWorktree(id, ["src/a.ts"]);
  runWt(["set", id, "round=1", 'reviewers=["code"]']);
  writeJobFile(id, "round-1/review-code.md", "VERDICT: PASS\n");
  writeJobFile(id, "decision.md", "APPROVE\n"); // written by hand (old flow)
  let r = runWt(["merge-gate", id]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /decision\.md has no decision\.json record/);
  // round 1: nowhere earlier to archive it
  r = runWt(["save-report", id, "decision"], "APPROVE\n");
  assert.equal(r.code, 2);
  assert.match(r.err, /can't be archived/);
  // round 2: archived as the previous round's; an occupied archive slot is refused
  runWt(["set", id, "round=2"]);
  writeJobFile(id, "round-1/decision.md", "ESCALATE\n");
  r = runWt(["save-report", id, "decision"], "APPROVE\n");
  assert.equal(r.code, 2);
  assert.match(r.err, /can't archive the previous decision/);
  rmSync(join(jobs, id, "round-1", "decision.md"));
  decide(id);
  assert.equal(readFileSync(join(jobs, id, "round-1", "decision.md"), "utf8"), "APPROVE\n");
  // a record from a later round than the board's is refused
  writeJobFile(id, "decision.json", JSON.stringify({ round: 5 }));
  r = runWt(["save-report", id, "decision"], "APPROVE\n");
  assert.equal(r.code, 2);
  assert.match(r.err, /can't be archived/);
});

// ---- job 110: stale board base guard (SKILL.md "Session start." step 1) ----
// Every test extracts the step 1 command from SKILL.md and runs it through sh with REPO
// replaced by a throwaway path, so the docs and the tests can't drift apart.

const SKILL_MD = join(HERE, "..", ".claude", "skills", "factory", "SKILL.md");
const NEXT_GEN = "claude/suppoty-next-gen";
const SEED_BASE = "feat/platform-and-business-brain";
function sessionStart() {
  const skill = readFileSync(SKILL_MD, "utf8");
  const from = skill.indexOf("**Session start.**");
  const to = skill.indexOf("**Saving state.**", from);
  assert.ok(from >= 0 && to > from, "Session start. section");
  return skill.slice(from, to);
}
function baseCheckCommand() {
  const cmds = [...sessionStart().matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((c) => c.startsWith("node -e"));
  assert.equal(cmds.length, 1, `exactly one node -e span: ${cmds.join("\n")}`);
  return cmds[0];
}
// the documented command with REPO replaced; FACTORY_BOARD unset unless given
function baseCheck(repo, { board, cwd, w } = {}) {
  assert.match(repo, /^[A-Za-z0-9_/.-]+$/, "throwaway path needs no shell quoting");
  const cmd = baseCheckCommand();
  assert.ok(cmd.endsWith("' REPO"), cmd);
  const env = { ...process.env };
  delete env.FACTORY_BOARD;
  if (board !== undefined) env.FACTORY_BOARD = board;
  if (w) { env.PATH = `${w.shim}:${process.env.PATH}`; env.FACTORY_GIT_LOG = w.log; }
  const r = spawnSync("sh", ["-c", `${cmd.slice(0, -"REPO".length)}${repo}`], { cwd: cwd ?? tmp, env, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
// state the check must leave alone: board bytes and mtime, worktree status, refs, shim log
function roSnapshot(w, path) {
  const st = existsSync(path) ? statSync(path) : null;
  return JSON.stringify({
    bytes: st ? (st.isFile() ? readFileSync(path, "base64") : "dir") : "none", mtime: st ? st.mtimeMs : 0,
    status: gok(w.repo, "status", "--porcelain=v1", "--untracked-files=all"), refs: refsOf(w.repo), log: readFileSync(w.log, "utf8"),
  });
}
function readOnlyCheck(w, path, opts = {}) {
  const before = roSnapshot(w, path);
  const r = baseCheck(w.repo, { ...opts, w });
  assert.equal(roSnapshot(w, path), before, `the check changed state reading ${path}`);
  return r;
}
const boardWithBase = (base) => { const b = JSON.parse(readFileSync(FIXTURE, "utf8")); b.base = base; return JSON.stringify(b, null, 2) + "\n"; };

test("session start (AC2, AC10): one read-only node -e span as step 1, before F state-status", () => {
  const sec = sessionStart();
  const cmd = baseCheckCommand();
  for (const s of ["FACTORY_BOARD", "board.json", NEXT_GEN]) assert.ok(cmd.includes(s), s);
  assert.ok(cmd.startsWith("node -e '"));
  assert.equal((cmd.match(/'/g) || []).length, 2, "the whole script is one single-quoted word");
  assert.ok(!cmd.includes("!"));
  assert.equal(unquotedGlobs(cmd), false);
  assert.ok(cmd.includes('process.env.FACTORY_BOARD||p.join(process.argv[1],"factory","board.json")'), "resolves like factory.mjs");
  assert.doesNotMatch(cmd, /writeFile|appendFile|rename|mkdir|unlink|rmSync|rmdir|copyFile|symlink|utimes|child_process|spawn|exec|https?|\bnet\b|\bgit\b|fetch|push/);
  const s1 = sec.indexOf("\n1. "), s2 = sec.indexOf("\n2. "), at = sec.indexOf(cmd);
  assert.ok(s1 >= 0 && s1 < at && at < s2, "the command is in step 1");
  assert.ok(sec.slice(s2).startsWith("\n2. Run `F state-status`"));
  assert.ok(at < sec.indexOf("F state-status"));
  const step1 = sec.slice(s1, s2);
  for (const s of ["stop", "`/factory restore`", "node REPO/factory/factory.mjs resolve <key> --keep=remote", "`board` conflict", "no `F set`"]) assert.ok(step1.includes(s), s);
  for (const c of commandsIn(sec)) assert.doesNotMatch(c, /\bpush\b/, c);
});

test("session start (AC3): the 108/109 commands, stop rule and step references stay, after step 1", () => {
  const sec = sessionStart();
  const STOP = '"Stop", in every step\nbelow (state-status and base sync alike), means: do not stash, reset, force, switch\n' +
    "branches or retry; do not start or continue any factory job; report the failing command\nand its output to the human.\n1. ";
  assert.ok(sec.includes(STOP), "Stop definition unchanged");
  const order = [baseCheckCommand(), "F state-status", "git -C REPO symbolic-ref --short HEAD", "git -C REPO fetch origin claude/factory-integration",
    "git -C REPO merge-base --is-ancestor origin/claude/factory-integration claude/suppoty-next-gen",
    "git -C REPO merge-base --is-ancestor claude/suppoty-next-gen origin/claude/factory-integration",
    "git -C REPO merge --ff-only origin/claude/factory-integration"].map((s) => [s, sec.indexOf(s)]);
  for (let i = 1; i < order.length; i++) assert.ok(order[i][1] > order[i - 1][1], `${order[i][0]} after ${order[i - 1][0]}`);
  assert.ok(sec.includes("continue with step 3."));
  assert.ok(!sec.includes("continue with step 2"));
  for (const s of ["\n3. `git -C REPO symbolic-ref", "\n4. `git -C REPO fetch", "\n5. If `git -C REPO merge-base", "\n6. A non-zero exit from the merge"]) assert.ok(sec.includes(s), s);
  assert.ok(!sec.includes("\n7. "));
  assert.match(sec, /pre-push hook reads `base` only from\n`<checkout>\/factory\/board.json` and ignores `FACTORY_BOARD`/);
});

test("base check (AC4, AC5, AC7): only an exact claude/suppoty-next-gen base passes; read-only, path always printed", () => {
  const w = world({ base: NEXT_GEN });
  const run = (label, setup) => {
    rmSync(w.board, { recursive: true, force: true });
    setup();
    const r = readOnlyCheck(w, w.board);
    assert.ok(r.out.includes(w.board), `${label}: prints the board path:\n${r.out}`);
    return r;
  };
  assert.equal(run("correct", () => writeFileSync(w.board, boardWithBase(NEXT_GEN))).code, 0);
  const bad = [
    ["seed base", () => writeFileSync(w.board, boardWithBase(SEED_BASE))],
    ["integration base", () => writeFileSync(w.board, boardWithBase("claude/factory-integration"))],
    ["trailing space", () => writeFileSync(w.board, boardWithBase(`${NEXT_GEN} `))],
    ["base missing", () => { const b = JSON.parse(boardWithBase(NEXT_GEN)); delete b.base; writeFileSync(w.board, JSON.stringify(b)); }],
    ["base null", () => writeFileSync(w.board, boardWithBase(null))],
    ["board null", () => writeFileSync(w.board, "null\n")],
    ["missing file", () => {}],
    ["directory", () => mkdirSync(w.board)],
    ["invalid JSON", () => writeFileSync(w.board, '{"base":"claude/suppoty-next-gen",\n')],
  ];
  for (const [label, setup] of bad) assert.notEqual(run(label, setup).code, 0, label);
  assert.equal(readFileSync(w.log, "utf8"), "", "no git call");
});

test("base check (AC6, AC7): FACTORY_BOARD is honoured exactly like factory.mjs", () => {
  const w = world({ base: NEXT_GEN });
  const alt = join(w.root, "alt-board.json");
  // FACTORY_BOARD correct, repo board stale -> 0; the reverse -> non-zero
  writeFileSync(w.board, boardWithBase(SEED_BASE));
  writeFileSync(alt, boardWithBase(NEXT_GEN));
  let r = readOnlyCheck(w, alt, { board: alt });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(alt));
  writeFileSync(w.board, boardWithBase(NEXT_GEN));
  writeFileSync(alt, boardWithBase(SEED_BASE));
  r = readOnlyCheck(w, alt, { board: alt });
  assert.notEqual(r.code, 0, r.out);
  assert.ok(r.out.includes(alt));
  // an empty FACTORY_BOARD falls back to REPO/factory/board.json
  r = readOnlyCheck(w, w.board, { board: "" });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(w.board));
  writeFileSync(w.board, boardWithBase(SEED_BASE));
  assert.notEqual(readOnlyCheck(w, w.board, { board: "" }).code, 0);
  // a relative FACTORY_BOARD resolves against the process cwd
  const rel = join(w.root, "rel", "b.json");
  mkdirSync(dirname(rel));
  writeFileSync(rel, boardWithBase(NEXT_GEN));
  r = readOnlyCheck(w, rel, { board: "rel/b.json", cwd: w.root });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`board ${rel} base`), r.out);
  // a missing board prints the same path as factory.mjs's "board not found: <path>"
  for (const [b, cwd] of [[join(w.root, "nope.json"), tmp], ["nope/b.json", w.root], ["../nope.json", w.repo]]) {
    const f = spawnSync(process.execPath, [SCRIPT, "gate", "x"], { cwd, encoding: "utf8",
      env: { ...process.env, ...GIT_ENV, PATH: `${w.shim}:${process.env.PATH}`, FACTORY_GIT_LOG: w.log,
        FACTORY_BOARD: b, FACTORY_JOBS: w.jobs, FACTORY_REPO: w.repo, FACTORY_REMOTE: w.remote } });
    const m = /board not found: (.+)$/m.exec(f.stderr);
    assert.ok(m, f.stderr);
    r = readOnlyCheck(w, m[1], { board: b, cwd });
    assert.notEqual(r.code, 0);
    assert.ok(r.out.includes(`board unreadable: ${m[1]}: `), `${b}: ${r.out}`);
  }
  assert.equal(readFileSync(w.log, "utf8"), "", "no git call");
});

test("stale base (AC8): claude/suppoty-next-gen is still refused by pushTargetAllowed and the pre-push hook", () => {
  for (const kind of ["state", "job", "integration"]) {
    assert.equal(pushTargetAllowed(NEXT_GEN, { kind, id: "x", base: SEED_BASE }).ok, false, kind);
  }
  const w = world({ base: NEXT_GEN });
  const inst = F(w, "install-hooks");
  assert.equal(inst.code, 0, inst.out);
  editBoard(w, (b) => { b.base = SEED_BASE; });
  assert.notEqual(baseCheck(w.repo).code, 0);
  writeFileSync(join(w.repo, "ff.txt"), "ff\n");
  gok(w.repo, "add", "ff.txt");
  gok(w.repo, "commit", "-q", "-m", "ff base");
  const other = join(w.root, "other-board.json");
  writeFileSync(other, boardWithBase(NEXT_GEN));
  for (const extra of [{}, { FACTORY_BOARD: other }]) {
    const before = refsOf(w.remote);
    const r = spawnSync(REAL_GIT, ["push", w.remote, NEXT_GEN], { cwd: w.repo, encoding: "utf8", env: { ...process.env, ...GIT_ENV, ...extra } });
    assert.notEqual(r.status, 0, `pushed with ${JSON.stringify(extra)}`);
    assert.match(r.stderr, /factory pre-push: refused/);
    assert.equal(refsOf(w.remote), before);
  }
});

test("stale base (AC9): restore records a board conflict; resolve --keep=remote fixes the base and the check passes", () => {
  const w = world({ base: NEXT_GEN });
  restoreScenario(w, (b) => { b.base = NEXT_GEN; }, { v1: (b) => { b.base = SEED_BASE; } });
  assert.equal(wBoard(w).base, SEED_BASE);
  const r = F(w, "restore");
  assert.equal(r.code, 1, r.out + r.err);
  const conflict = wBoard(w).conflicts.find((c) => c.record === "board");
  assert.ok(conflict, r.out);
  assert.equal(wBoard(w).base, SEED_BASE, "restore leaves the local base");
  let c = baseCheck(w.repo);
  assert.notEqual(c.code, 0, c.out);
  assert.ok(c.out.includes(w.board));
  const res = F(w, "resolve", conflict.key, "--keep=remote");
  assert.equal(res.code, 0, res.out + res.err);
  assert.equal(wBoard(w).base, NEXT_GEN);
  c = baseCheck(w.repo);
  assert.equal(c.code, 0, c.out);
});

test("README (AC11): historical seed and authoritative board near claude/factory-state; hook ignores FACTORY_BOARD", () => {
  const lines = readFileSync(join(HERE, "README.md"), "utf8").split("\n");
  const near = (i) => lines.slice(Math.max(0, i - 3), i + 4).join("\n");
  for (const word of ["historical seed", "authoritative"]) {
    const hits = lines.map((l, i) => [l, i]).filter(([l]) => l.includes(word));
    assert.ok(hits.some(([, i]) => near(i).includes("claude/factory-state")), word);
  }
  const seed = lines.findIndex((l) => l.includes("historical seed"));
  assert.match(near(seed), new RegExp(SEED_BASE));
  const para = lines.slice(seed, seed + 10).join(" ");
  for (const s of ["`board` conflict", "--keep=remote", "not edited or merged", "does not read `FACTORY_BOARD`", "allowlist"]) {
    assert.ok(para.includes(s), s);
  }
  const fresh = lines.findIndex((l) => l.startsWith("**Fresh cloud session.**"));
  const freshText = lines.slice(fresh, fresh + 6).join(" ");
  assert.ok(freshText.indexOf("node -e") < freshText.indexOf("F state-status"), "board check comes first");
});

// ---- job 115: Business OS context, regression table, alignment (alert-only) -----------

const PRODUCT_JOBS = {
  web: { feature: "Add a services list", spec: likely("web/app/(app)/services/page.tsx") },
  src: { feature: "Add a services list", spec: likely("src/services/catalog.ts") },
  featureOnly: { feature: "Add a services list" },
};

test("job 115 AC2: every product job gets business-os at every risk, forced or computed", () => {
  for (const [name, input] of Object.entries(PRODUCT_JOBS)) {
    for (const risk of [undefined, ...RISKS]) {
      const r = classify(input, risk ? { risk } : {});
      const bos = r.context.find((c) => c.name === "business-os");
      assert.ok(bos, `${name} @${risk ?? "computed"}: ${names(r.context)}`);
      assert.equal(bos.reason, "product job: Business OS context");
      assert.equal(names(r.context).at(-1), "business-os", "listed last, like CONTEXT_FILES");
    }
  }
  assert.equal(CONTEXT_FILES.at(-1), "business-os");
  assert.equal(CONTEXT_FILES.length, 8);
});

test("job 115 AC3: raiseFromDiff adds business-os for web/ and src/ paths only", () => {
  const start = { risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [] };
  for (const paths of [["web/app/(app)/dashboard/page.tsx"], ["src/api/x.ts"], ["factory/factory.mjs", "src/api/x.ts"]]) {
    const r = raiseFromDiff(start, paths);
    assert.ok(names(r.context).includes("business-os"), `${paths}: ${names(r.context)}`);
    assert.match(r.context.find((c) => c.name === "business-os").reason, /^diff touches product paths \(/);
  }
  for (const paths of [["factory/README.md"], ["factory/factory.mjs"], ["docs/x.md"], []]) {
    assert.ok(!names(raiseFromDiff(start, paths).context).includes("business-os"), String(paths));
  }
  // never removed once selected
  const kept = raiseFromDiff({ ...start, context: [{ name: "business-os", reason: "x" }] }, ["factory/README.md"]);
  assert.ok(names(kept.context).includes("business-os"));
});

test("job 115 AC4: factory-only selection is unchanged unless the text names the product direction", () => {
  const f = (feature, path = "factory/factory.mjs") => ({ feature, spec: likely(path) });
  const expect = [
    // FA2: factory/factory.mjs is a factory-policy hard boundary, so security-rules joins lessons
    [f("Tidy factory/README.md wording"), undefined, ["security-rules", "lessons"]],
    [f("Speed up the board helper"), undefined, ["security-rules", "lessons"]],
    [f("Speed up the board helper"), "LOW", ["security-rules", "lessons"]],
    [f("Speed up the board helper"), "MEDIUM", ["security-rules", "lessons"]],
    [f("Speed up the board helper", "factory/README.md"), undefined, ["lessons"]],
    [f("Speed up the board helper"), "HIGH", ["security-rules", "lessons"]],
    [f("Tune the auth keyword list"), undefined, ["security-rules", "lessons"]],
    [{ feature: fixture("job-008-feature.md"), spec: fixture("job-008-spec.md") }, undefined, ["security-rules", "lessons"]],
  ];
  for (const [input, risk, ctx] of expect) {
    assert.deepEqual(names(classify(input, risk ? { risk } : {}).context), ctx, `${input.feature.slice(0, 40)} @${risk}`);
  }
  // naming the product direction adds business-os and nothing else
  const plain = classify(f("Update the notes", "factory/README.md"));
  const os = classify(f("Update the Business OS roadmap notes", "factory/README.md"));
  assert.deepEqual(names(os.context), [...names(plain.context), "business-os"]);
  assert.match(os.context.at(-1).reason, /business os, roadmap/);
  assert.equal(os.risk, plain.risk);
  assert.deepEqual(os.reviewers, plain.reviewers);
  for (const term of ["navigation", "AI Agent Studio", "Business Intelligence", "workspace", "WORKSPACES", "roadmap"]) {
    assert.ok(names(classify(f(`Tidy the ${term} notes`)).context).includes("business-os"), term);
  }
  // Goal and Scope count as well
  assert.ok(names(classify({ feature: "Tidy notes", spec: `## Goal\nAlign with the Business OS.\n${likely("factory/README.md")}` }).context).includes("business-os"));
  // negated mentions don't add it
  for (const feature of ["Tidy the board helper with no navigation change", "Tidy the board helper without changing the roadmap",
    "Do not change the workspace", "no navigation changes"]) {
    assert.deepEqual(names(classify(f(feature)).context), ["security-rules", "lessons"], feature);
    assert.deepEqual(names(classify(f(feature, "factory/README.md")).context), ["lessons"], feature);
  }
  assert.deepEqual(businessOsTerms("no navigation change; add a roadmap"), ["roadmap"]);
  assert.deepEqual(businessOsTerms("businesses osmosis"), []);
});

// Expected values generated by running the same inputs against
// `git show claude/suppoty-next-gen:factory/factory.mjs` (job 115 build.md has the command).
test("job 115 AC5: risk, jobType and reviewers equal the pre-job classifier (regression table)", () => {
  const f = (feature, path) => ({ feature, spec: likely(path) });
  const j7 = { feature: fixture("job-007-feature.md"), spec: fixture("job-007-spec.md") };
  const j8 = { feature: fixture("job-008-feature.md"), spec: fixture("job-008-spec.md") };
  const board = f("Speed up the board helper", "factory/factory.mjs");
  const table = [
    ["SAMPLES.low", SAMPLES.low, undefined, "LOW", "ui", ["code"]],
    ["SAMPLES.api", SAMPLES.api, undefined, "MEDIUM", "api", ["code"]],
    ["SAMPLES.apiWeb", SAMPLES.apiWeb, undefined, "MEDIUM", "api", ["code", "ui", "ux"]],
    ["SAMPLES.migration", SAMPLES.migration, undefined, "CRITICAL", "database", ["code", "security"]], // FA2 raise
    ["SAMPLES.auth", SAMPLES.auth, undefined, "HIGH", "auth", ["code", "security"]],
    ["SAMPLES.destructive", SAMPLES.destructive, undefined, "CRITICAL", "destructive-data", ["code", "security"]],
    ["SAMPLES.infra", SAMPLES.infra, undefined, "CRITICAL", "infra", ["code", "security"]],
    ["SAMPLES.empty", SAMPLES.empty, undefined, "MEDIUM", "feature", ["code"]],
    ["job-007 fixtures", j7, undefined, "LOW", "ui", ["code"]],
    ["job-008 fixtures", j8, undefined, "CRITICAL", "security", ["code", "security"]],
    ["factory-only README wording", f("Tidy factory/README.md wording", "factory/factory.mjs"), undefined, "CRITICAL", "factory", ["code", "security"]], // FA2 raise
    ["factory-only board helper", board, undefined, "CRITICAL", "factory", ["code", "security"]], // FA2 raise
    ["factory-only board helper @LOW", board, "LOW", "LOW", "factory", ["code", "security"]], // FA2 raise
    ["factory-only board helper @MEDIUM", board, "MEDIUM", "MEDIUM", "factory", ["code", "security"]], // FA2 raise
    ["factory-only board helper @HIGH", board, "HIGH", "HIGH", "factory", ["code", "security"]],
    ["factory-only auth keyword list", f("Tune the auth keyword list", "factory/factory.mjs"), undefined, "CRITICAL", "auth", ["code", "security"]], // FA2 raise
    ["factory-only Business OS roadmap", f("Update the Business OS roadmap notes", "factory/README.md"), undefined, "MEDIUM", "factory", ["code"]],
    ["factory-only no navigation change", f("Tidy the board helper with no navigation change", "factory/factory.mjs"), undefined, "CRITICAL", "factory", ["code", "security"]], // FA2 raise
    ["SAMPLES.api @LOW", SAMPLES.api, "LOW", "LOW", "api", ["code"]],
    ["SAMPLES.low @LOW", SAMPLES.low, "LOW", "LOW", "ui", ["code"]],
    ["feature-only @LOW", { feature: "Add a last-updated date" }, "LOW", "LOW", "feature", ["code"]],
    ["SAMPLES.api @MEDIUM", SAMPLES.api, "MEDIUM", "MEDIUM", "api", ["code"]],
    ["SAMPLES.low @MEDIUM", SAMPLES.low, "MEDIUM", "MEDIUM", "ui", ["code", "ui", "ux"]],
    ["feature-only @MEDIUM", { feature: "Add a last-updated date" }, "MEDIUM", "MEDIUM", "feature", ["code"]],
    ["SAMPLES.api @HIGH", SAMPLES.api, "HIGH", "HIGH", "api", ["code", "security"]],
    ["SAMPLES.low @HIGH", SAMPLES.low, "HIGH", "HIGH", "ui", ["code", "security", "ui", "ux"]],
    ["feature-only @HIGH", { feature: "Add a last-updated date" }, "HIGH", "HIGH", "feature", ["code", "security"]],
    ["SAMPLES.api @CRITICAL", SAMPLES.api, "CRITICAL", "CRITICAL", "api", ["code", "security"]],
    ["SAMPLES.low @CRITICAL", SAMPLES.low, "CRITICAL", "CRITICAL", "ui", ["code", "security", "ui", "ux"]],
    ["feature-only @CRITICAL", { feature: "Add a last-updated date" }, "CRITICAL", "CRITICAL", "feature", ["code", "security"]],
  ];
  for (const [name, input, forced, risk, jobType, reviewers] of table) {
    const r = classify(input, forced ? { risk: forced } : {});
    assert.deepEqual([r.risk, r.jobType, names(r.reviewers)], [risk, jobType, reviewers], name);
  }
  const code = [{ name: "code", reason: "always" }];
  const diffs = [
    ["diff web/ @LOW", "LOW", ["web/app/(app)/dashboard/page.tsx"], "LOW", ["code"]],
    ["diff src/api @MEDIUM", "MEDIUM", ["src/api/x.ts"], "MEDIUM", ["code"]],
    ["diff factory/README.md @LOW", "LOW", ["factory/README.md"], "MEDIUM", ["code"]],
    ["diff factory/factory.mjs @LOW", "LOW", ["factory/factory.mjs"], "CRITICAL", ["code", "security"]], // FA2 raise
    ["diff factory + src @LOW", "LOW", ["factory/factory.mjs", "src/api/x.ts"], "CRITICAL", ["code", "security"]], // FA2 raise
    ["diff src/auth @MEDIUM", "MEDIUM", ["src/auth/x.ts"], "CRITICAL", ["code", "security"]], // FA2 raise
    ["diff docs @MEDIUM", "MEDIUM", ["docs/x.md"], "MEDIUM", ["code"]],
  ];
  for (const [name, start, paths, risk, reviewers] of diffs) {
    const r = raiseFromDiff({ risk: start, reviewers: code, context: [] }, paths);
    assert.deepEqual([r.risk, names(r.reviewers)], [risk, reviewers], name);
  }
  assert.ok(table.length + diffs.length >= 20);
});

const ALIGNED_SPEC = `# Spec\n## Goal\nAdd a services list.\n## Business OS alignment\n- area: Services (planned)\n${likely("web/app/(app)/services/page.tsx")}`;
const BOS_CTX = [{ name: "ui-guidelines", path: "factory/context/ui-guidelines.md", reason: "x" }, { name: "business-os", path: "factory/context/business-os.md", reason: "x" }];

test("job 115 AC6: alignmentCheck reports what a product job is missing", () => {
  assert.deepEqual(alignmentCheck({ manifest: { context: BOS_CTX }, spec: ALIGNED_SPEC }),
    { productJob: true, contextOk: true, sectionOk: true, missing: [] });
  const noCtx = alignmentCheck({ manifest: { context: BOS_CTX.slice(0, 1) }, spec: ALIGNED_SPEC });
  assert.deepEqual([noCtx.productJob, noCtx.contextOk, noCtx.sectionOk, noCtx.missing.length], [true, false, true, 1]);
  assert.match(noCtx.missing[0], /business-os/);
  const noSection = alignmentCheck({ manifest: { context: BOS_CTX }, spec: ALIGNED_SPEC.replace("## Business OS alignment", "## Notes") });
  assert.deepEqual([noSection.productJob, noSection.contextOk, noSection.sectionOk, noSection.missing.length], [true, true, false, 1]);
  assert.match(noSection.missing[0], /Business OS alignment/);
  const factoryOnly = alignmentCheck({ manifest: { context: [{ name: "lessons" }] }, spec: `## Goal\nTidy.\n${likely("factory/README.md")}` });
  assert.deepEqual(factoryOnly, { productJob: false, contextOk: false, sectionOk: false, missing: [] });
  // no manifest and no spec: a product job missing both
  assert.equal(alignmentCheck({}).missing.length, 2);
  // board-style string context is accepted too
  assert.equal(alignmentCheck({ manifest: { context: ["business-os"] }, spec: ALIGNED_SPEC }).contextOk, true);
});

test("job 115 AC6: alignment CLI is alert-only and always exits 0", () => {
  const id = "104-build-fresh";
  const gateFields = { stage: "review", risk: "HIGH", reviewers: ["code", "security"], reviews: { code: "PASS", security: "pending" },
    approval: { by: "owner" }, gate: { open: true }, buildApproved: true, history: [{ round: 1, reviews: { code: "CHANGES" } }] };
  for (const [k, v] of Object.entries(gateFields)) assert.equal(run("set", id, `${k}=${JSON.stringify(v)}`).code, 0);
  const strip = (j) => { const { alerts, updated, ...rest } = j; return rest; };
  const setCase = (manifestCtx, spec) => {
    writeJobFile(id, "manifest.json", JSON.stringify({ risk: "HIGH", context: manifestCtx }));
    writeJobFile(id, "spec.md", spec);
  };
  // aligned product job: nothing written at all
  setCase(BOS_CTX, ALIGNED_SPEC);
  let before = readFileSync(board, "utf8");
  let r = run("alignment", id);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /product job; business-os context yes; Business OS alignment section yes/);
  assert.equal(readFileSync(board, "utf8"), before);
  // missing context, then missing section: one alert each, nothing else changes
  for (const [ctx, spec, why] of [[BOS_CTX.slice(0, 1), ALIGNED_SPEC, /business-os not in manifest/],
    [BOS_CTX, ALIGNED_SPEC.replace("## Business OS alignment", "## Notes"), /Business OS alignment/]]) {
    setCase(ctx, spec);
    const prev = job(id);
    const manifestBefore = readFileSync(join(jobs, id, "manifest.json"), "utf8");
    r = run("alignment", id);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /alert-only/);
    const next = job(id);
    assert.deepEqual(strip(next), strip(prev));
    for (const k of ["stage", "risk", "reviewers", "reviews", "approval", "gate", "spec", "history", "buildApproved"]) assert.deepEqual(next[k], prev[k], k);
    assert.equal(next.alerts.length, (prev.alerts || []).length + 1);
    assert.match(next.alerts.at(-1), why);
    assert.notEqual(next.updated, prev.updated);
    assert.equal(readFileSync(join(jobs, id, "manifest.json"), "utf8"), manifestBefore, "manifest untouched");
  }
  // factory-only job without business-os: no alert, nothing written
  setCase([{ name: "lessons" }], `## Goal\nTidy.\n${likely("factory/README.md")}`);
  before = readFileSync(board, "utf8");
  r = run("alignment", id);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /factory-only job/);
  assert.equal(readFileSync(board, "utf8"), before);
  // no manifest or spec at all: still exit 0, one alert
  assert.equal(run("alignment", "106-spec-no-agent").code, 0);
  assert.equal(job("106-spec-no-agent").alerts.length, 1);
  // usage errors keep the existing error exit
  assert.equal(run("alignment", "999-unknown").code, 2);
  assert.equal(run("alignment").code, 2);
  assert.equal(run("alignment", id, "extra").code, 2);
});

test("job 115 AC6: alignment is not used by gate, merge-gate or check-spec", () => {
  const src = readFileSync(SCRIPT, "utf8");
  for (const fn of ["cmdGate", "cmdMergeGate", "cmdCheckSpec"]) {
    const start = src.indexOf(`function ${fn}(`);
    assert.ok(start > 0, fn);
    const end = src.indexOf("\nfunction ", start + 1);
    assert.ok(!/alignment/i.test(src.slice(start, end)), `${fn} mentions alignment`);
  }
  assert.match(src, /alignment <id>\s+alert-only/);
});

// ---- job 119 (FA2, narrow): path-based risk hardening ---------------------------------
// Paths only raise: hard-boundary paths give CRITICAL, security paths HIGH+, and fail-closed
// path forms (quoted, escaped, absolute, outside the repo, unverifiable) give CRITICAL. The
// text rules are byte-identical to base 713d4df and nothing parses safety sentences.
import * as FACTORY from "./factory.mjs";
import { DIFF_RULES, SECURITY_PATH_RULE, boundaryCandidates, gitUnquote, hardBoundary, likelyPaths, normalizePath, securityPaths } from "./factory.mjs";

const LOW_START = { risk: "LOW", reviewers: [{ name: "code", reason: "always" }], context: [] };
const hasHard = (r, where) => r.signals.some((s) => s.startsWith("hard-boundary ") && s.endsWith(`(${where})`));
const areasOf = (p) => hardBoundary([p]).map((h) => h.area);
// a CRITICAL hard-boundary hit as a Likely files path (classify) and as a diff path (raiseFromDiff)
function assertHard(p, area, { likelyToo = true } = {}) {
  const d = raiseFromDiff({ risk: "LOW" }, [p]);
  assert.equal(d.risk, "CRITICAL", `${JSON.stringify(p)} diff: ${d.signals}`);
  assert.ok(hasHard(d, "diff") && names(d.reviewers).includes("security"), `${JSON.stringify(p)} diff: ${d.signals}`);
  if (area) assert.ok(d.signals.some((s) => s.startsWith(`hard-boundary ${area}: `)), `${JSON.stringify(p)} diff: ${d.signals}`);
  if (!likelyToo) return;
  const r = classify({ feature: "Tidy code", spec: likely(p) });
  assert.equal(r.risk, "CRITICAL", `${JSON.stringify(p)} likely files: ${r.signals}`);
  assert.ok(hasHard(r, "likely files") && names(r.reviewers).includes("security"), `${JSON.stringify(p)} likely files: ${r.signals}`);
  if (area) assert.ok(r.signals.some((s) => s.startsWith(`hard-boundary ${area}: `)), `${JSON.stringify(p)} likely files: ${r.signals}`);
}

test("job 119 AC8: owner hard-boundary paths are CRITICAL with a hard-boundary signal and the security reviewer (Likely files and diff)", () => {
  for (const p of ["drizzle/0010.sql", "src/platform/data-access/migrations/0040_x.sql", "src/platform/data-access/schema/x.ts",
    "src/platform/auth/x.ts", "src/platform/authorization/roles.ts", "web/middleware.ts", ".env.local", "web/lib/env.ts",
    "src/platform/billing/x.ts", "Dockerfile", "render.yaml", ".github/workflows/x.yml", "factory/factory.mjs", "factory/hooks/pre-push",
    "factory/board.json", ".claude/agents/builder.md", ".claude/skills/factory/SKILL.md", "CLAUDE.md", "src/ai/orchestration/answer-policy.ts",
    "src/platform/security/webhook-verifier.ts"]) {
    assertHard(p);
    assert.ok(hardBoundary([p]).length > 0, p);
  }
  // a forced lower risk keeps the security reviewer, even for a database-only hit
  assert.ok(names(classify({ feature: "Tidy code", spec: likely("drizzle/0010.sql") }, { risk: "LOW" }).reviewers).includes("security"));
  // ordinary product and factory paths are not hard boundaries (factory/fixtures/ is factory-policy since job 123, FA3b)
  for (const p of ["web/app/page.tsx", "src/api/faq.ts", "factory/README.md", "src/author.ts", "src/lib/urls.ts", "docs/x.md"]) {
    assert.deepEqual(areasOf(p), [], p);
  }
});

test("job 119 AC9: factory/context is the factory-context hard boundary in every path form", () => {
  for (const p of ["factory/context/lessons.md", "factory/context/security-rules.md", "./factory/context/lessons.md", "factory//context/lessons.md",
    "factory/x/../context/lessons.md", "src/../factory/context/lessons.md", "FACTORY/Context/Lessons.MD", "factory\\context\\lessons.md",
    "factory/context/", "factory/context/lessons.md/", "factory/context", '"factory/context/l\\303\\251ssons.md"',
    "factory/\\143ontext/lessons.md", "\uff46actory/context/lessons.md", "fac\u200Btory/context/lessons.md"]) {
    assert.ok(areasOf(p).includes("factory-context"), `${JSON.stringify(p)}: ${areasOf(p)}`);
    assertHard(p, "factory-context");
  }
  assert.ok(!areasOf("factory/contextual.md").includes("factory-context"));
  assert.equal(raiseFromDiff(LOW_START, ["factory/contextual.md"]).risk, "MEDIUM");
});

// The 21 files in scripts/ at base 713d4df (git ls-tree -r --name-only 713d4df scripts/); factory/README.md holds the same table.
// seed.ts and staging-smoke.sh are CRITICAL (d) explicit paths since job 123 (FA3b).
const SCRIPTS_TIERS = [
  ["scripts/check-customer-ui.cjs", "CRITICAL"], ["scripts/ci/test-evidence-allowlist.json", "CRITICAL"],
  ["scripts/ci/test-evidence.d.mts", "CRITICAL"], ["scripts/ci/test-evidence.mjs", "CRITICAL"], ["scripts/db-init.sh", "CRITICAL"],
  ["scripts/setup-dev-db.sh", "CRITICAL"], ["scripts/setup-test-db-local.sh", "CRITICAL"], ["scripts/setup-test-db.sh", "CRITICAL"],
  ["scripts/staging-equivalent/api.ts", "CRITICAL"], ["scripts/staging-equivalent/auth-stub.cjs", "CRITICAL"],
  ["scripts/staging-equivalent/design-shots.cjs", "HIGH"], ["scripts/staging-equivalent/e2e.cjs", "HIGH"],
  ["scripts/staging-equivalent/run.sh", "CRITICAL"], ["scripts/staging-equivalent/seed.ts", "CRITICAL"], ["scripts/staging-smoke.sh", "CRITICAL"],
  ["scripts/teardown-test-db-local.sh", "CRITICAL"], ["scripts/teardown-test-db.sh", "CRITICAL"], ["scripts/verify-launch-readiness.ts", "CRITICAL"],
  ["scripts/verify-production-deploy.ts", "CRITICAL"], ["scripts/workspace-404-probe.sh", "HIGH"], ["scripts/workspace-web-checks.cjs", "HIGH"],
];

test("job 119 AC10a: every base scripts/ file gets its tier, the security reviewer and security-rules (Likely files and diff)", () => {
  assert.equal(SCRIPTS_TIERS.length, 21);
  for (const [p, tier] of SCRIPTS_TIERS) {
    const r = classify({ feature: "Tidy code", spec: likely(p) });
    const d = raiseFromDiff({ risk: "LOW" }, [p]);
    for (const [where, x] of [["likely files", r], ["diff", d]]) {
      assert.equal(x.risk, tier, `${p} ${where}: ${x.signals}`);
      assert.equal(x.signals.some((s) => s.startsWith("hard-boundary scripts-control: ")), tier === "CRITICAL", `${p} ${where}: ${x.signals}`);
      assert.ok(names(x.reviewers).includes("security") && names(x.context).includes("security-rules"), `${p} ${where}`);
    }
    assert.deepEqual(securityPaths([p]), [p]);
  }
});

const AC10B = ["scripts/rotate-secrets.sh", "scripts/release.sh", "scripts/factory-policy-sync.mjs", "scripts/set-permissions.ts", "scripts/env-check.sh",
  "scripts/rotateSecrets.ts", "scripts/deployProd.sh", "scripts/db2-init.sh", "scripts/DBInit.sh", "scripts/deploy+prod.sh", "scripts/rotate@secrets.sh",
  "scripts/run(deploy).sh", "scripts/deploy~1.sh", "scripts/deploy prod.sh", "scripts/check_x.sh", "scripts/verifyX.ts"];

test("job 119 AC10b/c: scripts-control tokens, camelCase and digit splits, first-token check/verify and path normalisation", () => {
  for (const p of AC10B) {
    assert.ok(areasOf(p).includes("scripts-control"), `${p}: ${areasOf(p)}`);
    // a space splits a Likely files token, so "deploy prod.sh" is checked in the diff only
    assertHard(p, "scripts-control", { likelyToo: !p.includes(" ") });
  }
  for (const p of ["SCRIPTS/CI/x.mjs", "./scripts//ci/x.mjs", "scripts\\deploy.sh", "./Scripts//x/../deployProd.sh", "src/../scripts/rotateSecrets.ts"]) {
    assert.ok(areasOf(p).includes("scripts-control"), `${p}: ${areasOf(p)}`);
    assertHard(p, "scripts-control");
  }
  // staging is not a CRITICAL token, and check/verify count only as the basename's first token
  for (const p of ["scripts/staging-x.sh", "scripts/checkout.sh", "scripts/x-check.sh", "scripts/reverify.ts", "scripts/keyboard.ts"]) {
    assert.deepEqual(areasOf(p), [], p);
    assert.equal(raiseFromDiff(LOW_START, [p]).risk, "HIGH", p);
  }
});

test("job 119 AC10d: factory/README.md has the same 21-row scripts tier table", () => {
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  const rows = [...readme.matchAll(/^ *\| `(scripts\/[^`]+)` \| (CRITICAL|HIGH) \|/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, SCRIPTS_TIERS);
});

test("job 119 AC11: fail-closed paths are CRITICAL in raiseFromDiff and as Likely files tokens; gitUnquote and the 100 KB bound", () => {
  for (const p of ['".claude/agents/\\303\\251vil.md"', '"src/platform/\\320\\260uth/x.ts"', '"drizzle/\\303\\251.sql"', '"\\057factory/factory.mjs"',
    "/etc/passwd", "C:\\x", "C:x", "~/x", "..\\x", "web/../../x", "src/platform/\u0430uth/x.ts"]) {
    assertHard(p);
  }
  // likelyPaths (byte-identical to base) drops some of them; boundaryCandidates adds them back
  assert.deepEqual(likelyPaths("- C:\\x\n- ..\\x\n- C:x"), []);
  assert.deepEqual(boundaryCandidates("- `C:\\x`\n- ..\\x\n- C:x, ~ and (~/y)"), ["~/y", "C:\\x", "..\\x", "C:x", "~"]);
  // the areas: outside the repo is factory-policy, quoted/escaped/non-ASCII is unverifiable-path
  for (const p of ["/etc/passwd", "C:\\x", "C:x", "~/x", "..\\x", "web/../../x", "\uff23:x", "\u200B~/x"]) assert.ok(areasOf(p).includes("factory-policy"), p);
  assert.ok(areasOf('"\\057factory/factory.mjs"').includes("factory-policy"));
  for (const p of ['"drizzle/\\303\\251.sql"', "src/platform/\u0430uth/x.ts", "web/app/p\u00e4ge.tsx", "x/".repeat(600)]) {
    assert.ok(areasOf(p).includes("unverifiable-path"), p.slice(0, 40));
  }
  assert.ok(areasOf('"drizzle/\\303\\251.sql"').includes("database"), "the decoded form is matched too");
  assert.equal(gitUnquote('"src/platform/\\320\\260uth/x.ts"'), "src/platform/\u0430uth/x.ts");
  assert.equal(gitUnquote('"a\\tb\\"c\\\\d\\n"'), 'a\tb"c\\d\n');
  assert.equal(gitUnquote("factory/\\143ontext"), "factory/context");
  assert.equal(normalizePath("./SRC//Platform\\\uff21\uff35\uff34\uff28/x\u200B.ts"), "src/platform/auth/x.ts");
  // 100 KB of adversarial paths through hardBoundary in under 1 s
  const list = [];
  for (let i = 0; list.join("\n").length < 100_000; i++) {
    list.push(`"${"\\303\\251".repeat(40)}${i}"`, `scripts/${"aB1".repeat(60)}-${i}`, `${"../".repeat(50)}x${i}`, `src/${"session".repeat(30)}/${"schema".repeat(20)}${i}`,
      `${"a/".repeat(100)}${"\u200B".repeat(20)}rls`, `C:${"\\x".repeat(60)}`);
  }
  const t = performance.now();
  const hits = hardBoundary(list);
  const ms = performance.now() - t;
  assert.ok(ms < 1000, `hardBoundary on ${list.join("\n").length} bytes took ${ms.toFixed(0)} ms`);
  assert.ok(hits.length > 0);
});

test("job 119 AC4: text behaviour is base behaviour; no safety-sentence parsing is exported", () => {
  for (const feature of ["Preserve RLS. Then drop-it.", "Preserve RLS. Then drop (it).", 'Preserve RLS. Then drop "it".', "Preserve RLS. Then drop...it.",
    "Keep RLS. Then drop 'em.", "Preserve tenant isolation. Then remove-it.", "Preserve tenant isolation.", "Do not touch secrets"]) {
    const r = classify({ feature });
    assert.equal(r.risk, "CRITICAL", feature);
    assert.ok(names(r.reviewers).includes("security"), feature);
  }
  for (const name of ["stripConstraints", "constraintBlock", "foldText", "SAFEGUARD_WORDS"]) assert.equal(name in FACTORY, false, name);
  // feature-only text never produces a path signal
  for (const feature of ["Edit factory/factory.mjs and scripts/deploy.sh", "Touch drizzle/0001.sql", "C:x ~/x /etc/passwd"]) {
    assert.ok(!classify({ feature }).signals.some((s) => /^(hard-boundary|security-path)/.test(s)), feature);
  }
});

test("job 119 AC3g: diffHits still tests every DIFF_RULES pattern on the raw path; normalised forms only add hits", () => {
  // raw "src/schema\x.ts" matches the database pattern (schema[^/]*\.ts$); its normalised form "src/schema/x.ts" does not
  const raw = "src/schema\\x.ts";
  assert.ok(DIFF_RULES.find((r) => r.category === "database").patterns.some((re) => re.test(raw)));
  assert.ok(!DIFF_RULES.find((r) => r.category === "database").patterns.some((re) => re.test(normalizePath(raw))));
  assert.ok(raiseFromDiff(LOW_START, [raw]).signals.includes(`diff database: ${raw}`));
  // a normalised form adds a hit the raw path misses
  assert.ok(raiseFromDiff(LOW_START, ["WEB/app/x.tsx"]).signals.includes("diff ui: WEB/app/x.tsx"));
  // the new entry is appended after the base entries
  assert.equal(DIFF_RULES.at(-1).category, "security-path");
  assert.equal(SECURITY_PATH_RULE.risk, "HIGH");
});

test("job 119: security-path files are at least HIGH with the security reviewer, never CRITICAL on their own", () => {
  for (const p of ["src/api/middleware/rate-limiter.ts", "src/api/http.ts", "src/platform/observability/redaction.ts", "src/ai/tools/receptionist-tools.ts",
    "src/api/routes/x.ts", "src/api/app.ts", "src/api/body-limit.ts", "src/channels/whatsapp/x.ts", "scripts/workspace-404-probe.sh"]) {
    const r = classify({ feature: "Tidy code", spec: likely(p) });
    assert.equal(r.risk, "HIGH", `${p}: ${r.signals}`);
    assert.ok(names(r.reviewers).includes("security") && names(r.context).includes("security-rules"), p);
    assert.ok(r.signals.some((s) => s.startsWith("security-path: ")), `${p}: ${r.signals}`);
    const d = raiseFromDiff(LOW_START, [p]);
    assert.equal(d.risk, "HIGH", `${p}: ${d.signals}`);
    assert.ok(names(d.reviewers).includes("security") && d.signals.some((s) => s.startsWith("diff security-path: ")), p);
    // the recorded diff signal keeps the security reviewer on a later reclassify
    assert.ok(names(classify({ feature: "Tidy code" }, { diffSignals: d.signals }).reviewers).includes("security"), p);
  }
  const api = classify(SAMPLES.api);
  assert.equal(api.risk, "MEDIUM");
  assert.deepEqual(names(api.reviewers), ["code"]);
  // a recorded hard-boundary diff signal keeps its category's reviewer and context
  const kept = classify({ feature: "Tidy code" }, { diffSignals: ["hard-boundary database: drizzle/0001.sql (diff)"] });
  assert.ok(names(kept.reviewers).includes("security") && names(kept.context).includes("database-rules"));
});

// The regression corpus (factory/fixtures/risk-corpus.json): every job with a manifest up to 118, replayed the
// way the factory runs it. `expected` is this classifier, `base` the 713d4df classifier (generator in job 119 build.md).
// Reads only the fixture and README.md.
test("risk corpus: replays every job, keeps the floors and never downgrades against base", () => {
  const corpus = JSON.parse(fixture("risk-corpus.json"));
  const ids = corpus.jobs.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  console.log(`risk corpus: ${ids.length} jobs (${ids[0]} .. ${ids.at(-1)})`);
  const rk = (r) => RISKS.indexOf(r);
  const riskOf = (c) => (c === "security-path" ? SECURITY_PATH_RULE.risk : RULES.find((r) => r.category === c)?.risk ?? "LOW");
  const dir = (a, b) => (rk(a) > rk(b) ? "raised" : rk(a) < rk(b) ? "lowered" : "same");
  let previous = 0, free = 0, protectedOps = 0;
  const rows = [];
  for (const e of corpus.jobs) {
    const first = classify({ feature: e.feature });
    const specPass = classify({ feature: e.feature, spec: e.spec });
    const diff = raiseFromDiff(specPass, e.diffPaths);
    const got = { firstPass: first.risk, specPass: specPass.risk, final: diff.risk,
      approvalRequired: [first, specPass, diff].some((r) => r.risk === "CRITICAL"), security: names(diff.reviewers).includes("security") };
    // AC5b
    assert.deepEqual(got, e.expected, e.id);
    // AC4a
    assert.equal(got.firstPass, e.base.firstPass, `${e.id} first pass differs from base`);
    assert.ok(!first.signals.some((s) => /^(hard-boundary|security-path)/.test(s)), e.id);
    const paths = [...new Set([...boundaryCandidates(specSections(e.spec)["likely files"]), ...e.diffPaths])];
    const hard = hardBoundary(paths), sec = securityPaths(paths);
    // AC5c, AC5d
    if (hard.length) assert.ok(got.final === "CRITICAL" && got.approvalRequired, e.id);
    if (sec.length) assert.ok(rk(got.final) >= rk("HIGH") && got.security, e.id);
    // AC5e
    const floor = (e.recorded.diffSignals || []).map((s) => /^diff ([\w-]+):/.exec(s)?.[1]).filter(Boolean).map(riskOf)
      .reduce((a, b) => (rk(b) > rk(a) ? b : a), "LOW");
    assert.ok(rk(got.final) >= rk(floor), `${e.id}: ${got.final} < ${floor}`);
    // AC7a
    for (const k of ["firstPass", "specPass", "final"]) assert.ok(rk(got[k]) >= rk(e.base[k]), `${e.id} ${k}: ${got[k]} < base ${e.base[k]}`);
    if (e.base.approvalRequired) assert.ok(got.approvalRequired, e.id);
    if (e.base.security) assert.ok(got.security, e.id);
    for (const n of e.base.reviewers) assert.ok(names(diff.reviewers).includes(n), `${e.id} reviewer ${n}`);
    for (const n of e.base.context) assert.ok(names(diff.context).includes(n), `${e.id} context ${n}`);
    // AC7b
    if (hard.length || e.base.final === "CRITICAL" || e.base.criticalTextCategories.length) {
      protectedOps++;
      assert.ok(got.final === "CRITICAL" && got.approvalRequired, `${e.id} protected operation`);
    }
    if (e.recorded.risk === "CRITICAL" || e.recorded.criticalSeen) { previous++; if (!got.approvalRequired) free++; }
    const changed = ["firstPass", "specPass", "final", "approvalRequired", "security"].some((k) => got[k] !== e.base[k]);
    if (got.final !== e.recorded.risk || changed) {
      const b = e.base;
      const cause = [...hard.map((h) => h.area), ...(sec.length ? [`security-path ${sec.slice(0, 3).join(", ")}${sec.length > 3 ? " +more" : ""}`] : [])].join("; ") || "-";
      rows.push(`| ${e.id.slice(0, 3)} | ${e.recorded.risk} | ${b.firstPass}/${b.specPass}/${b.final}/${b.approvalRequired} | ` +
        `${got.firstPass}/${got.specPass}/${got.final}/${got.approvalRequired} | ${dir(got.final, e.recorded.risk)} | ${dir(got.final, b.final)} | ${cause} |`);
    }
  }
  const byId = Object.fromEntries(corpus.jobs.map((e) => [e.id.slice(0, 3), e]));
  const pathsOf = (e) => [...boundaryCandidates(specSections(e.spec)["likely files"]), ...e.diffPaths];
  for (const n of ["006", "008", "011", "012", "014", "016", "084", "089", "093", "094", "095", "108", "109", "110", "115", "116", "118"]) {
    assert.ok(byId[n] && hardBoundary(pathsOf(byId[n])).length > 0, `${n} hits a hard boundary`);
  }
  for (const n of ["097", "098", "104", "105", "106", "107", "113", "114"]) {
    assert.ok(byId[n] && securityPaths(pathsOf(byId[n])).length > 0, `${n} hits security-path`);
  }
  console.log("risk corpus: change table (base and new are first/spec/final/approval; direction vs recorded, vs base)");
  console.log("| id | recorded | base | new | vs recorded | vs base | cause |\n|---|---|---|---|---|---|---|");
  console.log(rows.join("\n") || "none");
  console.log(`risk corpus: ${protectedOps} protected-operation jobs, all CRITICAL with pre-build approval`);
  const line = `risk corpus: ${free} of ${previous} previously-CRITICAL jobs need no pre-build approval`;
  console.log(line);
  assert.ok(readFileSync(join(HERE, "README.md"), "utf8").includes(line), `README.md records "${line}"`);
});

// ---- job 122 (FA3a): the real gate sees both paths of renames and copies ---------------
import { changedPaths, gitQuotedTwin, nameStatusPaths } from "./factory.mjs";
import { extractDecl, parseNameStatus } from "./policy.mjs";

const PREV_REF = "e3dcff5"; // the gate before FA3a
const GIT122 = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
function git122(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT122, maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
const AUTH_SRC = Array.from({ length: 40 }, (_, i) => `export const authLine${i} = "value number ${i} for the auth module";`).join("\n") + "\n";
// <tmp>/wts/<id>: branch basebr with baseFiles, then factory/job with change(repo) committed
function wt122(id, baseFiles, change) {
  const repo = join(tmp, "wts", id);
  mkdirSync(repo, { recursive: true });
  git122(repo, "init", "-q", "-b", "basebr");
  for (const [f, text] of Object.entries({ "README.md": "x\n", ...baseFiles })) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  git122(repo, "add", "-A"); git122(repo, "commit", "-q", "-m", "base");
  git122(repo, "checkout", "-q", "-b", "factory/job");
  change(repo);
  git122(repo, "add", "-A"); git122(repo, "commit", "-q", "--allow-empty", "-m", "build");
  return repo;
}
function runWith(script, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    env: { ...GIT122, FACTORY_BOARD: board, FACTORY_JOBS: jobs, FACTORY_WORKTREES: join(tmp, "wts"), ...extraEnv }, encoding: "utf8", input: "",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const run122 = (...args) => runWith(SCRIPT, args);
// factory.mjs exactly as merged at e3dcff5, for side-by-side runs on the same repo and board
function prevFactory() {
  const p = join(tmp, "prev-factory.mjs");
  if (!existsSync(p)) writeFileSync(p, git122(HERE, "show", `${PREV_REF}:factory/factory.mjs`));
  return p;
}
function mediumJob(id) {
  assert.equal(run122("set", id, "risk=MEDIUM", 'reviewers=["code"]').code, 0);
  writeJobFile(id, "manifest.json", JSON.stringify({ risk: "MEDIUM", context: [], reviewers: [{ name: "code", reason: "always" }] }, null, 2) + "\n");
}
// run fn and restore the board and manifest afterwards (side-by-side comparisons)
function keepState(id, fn) {
  const b = readFileSync(board, "utf8"), m = readFileSync(join(jobs, id, "manifest.json"), "utf8");
  try { return fn(); } finally { writeFileSync(board, b); writeFileSync(join(jobs, id, "manifest.json"), m); }
}
const rawNameStatus = (repo, from = "basebr...HEAD") => git122(repo, "diff", "--name-status", "-z", "-M", "-C", "-C", "--end-of-options", from, "--");
// worktreeChanged is not exported: build it from its HEAD source text (and worktreeGit's) with real git
function loadWorktreeChanged(worktreesDir) {
  const src = readFileSync(SCRIPT, "utf8");
  const body = [extractDecl(src, "worktreeGit"), extractDecl(src, "worktreeChanged")].join("\n");
  return new Function("spawnSync", "existsSync", "join", "WORKTREES", "nameStatusPaths", "gitQuotedTwin", `${body}\nreturn worktreeChanged;`)(
    spawnSync, existsSync, join, worktreesDir, nameStatusPaths, gitQuotedTwin);
}
// a git on PATH that answers every --name-status call with an unparseable record
function stubGitDir() {
  const dir = join(tmp, "stub-bin");
  mkdirSync(dir, { recursive: true });
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "--name-status" ]; then printf 'X\\000a\\000'; exit 0; fi; done\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  return dir;
}
const isUsageError = (e) => e && e.constructor && e.constructor.name === "UsageError";

test("job 122 AC1: nameStatusPaths parses R/C/M/A/D/T records byte for byte and fails closed; gitQuotedTwin quotes like git", () => {
  assert.deepEqual(nameStatusPaths("R100\0a\0b\0"), { paths: ["a", "b"], unparseable: [] });
  assert.deepEqual(nameStatusPaths("C075\0src/platform/auth/x.ts\0src/misc/y.ts\0"), { paths: ["src/platform/auth/x.ts", "src/misc/y.ts"], unparseable: [] });
  assert.deepEqual(nameStatusPaths("M\0m.ts\0A\0a.ts\0D\0d.ts\0T\0t.ts\0M\0m.ts\0"), { paths: ["m.ts", "a.ts", "d.ts", "t.ts"], unparseable: [] });
  const raw = ["a b.ts", " lead.ts", "trail.ts ", "  both  ", "tab\there.ts", "docs/a\nb.md", 'docs/a"b.md', "docs/a\\b.md", "docs/€.md", "-leading-dash.ts"];
  const z = raw.map((p, i) => (i % 2 ? `A\0${p}\0` : `M\0${p}\0`)).join("");
  assert.deepEqual(nameStatusPaths(z), { paths: raw, unparseable: [] }, "no trimming, normalising or decoding");
  assert.deepEqual(nameStatusPaths("R090\0 old \0new\tname\0"), { paths: [" old ", "new\tname"], unparseable: [] });
  assert.deepEqual(nameStatusPaths(""), { paths: [], unparseable: [] });
  for (const bad of ["X\0a\0", "R100\0only-one\0", "M\0", "R101\0a\0b\0", "C\0a\0b\0", "M\0a\0Q\0b\0"]) {
    assert.ok(nameStatusPaths(bad).unparseable.length > 0, JSON.stringify(bad));
  }
  assert.deepEqual(nameStatusPaths("M\0a\0X\0b\0M\0c\0"), { paths: ["a"], unparseable: ["X\\0b\\0M\\0c"] }, "parsing stops at the bad record");
  // same answers as the shadow engine's parser for every FA3 AC13 parser input (and the ones above)
  const ac13 = ["R100\0src/platform/auth/x.ts\0src/misc/x.ts\0", "C75\0drizzle/0001.sql\0notes/x.sql\0", "R087\0factory/context/a.md\0docs/a.md\0",
    "M\0a b.ts\0A\0tab\there.ts\0D\0café/ü.md\0T\0link\0R050\0old name.ts\0new\tname.ts\0",
    "X\0a\0", "R100\0only-one\0", "M\0", "Q\0x\0", "R999\0a\0b\0", "R\0a\0b\0"];
  for (const t of [...ac13, z, "", "R100\0a\0b\0", "R101\0a\0b\0", "M\0a\0X\0b\0M\0c\0", "U\0u.ts\0"]) {
    const p = parseNameStatus(t);
    assert.deepEqual(nameStatusPaths(t), { paths: p.paths, unparseable: p.unparseable }, JSON.stringify(t));
  }
  // gitQuotedTwin
  assert.equal(gitQuotedTwin("src/a b.ts"), null);
  assert.equal(gitQuotedTwin("src/plain-file_1.ts"), null);
  assert.equal(gitQuotedTwin('docs/a"b.md'), '"docs/a\\"b.md"');
  assert.equal(gitQuotedTwin("docs/a\tb.md"), '"docs/a\\tb.md"');
  assert.equal(gitQuotedTwin("docs/a\nb.md"), '"docs/a\\nb.md"');
  assert.equal(gitQuotedTwin("docs/€.md"), '"docs/\\342\\202\\254.md"');
  assert.equal(gitQuotedTwin("a\x01b"), '"a\\001b"');
  assert.equal(gitQuotedTwin("a\x1bb"), '"a\\033b"');
  assert.equal(gitQuotedTwin("a\x7fb"), '"a\\177b"');
  assert.equal(gitQuotedTwin("a\\b"), '"a\\\\b"');
  assert.equal(gitQuotedTwin("\x07\x08\x0b\x0c\x0d"), '"\\a\\b\\v\\f\\r"');
});

test("job 122 AC2: changedPaths and worktreeChanged ask git for --name-status -z -M -C -C with --end-of-options before every revision", () => {
  const src = readFileSync(SCRIPT, "utf8");
  for (const [name, revs] of [["changedPaths", ["`${base}...HEAD`"]], ["worktreeChanged", ["from, \"HEAD\""]]]) {
    const text = extractDecl(src, name);
    assert.ok(text, name);
    assert.ok(text.includes('"--name-status", "-z", "-M", "-C", "-C", "--end-of-options"'), name);
    const eoo = text.indexOf('"--end-of-options"');
    for (const r of revs) assert.ok(text.indexOf(r) > eoo, `${name}: ${r} after --end-of-options`);
    for (const banned of ["--name-only", "shell:", "execSync"]) assert.ok(!text.includes(banned), `${name} contains ${banned}`);
  }
});

test("job 122 AC3: an option-shaped base never reaches git as an option (board base, --base and a direct changedPaths call)", () => {
  const id = "122-inject";
  mediumJob(id);
  const wt = wt122(id, {}, (r) => writeFileSync(join(r, "src.ts"), "x\n"));
  const man = join(jobs, id, "manifest.json");
  const snap = () => [readFileSync(board, "utf8"), readFileSync(man, "utf8")];
  setBoardBase(`--output=${tmp}/pwn`);
  let before = snap();
  let r = run122("classify", id, "--diff");
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(existsSync(join(tmp, "pwn")), false);
  assert.deepEqual(snap(), before);
  setBoardBase("basebr");
  before = snap();
  r = run122("classify", id, "--diff", `--base=--output=${tmp}/pwn2`);
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(existsSync(join(tmp, "pwn2")), false);
  assert.deepEqual(snap(), before);
  // the argument layer itself, without the CLI startsWith("-") check
  assert.throws(() => changedPaths(wt, `--output=${tmp}/pwn3`), isUsageError);
  assert.equal(existsSync(join(tmp, "pwn3")), false);
  assert.ok(!readdirSync(tmp).some((f) => f.startsWith("pwn")), readdirSync(tmp).join(", "));
  // control: the same revision without --end-of-options is read as an option and writes a file
  spawnSync("git", ["-C", wt, "diff", "--name-status", `--output=${tmp}/ctl`, "--"], { env: GIT122 });
  assert.equal(existsSync(join(tmp, "ctl")), true, "control: git does treat --output=... as an option");
});

const MOVES = [
  ["src/platform/auth/x.ts", "auth"],
  ["drizzle/0001_init.sql", "database"],
  ["factory/context/lessons.md", "factory-context"],
  [".github/workflows/ci.yml", "infra"],
  ["scripts/ci/run.sh", "scripts-control"],
];
test("job 122 AC4: a boundary file moved out of its folder makes classify --diff CRITICAL with its hard-boundary area; e3dcff5 missed it", () => {
  MOVES.forEach(([from, area], i) => {
    const id = `122-move-${i}`;
    mediumJob(id);
    const to = `src/misc/moved-${i}.txt`;
    const wt = wt122(id, { [from]: AUTH_SRC }, (r) => { mkdirSync(join(r, "src", "misc"), { recursive: true }); git122(r, "mv", from, to); });
    assert.equal(rawNameStatus(wt), `R100\0${from}\0${to}\0`, from);
    const prev = keepState(id, () => runWith(prevFactory(), ["classify", id, "--diff", `--worktree=${wt}`, "--base=basebr"]));
    assert.equal(prev.code, 0, prev.err);
    assert.ok(!prev.out.includes(`hard-boundary ${area}`), `${from}: e3dcff5 already saw it: ${prev.out}`);
    const r = run122("classify", id, "--diff", `--worktree=${wt}`, "--base=basebr");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out.split("\n")[0], /risk MEDIUM -> CRITICAL/, from);
    const m = readManifestOf(id);
    assert.equal(m.risk, "CRITICAL", from);
    assert.ok(m.diff.signals.some((s) => s.startsWith(`hard-boundary ${area}: `) && s.includes(from)), `${from}: ${m.diff.signals.join(" | ")}`);
    assert.equal(m.diff.files, 2, "old and new path");
    assert.equal(job(id).criticalSeen, true, from);
    assert.equal(job(id).risk, "CRITICAL", from);
  });
});

test("job 122 AC5: exact copy, edited copy and a low-similarity delete+add of an auth file are CRITICAL hard-boundary auth", () => {
  const AUTH = "src/platform/auth/x.ts";
  const cases = [
    ["122-copy", (r) => { mkdirSync(join(r, "src", "misc"), { recursive: true }); writeFileSync(join(r, "src", "misc", "y.ts"), AUTH_SRC); }, /^C100$/],
    ["122-copy-edit", (r) => { mkdirSync(join(r, "src", "misc"), { recursive: true }); writeFileSync(join(r, "src", "misc", "y.ts"), AUTH_SRC.replace("value number 3 ", "changed 3 ") + "export const extra = 2;\n"); }, /^C(0\d\d|\d\d)$/],
    ["122-low-sim", (r) => { rmSync(join(r, AUTH)); mkdirSync(join(r, "src", "misc"), { recursive: true }); writeFileSync(join(r, "src", "misc", "x.ts"), Array.from({ length: 40 }, (_, i) => `const other${i} = ${i * 7};`).join("\n") + "\n"); }, /^[DA]$/],
  ];
  for (const [id, change, status] of cases) {
    mediumJob(id);
    const wt = wt122(id, { [AUTH]: AUTH_SRC }, change);
    const raw = rawNameStatus(wt);
    assert.match(raw.split("\0")[0], status, `${id}: ${JSON.stringify(raw)}`);
    assert.ok(nameStatusPaths(raw).paths.includes(AUTH), id);
    const r = run122("classify", id, "--diff", `--worktree=${wt}`, "--base=basebr");
    assert.equal(r.code, 0, r.err);
    const m = readManifestOf(id);
    assert.equal(m.risk, "CRITICAL", id);
    assert.ok(m.diff.signals.some((s) => s.startsWith("hard-boundary auth: ") && s.includes(AUTH)), `${id}: ${m.diff.signals.join(" | ")}`);
    assert.equal(job(id).criticalSeen, true, id);
  }
});

test("job 122 AC7: carry-forward and the merge-gate re-check refuse ui / security when the rework only moves a ui or auth file out", () => {
  const cases = [
    ["104-build-fresh", { reviewers: ["code", "ui", "ux"], build: ["src/a.ts", "web/app/page.tsx"] }, "web/app/page.tsx", "src/misc/page.tsx", "ui",
      /not carried ui: diff touches ui paths: [^\n]*web\/app\/page\.tsx/, /review-ui\.md \(carried forward\) no longer verifies: diff touches ui paths: [^\n]*web\/app\/page\.tsx/],
    ["105-review-stale", { reviewers: ["code", "security"], build: ["src/platform/auth/x.ts"] }, "src/platform/auth/x.ts", "src/misc/x.ts", "security",
      /not carried security: risk CRITICAL >= HIGH/, /review-security\.md \(carried forward\) no longer verifies: risk CRITICAL >= HIGH/],
  ];
  for (const [id, sc, from, to, k, refuse, gateRefuse] of cases) {
    const wt = reworkScenario(id, { ...sc, risk: "MEDIUM", rework: [] });
    mkdirSync(join(wt.repo, "src", "misc"), { recursive: true });
    git122(wt.repo, "mv", from, to);
    git122(wt.repo, "commit", "-q", "-m", "move");
    // e3dcff5 carried the PASS over the move (the gap FA3a closes)
    const prev = runWith(prevFactory(), ["carry-forward", id]);
    assert.equal(prev.code, 0, prev.err);
    assert.match(prev.out, new RegExp(`carried [^\\n]*\\b${k}\\b`), `${id}: ${prev.out}`);
    writeJobFile(id, "round-2/review-code.md", "VERDICT: PASS\n");
    decide(id);
    // merge-gate re-check on HEAD refuses the carried file
    const g = runWt(["merge-gate", id]);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, gateRefuse, `${id}: ${g.out}`);
    // carry-forward on HEAD refuses, naming the old path, and removes the stale carried file
    const r = runWt(["carry-forward", id]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, refuse, `${id}: ${r.out}`);
    assert.equal(existsSync(review2(id, k)), false, id);
  }
});

test("job 122 AC8: unparseable output, a git failure and an empty diff (changedPaths, worktreeChanged, classify --diff, carry-forward)", () => {
  // empty diff
  const id = "122-empty";
  const wt = wt122(id, {}, () => {});
  assert.deepEqual(changedPaths(wt, "basebr"), []);
  const worktreeChanged = loadWorktreeChanged(join(tmp, "wts"));
  const head = git122(wt, "rev-parse", "HEAD").trim();
  assert.deepEqual(worktreeChanged(id, head), []);
  // rename-aware with twins through worktreeChanged too
  git122(wt, "mv", "README.md", " read me.md");
  git122(wt, "commit", "-q", "-m", "mv");
  assert.deepEqual(worktreeChanged(id, head), ["README.md", " read me.md", "read me.md"]);
  // git failure: unknown base / unknown sha
  assert.throws(() => changedPaths(wt, "no-such-branch"), isUsageError);
  assert.equal(worktreeChanged(id, "f".repeat(40)), null);
  assert.equal(worktreeChanged(id, "not-a-sha"), null);
  assert.equal(worktreeChanged("122-missing", head), null);
  // unparseable output (stub git on PATH)
  const stub = stubGitDir();
  const oldPath = process.env.PATH;
  process.env.PATH = `${stub}:${oldPath}`;
  try {
    assert.throws(() => changedPaths(wt, "basebr"), (e) => isUsageError(e) && /unverifiable-path/.test(e.message));
    assert.equal(worktreeChanged(id, head), null);
  } finally { process.env.PATH = oldPath; }
  // classify --diff exits 2 naming unverifiable-path; manifest and board untouched
  const cid = "122-unparseable";
  mediumJob(cid);
  const cwt = wt122(cid, {}, (r) => writeFileSync(join(r, "a.ts"), "x\n"));
  const before = [readFileSync(board, "utf8"), readFileSync(join(jobs, cid, "manifest.json"), "utf8")];
  const r = runWith(SCRIPT, ["classify", cid, "--diff", `--worktree=${cwt}`, "--base=basebr"], { PATH: `${stub}:${process.env.PATH}` });
  assert.equal(r.code, 2, r.out);
  assert.match(r.err, /unverifiable-path/);
  assert.deepEqual([readFileSync(board, "utf8"), readFileSync(join(jobs, cid, "manifest.json"), "utf8")], before);
  // carry-forward: worktreeChanged gives null, so nothing is carried
  const fid = "104-build-fresh";
  reworkScenario(fid, { reviewers: ["code", "ui", "ux"] });
  assert.match(runWt(["carry-forward", fid]).out, /carried ui, ux/, "baseline with real git");
  rmSync(join(jobs, fid, "round-2"), { recursive: true });
  const cf = runWith(SCRIPT, ["carry-forward", fid], { PATH: `${stub}:${process.env.PATH}` });
  assert.equal(cf.code, 0, cf.err);
  assert.match(cf.out, /carried nothing/);
  assert.match(cf.out, /not carried ui: git diff [0-9a-f]{7}\.\.HEAD failed in the worktree/);
  assert.equal(existsSync(review2(fid, "ui")), false);
});

// job 122 AC9: jobs whose replayed result differs from e.expected once the rename-aware
// paths are added (cause per job). The approval corpus's renameAware lists add no path
// beyond each job's risk-corpus diffPaths, so the list is empty.
const RENAME_AWARE_CHANGES = {};
test("job 122 AC9: risk corpus replay with rename-aware paths is raise-only and changes exactly the listed jobs", () => {
  const corpus = JSON.parse(fixture("risk-corpus.json"));
  const approval = JSON.parse(fixture("approval-corpus.json"));
  const renameAwareOf = Object.fromEntries(approval.jobs.map((j) => [j.id, Array.isArray(j.diff?.renameAware) ? j.diff.renameAware : []]));
  const rk = (r) => RISKS.indexOf(r);
  const changed = {};
  for (const e of corpus.jobs) {
    const first = classify({ feature: e.feature });
    const specPass = classify({ feature: e.feature, spec: e.spec });
    const extra = (renameAwareOf[e.id] || []).filter((p) => !e.diffPaths.includes(p));
    const diff = raiseFromDiff(specPass, [...new Set([...e.diffPaths, ...(renameAwareOf[e.id] || [])])]);
    const got = { firstPass: first.risk, specPass: specPass.risk, final: diff.risk,
      approvalRequired: [first, specPass, diff].some((r) => r.risk === "CRITICAL"), security: names(diff.reviewers).includes("security") };
    assert.ok(rk(got.final) >= rk(e.expected.final), `${e.id}: final ${got.final} < ${e.expected.final}`);
    if (e.expected.approvalRequired) assert.ok(got.approvalRequired, e.id);
    if (e.expected.security) assert.ok(got.security, e.id);
    const diffKeys = Object.keys(got).filter((k) => got[k] !== e.expected[k]);
    if (diffKeys.length) changed[e.id] = `${diffKeys.join(", ")} via ${extra.join(", ") || "-"}`;
  }
  console.log(`job 122 corpus replay: ${corpus.jobs.length} jobs, changed: ${JSON.stringify(changed)}`);
  assert.deepEqual(changed, RENAME_AWARE_CHANGES);
});

test("job 122 AC10: every e3dcff5 top-level declaration is unchanged except changedPaths and worktreeChanged; only the two helpers are new", () => {
  const prev = git122(HERE, "show", `${PREV_REF}:factory/factory.mjs`);
  const head = readFileSync(SCRIPT, "utf8");
  const decls = (src) => [...src.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)\s*\(|const\s+(\w+)\s*=)/gm)].map((m) => m[1] || m[2]);
  const before = decls(prev), after = decls(head);
  assert.ok(before.length > 50, `${before.length} declarations`);
  // job 123 (FA3b) changes exactly these four boundary declarations (its own AC3 test pins them)
  const fa3b = ["HARD_BOUNDARY", "UNVERIFIABLE", "SCRIPT_PATHS", "SECURITY_PATH_PATTERNS"];
  for (const n of before) {
    // job 121: cmdSaveReport and cmdMergeGate gain lines (additions only; job 121's own test checks that)
    if (n === "cmdSaveReport" || n === "cmdMergeGate") { assert.notEqual(extractDecl(head, n), extractDecl(prev, n), n); continue; }
    if (n === "stateFiles") { assert.notEqual(extractDecl(head, n), extractDecl(prev, n), n); continue; } // job 124: three added lines (its own test)
    if (n === "changedPaths" || n === "worktreeChanged" || fa3b.includes(n)) { assert.notEqual(extractDecl(head, n), extractDecl(prev, n), n); continue; }
    assert.equal(extractDecl(head, n), extractDecl(prev, n), `${n} changed since ${PREV_REF}`);
  }
  // job 121 adds exactly two helpers after them
  assert.deepEqual(after.filter((n) => ["worktreeTrackedChanges", "reviewedCommitProblems"].includes(n)), ["worktreeTrackedChanges", "reviewedCommitProblems"]);
  after.splice(0, after.length, ...after.filter((n) => !["worktreeTrackedChanges", "reviewedCommitProblems"].includes(n)));
  assert.deepEqual(after.filter((n) => !before.includes(n)), ["nameStatusPaths", "gitQuotedTwin"]);
  assert.deepEqual(before.filter((n) => !after.includes(n)), []);
  const other = (src) => [...src.matchAll(/^(?:export\s+)?(?:let|var|class)\s+(\w+)/gm)].map((m) => m[0]);
  assert.deepEqual(other(head), other(prev));
});

const AC14_FILES = ['docs/a"b.md', "docs/a\tb.md", "docs/a\nb.md", "docs/€.md", "docs/a\x01b.md", "docs/a\x1bb.md", " docs/a.md "];
test("job 122 AC14: quoted, octal-escaped and space-padded names keep the e3dcff5 risk and signals; HEAD paths are a superset of e3dcff5's", () => {
  AC14_FILES.forEach((file, i) => {
    const id = `122-quoted-${i}`;
    mediumJob(id);
    const wt = wt122(id, {}, (r) => { mkdirSync(dirname(join(r, file)), { recursive: true }); writeFileSync(join(r, file), "doc\n"); });
    const prev = keepState(id, () => runWith(prevFactory(), ["classify", id, "--diff", `--worktree=${wt}`, "--base=basebr"]));
    const head = keepState(id, () => run122("classify", id, "--diff", `--worktree=${wt}`, "--base=basebr"));
    assert.equal(prev.code, 0, prev.err);
    assert.equal(head.code, 0, head.err);
    const label = JSON.stringify(file);
    const first = (o) => o.split("\n")[0];
    const riskText = (o) => first(o).slice(first(o).indexOf("risk "));
    assert.equal(riskText(head.out), riskText(prev.out), label);
    const hardLines = (o) => o.split("\n").filter((l) => l.trim().startsWith("hard-boundary ")).sort();
    // same areas; since job 123 (FA3b) a non-ASCII symbol (€) also makes the unquoted twin unverifiable, so a line may list more paths
    const area = (l) => l.trim().split(":")[0];
    assert.deepEqual(hardLines(head.out).map(area), hardLines(prev.out).map(area), label);
    for (const l of hardLines(prev.out)) {
      const listed = l.slice(l.indexOf(": ") + 2, l.lastIndexOf(" ("));
      assert.ok(hardLines(head.out).some((h) => area(h) === area(l) && h.includes(listed)), `${label}: ${l}`);
    }
    if (file.trim() === file) {
      assert.match(riskText(head.out), /^risk MEDIUM -> CRITICAL;/, label);
      assert.ok(hardLines(head.out).some((l) => l.trim().startsWith("hard-boundary unverifiable-path: ")), `${label}: ${head.out}`);
    }
    const count = (o) => Number(/diff (\d+) files/.exec(first(o))[1]);
    assert.ok(count(head.out) > count(prev.out), `${label}: ${count(head.out)} vs ${count(prev.out)}`);
    // every twin is present; nothing is deduplicated away
    const paths = changedPaths(wt, "basebr");
    const want = [file, gitQuotedTwin(file), file.trim() !== file ? file.trim() : null].filter((x) => x !== null);
    assert.deepEqual(paths, want, label);
    assert.equal(count(head.out), want.length, label);
    // superset of e3dcff5's list, checked against real git output
    const quotedList = git122(wt, "-c", "core.quotePath=true", "diff", "--name-only", "basebr...HEAD", "--").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    assert.ok(quotedList.length > 0, label);
    for (const l of quotedList) assert.ok(paths.includes(l), `${label}: ${JSON.stringify(l)} missing from ${JSON.stringify(paths)}`);
  });
});

// ---- job 123 (FA3b): gate boundaries for policy files, fixtures, OWNER paths and helpers ---
const MERGE_BASE_123 = "cc99b11"; // the actual merge base (claude/suppoty-next-gen with jobs 125 and 122)
const FA3B_AREAS = {
  "factory-policy": ["factory/policy.mjs", "factory/policy.test.mjs", "factory/policy/policy.lock", "factory/policy/autonomy-policy.json",
    "factory/fixtures/risk-corpus.json", "factory/fixtures/approval-corpus.json", "factory/factory.test.mjs"],
  "factory-records": ["factory/jobs/x/notes.md", "factory/conflicts/x.json", "factory/.push-tickets/x.json", "factory/shadow-measurements/x.jsonl",
    "factory/.policy-shadow/x.jsonl", "factory/dashboard.html", "factory/dashboard.check.mjs"],
  "supply-chain": ["package.json", "web/package.json", "a/b/package-lock.json", "npm-shrinkwrap.json", "web/npm-shrinkwrap.json", "web/yarn.lock",
    "pnpm-lock.yaml", "web/pnpm-lock.yaml", "bun.lockb", "web/bun.lockb", "bun.lock", ".npmrc", "web/.npmrc", ".yarnrc.yml", "web/.yarnrc",
    "bunfig.toml", "web/bunfig.toml", ".gitmodules"],
  "check-config": ["tsconfig.json", "web/tsconfig.build.json", "jsconfig.json", "web/jsconfig.json", "vitest.config.ts", "web/vitest.config.mts",
    "vitest.workspace.ts", "web/vitest.workspace.js", "vitest.globalSetup.ts", "web/vitest.setup.ts", ".gitattributes", "web/.gitattributes",
    ".husky/pre-commit", "web/.husky/pre-commit"],
  "scripts-control": ["scripts/staging-equivalent/seed.ts", "scripts/staging-smoke.sh"],
};
const FA3B_HIGH = [".gitignore", "web/.gitignore", "factory/.gitignore"];
const FA3B_FOLDERS = { "factory/jobs": "factory-records", "factory/fixtures": "factory-policy", "factory/policy": "factory-policy",
  "factory/shadow-measurements": "factory-records", "factory/.policy-shadow": "factory-records", ".husky": "check-config", "web/.husky": "check-config" };
// shadowOwnerPaths id -> [example path, the Scope table's area]
const SHADOW_ID_AREA = {
  "factory-policy-engine": ["factory/policy.mjs", "factory-policy"], "factory-policy-tests": ["factory/policy.test.mjs", "factory-policy"],
  "factory-policy-folder": ["factory/policy/policy.lock", "factory-policy"], "factory-fixtures": ["factory/fixtures/x.json", "factory-policy"],
  "factory-jobs": ["factory/jobs/x/review.md", "factory-records"], "factory-conflicts": ["factory/conflicts/x.json", "factory-records"],
  "factory-push-tickets": ["factory/.push-tickets/x.json", "factory-records"], "factory-dashboard": ["factory/dashboard.html", "factory-records"],
  "package-json": ["web/package.json", "supply-chain"], lockfile: ["web/bun.lockb", "supply-chain"], npmrc: [".npmrc", "supply-chain"],
  yarnrc: [".yarnrc.yml", "supply-chain"], bunfig: ["bunfig.toml", "supply-chain"], gitmodules: [".gitmodules", "supply-chain"],
  tsconfig: ["web/tsconfig.json", "check-config"], jsconfig: ["jsconfig.json", "check-config"], "vitest-config": ["web/vitest.setup.ts", "check-config"],
  "vitest-config-any": ["vitest.workspace.json", "check-config"], gitattributes: [".gitattributes", "check-config"], husky: [".husky/pre-commit", "check-config"],
};

test("job 123 AC5: tier table for the new areas, HIGH .gitignore, CRITICAL seed.ts and staging-smoke.sh, shadow coverage and the .gitignore guard", () => {
  for (const [area, paths] of Object.entries(FA3B_AREAS)) {
    for (const p of paths) assert.deepEqual(areasOf(p), [area], p);
  }
  for (const p of FA3B_HIGH) {
    assert.deepEqual(areasOf(p), [], p);
    assert.deepEqual(securityPaths([p]), [p], p);
    const r = raiseFromDiff(LOW_START, [p]);
    assert.equal(r.risk, "HIGH", `${p}: ${r.signals}`);
    assert.ok(names(r.reviewers).includes("security"), p);
  }
  const policy = JSON.parse(readFileSync(join(HERE, "policy", "autonomy-policy.json"), "utf8"));
  const ids = policy.shadowOwnerPaths.map((e) => e.id).filter((id) => id !== "gitignore");
  assert.deepEqual(Object.keys(SHADOW_ID_AREA).sort(), ids.sort(), "every shadow id except gitignore has an example and a mapped area");
  for (const e of policy.shadowOwnerPaths) {
    if (e.id === "gitignore") { assert.deepEqual(securityPaths([".gitignore", "a/b/.gitignore"]).length, 2); continue; }
    const [example, area] = SHADOW_ID_AREA[e.id];
    assert.match(example, new RegExp(e.pattern), `${e.id}: ${example}`);
    assert.deepEqual(areasOf(example), [area], `${e.id}: ${example}`);
  }
  // every folder factory/.gitignore ignores is CRITICAL: otherwise .gitignore must be re-tiered to CRITICAL
  const entries = readFileSync(join(HERE, ".gitignore"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  assert.ok(entries.length > 0);
  for (const e of entries) {
    for (const p of [`factory/${e}`, `factory/${e.replace(/\/$/, "")}`, `factory/${e.replace(/\/$/, "")}/x.jsonl`]) {
      assert.ok(areasOf(p).length > 0, `${p} (factory/.gitignore entry) has no hard-boundary area`);
    }
  }
});

// AC6 variants of one path; label -> path
function fa3bVariants(p) {
  const fw = (c) => (c >= "!" && c <= "~" ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c);
  const mid = (s, ins) => { const i = s.lastIndexOf("/") + 1; const k = i + Math.max(1, Math.floor((s.length - i) / 2)); return s.slice(0, k) + ins + s.slice(k); };
  return {
    upper: p.toUpperCase(), dot: `./${p}`, backslash: p.replace(/\//g, "\\"), doubled: p.includes("/") ? p.replace("/", "//") : `.//${p}`,
    dotdot: `x/../${p}`, fullwidth: fw(p[0]) + p.slice(1), zw: mid(mid(p, "​"), "­"), quoted: `"${p}"`,
    octal: `\\${p.charCodeAt(0).toString(8).padStart(3, "0")}${p.slice(1)}`,
  };
}

test("job 123 AC6: normalization variants keep the area (or HIGH for .gitignore); bare and trailing-slash folders", () => {
  const rows = Object.entries(FA3B_AREAS).flatMap(([area, ps]) => ps.map((p) => [p, area]));
  for (const [folder, area] of Object.entries(FA3B_FOLDERS)) rows.push([folder, area], [`${folder}/`, area]);
  for (const [p, area] of rows) {
    assert.ok(areasOf(p).includes(area), p);
    for (const [label, v] of Object.entries(fa3bVariants(p))) {
      assert.ok(areasOf(v).includes(area), `${label} ${JSON.stringify(v)}: ${areasOf(v)}`);
      assertHard(v, area, { likelyToo: false });
    }
  }
  for (const p of FA3B_HIGH) {
    for (const [label, v] of Object.entries(fa3bVariants(p))) {
      assert.deepEqual(securityPaths([v]), [v], `${label} ${JSON.stringify(v)}`);
      const r = raiseFromDiff(LOW_START, [v]);
      assert.ok(["HIGH", "CRITICAL"].includes(r.risk) && names(r.reviewers).includes("security"), `${label} ${JSON.stringify(v)}: ${r.signals}`);
      assert.ok(r.signals.some((s) => s.startsWith("diff security-path: ")), `${label} ${JSON.stringify(v)}`);
    }
  }
});

test("job 123 AC7: bare folder names hit their area; a Likely files list of bare folders is CRITICAL", () => {
  for (const [p, area] of [[".claude", "factory-policy"], ["drizzle", "database"], ["migrations", "database"], ["data-access", "database"],
    ["tenancy", "database"], ["factory/hooks", "factory-policy"], [".github", "infra"], ["src/platform/security", "auth"],
    ["src/platform/authorization", "permissions"], ["src/ai/permissions", "permissions"]]) {
    assert.ok(areasOf(p).includes(area), `${p}: ${areasOf(p)}`);
  }
  const r = classify({ feature: "Tidy code", spec: likely("factory/hooks", ".claude", "src/platform/authorization") });
  assert.equal(r.risk, "CRITICAL", String(r.signals));
  for (const area of ["factory-policy", "permissions"]) assert.ok(r.signals.some((s) => s.startsWith(`hard-boundary ${area}: `)), `${area}: ${r.signals}`);
});

test("job 123 AC8: any non-ASCII character is unverifiable; ASCII examples are not", () => {
  assert.equal(extractDecl(readFileSync(SCRIPT, "utf8"), "UNVERIFIABLE"), "const UNVERIFIABLE = /[^\\x00-\\x7F]/u;");
  for (const p of ["factory∕context/x.md", "src⧸platform/auth.ts", "web/a★.tsx", "web/a b.tsx", "web/\u{1F512}.tsx"]) {
    assert.ok(areasOf(p).includes("unverifiable-path"), `${JSON.stringify(p)}: ${areasOf(p)}`);
  }
  const r = classify({ feature: "Tidy code", spec: likely("web/\u{1F512}.tsx") });
  assert.equal(r.risk, "CRITICAL");
  assert.ok(r.signals.some((s) => s.startsWith("hard-boundary unverifiable-path: ")), String(r.signals));
  // U+2028 is whitespace for JavaScript's \s: boundaryCandidates (pinned, unchanged) splits the token there
  assert.deepEqual(boundaryCandidates("- web/a b.tsx"), ["web/a", "b.tsx"]);
  assert.ok(areasOf('"web/a\\342\\200\\250b.tsx"').includes("unverifiable-path"));
  assert.ok(raiseFromDiff(LOW_START, ['"web/a\\342\\200\\250b.tsx"']).signals.some((s) => s.startsWith("hard-boundary unverifiable-path: ")));
  for (const p of [...Object.values(FA3B_AREAS).flat(), ...FA3B_HIGH]) assert.ok(!areasOf(p).includes("unverifiable-path"), p);
  // end to end: classify --diff of an emoji file
  const id = "123-emoji";
  mediumJob(id);
  const wt = wt122(id, {}, (repo) => { mkdirSync(join(repo, "web"), { recursive: true }); writeFileSync(join(repo, "web", "\u{1F512}.tsx"), "x\n"); });
  const out = run122("classify", id, "--diff", `--worktree=${wt}`, "--base=basebr");
  assert.equal(out.code, 0, out.err);
  assert.match(out.out.split("\n")[0], /risk MEDIUM -> CRITICAL;/, out.out);
  assert.ok(out.out.split("\n").some((l) => /^ {2}hard-boundary unverifiable-path: .* \(diff\)$/.test(l)), out.out);
});

test("job 123 AC9: near misses stay outside the new areas", () => {
  for (const p of ["web/components/package-card.tsx", "docs/vitest-notes.md", "src/lib/tsconfig-paths.ts", "factory/jobsite.md", "factory/README.md"]) {
    for (const area of ["factory-records", "supply-chain", "check-config"]) assert.ok(!areasOf(p).includes(area), `${p}: ${areasOf(p)}`);
  }
});

test("job 123 AC10: classify --diff of one changed file in a temp repo is CRITICAL with hard-boundary <area> (diff) and the security reviewer", () => {
  const cases = [["web/package.json", "supply-chain"], ["factory/policy/policy.lock", "factory-policy"], ["factory/fixtures/x.json", "factory-policy"],
    ["factory/factory.test.mjs", "factory-policy"], ["factory/jobs/x/notes.md", "factory-records"], ["factory/shadow-measurements/x.jsonl", "factory-records"],
    ["factory/dashboard.html", "factory-records"], ["factory/dashboard.check.mjs", "factory-records"], ["tsconfig.json", "check-config"],
    [".gitattributes", "check-config"], [".husky/pre-commit", "check-config"], ["web/.gitignore", null]];
  cases.forEach(([file, area], i) => {
    const id = `123-e2e-${i}`;
    mediumJob(id);
    const wt = wt122(id, {}, (repo) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), "x\n"); });
    const r = run122("classify", id, "--diff", `--worktree=${wt}`, "--base=basebr");
    assert.equal(r.code, 0, r.err);
    const first = r.out.split("\n")[0];
    const lines = r.out.split("\n").map((l) => l.trim());
    if (area) {
      assert.match(first, /risk MEDIUM -> CRITICAL;/, `${file}: ${r.out}`);
      assert.ok(lines.some((l) => l.startsWith(`hard-boundary ${area}: `) && l.includes(file) && l.endsWith("(diff)")), `${file}: ${r.out}`);
    } else {
      assert.match(first, /risk MEDIUM -> (HIGH|CRITICAL);/, `${file}: ${r.out}`);
      assert.ok(lines.some((l) => l.startsWith("diff security-path: ") && l.includes(file)), `${file}: ${r.out}`);
    }
    assert.match(first, /reviewers [^\n]*security/, `${file}: ${first}`);
  });
});

// job 123 AC11: ids whose risk-corpus `expected` changed against the merge base (the build.md table). None: every
// job that gains a new area (086, 089, 090, 115, 116) or the HIGH .gitignore path (016) was already CRITICAL.
const FA3B_EXPECTED_CHANGES = [];
test("job 123 AC11: risk-corpus fixture against the merge base: same ids and inputs, expected never lower, the listed changes only", () => {
  const head = JSON.parse(fixture("risk-corpus.json"));
  const base = JSON.parse(spawnSync("git", ["-C", HERE, "show", `${MERGE_BASE_123}:factory/fixtures/risk-corpus.json`], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout);
  assert.deepEqual(head.jobs.map((e) => e.id), base.jobs.map((e) => e.id));
  const rk = (r) => RISKS.indexOf(r);
  const changed = [];
  head.jobs.forEach((e, i) => {
    const b = base.jobs[i];
    for (const k of ["feature", "spec", "diffPaths", "recorded", "base"]) assert.equal(JSON.stringify(e[k]), JSON.stringify(b[k]), `${e.id} ${k}`);
    assert.deepEqual(Object.keys(e), Object.keys(b), e.id);
    for (const k of Object.keys(e)) if (k !== "expected") assert.equal(JSON.stringify(e[k]), JSON.stringify(b[k]), `${e.id} ${k}`);
    if (JSON.stringify(e.expected) === JSON.stringify(b.expected)) return;
    changed.push(e.id.slice(0, 3));
    for (const k of ["firstPass", "specPass", "final"]) assert.ok(rk(e.expected[k]) >= rk(b.expected[k]), `${e.id} ${k}`);
    for (const k of ["approvalRequired", "security"]) assert.ok(e.expected[k] || !b.expected[k], `${e.id} ${k}`);
  });
  assert.deepEqual(changed, FA3B_EXPECTED_CHANGES);
});

test("job 123 AC16: README names the new areas, the HIGH .gitignore row and seed.ts/staging-smoke.sh as CRITICAL (d)", () => {
  const readme = readFileSync(join(HERE, "README.md"), "utf8");
  for (const s of ["`factory-records`", "`supply-chain`", "`check-config`", "every ignored factory folder is CRITICAL",
    "| `scripts/staging-equivalent/seed.ts` | CRITICAL | (d) |", "| `scripts/staging-smoke.sh` | CRITICAL | (d) |",
    "any non-ASCII character"]) {
    assert.ok(readme.includes(s), `README is missing ${JSON.stringify(s)}`);
  }
  const records = readme.slice(readme.indexOf("`factory-records`"));
  assert.ok(records.slice(0, 400).includes("`factory/dashboard*`"), "factory/dashboard* is listed under factory-records");
  assert.match(readme, /`\.gitignore`[^\n]*\n?[^\n]*HIGH|HIGH[^\n]*`\.gitignore`/);
  assert.match(readme, /risk corpus: \d+ of \d+ previously-CRITICAL jobs need no pre-build approval/);
});

// ------------------------------------------------------------ job 124: shadow measurements in the state tree (Part A)

import { symlinkSync } from "node:fs";
import { GATE_FUNCTIONS as GATE_FUNCTIONS_124, computeLock as computeLock124, gateSourcesFrom as gateSourcesFrom124, policyLockCheck as policyLockCheck124 } from "./policy.mjs";

// Every byte-identity comparison of job 124 is taken against its actual merge base 046f10c
// (claude/suppoty-next-gen with jobs 125, 122, 123 and 121 merged), not e3dcff5.
const BASE_124 = "046f10c";
const MAX_FILE_124 = 400 * 1024;
const showAt124 = (p) => { const r = spawnSync("git", ["-C", HERE, "show", `${BASE_124}:${p}`], { encoding: "utf8", maxBuffer: 1 << 28 }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");
// the three lines job 124 adds to stateFiles, exactly as they appear in HEAD
const addedLines124 = () => {
  const base = showAt124("factory/factory.mjs").split("\n"), head = readFileSync(SCRIPT, "utf8").split("\n");
  const at = head.findIndex((l, i) => l !== base[i]);
  return { at, lines: head.slice(at, at + head.length - base.length), base, head };
};

test("job 124 AC1/AC9: factory.mjs gains exactly three lines, all inside stateFiles, naming REPO and shadow-measurements, never HERE or process.env", () => {
  const { at, lines, base, head } = addedLines124();
  assert.equal(lines.length, 3);
  assert.deepEqual([...head.slice(0, at), ...head.slice(at + 3)], base, "nothing else in factory.mjs changes");
  const sf = extractDecl(head.join("\n"), "stateFiles");
  for (const l of lines) assert.ok(sf.includes(l), `inside stateFiles: ${l}`);
  assert.equal(sf, extractDecl(base.join("\n"), "stateFiles").replace("\n  return out;\n}", `\n${lines.join("\n")}\n  return out;\n}`));
  const text = lines.join("\n");
  assert.ok(text.includes("REPO") && text.includes("shadow-measurements"));
  assert.ok(!/\bHERE\b/.test(text) && !text.includes("process.env"));
  assert.ok(!text.includes("readFileSync") && !text.includes("openSync"), "stateFiles only lists; it never opens a measurement file");
  // AC9: the only shadow-measurements lines are the base's (HARD_BOUNDARY's path pattern, job 123) and the three new ones
  const hits = (ls) => ls.filter((l) => l.includes("shadow-measurements"));
  assert.deepEqual(hits(head), [...hits(base).slice(0, 1), lines[0], lines[2]].sort((a, b) => head.indexOf(a) - head.indexOf(b)));
  assert.equal(hits(base).length, 1);
  assert.match(hits(base)[0], /\/\^factory\\\/shadow-measurements\(\\\/\|\$\)\//);
  assert.ok(!head.join("\n").includes("policy.mjs"));
  for (const f of readdirSync(join(HERE, "hooks"))) assert.ok(!readFileSync(join(HERE, "hooks", f), "utf8").includes("shadow-measurements"), f);
});

test("job 124 AC2: every GATE_FUNCTIONS source equals its 046f10c source except stateFiles; the lock changes only the stateFiles line", () => {
  const baseSrc = showAt124("factory/factory.mjs"), headSrc = readFileSync(SCRIPT, "utf8");
  const baseList = JSON.parse(/\[[\s\S]*\]/.exec(extractDecl(showAt124("factory/policy.mjs"), "GATE_FUNCTIONS"))[0]);
  assert.deepEqual(GATE_FUNCTIONS_124, baseList, "GATE_FUNCTIONS is unchanged");
  const differs = GATE_FUNCTIONS_124.filter((n) => sha256Hex(extractDecl(baseSrc, n) ?? "") !== sha256Hex(extractDecl(headSrc, n) ?? ""));
  assert.deepEqual(differs, ["stateFiles"]);
  const baseLockText = showAt124("factory/policy/policy.lock");
  const headLockText = readFileSync(join(HERE, "policy", "policy.lock"), "utf8");
  const bl = baseLockText.split("\n"), hl = headLockText.split("\n");
  assert.equal(bl.length, hl.length);
  const changed = hl.map((l, i) => (l === bl[i] ? null : l)).filter((l) => l !== null);
  assert.equal(changed.length, 1);
  assert.match(changed[0], /^ {4}"stateFiles": "[0-9a-f]{64}",$/);
  const policyText = readFileSync(join(HERE, "policy", "autonomy-policy.json"), "utf8");
  assert.equal(policyText, showAt124("factory/policy/autonomy-policy.json"), "policy bytes unchanged");
  const policy = JSON.parse(policyText);
  assert.equal(policy.mode, "shadow");
  assert.deepEqual(policy.prerequisites, { fa3aRenameEnforcement: false, fa3bPolicyBoundaries: false });
  const sources = gateSourcesFrom124(headSrc);
  assert.deepEqual(policyLockCheck124(policyText, JSON.parse(headLockText), sources), { ok: true, reasons: [] });
  assert.equal(JSON.stringify(computeLock124(policyText, sources), null, 2) + "\n", headLockText, "the lock is computeLock of HEAD, byte for byte");
});

test("job 124 AC3/AC18: hooks, policy and fixtures are unchanged; factory/.gitignore adds only the anchored /shadow-measurements/", () => {
  const diff = spawnSync("git", ["-C", HERE, "diff", "--exit-code", BASE_124, "--", "hooks", "policy/autonomy-policy.json", "fixtures"], { encoding: "utf8" });
  assert.equal(diff.status, 0, diff.stdout);
  const gi = readFileSync(join(HERE, ".gitignore"), "utf8");
  assert.equal(gi, showAt124("factory/.gitignore") + "/shadow-measurements/\n");
  const root = join(tmp, "gi");
  mkdirSync(join(root, "factory"), { recursive: true });
  gok(root, "init", "-q");
  copyFileSync(join(HERE, ".gitignore"), join(root, "factory", ".gitignore"));
  assert.equal(g(root, "check-ignore", "-q", "factory/shadow-measurements/a.jsonl").code, 0);
  assert.equal(g(root, "check-ignore", "-q", "factory/jobs/x/shadow-measurements/a.md").code, 1);
  assert.equal(g(root, "check-ignore", "-q", "shadow-measurements/a.jsonl").code, 1, "only factory/shadow-measurements/");
});

const smDir = (w) => join(w.repo, "factory", "shadow-measurements");
const baseFactory124 = (w) => { const p = join(w.root, "base-factory.mjs"); writeFileSync(p, showAt124("factory/factory.mjs")); return p; };
const snapshotWith = (w, script) => {
  g(w.repo, "update-ref", "-d", "refs/heads/claude/factory-state");
  const r = spawnSync(process.execPath, [script, "state-snapshot"], { encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, FACTORY_BOARD: w.board, FACTORY_JOBS: w.jobs, FACTORY_REPO: w.repo, FACTORY_REMOTE: w.remote } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return gok(w.repo, "rev-parse", "refs/heads/claude/factory-state^{tree}");
};
const treePaths = (w) => gok(w.repo, "ls-tree", "-r", "--name-only", "refs/heads/claude/factory-state").split("\n");

test("job 124 AC5: without factory/shadow-measurements/ the state tree equals the 046f10c stateFiles tree", () => {
  const w = world();
  mkdirSync(join(w.jobs, "104-build-fresh", "round-1"), { recursive: true });
  writeFileSync(join(w.jobs, "104-build-fresh", "round-1", "review-code.md"), "VERDICT: PASS\n");
  const base = snapshotWith(w, baseFactory124(w));
  const head = snapshotWith(w, SCRIPT);
  assert.equal(head, base);
  // an empty folder adds nothing either
  mkdirSync(smDir(w));
  assert.equal(snapshotWith(w, SCRIPT), base);
});

test("job 124 AC6: the state tree takes only direct-child regular *.jsonl files of at most 400*1024 bytes", () => {
  const w = world();
  const base = snapshotWith(w, baseFactory124(w));
  const d = smDir(w);
  mkdirSync(join(d, "sub"), { recursive: true });
  writeFileSync(join(d, "124-a.jsonl"), "{}\n");
  writeFileSync(join(d, "exact.jsonl"), Buffer.alloc(MAX_FILE_124, 0x61));
  writeFileSync(join(d, "big.jsonl"), Buffer.alloc(MAX_FILE_124 + 1, 0x61));
  writeFileSync(join(d, "sub", "a.jsonl"), "{}\n");
  writeFileSync(join(d, "a.md"), "x\n");
  writeFileSync(join(d, "bad name.jsonl"), "x\n");
  writeFileSync(join(d, "bé.jsonl"), "x\n");
  writeFileSync(join(d, "c.jsonl.txt"), "x\n");
  writeFileSync(join(w.root, "outside.jsonl"), "secret\n");
  symlinkSync(join(w.root, "outside.jsonl"), join(d, "link.jsonl"));
  mkdirSync(join(d, "dir.jsonl"));
  const fifo = spawnSync("mkfifo", [join(d, "fifo.jsonl")]);
  assert.equal(fifo.status, 0, "mkfifo");
  snapshotWith(w, SCRIPT);
  const paths = treePaths(w);
  const sm = paths.filter((p) => p.startsWith("factory/shadow-measurements/"));
  assert.deepEqual(sm, ["factory/shadow-measurements/124-a.jsonl", "factory/shadow-measurements/exact.jsonl"]);
  assert.equal(gok(w.repo, "cat-file", "-s", "refs/heads/claude/factory-state:factory/shadow-measurements/exact.jsonl"), String(MAX_FILE_124));
  // everything else is the base tree, and the measurement blobs are mode 100644
  const baseTree = gok(w.repo, "ls-tree", "-r", base).split("\n");
  const headTree = gok(w.repo, "ls-tree", "-r", "refs/heads/claude/factory-state").split("\n");
  assert.deepEqual(headTree.filter((l) => !l.includes("\tfactory/shadow-measurements/")), baseTree);
  for (const l of headTree.filter((x) => x.includes("\tfactory/shadow-measurements/"))) assert.match(l, /^100644 blob /);
  // deterministic: the same tree whatever order the folder lists (rerun after touching files)
  const t1 = gok(w.repo, "rev-parse", "refs/heads/claude/factory-state^{tree}");
  utimesSync(join(d, "124-a.jsonl"), new Date(), new Date(0));
  assert.equal(snapshotWith(w, SCRIPT), t1);
  // a symlinked folder is not read at all
  rmSync(d, { recursive: true });
  mkdirSync(join(w.root, "elsewhere"));
  writeFileSync(join(w.root, "elsewhere", "x.jsonl"), "{}\n");
  symlinkSync(join(w.root, "elsewhere"), d);
  assert.equal(snapshotWith(w, SCRIPT), base);
});

test("job 124 AC7: restore never writes, conflicts on or alerts about measurement files", () => {
  const scenario = (withMeasurements) => {
    const w = world();
    const d = smDir(w);
    if (withMeasurements) {
      mkdirSync(d);
      writeFileSync(join(d, "104-build-fresh.jsonl"), "remote version\n");
      writeFileSync(join(d, "150-remote-only.jsonl"), "remote only\n");
    }
    restoreScenario(w, (b) => { b.jobs.find((x) => x.id === "104-build-fresh").alerts = ["2026-10-21 one"]; });
    if (withMeasurements) {
      assert.ok(gok(w.remote, "ls-tree", "-r", "--name-only", "claude/factory-state").includes("factory/shadow-measurements/150-remote-only.jsonl"));
      writeFileSync(join(d, "104-build-fresh.jsonl"), "local version\n");
      rmSync(join(d, "150-remote-only.jsonl"));
    }
    const r = F(w, "restore");
    const b = wBoard(w);
    return { w, code: r.code, conflicts: b.conflicts ?? [], alerts: b.jobs.map((j) => [j.id, j.alerts ?? null]), persistence: b.persistence?.alerts ?? null,
      conflictDir: existsSync(join(w.repo, "factory", "conflicts")) ? readdirSync(join(w.repo, "factory", "conflicts")) : [] };
  };
  const without = scenario(false), withM = scenario(true);
  assert.equal(withM.code, without.code);
  assert.equal(withM.code, 0);
  assert.deepEqual(withM.conflicts, without.conflicts);
  assert.deepEqual(withM.conflicts, []);
  assert.deepEqual(withM.alerts, without.alerts);
  assert.deepEqual(withM.persistence, without.persistence);
  assert.deepEqual(withM.conflictDir, []);
  const d = smDir(withM.w);
  assert.equal(readFileSync(join(d, "104-build-fresh.jsonl"), "utf8"), "local version\n", "local file byte-identical");
  assert.ok(!existsSync(join(d, "150-remote-only.jsonl")), "remote-only file not written");
  assert.deepEqual(readdirSync(d), ["104-build-fresh.jsonl"]);
});

test("job 124 AC14: no export of factory.mjs reads a measurement file; stateFiles is reached only from state-snapshot", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const exported = [...src.matchAll(/^export\s+(?:async\s+)?(?:function\s+(\w+)|const\s+(\w+))/gm)].map((m) => m[1] || m[2]);
  assert.ok(exported.includes("main") && exported.length > 20);
  for (const n of exported) {
    const text = extractDecl(src, n);
    assert.ok(text !== null, n);
    assert.ok(!text.includes("shadow-measurements") && !text.includes("stateFiles"), `${n} mentions measurements`);
  }
  const callers = src.split("\n").filter((l) => /\bstateFiles\(\)/.test(l) && !/^function stateFiles\(/.test(l));
  assert.deepEqual(callers, ["  const files = stateFiles();"]);
  assert.ok(extractDecl(src, "cmdStateSnapshot").includes("const files = stateFiles();"));
  for (const n of ["cmdGate", "cmdMergeGate", "cmdPreparePush", "cmdPrepareIntegration", "cmdVerifyPush", "cmdRestore", "cmdResolve"]) {
    assert.ok(!extractDecl(src, n).includes("stateFiles") && !extractDecl(src, n).includes("shadow-measurements"), n);
  }
});
