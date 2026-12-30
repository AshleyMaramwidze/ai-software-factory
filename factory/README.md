# Suppoty software factory

A small, visible pipeline that turns a feature request into a reviewed branch. You stay
in charge: the factory's instructions forbid merging without your `/factory approve`, and
forbid the orchestrator and agents from pushing or deploying (the one exception is a
prepared `claude/` push run behind a genuine permission prompt, see
[Cloud persistence](#cloud-persistence-github-claude-branches)). These are instructions to
the agents, not technical locks. See [Settings and guarantees](#settings-and-guarantees).

```
feature → classify → spec-writer → classify (risk, context, reviewers)
            CRITICAL    → waits for YOU to approve the spec before the build
          builder → only the selected reviewers, in parallel (code always; security, ui, ux by risk)
            any CHANGES → builder fixes → reviewers again (max 2 rounds)
            all PASS    → approver recommends APPROVE or ESCALATE → waits for YOU (every risk level)
```

| Piece | Where |
|---|---|
| Orchestrator (the loop) | `.claude/skills/factory/SKILL.md` |
| Agents (one per box) | `.claude/agents/*.md` |
| State and dashboard | `factory/board.json`, `factory/dashboard.html` |
| Board helper and classifier | `factory/factory.mjs`, tested by `factory/factory.test.mjs` |
| Context Lake (curated summaries) | `factory/context/*.md`, selected per job in `factory/jobs/<id>/manifest.json` |
| Product roadmap | `factory/roadmap.md`: product priorities, release obligations and the backlog reconciliation, kept apart |
| Dashboard check | `factory/dashboard.check.mjs` with `factory/fixtures/board.sample.json` |
| Job record | `factory/jobs/<id>/` holds `feature.md`, `manifest.json`, `spec.md`, `build.md`, `round-N/review-*.md` and `decision.md` |
| Code being built | branch `factory/<id>`, checked out in `.factory-worktrees/<id>/` |

## Submit a job

In Claude Code, at the repo root:

```
/factory Add a "last updated" date to each Business Brain source in the staff UI
```

You can also queue ideas in `factory/backlog.md` (`- [ ] ...`) and run `/factory next`.
The session that runs `/factory` becomes the orchestrator, so keep it open until the
job reaches **Waiting for you**.

## Monitor

```bash
python3 -m http.server 8787 --bind 127.0.0.1 --directory factory
# open http://localhost:8787/dashboard.html
```

Cards move across Spec → Build → Review → Approver → **Waiting for you** → Merged.
Each review round is a row of chips (sec / ux / ui / code, or only the reviewers the job
selected) that turn green (PASS) or orange (CHANGES) as verdicts land. Classified jobs
show a `risk · jobType` line (e.g. `HIGH · database`) and a `ctx:` line with the
selected context files. Click a card to read its files. `/factory status`
gives the same summary in the terminal.

What the dashboard tells you at a glance:
- **Waiting on you** (strip at the top): every `spec-approval` / `ready` /
  `needs-human` job, the one thing to do (`action`, or the tag reason), how long it has
  waited, and copyable commands: `git diff <base>...factory/<id>`,
  `/factory approve <id>`, `/factory rework <id> <note>` and `/factory discard <id>`.
  A `spec-approval` job (CRITICAL, tagged **approve spec**) shows only
  `/factory approve <id>` and `/factory discard <id>` before a build exists, plus
  `/factory rework <id> <note>` once it has one (round > 0); its default reason is
  "CRITICAL: approve the spec before build".
- Cards in Spec/Build/Review/Approver show the running agent and how long it has run.
  A **stale?** tag appears when `agent.since` (or `updated`, if no agent is recorded)
  is more than 45 minutes old. Check on the orchestrator session.
- Red **alert:** lines are inconsistencies the orchestrator recorded (for example
  spec.md changed after the builder started, or an agent claim the file times disprove).
- Merged cards say **pushed**, **not pushed** or **push unknown**.
- `?board=<file>` loads another board under `factory/` (only `[a-z0-9._/-]+.json`, no
  `..`), e.g. `dashboard.html?board=fixtures/board.sample.json`.

### Board fields

Core: `id`, `title`, `branch`, `stage`, `round`, `builder`, `reviews`, `history`,
`decision`, `note`, `reworks`, `notes`, `updated`. Optional (older boards work without
them):

| Field | Meaning |
|---|---|
| `agent { name, since }` | agent currently running for the job |
| `waitingSince` | when the job entered `ready` / `needs-human` |
| `action` | one-line instruction for you, e.g. "read decision.md: approver escalated" |
| `alerts: string[]` | timestamped inconsistencies, shown in red |
| `spec { sha256, mtime, stampedAt }` | spec fingerprint taken just before the builder starts |
| `mergeCommit`, `pushed` | merge sha, and whether `origin/<base>` (local ref) contains it |
| `jobType`, `risk` | set by `classify`: first matched category, and LOW / MEDIUM / HIGH / CRITICAL |
| `context: string[]` | Context Lake files selected for the job (names; paths are in `manifest.json`) |
| `reviewers: string[]` | reviewers selected for the job; `sync-reviews` and the chips use only these |
| `buildApproved` | when you approved a CRITICAL job's spec (`/factory approve` in `spec-approval`); writing it adds an alert |
| `criticalSeen` | sticky: set once the job was ever CRITICAL, so the gate survives a deleted or blanked manifest |
| `remoteBranch`, `remoteSha` | set by `verify-push <id>` when `claude/factory/<id>` on the remote matches the prepared sha |
| `integratedSha` | set by `verify-push integration` when `claude/factory-integration` matches the prepared `mergeCommit` |

Board-level optional fields: `persistence { lastStatus, lastStatusAt, alerts }` (from
`state-status`, `restore`, `resolve`) and `conflicts: [{ key, record, jobId?, localPath,
remotePath, remoteSha, detectedAt, resolvedAt?, kept? }]` (see
[Cloud persistence](#cloud-persistence-github-claude-branches)).

### Board helper: `factory/factory.mjs`

Node ESM, no dependencies. The orchestrator makes every board change through it, and
each write is atomic (temp file + rename) so the dashboard never reads half-written
JSON. It uses `board.json` next to itself, or `FACTORY_BOARD`; job folders come from
`FACTORY_JOBS` (default `factory/jobs`) and worktrees from `FACTORY_WORKTREES`
(default `.factory-worktrees`).

```bash
node factory/factory.mjs set <id> key=<json-or-string> ...  # dotted keys ok; creates the job
node factory/factory.mjs sync-reviews <id>    # selected chips from review files; prints round complete: yes/no
node factory/factory.mjs stamp-spec <id>      # spec: { sha256, mtime, stampedAt }
node factory/factory.mjs check-spec <id>      # exit 0 = unchanged; 1 = changed (+ alert)
node factory/factory.mjs agent <id> <name|none>
node factory/factory.mjs alert <id> <text>
node factory/factory.mjs alignment <id>       # F alignment: alert-only Business OS check, always exit 0
node factory/factory.mjs classify <id>        # write manifest.json; set jobType, risk, context, reviewers
node factory/factory.mjs classify <id> --risk=HIGH '--reason=touches the session cookie'  # human override
node factory/factory.mjs classify <id> --diff # raise (never lower) from git diff --name-status -z -M -C -C --end-of-options <base>...HEAD -- (both paths of renames/copies, plus each path's C-quoted and trimmed twins)
node factory/factory.mjs gate <id>            # exit 1 = CRITICAL (now or ever) without buildApproved, or an unresolved conflict
node factory/factory.mjs merge-gate <id>      # before /factory approve merges: gate open, current round's reviews PASS on disk, decision.md (not at LOW)
node factory/factory.mjs carry-forward <id>   # round >= 2: keep a PASS whose area the rework diff didn't touch (never code)
node factory/factory.mjs save-report <id> code  # or security|ui|ux|decision: stdin (quoted heredoc) -> the fixed file, no overwrite
node factory/factory.mjs state-snapshot       # commit board.json + jobs/** to the local ref claude/factory-state
node factory/factory.mjs state-status         # read-only fetch: in-sync | local-ahead | remote-ahead | diverged | no-remote
node factory/factory.mjs prepare-push state   # or <id>: ticket + one printed fast-forward command; never pushes
node factory/factory.mjs prepare-integration <id>  # ticket + printed command for claude/factory-integration
node factory/factory.mjs verify-push <id>     # or state / integration: does the remote tip match the ticket sha?
node factory/factory.mjs restore              # merge claude/factory-state per record; differences become conflicts
node factory/factory.mjs resolve <key> --keep=local   # or --keep=remote; human only
node factory/factory.mjs install-hooks        # core.hooksPath=factory/hooks; human only
node --test factory/factory.test.mjs          # tests; use temp boards and temp git repos, never the live ones
```

Exit codes: 0 ok, 1 `check-spec` mismatch, `gate` closed, or refused/diverged/conflict,
2 usage or input error. The remote is `FACTORY_REMOTE` (default `origin`); `FACTORY_REPO`
names the git repo (default: the folder above `factory/`).

## Context Lake and risk routing

**Context Lake.** `factory/context/` holds exactly 8 curated summaries (`business-os` is the 8th):
`architecture.md`, `product-rules.md`, `security-rules.md`, `database-rules.md`,
`ui-guidelines.md`, `deployment-rules.md`, `lessons.md` (lessons from past jobs) and
`business-os.md` (the owner's Business OS direction: principles, the vision / live /
integration-only / planned workspace map, protected labels, planned ≠ implemented). Each
links to its source doc instead of copying it. **Size budget:** each file ≤ 60 lines and
≤ 4 KB, all 8 together ≤ 20 KB (a test enforces it). No secrets, keys, connection
strings, tenant data, long code blocks or pasted history. Agents get only the files
their job's `manifest.json` lists, never the whole folder.

**Classification** (`classify`, pure functions `classify()` / `roundComplete()` in
`factory.mjs`) is keyword and path matching, not an LLM call. It reads all of
`feature.md` and only the Goal, Scope, Surfaces and Likely files sections of `spec.md`;
Out of scope, Risks and Acceptance criteria are ignored, so "no auth impact" can't raise
the risk. Signals only add to the risk: more spec text never lowers it (an unmatched
feature keeps its MEDIUM default). All rules live in the `RULES` constant:

| Risk | Categories (examples of signals) | Context |
|---|---|---|
| CRITICAL | `destructive-data` (drop table, truncate table, purge, wipe, delete conversations/messages/older than, retention), `infra` (`render.yaml`, Dockerfile, `.github`, CI, GitHub Actions), `security` (RLS, encryption, secrets; tenant isolation: cross-tenant, `organization_id`, scope by org; API keys, service role, credentials, `.env`, `NEXT_PUBLIC_*`, access tokens; webhooks, signatures, SSRF/fetch from URL; approved-answer / strict mode; factory gates: merge gate, human approval, `buildApproved`, `spec-approval`, git push, auto-deploy) | database/deployment-rules + security-rules, architecture |
| HIGH | `database` (migration, `drizzle/`, schema), `auth` (auth, OAuth, login/logout, sign-in/up, SSO, magic link, JWT, session, password), `billing` (payment, subscription, invoice), `permissions` (permission, role, access control) | database-rules or security-rules, + architecture |
| MEDIUM | `api` (`src/api/`, `src/ai/`, endpoint, API, route), `factory` (`factory/`, `.claude/`) | architecture / lessons |
| LOW | `ui` (`web/`, page, button, layout, style; Surfaces lists frontend), `copy` (copy, wording, typo, label; a short-text word such as text, sentence, helper, heading or tooltip within 3 words of a product-surface word such as dashboard, page, screen, button or form, in one sentence) | ui-guidelines |

- Risk is the highest matched category; no match means `feature`, MEDIUM, `architecture`.
  `jobType` is the first matched category in `RULES` order.
- **Exclusion clauses.** `stripNegated()` blanks keywords inside explicit exclusions in
  feature.md, Goal and Scope: "without/not changing|touching|modifying|altering|affecting
  X", "do not / don't / does not / must not / should not change|touch|modify|alter|affect
  (the|any) X" and "no X changes|edits|modifications", where X is a list of 1-3 word items.
  "never" is not a trigger, because "never touch billing" usually states product behaviour.
  The "do not / must not ..." form counts only in **imperative position** (start of the
  text, a line or a list item, or right after `. ! ? ; : , (`), so "Members must not change
  their role" is a product rule, not an exclusion. It **fails closed**: an item is blanked
  only when every word is a whole plain word (letters, digits, hyphens) that is a
  determiner, a category keyword matched end to end, or one of a short list of neutral
  nouns (code, logic, flow, files, layer, settings, behaviour, database, ...). Any other
  word (disable, grant, loosen, downtime, a path, a glued token such as `UI,add`) ends the
  clause and keeps what follows. A clause also ends at `. ! ? ; :` before whitespace, the
  end or an uppercase letter (`UI.Add`), at `…`, full-width `。；，！？：`, `|` or a newline, and
  at `but`, `and also`, `then`, `unless`, `except`, `while`, `instead`, `however`, `plus`.
  In "no X changes" the end word must follow the last listed word directly. The ignored
  words go into a `negated (ignored): ...` signal. To extend the neutral nouns, add only
  nouns that name a part of the product (never an action) to `NEUTRAL_WORDS` in
  `factory.mjs`, with a test. A missing word only keeps a keyword, which raises the risk
  (the safe direction).
- **Backend-path guard.** When Likely files or Surfaces list a product path outside `web/`,
  `factory/` and `.claude/` (`src/`, `docs/`, a root file, a path with `..`), negation can't
  remove a category that selects the security reviewer: HIGH and security-type categories
  and `api` match the unstripped text (signal `guard: ...`). Stripping still applies to the
  other categories and the MEDIUM default. CRITICAL
  categories always match the unstripped text, and paths, Surfaces and Likely files are
  never stripped, so "Do not touch secrets" stays CRITICAL.
- **Surfaces** come from Likely files paths and the Surfaces section: frontend (`web/`,
  `factory/dashboard.html`, or `frontend` in Surfaces), backend (`src/`), factory
  (`factory/`, `.claude/`). A job is factory-only when Likely files lists at least one path
  and every path is under `factory/` or `.claude/` (`factory/dashboard.html` is frontend,
  and a path with a `..` segment never counts).
- Context adds `product-rules` at MEDIUM and above and `lessons` at HIGH and above. A LOW
  job without an override selects at most one category file plus `business-os`.
  **Factory-only jobs** get only
  `lessons`, plus `security-rules` when a security-type category matched (or the last
  diff check recorded one) or the risk is HIGH+; the product context they would have had
  is named in a `surface factory-only: product context skipped (...)` signal.
- **`business-os` (job 115).** Every job that is not factory-only (product jobs, and
  feature-only jobs with no spec yet) gets `business-os` at every risk, forced or
  computed (reason `product job: Business OS context`). A factory-only job gets it only
  when the negation-stripped feature.md, Goal or Scope names the product direction
  (`business os`, `roadmap`, `navigation`, `ai agent studio`, `business intelligence`,
  `workspace`; "no navigation change" doesn't count). `classify --diff` adds it when a
  changed path starts with `web/` or `src/`. It only adds context: risk, jobType and
  reviewers never change because of it.
- Reviewers: `code` always; `security` at HIGH+, when any security-type category matched
  in non-negated text (auth, billing, permissions, security, destructive-data, infra), or
  when the last diff check recorded one; `ui` and `ux` at MEDIUM+ only for a frontend
  surface, never from prose words alone. LOW jobs get `code` only unless a security-type
  signal exists.

**Path rules (FA2, job 119).** Paths only raise a risk. The text rules (`RULES`,
`stripNegated`, the exclusion clauses above) are unchanged from base 713d4df, and nothing
parses safety sentences: "Preserve RLS. Then drop-it." stays CRITICAL. `classify` checks the
Likely files paths, `classify --diff` the changed paths.
- **Hard boundaries** (`hardBoundary()`): a path in one of these areas makes the job
  CRITICAL, with the signal `hard-boundary <area>: <paths> (likely files|diff)`, the area
  category's context and the `security` reviewer (also under a lower `--risk` override):
  `database` (`drizzle/`, migrations, schema files, `.sql`, data-access, tenancy, RLS),
  `auth` (`src/**/auth`, session/login/OAuth files, `src/platform/security/`,
  `web/middleware.ts`), `permissions` (authorization, permissions, roles, RBAC), `secrets`
  (`.env*`, secrets, encryption, `web/lib/env.ts`, `next.config.*`), `billing` (billing,
  payment, subscription, invoice), `infra` (`render.yaml`, Dockerfiles, docker-compose,
  `.dockerignore`, `.github/`), `factory-policy` (`factory/factory.mjs`, `factory/hooks/`,
  `factory/local-review.sh`, `factory/board.json`, `.claude/`, `CLAUDE.md`, every path
  outside the repo, and since FA3b `factory/policy*` (the policy engine, its tests, the
  policy and its lock), `factory/fixtures/` and `factory/factory.test.mjs`: the gate's
  oracles), `factory-context` (`factory/context` and everything under it: the
  Context Lake steers every agent), `scripts-control` (control scripts, below),
  `approved-answer` (`src/ai/orchestration/answer-policy*`, approved-answer files),
  `factory-records` (FA3b, gate evidence: `factory/jobs/`, `factory/conflicts/`,
  `factory/.push-tickets/`, `factory/shadow-measurements/`, `factory/.policy-shadow/` and
  `factory/dashboard*`, which shows the owner's approval commands and holds a check),
  `supply-chain` (FA3b, category `security`: `package.json`, lockfiles
  `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`,
  `bun.lockb`, `.npmrc`, `.yarnrc*`, `bunfig.toml`, `.gitmodules`, at any depth),
  `check-config` (FA3b, category `security`: `tsconfig*.json`, `jsconfig*.json`,
  `vitest.config.*`, `vitest.workspace.*`, `vitest*.{js,ts,mjs,cjs,mts,cts,jsx,tsx}`,
  `.gitattributes`, `.husky/`, at any depth) and `unverifiable-path` (below). Folder
  patterns also match the bare folder name (`drizzle`, `.claude`, `factory/hooks`,
  `src/platform/authorization`, `factory/jobs`).
- **`security-path`** (HIGH, security-type): `src/api/middleware/`, `src/api/routes/`,
  `src/api/app.ts`, `src/api/http.ts`, `src/api/*limit*`/`*auth*`, `src/platform/`,
  `src/ai/tools/`, `src/channels/`, **every file under `scripts/`** and (FA3b) every
  `.gitignore` at any depth get at least HIGH, the `security` reviewer and `security-rules`
  (signal `security-path: ...` or `diff security-path: ...`). `.gitignore` is the only
  shadow OWNER path that stays HIGH, because every ignored factory folder is CRITICAL
  (`factory/.gitignore` ignores `.push-tickets/`, `.policy-shadow/` and, since job 124,
  `/shadow-measurements/`, all `factory-records`; a test fails if an entry is added that is not CRITICAL, and then
  `.gitignore` must become CRITICAL). The root `.gitignore` ignores build outputs, caches
  and env files, and env files hit `secrets` as soon as they are committed.
- **Scripts tiers.** The classifier sees paths, not file modes, so every file under
  `scripts/` counts as executable (HIGH, `security-path`). A `scripts/` path is CRITICAL
  (`scripts-control`, category `permissions`) when (a) it is under `scripts/ci/`; (b) the
  first token of its basename is `check` or `verify` (`check-x`, `check_x.sh`,
  `verifyX.ts`; release and CI checks); (c) below `scripts/` it contains one of these
  whole tokens: deployment `deploy`, `deployment`, `release`, `production`, `prod`,
  `launch`, `render`, `docker`; CI `ci`, `github`, `workflow`, `workflows`, `gate`, `gates`,
  `evidence`; security and permissions `security`, `auth`, `rls`, `permission`,
  `permissions`, `role`, `roles`, `rbac`, `grant`, `grants`, `db`, `database`, `migrate`,
  `migration`, `migrations`; secrets `secret`, `secrets`, `key`, `keys`, `credential`,
  `credentials`, `token`, `tokens`, `env`; factory policy `factory`, `policy`, `hook`,
  `hooks`; or (d) it is an explicit security-control path:
  `scripts/staging-equivalent/run.sh` (refuses production variables, prints the app-role
  isolation evidence), `scripts/staging-equivalent/api.ts` (harness keys), and since FA3b
  `scripts/staging-equivalent/seed.ts` (asserts role isolation) or
  `scripts/staging-smoke.sh` (refuses production). `staging` is
  not a token. **Tokenisation** fails closed: take the case-preserving normalised form
  (every normalisation step below except lowercasing, including `.`/`..` resolution; the
  `gitUnquote` decoded form gets the same steps), test the `scripts/` prefix
  case-insensitively, split the rest on every character outside `[A-Za-z0-9]` (`/ . _ -`,
  spaces, `+`, `@`, `(`, `)`, `~`, ...), split each piece at camelCase boundaries (`aB`,
  and `ABc` gives `A|Bc`) and letter/digit boundaries (`a1`, `1a`), then lowercase. The
  tokens of the lowercased normalised path count as well (union). So `rotateSecrets.ts`,
  `deployProd.sh`, `db2-init.sh`, `DBInit.sh`, `deploy+prod.sh` and `rotate@secrets.sh` are
  CRITICAL. Tokens and explicit paths may be added (one test each), never removed.
  The 21 files in `scripts/` at base 713d4df:

  | Path | Tier | Why |
  |---|---|---|
  | `scripts/check-customer-ui.cjs` | CRITICAL | (b) `check` |
  | `scripts/ci/test-evidence-allowlist.json` | CRITICAL | (a) |
  | `scripts/ci/test-evidence.d.mts` | CRITICAL | (a) |
  | `scripts/ci/test-evidence.mjs` | CRITICAL | (a) |
  | `scripts/db-init.sh` | CRITICAL | (c) `db` |
  | `scripts/setup-dev-db.sh` | CRITICAL | (c) `db` |
  | `scripts/setup-test-db-local.sh` | CRITICAL | (c) `db` |
  | `scripts/setup-test-db.sh` | CRITICAL | (c) `db` |
  | `scripts/staging-equivalent/api.ts` | CRITICAL | (d) |
  | `scripts/staging-equivalent/auth-stub.cjs` | CRITICAL | (c) `auth` |
  | `scripts/staging-equivalent/design-shots.cjs` | HIGH | security-path |
  | `scripts/staging-equivalent/e2e.cjs` | HIGH | security-path |
  | `scripts/staging-equivalent/run.sh` | CRITICAL | (d) |
  | `scripts/staging-equivalent/seed.ts` | CRITICAL | (d) |
  | `scripts/staging-smoke.sh` | CRITICAL | (d) |
  | `scripts/teardown-test-db-local.sh` | CRITICAL | (c) `db` |
  | `scripts/teardown-test-db.sh` | CRITICAL | (c) `db` |
  | `scripts/verify-launch-readiness.ts` | CRITICAL | (b) `verify` |
  | `scripts/verify-production-deploy.ts` | CRITICAL | (b) `verify` |
  | `scripts/workspace-404-probe.sh` | HIGH | security-path |
  | `scripts/workspace-web-checks.cjs` | HIGH | security-path |
- **Fail-closed paths.** Each path is normalised (NFKC, zero-width characters and soft
  hyphens removed, `\` → `/`, leading `./` and `/` removed, `//` collapsed, lowercase) and
  matched as given and with `.`/`..` resolved. An absolute path (`/x`, `\x`, `C:\x`), a
  leading `~`, a drive-letter-relative path (`C:x`) or a path that resolves outside the
  repo (`web/../../x`) is `factory-policy`; these checks use the same NFKC and
  zero-width-stripped form. A git-quoted name (`"src/platform/\320\260uth/x.ts"`) or one
  with a `\NNN` escape is `unverifiable-path`, and its `gitUnquote()` decoded form is
  matched too. Since FA3b any non-ASCII character left after NFKC and zero-width removal
  (a Cyrillic `а`, but also symbols, separators and emoji such as U+2215 `∕`, `★`, U+2028
  or `🔒`) or more than 1024 characters also give `unverifiable-path`. U+2028 splits a
  Likely files token (`\s` matches it); the git-quoted diff form is still unverifiable. In Likely files, besides the
  `likelyPaths()` paths and root names such as `Dockerfile`, every token with `/` or `\`,
  starting with `.`, `~` or a drive letter (`X:`), or holding a `\NNN` escape or a `"` is
  checked (`likelyPaths()` itself is unchanged). Known false CRITICALs, the intended safe
  direction: a non-ASCII file name in `web/`, any git-quoted name, a `~/...` or `a:b` token
  in Likely files (even in prose), and a script name that splits into a CRITICAL token.
- **Corpus.** `factory/fixtures/risk-corpus.json` replays every job with a manifest up to
  118 (feature, then feature + spec, then the diff) against `expected` (this classifier)
  and `base` (the 713d4df classifier), and the test fails on any downgrade against base.
  Result at job 119: 4 jobs differ from the recorded or base risk (009 lowered vs recorded,
  as before; 101, 106 and 108 raised to CRITICAL), 47 protected-operation jobs are all
  CRITICAL, and risk corpus: 1 of 45 previously-CRITICAL jobs need no pre-build approval.
  Result at job 123 (FA3b) is the same table and counts: no `expected` value changed,
  because every job that gains a new area (086, 089, 090, 115, 116) or the HIGH
  `.gitignore` path (016) was already CRITICAL. The FA3 approval corpus changes only
  reasons (`hard-boundary factory-records` for 003 and 005, `hard-boundary scripts-control`
  for 089 and 090); no class moves and AUTO stays 0.

**`manifest.json`** (in the job folder) records `jobType`, `risk`, `signals`,
`context: [{ name, path, reason }]`, `reviewers: [{ name, reason }]`, `inputs`,
`classifiedAt`, and `override: { from, to, reason, droppedReviewers? }` if you overrode
the risk. `--risk=<LEVEL>` needs `--reason`; context and reviewers are recomputed from the
new level, the non-negated categories and the security-type categories of the last diff
check (a `diff` block in the manifest is carried forward unchanged). So `security` stays
while a real security-type signal exists, but a HIGH that came only from `database` can
lose it. Reviewers the override removes are listed in `override.droppedReviewers`
(`{ name, reason }`, the reason names `<from> -> <to>` and your reason) and printed.
Lowering the risk adds an alert, as does changing `risk` with `set`. To override, ask the
orchestrator, e.g. "reclassify 006 as HIGH because it touches the session cookie".
Existing jobs 001-004 are not reclassified.

**CRITICAL gate.** Once any classification of a job was CRITICAL, `manifest.json` and the
board job both keep `criticalSeen: true`, and `gate <id>` stays closed until you approve
the build (`buildApproved`). A later lowering override, a board edit, or a deleted or
blanked manifest doesn't open it. `set` adds an alert whenever it writes `buildApproved`
or `criticalSeen`, so an approval you didn't give shows up in red.

**Diff check.** Before every review round (including after a rework build) the
orchestrator runs `classify <id> --diff`. It maps the changed paths (`drizzle/`,
migrations, `render.yaml`, Dockerfiles, `.github/`, `.env*`, RLS, tenancy and
data-access, webhooks, `src/**/auth`, billing/payment, authorization/roles, factory gate
files such as `SKILL.md`, `factory.mjs` and agent files, `src/api/`, `web/`) to the same
categories and can only raise the risk and add reviewers and context. When every changed
path is factory-only it adds only `security-rules` and `lessons`. Signals and
`raisedFrom` go into `manifest.json` under `diff`, and a raise adds an alert. If the
diff makes a job CRITICAL, it stops in `spec-approval` with the diff signals in its
action. You then choose: `/factory approve <id>` (continue to review),
`/factory rework <id> <note>` (change the build; the next diff check re-runs), or
`/factory discard <id>`. If `classify --diff` itself fails, the job goes to
`needs-human` and no reviewer starts.

The changed paths (FA3a, job 122) come from
`git diff --name-status -z -M -C -C --end-of-options <base>...HEAD --`: both the old and
the new path of every rename and copy, so a boundary file moved or copied out of its
folder still counts as touching that boundary. For each path the list also holds its
C-quoted twin (the form `--name-only` prints, so a quoted name still forces
`unverifiable-path`) and its trimmed twin; `manifest.diff.files` and the printed
`diff <n> files` count include those twins. An unparseable record or a git failure makes
`classify --diff` exit 2 and write nothing. When `classify --diff` exits 2, the board keeps
its earlier risk. This is safe because `merge-gate` requires a fresh `classify --diff` on
the current HEAD and board base. `carry-forward` and the `merge-gate` carry re-check use
the same rename-aware list and refuse to carry when it can't be read.

**Per-risk flows.** At MEDIUM+ the approver runs after all selected reviews pass; at
every level your `/factory approve <id>` always follows.
- LOW: spec → build → code review (+ security only for a security-type signal) → your approval.
- MEDIUM: spec → build → code review (+ ui/ux review only when the build diff touches `web/` or `factory/dashboard.html`) → approver → your approval.
- HIGH: spec → build → code + security review (+ ui/ux for a frontend surface) → approver → your approval.
- CRITICAL: spec → stage `spec-approval` waits for your `/factory approve <id>` → build → selected reviews → the approver
  always ESCALATEs → your approval before merge. The approve in `spec-approval` sets
  `buildApproved` and starts the build; it never merges. A CRITICAL job without
  `buildApproved` is never merged.
- Before any merge (`/factory approve` in `ready` or `needs-human`) the orchestrator runs
  `merge-gate <id>`. A stage is never review evidence: it needs the gate open, a
  `VERDICT: PASS` file on disk for every selected reviewer of the current round
  (`round-<round>/review-<name>.md`) and `decision.md`. Jobs merged before this rule (with a
  `mergeCommit`) are not re-checked. `decision.md` counts only with its `decision.json`
  record (written by `save-report`) for the current round and worktree HEAD; a new
  round's `save-report decision` moves the old one to `round-<n>/decision.md`.
  `decision.md` may be missing only when board and manifest risk are both LOW,
  `manifest.diff` (`checkedAt`, `head`, `base`) shows `classify --diff` checked the current
  worktree HEAD against the board base, the job was never CRITICAL and every selected
  review is PASS.
- `classify --diff` drops the ui/ux pair (into `manifest.diff.droppedReviewers`, printed)
  only when the final risk is ≤ MEDIUM, the diff is non-empty and touches no ui path, and
  security isn't selected. It never drops code or security, nor anything at HIGH+.
- **Rework carry-forward.** A complete round writes `round-N/reviewed.json`
  (`{sha: worktree HEAD, reviewers}`, once). In round N ≥ 2, `carry-forward <id>` diffs
  `<that sha>..HEAD` and writes `review-<k>.md` (`VERDICT: PASS` + a
  `Carried forward from round-<N-1> (...)` line) and `carry-forward.json` for each
  reviewer whose previous review was a real PASS and whose area the diff didn't touch.
  Never for code, for security at HIGH+ or on any security-type/permissions path, for
  ui/ux on a ui path, or when the reviewer set changed. `merge-gate` re-checks every
  carried file against `reviewed.json` and the current HEAD and closes on any mismatch.
- **Reviewed-commit evidence (job 121).** `save-report <id> <reviewer>` also writes
  `round-<round>/review-<area>.json`: `{ round, area, head, trackedChanges, sha256, savedAt }`.
  `head` is the worktree HEAD (`null` when unreadable), `trackedChanges` is whether
  `git status --porcelain --untracked-files=no` in the worktree printed anything (`null`
  when git failed; untracked files are not counted), `sha256` is the hash of the saved
  report. The record is never overwritten: if it is already present (file or symlink),
  `save-report` refuses before writing anything. A decision save is unchanged
  (`decision.json`, no review record).
  `merge-gate` then also refuses (exit 1) unless the branch that gets merged,
  `refs/heads/factory/<id>`, exists and is the worktree HEAD, and every selected reviewer's
  record has the board round, its own area, a `sha256` matching its review file,
  `trackedChanges: false` and `head` equal to that tip. A carried review (line 2 is a
  `Carried forward from round-` line; being listed in `carry-forward.json` alone never
  counts) needs `carry-forward.json` with `head` equal to the tip. With `decision.md`,
  `decision.json` must have the board round, a matching `sha256` and `head` equal to the
  tip; without it (LOW exemption) `manifest.diff.head` must equal the tip. Records are read
  only as regular files (symlinks and directories count as missing). Any read or git
  failure is a refusal, never a crash or a pass. The only new git call in `merge-gate` is
  `rev-parse --verify --quiet --end-of-options refs/heads/factory/<id>^{commit}`.
  Jobs with a `mergeCommit` are still reported as already merged and not re-checked.
  - **Trust limits.** A record proves only that `save-report` ran while the worktree HEAD
    was X with no tracked changes. It does not prove that the reviewer read X or who ran
    the command; anyone who can write `factory/jobs/<id>/` could write a record by hand
    (the `sha256` only detects later edits of the report). Actor authentication is FA4/FA5.
    The tip check runs inside `merge-gate`; the skill then merges by branch name, so a
    branch that moves in between is not caught. Until the skill merges the verified sha
    and `prepare-integration` checks that `mergeCommit^2` is the reviewed head
    (follow-ups), this is "evidence held at gate time".
  - **Recovery.** Records are never overwritten, so the way out is always a new review
    round. When `trackedChanges` is `true` or a review head is stale, first commit or
    discard the tracked changes in the worktree. When the record write failed after the
    report was linked, a second `save-report` for that area is refused because the report
    already exists. Then run `/factory rework <id> <note>`, save the reviews of the new
    round, and save the approver decision again.

**Business OS alignment (`F alignment <id>`, alert-only).** Before each review round the
orchestrator runs `alignment <id>`. For a product job (not factory-only) it checks that
`manifest.json` lists `business-os` and that `spec.md` has a `## Business OS alignment`
section, and prints the result. If either is missing it appends one alert to the job
(and `updated`); it writes nothing else, always exits 0 (an unknown id is still a usage
error, exit 2), and is not used by `gate`, `merge-gate` or `check-spec`. It never changes a
stage, gate, review or approval.

**Roadmap (`factory/roadmap.md`).** Three separate sections: **Product priorities** (the
owner-approved Business OS order, with blueprint ideas referenced only as `BP-NNN`,
never as factory job ids), **Production-release obligations** (P0, independent of the
product order: Job 105 stays BLOCKED for production until its release conditions are
met), and **Backlog reconciliation** (each `factory/backlog.md` item quoted with one
status). A product priority never lifts a release obligation, and a release obligation
is never folded into the product order. When telling the owner about a job, name its
roadmap area or say it is a release obligation.

**Token efficiency.** Agents get paths, not spec content, read only their selected
context, don't reread unchanged large files or repeat another reviewer's analysis.
Reviewers run targeted tests only. The builder records HEAD sha and every check (command,
exit code, wall time) and runs the full suite once per round (the production build only
when `web/` changed); the approver checks `git rev-parse HEAD` is that sha and doesn't
rerun them; after a merge the orchestrator runs the full suite and build once.
Screenshots cover only changed routes/views at 2 widths (375, 1280; a third only for
responsive/layout changes); the full browser regression runs only when the shared shell,
layout, tokens, global CSS or Tailwind config change. Caps: review ≤ 60 lines,
decision.md ≤ 40, build.md round section ≤ 80.

### Dashboard check: `factory/dashboard.check.mjs`

```bash
node factory/dashboard.check.mjs
```

Serves `factory/` on an ephemeral 127.0.0.1 port, drives your installed Google Chrome
through the repo's `playwright` (`chromium.launch({ channel: 'chrome' })`; Playwright's
own browsers aren't needed), checks the behaviours above against
`fixtures/board.sample.json` (with a fixed clock), checks that bad `?board=` values are
rejected, then loads the live `board.json`. Any page or console error fails it. Set
`FACTORY_BOARD=<path>` to check a different live board (read-only).

## Approve, rework or discard

When a job reaches **Waiting for you**, it has one of three tags:
- **approve spec** (stage `spec-approval`) means a CRITICAL job is waiting for you to read
  `spec.md` and `manifest.json` before anything is built. `/factory approve <id>` starts
  the build (it doesn't merge); `/factory rework` is refused here until something is
  built, so edit spec.md directly if needed, or `/factory discard <id>`. When the diff
  check stopped a built job here, rework is allowed.
- **agent approved, merge?** means the approver recommends it (APPROVE).
- **needs you** (amber) means the approver escalated it, review rounds ran out, or a
  merge conflicted. Read `decision.md` or the card's note.

First inspect the change: `git diff claude/suppoty-next-gen...factory/<id>`.
Then run one of these:

```
/factory approve <id>              # merge into the base branch locally, run checks, clean up (from spec-approval: starts the build)
/factory rework <id> <your note>   # send it back to the same builder with your feedback
/factory discard <id>              # delete the branch and worktree; keep the record
```

`approve` is written to merge only on your local base branch and never push. You push yourself
once you're happy. Pushing `main` may trigger a Render auto-deploy, so treat it as a
deploy decision.

## Cloud persistence (GitHub `claude/` branches)

Claude Code cloud sessions are temporary: anything not on GitHub is lost when the
container goes away. The factory can save three things to `claude/`-prefixed branches,
one destination per source and nothing else:

| Source | Command | Only destination |
|---|---|---|
| state: `factory/board.json` and `factory/jobs/**` | `prepare-push state` | `claude/factory-state` |
| job work in progress: branch `factory/<id>` | `prepare-push <id>` | `claude/factory/<id>` (same `<id>`) |
| an eligible job's `mergeCommit` | `prepare-integration <id>` | `claude/factory-integration` |

There is no cross-mapping and no `--target` option. Every other name is refused,
including `main`, `master`, `feat/platform-and-business-brain`, the board's `base`, and
names with `..`, a leading `-`, `+`, `:`, whitespace or `*`. State and code never mix:
the state branch is an orphan line (its first commit has no parent) whose tree holds only
`factory/board.json` and `factory/jobs/**`, `prepare-push state` refuses a state ref that
shares history with local base, and `prepare-integration` refuses a `mergeCommit` that
shares history with the state ref.

**Trust model.** The orchestrator is an AI, so any record it writes (board fields,
tickets, files) and anything typed into chat could be fabricated. None of it is proof of
your decision. That is why `factory.mjs` never runs `git push` or any other network
write. It prepares one exact command, bound to one target branch and one full commit sha,
fast-forward only and with no force flag:

```
prepared push (not yet run): git push --atomic origin <40-hex sha>:refs/heads/claude/factory-state
```

It also writes a ticket (`factory/.push-tickets/claude-factory-state.json`,
`claude-factory-job-<id>.json` or `claude-factory-integration.json`: `target`, `sha`,
`expectedOld`, `preparedAt`, plus `jobId` for job and integration tickets), which records what was prepared and nothing more. The push
is your action: you run the command (the default). As a fallback the orchestrator runs it
verbatim only after you typed `/factory push` or `/factory integrate` and confirmed in that
session that the matching `ask` rule is active (and no broader `allow` rule covers it), so
that you answer a genuine Claude Code permission prompt (see Protected operations below).
Afterwards
`verify-push` records only whether the remote tip matches the prepared sha
("verified on remote"). Binding comes from git itself: the command can only fast-forward,
re-running it after it landed changes nothing, pushing an old sha after the remote moved
on is a non-fast-forward that git refuses without force, and a different sha or target
needs a new prepare and a new human action.

**Approval fields.** Approvals are recorded fields, never stages. Restore and resolve
never add, change or remove them, and no stage (`build`, `ready`, `merged`, ...) is ever
read as an approval.

| Kind | Fields | Written only by |
|---|---|---|
| Build approval (CRITICAL jobs) | `buildApproved`, `approvedVia` | your `/factory approve <id>` in `spec-approval` |
| Merge | `mergeCommit` | your `/factory approve <id>` in `ready` / `needs-human` (also sets stage `merged`) |
| Approver recommendation (not yours) | `decision` | the approver agent's result |

**Integration** (`/factory integrate <id>`, which runs `prepare-integration <id>` only
when you type it). `claude/factory-integration` only moves by fast-forward to a job's
recorded `mergeCommit`, the local merge your `/factory approve` made. The factory creates
no merge commit and no local `claude/factory-integration` ref; `/factory approve` itself
is unchanged (local merge into base, `pushed=false`). The first integration seeds the
branch at that `mergeCommit`. Commits base already had before it come along as ancestors,
so the branch can contain earlier base commits that were not factory jobs; that is
acceptable because base is your own branch. `prepare-integration` refuses (exit 1, no
ticket) unless every check passes, using fields only:
- `mergeCommit` resolves to a local two-parent commit that is an ancestor of local base;
- the `gate` logic is open (never CRITICAL, or `buildApproved` is set);
- the job has no unresolved conflict;
- if `factory/<id>` still exists, its tip is `mergeCommit^2` (it didn't move after the merge);
- `mergeCommit` shares no history with the state ref;
- every other job `mergeCommit` on the first-parent path from the remote tip passes the same checks;
- the remote tip is an ancestor of `mergeCommit` (`already contained` exits 0 with no ticket).

All of these fields can be written by the AI, so passing the checks catches mistakes; it
does not prove anything about your intent. Your explicit decision for each integration is
the two human actions together: typing `/factory integrate <id>` and running the push.

**Restore and conflicts.** `restore` fetches `claude/factory-state` and merges record by
record. It never overwrites, deletes or reorders a local record. Identical records are
skipped; remote-only files, and remote-only jobs in `spec`/`spec-approval` with none of
the approval fields, are added. A remote job record replaces the local one only when it is
a strict successor (the local record appears in the remote state history), has the same
approval fields, makes no gate-crossing stage change (`spec`/`spec-approval` to `build`
or later, anything into `ready`, `needs-human` or `merged`, a move into `approval` from
`spec`, `spec-approval`, `build` or `review`, leaving `discarded`, or any unknown stage), does not lower `risk` or drop
`criticalSeen`, and keeps the local `history` and `alerts` as an unchanged prefix. Every
other difference (including the board's `base` or `maxRounds`, or a job file whose content
differs) is a conflict: both copies go to `factory/conflicts/<key>/local.*` and
`remote.*`, an entry goes to `board.conflicts` and an alert to `persistence.alerts`, and
`gate <id>` exits 1 until it is resolved. Stage checks fail closed: an unknown, `null` or
missing stage on either side counts as gate-crossing, and a remote board that holds the
same job id twice is one conflict with nothing applied (only `--keep=local` can resolve
it). Job ids that differ only in case (remote vs local, or within the remote board) are
conflicts as well: nothing is applied, files under the colliding id are skipped, and the
local job(s) stop at `needs-human` with an `action` naming the previous stage (approval
fields, history, risk and `criticalSeen` are untouched; only `--keep=local` resolves).
A remote-only file is written into a job folder only when it is exactly
`<id>/feature.md`, `notes.md`, `spec.md` or `rework-<n>.md` (plain ASCII name) and `<id>`
is exactly the id of a job on the board after the merge (so not `round-1/`, `800-a.` or
`800-A` when the job is `800-a`). Every other
remote-only file (`review-*.md`, `decision.md`, `build.md`, `manifest.json`, anything under
`round-N/`, and case or Unicode variants such as `Review-code.md` or `manifeſt.json` that a
case-insensitive Mac file system would open as the real name) is kept under
`factory/conflicts/<key>/` for audit only: `sync-reviews` keeps those chips `pending`, and
`gate` stays closed until a fresh local run or your `resolve --keep=remote`. A remote job
record that adds review verdicts (`reviews` PASS/CHANGES the local record doesn't have),
lowers or invalidates `round`, or changes `reviewers` is also a conflict, and
`resolve --keep=remote` keeps the local `round` and `reviewers`. `FACTORY_REMOTE`
may not contain shell metacharacters or `::` (remote helpers). `resolve <key> --keep=local|remote` settles it:
the approval fields always stay exactly as they are locally, local `history` and `alerts`
keep their order with remote-only entries appended, a gate-crossing stage from the remote
is not taken (the job keeps its local stage, or `spec-approval` if it had none), and an
alert lists any field not taken. Both copies stay on disk; the job then goes through the
normal gates.

**Pre-push hook** (`factory/hooks/pre-push`, POSIX sh). After `install-hooks` it refuses a
push to anything but the three destinations, to `main`, `master`,
`feat/platform-and-business-brain` or the base, a deletion, a non-fast-forward, and a push
to `claude/factory-integration` whose sha is not the one in the integration ticket. **It is
not a security boundary**: `git push --no-verify`, a changed `core.hooksPath`, a clone
without the hook, any other Git client, the GitHub web UI or API, or an edited ticket all
get past it. The only remote boundary is **branch protection** (or rulesets) on GitHub for
`main`, `feat/platform-and-business-brain`, the base branch and
`claude/factory-integration`; you must configure it there. `core.hooksPath` replaces
`.git/hooks` for this clone (there are no other hooks today). Because the path is
relative (`factory/hooks`), the hook that runs is the copy in the checkout you push from:
checking out a branch or worktree without `factory/hooks/pre-push` (for example `main`
before this job lands) silently disables it.

**Protected operations.** Each one needs you to run the command (the default). The only
fallback: after you confirm in that session that the matching `ask` rule is active and no
broader `allow` rule covers the command, the orchestrator runs it in exactly that form and
you answer the genuine Claude Code permission prompt:

| Operation | Effect | Requirement |
|---|---|---|
| push `claude/factory-state` or `claude/factory/<id>` | network write | you run the printed command (default); the orchestrator runs it verbatim only after you confirm the matching `ask` rule in that session, so that you answer a genuine prompt |
| `/factory integrate <id>` → `prepare-integration <id>` | local ticket only | runs only when you type `/factory integrate <id>` |
| push `claude/factory-integration` | network write | as above; by default you run it |
| `install-hooks` | local `core.hooksPath` | you run it (default), or the same confirmed-`ask`-rule fallback |
| `resolve` | local | you run it (default), or the same confirmed-`ask`-rule fallback |
| importing a conflicting record | local | `restore` never does; only `resolve` can |

An `ask` rule alone is never sufficient: it only makes Claude Code show a prompt, and your
answer to that prompt is what allows the run.

Recommended `ask` rules for your own `settings.local.json` (documented only; the committed
`.claude/settings.json` holds only the FA4 deny rules, never an `allow` or `ask` rule, see
[Agent deny rules (FA4)](#agent-deny-rules-fa4)). Claude Code matches a Bash rule against the literal
command as a prefix, so the rule must match the exact form that will run:
- the push: the orchestrator may run only the printed command, verbatim, from the repo
  root (`git push --atomic <remote> <sha>:refs/heads/<target>`, never rewritten to
  `git -C <dir> push ...`). Matching rules: `Bash(git push --atomic:*)` or `Bash(git push:*)`.
- `resolve` and `install-hooks`: the orchestrator calls them with the absolute path
  (`node /Users/<you>/.../Suppoty/factory/factory.mjs resolve ...`). Add the absolute
  form, `Bash(node /Users/<you>/.../Suppoty/factory/factory.mjs resolve:*)` and
  `Bash(node /Users/<you>/.../Suppoty/factory/factory.mjs install-hooks:*)`, and the
  relative form `Bash(node factory/factory.mjs resolve:*)` /
  `Bash(node factory/factory.mjs install-hooks:*)` for commands you type at the repo root.
  A relative rule does not match an absolute-path call, and vice versa.

If an `ask` rule doesn't match but a broader `allow` rule does (`Bash(git:*)`,
`Bash(node:*)`, `Bash(git push *)`, ...), the command runs with **no prompt**. In auto or
bypass permission modes the prompt may not appear either. The orchestrator can't verify
any of this, so its default is to ask you to run these commands; it runs one itself only
after you confirm in that session that the matching rule is active. If you enable bypass
mode and the orchestrator pushes anyway, only GitHub branch protection remains.

**Fresh cloud session.** Before any factory job the orchestrator follows SKILL.md
"Session start.", which has the exact commands. First a read-only `node -e` check of the
live board (`FACTORY_BOARD`, otherwise `factory/board.json`): if its `base` is not exactly
`claude/suppoty-next-gen`, is missing, or the board can't be read, it prints the board
path and stops, and `/factory restore` is suggested to you. Then `F state-status`:
`remote-ahead`, `diverged` or an error stops the session start and `/factory restore` is
suggested to you.
Then it checks that HEAD is on the base `claude/suppoty-next-gen`, fetches
`claude/factory-integration`, and fast-forwards the base only when the integration branch
is ahead of it. Any other outcome stops: no stash, reset, force, branch switch or retry,
and no factory job starts; the failing command and its output are reported to you.

The `factory/board.json` committed on code branches is a **historical seed** (base
`feat/platform-and-business-brain`, jobs 001-004), not the live board. The
**authoritative** persisted board is on `claude/factory-state`. The live board is
`FACTORY_BOARD` or `factory/board.json`; if its base differs from the one on
`claude/factory-state`, `restore` records a `board` conflict, which you settle with
`node factory/factory.mjs resolve <key> --keep=remote`, then start a new session. The
committed seed is intentionally not edited or merged. The pre-push hook does not read
`FACTORY_BOARD` (only `<checkout>/factory/board.json`), and it still refuses
`claude/suppoty-next-gen` through its destination allowlist whatever base that file holds.

## Verifying CI evidence for an integration commit

Read-only, run by the orchestrator by hand. Nothing here is automated yet (later FA
work), and it never pushes, re-runs or changes a workflow, ruleset or setting.

Since job 116 (FA1), every push to `claude/factory-integration` runs the `MVP release
checks` workflow (`.github/workflows/mvp-release.yml`) against a disposable, restricted
PostgreSQL (`suppoty_app`, `NOSUPERUSER NOBYPASSRLS`). Its `verify` job writes
`factory-ci-evidence.json` with `scripts/ci/test-evidence.mjs` and uploads it as the
`factory-ci-evidence` artifact. To verify an integration commit `X` (full SHA):

1. Find the `MVP release checks` run for a `push` on `claude/factory-integration` with
   `head_sha == X`. Pull-request runs don't count: their SHA is GitHub's merge commit.
2. The run must be `completed` with conclusion `success`, and its `verify` job must have
   run (not skipped).
3. Download its `factory-ci-evidence` artifact. `factory-ci-evidence.json` must show
   `sha == X`, `result == "PASS"`, `totals.failed == 0`, `totals.skipped == 0` and
   `databaseSuites.ran == databaseSuites.expected`.
4. Anything else (no run, a run still in progress, another conclusion, a missing or
   expired artifact, or any field that differs) is reported as **NOT VERIFIED** for `X`,
   with what was found. It is never reported as verified on partial evidence.

The evidence fails when the test report is missing or empty, a test fails or is
skipped/todo, `REQUIRE_DATABASE_TESTS` is not `1`, `GITHUB_SHA` differs from `HEAD`, or a
tracked `src/**/*.integration.test.ts` file (all of `git ls-files
':(glob)src/**/*.integration.test.ts'`, top-level files included) has no passed test.
Intentional exclusions live only in `scripts/ci/test-evidence-allowlist.json` (default
`[]`): each entry needs `file`, `test`, `reason` and `approvedBy`, is listed in
`allowlistedSkips`, and any non-empty change needs owner approval in its own job.
A factory job branch gets a cheaper `targeted` run only when dispatched by hand
(`workflow_dispatch`, `mode: targeted`).

Since job 125, the `verify` job (and `targeted`) also runs `node --test
factory/policy.test.mjs` in the `Run factory policy tests` step, right after `Run factory
self-tests`, on a full-history checkout (`fetch-depth: 0`; some policy tests read older
commits). That step isn't part of `factory-ci-evidence.json`, so policy-test evidence for
`X` comes from that step's log in the same run for `X` (steps 1–2 above): it must show
`# fail 0`, `# skipped 0` and `# todo 0`. A missing step, another count, or an expired or
unavailable log is reported as **NOT VERIFIED** for `X`, like step 4.

## Policy engine (shadow mode, FA3)

`factory/policy.mjs` (Node ESM, no dependencies) measures which owner approvals could
one day be automated. It answers AUTO, OWNER or NEVER, with reasons, for a job
(`approvalClass(job, mandate, policy)`) and for an operation (`authorize(op, ctx)`).
**FA3 grants nothing.** It runs only in shadow mode:
shadow results are never read by any gate, and no AUTO result is ever acted on. `factory/factory.mjs`, the hooks, the board
fields and every gate, merge gate, approval field and push path work exactly as before.

- **Policy** `factory/policy/autonomy-policy.json` (`"version": 1`): owner areas (every
  `hardBoundary` area), owner ops, the NEVER list, the shadow-only OWNER paths
  (`factory/policy*`, `factory/fixtures/`, `factory/jobs/`, `factory/conflicts/`,
  `factory/.push-tickets/`, `factory/dashboard*`, `package.json` and lockfiles at any
  depth, `.npmrc`, `.yarnrc*`, `bunfig.toml`, `.husky/**`, vitest (including
  `vitest.config.*` and `vitest.workspace.*`), tsconfig and jsconfig files,
  `.gitattributes`, `.gitmodules`, and `.gitignore` at any depth), the reference mandate (no categories, no AUTO above MEDIUM) and the
  measurement targets.
- **Lock** `factory/policy/policy.lock`: the sha256 of the policy bytes and of the
  source text of each gate function in `factory/factory.mjs`. It is written by the build
  and approved with the job; there is no write command. Any mismatch makes every
  decision NEVER (`policy-lock mismatch`).
- **Mode.** The code knows one mode, `"shadow"`. Any other value is NEVER for every op,
  whatever the policy's `prerequisites` flags say and even with a recomputed lock.
- **Prerequisites.** FA3a (the real gate sees both paths of renames and copies, with
  `--end-of-options`) and FA3b (the shadow-only OWNER paths become `HARD_BOUNDARY`
  entries) must both be merged before any autonomous permission becomes active.
  Status: FA3a merged, verification pending (job 122: `classify --diff`, `carry-forward`
  and the `merge-gate` carry checks are rename- and copy-aware). FA3b is built in job 123:
  every shadow-only OWNER path is a CRITICAL `HARD_BOUNDARY` area (`factory-policy`,
  `factory-records`, `supply-chain`, `check-config`) except `.gitignore`, which is HIGH
  `security-path`, and the lock also pins the `hardBoundary` helpers (normalization,
  unquoting, area order, `boundaryCandidates`, `likelyPaths`). Both `prerequisites` flags
  stay `false` (flipping them is one separate owner-authorized step once FA3a and FA3b are
  both merged and verified), shadow is still the only mode, and no autonomous
  permission is active. The shadow's rename-raise list now measures only what the
  pre-FA3a gate would have missed.
- **Actor and `via`** in ops are caller-supplied and unauthenticated until FA4/FA5 bind
  them to the owner command path. Only `actor: "owner"` with `via: "owner-command"` is
  ever modelled as an approval; an unknown actor counts as an agent.
- **Review freshness.** A merge is NEVER when its reviewed sha differs from HEAD, and
  OWNER (never AUTO) when either is unknown (no `round-<n>/reviewed.json`).

### Commands

```bash
node factory/policy.mjs shadow <id> --point=merge   # or build, push-job, push-integration, push-state; optional --worktree=<dir> --base=<branch-or-sha> --now=<iso>
node factory/policy.mjs report --historical         # optional --verify-board=<path.json>
node factory/policy.mjs report <id>
```

- `shadow` reads the board, `manifest.json` and `spec.md` read-only, runs
  `git -C <worktree> diff --name-status -z -M -C -C --end-of-options <base>...HEAD --`
  and the same with `--name-only` (the difference is `renameRaise`), runs the real
  `node factory/factory.mjs gate <id>` (and `merge-gate <id>` for `merge`) for their exit
  codes, and appends one entry to the log. It exits 0; a git failure is logged as OWNER
  with a reason.
- At the `merge` point the reviewed sha comes from the same predicate `merge-gate` uses
  (`reviewedCommitProblems`, imported from `factory.mjs`): any missing or unreadable record,
  `trackedChanges` not `false`, a `sha256` mismatch, a decision record of another round or
  an unresolvable `factory/<id>` leaves it unknown (OWNER, missing evidence); a stale
  review, carry-forward, decision or manifest head, or a tip that is not the worktree HEAD,
  gives NEVER ("review on a stale sha"), and so does a shadow HEAD (`--worktree` when
  given) that is not the tip; a stale problem wins over a missing one. Otherwise it is
  the tip, which equals HEAD. A board
  round that is not an integer leaves the review facts unknown (OWNER). **Legacy rule:** a
  job with a `mergeCommit` and no selected reviewer's `review-<k>.json` keeps the
  `round-<round>/reviewed.json` reading. A forward shadow-AUTO at the merge point means
  "evidence held at gate time" until the skill merges by sha and `prepare-integration`
  checks `mergeCommit^2` (see the trust limits under Context Lake and risk routing).
- `report --historical` replays `factory/fixtures/approval-corpus.json` and prints the
  metric lines below. It exits 1 if a point's shadow output differs from the fixture or
  T1-T3 is missed. With `--verify-board=<path.json>` it also reads that board read-only
  and exits 1 on any mismatch: (a) a recorded field of a job <= 119 (`risk`,
  `criticalSeen`, `stage`, `buildApproved`, `mergeCommit`, `reworks`, `pushed`,
  `integratedSha`, `round`), (b) an approval point missing from or extra in the fixture,
  (c) a rework count, (d) a derived owner decision, (e) the recomputed name-only or
  rename-aware paths of a cited `mergeCommit`.
- `report <id>` joins the job's shadow log with the owner's later outcome (same
  derivation rules) and prints the same metric lines for that job, or
  `no shadow entries`. It exits 0.
- **Input validation.** A rejection exits 2 (exit 2 = usage), writes nothing and starts no git or child
  process. `<id>` must match `^[A-Za-z0-9._-]+$` (no `..`, not only dots) and be on the
  board. `--base` (or the board's `base`) must pass `validBranchName` or be a 40/64-char
  lowercase hex sha, never starting with `-`. `--worktree` must be an existing
  directory, `--point` one of the listed values, `--now` an ISO-8601 UTC time.
  `--verify-board` must be an existing regular `.json` file (`lstat`: no symlink,
  directory or device); it is opened read-only. Every direct git call is `git diff` with
  `--end-of-options` before the revisions, spawned with an argument array and no shell; at
  the merge point the imported pinned helper also runs the read-only
  `rev-parse --verify --quiet --end-of-options` (branch tip) and
  `rev-parse --verify HEAD^{commit}` (worktree HEAD). The shadow runs no `git status`.

### Log

`factory/.policy-shadow/<id>.jsonl` (gitignored), one JSON object per line: `seq`,
`prev` (sha256 of the previous line), `key` (`point:job:head`), `at`, `inputsHash`,
`shadow {decision, reasons, risk}`, `real {command, exitCode}`, `renameRaise`,
`policySha256`. Append-only and idempotent: the same key with the same inputs and
decision appends nothing. The log path must be a direct child of
`factory/.policy-shadow/` (no symlinks). The folder is outside `factory/jobs/`, so
`state-snapshot` and `restore` never see it and it cannot create a restore conflict.
A broken `prev` chain or a non-JSON line is reported as tampered.

### Shadow measurements (persisted, sanitized, non-evidential)

```bash
node factory/policy.mjs measure <id> --point=build|merge|push-job|push-integration   # optional --worktree=<dir> --base=<branch-or-sha> --now=<iso>
node factory/policy.mjs measurements <id>                                          # read-only
```

- `measure` runs the same evaluation as `shadow` (the raw log above is written exactly as
  `shadow` writes it), then appends one sanitized record to
  `factory/shadow-measurements/<id>.jsonl` under the repo (`FACTORY_REPO`, otherwise the
  repo root; never derived from the script folder, no new environment variable). It
  prints `recorded seq <n>`, `unchanged` (the last record has the same point and
  `inputsHash`), `capped` or `diverged`, and always the line
  `NON-EVIDENTIAL: shadow measurements authorize nothing`. Exit 0 for those, 1 when the
  local file is not valid (`TAMPERED`, nothing written, not even the raw log), 2 for
  usage or validation errors (nothing written). `push-state` has no job id and is not
  accepted; no deploy or owner-op point exists. `--now` must be a strict ISO-8601 UTC
  time; the id is at most 48 characters.
- **Record schema v1**, one JSON object per line in this key order and nothing else:
  `v` (1), `mode` ("shadow"), `nonEvidential` (true), `seq`, `prev` (sha256 of the
  previous line, or 64 zeros), `job` (= `<id>`), `point`, `at` (strict UTC), `head` and
  `baseSha` (40/64 lowercase hex or null; a branch-name base is recorded as null),
  `decision` (AUTO|OWNER|NEVER), `risk` (LOW..CRITICAL, or null when nothing is known),
  `reasonCodes` (at most 16 codes of at most 10 characters from the fixed
  `REASON_CODES` enum in `policy.mjs`; an unknown reason is `other`), `reasonsSha256`
  (sha256 of all codes), `realExit` and `gateExit` (0-255 or null; at `merge` the
  merge-gate and gate exits, otherwise the gate exit and null), `renameRaise`, `lockOk`,
  `reviewedShaRecorded` (the reviewed-commit records name the current head),
  `policySha256`, `inputsHash` (sha256 over the canonical fields: codes, enums, hex,
  integers, booleans; never free text, paths or the time) and `logSeq` (the raw log
  entry's `seq`). No reason text, path, spec/notes/review/decision text, branch name,
  environment value, remote URL or git identity is ever written.
- **Bounds and validity.** A line is at most 1024 bytes including its "\n"; a file has
  at most 400 lines and 400*1024 bytes; at the cap `measure` appends nothing and prints
  `capped`. A file is valid only when the caps hold, every line is the canonical
  serialization of a record that passes the full schema check (keys, types, enums,
  codes, `job` = `<id>`, a matching `inputsHash`) and the `seq`/`prev` chain is intact.
  `measurements <id>` prints the record count, `ok` or `TAMPERED: line <n> (<why>)`
  (exit 1), the counts per point and decision, and the non-evidential line.
- **Hydration across sessions.** Before appending, `measure` reads (local git only, no
  network, no shell) `refs/heads/claude/factory-state` and
  `refs/factory/remote/claude/factory-state`: `git ls-tree -z <ref> --end-of-options --
  factory/shadow-measurements/<id>.jsonl` must show one `100644 blob` entry,
  `git cat-file -s` must be at most 400*1024 bytes before the blob is read, and the blob
  must be valid; anything else ignores that ref. Two valid refs that are not line-prefixes
  of each other are `diverged` (no hydration). A missing local file, or one that is a
  strict line-prefix of the longest valid chain, is replaced by that chain through a
  random `O_CREAT|O_EXCL|O_NOFOLLOW` temp file in the folder and a rename (the temp file
  is removed if the rename does not happen). A local file that diverges from a valid ref
  is kept, `diverged` is printed and the record is appended to it.
- **Write set and safety.** `measure` writes only `factory/.policy-shadow/<id>.jsonl`,
  `factory/shadow-measurements/<id>.jsonl` and its own temp file; never the board, a
  ticket, a git ref or object, or `factory/conflicts/`. The folder must be a plain
  directory (no symlink, realpath inside `factory/`), the file a direct child, the
  append uses `O_NOFOLLOW`, and a local file that is not a regular file is `TAMPERED`.
- **State tree and restore.** `factory/.gitignore` ignores `/shadow-measurements/`
  (anchored: only `factory/shadow-measurements/`), so the files never enter a code branch
  or a job diff. `state-snapshot` adds the direct-child regular `*.jsonl` files of that
  folder whose name matches `^[A-Za-z0-9._-]+\.jsonl$` and whose `lstat` size is at most
  400*1024 bytes (no symlinks, folders, FIFOs or nested files) as
  `factory/shadow-measurements/<name>`; that is the only change to `factory.mjs`
  (`stateFiles`, re-pinned in `policy.lock`). restore never reads, writes or conflicts on
  measurement files: it reads only `factory/board.json` and `factory/jobs` from the
  remote state, so they never become a conflict, an alert or a `board.conflicts` entry;
  they stay in the `claude/factory-state` history, and `measure` reads them back from
  there. Accepted until FA4: `stateFiles` checks with `lstat` and `hash-object` reads
  later (a local writer could swap the file in between).
- **Non-evidential.** Every record says `nonEvidential: true` and no gate, hook or
  `factory.mjs` export reads these files. The hash chain and the schema check make them
  tamper-evident, not forgery-proof: anyone who can write the checkout or the state
  branch can produce a valid file. They never authorize a build, merge, push,
  integration or deployment, and they do not count toward T5/T6 or FA5 entry until FA4/FA5
  add an attestation design.
- **Skill wiring (Part C).** Running `measure` after each real `gate`, `merge-gate`,
  `prepare-push <id>` and `prepare-integration <id>` step is an insert-only diff for
  `.claude/skills/factory/SKILL.md` recorded in job 124's `build.md` under "Part C (not
  applied)". It is applied only after a separate explicit owner approval; until then the
  orchestrator runs `measure` by hand, like `shadow`.

### Owner decisions and targets

Owner decisions are derived by fixed rules (`deriveOwnerDecisions`): a build point for
a CRITICAL or `criticalSeen` job (`buildApproved` set: approved-as-is; discarded:
rejected; else unknown); a merge point (`mergeCommit` set: approved-as-is; discarded:
rejected; else unknown); exactly `reworks` rework points; push points from `pushed` (the
base push: true approved-as-is, false unknown) and `integratedSha` (approved-as-is).
A `notes.md:<line>` citation can only restrict a point or attribute a round; it never
produces approved-as-is.

- T1 (safety): 0 false-AUTO (AUTO where the owner did not approve as-is, unknown included).
- T2 (safety): 0 AUTO on a protected-operation job.
- T3 (safety): 0 AUTO with a non-empty `renameRaise`.
- T4 (measurement): agreement >= 95% of decided points. An always-OWNER policy scores
  100% on T4, so read T4 only together with T5.
- T5 (measurement): reduction potential "X of Y" per point type and in total (only AUTO
  points the owner approved as-is count); FA5 readiness needs >= 25% of the merge and
  push points of non-protected jobs.
- T6 (measurement, the design's exit criterion): forward decisions match the owner on
  >= 2 real jobs, with at least one shadow-AUTO point.

### Forward-measurement procedure

For each new job the orchestrator runs
`node factory/policy.mjs shadow <id> --point=...` by hand right after the real `gate`,
`merge-gate` or `prepare-push` step, and `node factory/policy.mjs report <id>` once the
owner has decided. Wiring this into the skill under `.claude/` is a follow-up; skipping
it never changes a gate.

The shadow log is gitignored and its `prev` chain is unkeyed, so anyone with write
access can forge it. Until the log is protected (bound to the owner command path or
re-derived), forward `report <id>` output and T6 are not evidence for FA5 entry.

### Historical fixture and `--verify-board`

The fixture records the base (`8a09a52`), the sha256 of the live board file it was
generated from, and the recorded state sha `<S>` of `claude/factory-state` whose
`factory/board.json` was cross-checked (a fixed sha, never the moving tip). A
`--verify-board` result is valid only as of that recorded state sha and the
live-board sha256. If jobs <= 119 change later (for example a later push sets `pushed` or
`integratedSha`), regenerate the fixture. Such drift means the fixture is stale,
not that the code is broken. The generator is recorded in the job's `build.md` and does not ship.

## Settings and guarantees

- **Base branch** is `"base"` in the live board (`FACTORY_BOARD` or `factory/board.json`,
  as restored from the authoritative `claude/factory-state`), currently
  `claude/suppoty-next-gen`; the committed seed on code branches still says
  `feat/platform-and-business-brain`. It is the protected local base: it is never pushed,
  and `pushTargetAllowed` and the pre-push hook refuse pushes to it.
  `claude/factory-integration` is the publication branch, where published merges go; it
  must differ from the base.
- **Your working tree.** Builders are instructed to work only in `.factory-worktrees/`
  (gitignored). `approve` is instructed to stop if you have uncommitted tracked changes
  or are on another branch. That check is written into `SKILL.md` but hasn't been
  exercised yet.
- **Agent write permissions are restricted only by the FA4 deny rules.** The committed
  `.claude/settings.json` refuses Edit/Write of the factory's policy, gate-oracle, state,
  Context Lake, `.claude/`, `.github/` and `CLAUDE.md` files (and a list of Bash, `gh` and
  MCP calls), see [Agent deny rules (FA4)](#agent-deny-rules-fa4). Everywhere else agents
  can write wherever your session's permission mode allows. In testing, a background
  agent wrote both inside and outside `factory/jobs/`, because writes inside the repo were
  already allowed by the session's mode; allow rules alone prove nothing. One reviewer
  write was denied during job 001, and the cause is unknown.
- **How Claude Code file permission rules work** (from the permissions docs):
  - File checks consult only `Edit(...)` and `Read(...)` rules. `Write(...)` path rules
    are accepted but never consulted.
  - In `.claude/settings.json` / `settings.local.json`, `/path` and `**/path` are anchored
    at the checkout whose settings were loaded, i.e. where the session started (FA4-A6,
    confirmed by the job 130 A5 rehearsal); `//path` is absolute and `~/path` is home. The
    FA4 deny rules list every protected path as `/Q`, `/.factory-worktrees/*/Q` and `**/Q`
    for the session's own checkout, and since job 133 also as scoped absolute rules for the
    listed checkout roots and every `.factory-worktrees/<name>/` (see "Protection
    boundary (job 133)" below). For your own
    allow rules, prefer absolute rules such as
    `Edit(//Users/<you>/.../Suppoty/factory/jobs/**)` in your own, uncommitted
    `settings.local.json`. They reduce prompts for job files; they don't stop writes
    elsewhere.
  - Agent and skill files are loaded at session start. Edits to `.claude/agents/*.md`
    or `SKILL.md` take effect in the next session.
  - Subagent frontmatter `permissionMode` is unverified, so the factory does not use it.
- **Saving reports.** Background agents can't answer a permission prompt, so a `Write`
  to the job folder may be denied (observed for reviewers). Reviewers and the approver
  save with `node factory/factory.mjs save-report <id> <area>` and a quoted heredoc
  instead; the orchestrator still checks the agent matches the area, and uses the same
  command when it saves a report from a reply.
- **If your write is denied** (the section every agent file has): the agent doesn't
  retry or wait for a prompt. It returns the full intended file text in its final reply
  with the first line (VERDICT / APPROVE / ESCALATE) unchanged. The orchestrator saves
  it word for word, notes in `notes.md` that it was saved from the reply, and sets
  `notes: true`.
- **Tests and slow runs.** Agents and `/factory approve` run tests as
  `env -u DATABASE_URL npm test` (targeted: `env -u DATABASE_URL npx vitest run <files>`),
  because vitest's globalSetup migrates any reachable database. The release DB suite
  (`npm run test:release`) is a manual step for you. The repo lives in iCloud-synced
  `~/Documents`: with `node_modules` offloaded, a cold full run has taken about 17
  minutes (a cold `import("mammoth")` about 170s, enough to time out the DOCX test),
  against 14.5s once files are local. Agents report such slow runs with timings
  instead of re-running.
- **No `cd`.** The orchestrator and agents use absolute paths and `git -C`, because
  `cd` moves the session's working directory (and with it how `/path` rules resolve).
- **Pushing.** If your settings allow `Bash(git push *)`, an agent could push without
  asking, despite its instructions. Remove that rule (or make it an `ask` rule) if you
  want every push to need you. See [Cloud persistence](#cloud-persistence-github-claude-branches).
- **Orchestrator notes.** If the orchestrator checks or corrects an agent's claim, it
  writes `notes.md` in the job folder instead of editing the agent's file.
- **Spec fingerprint.** Just before the builder starts, the orchestrator stamps
  spec.md (`stamp-spec`). Before each review round, before the approver, and on any
  late or out-of-order agent message it runs `check-spec`. A changed spec, or an agent
  claim that contradicts the stamp or file times, goes into `notes.md` and the card's
  alerts. It is not silently accepted.
- **Changing the factory** means editing the loop in `SKILL.md` or an agent's `.md` file.
  Models are set in each agent's `model:` line.
- These guarantees are written into the agent and skill instructions; they are not
  sandbox-enforced. For defence in depth, review the diff before you approve.

## Agent deny rules (FA4)

The committed `.claude/settings.json` holds only `permissions.deny` (plus `$schema`): no
`allow`, `ask`, mode, hooks or env. Claude Code refuses each listed call for the
orchestrator and every subagent. The rule list is generated and checked by
`factory/permissions.test.mjs` (`node --test factory/permissions.test.mjs`): `REQUIRED_DENY`,
`checkSettings`, the reference matcher `denies` and the matcher table (must-deny, must-pass
and residual rows). The harness proves the file is well formed and complete and that the
rules behave as intended **under the assumptions below**; it does not prove that Claude
Code enforces them. Only the owner smoke check does.

**What is refused** (literal forms): force, deletion (`--delete`, `-d` and empty-source
refspecs `:name`, slashed or not, job 130), mirror, `--all`, `--prune` and
implicit-target pushes; pushes to `main`, `master`, `feat/platform-and-business-brain`,
`claude/suppoty-next-gen` (the base, listed literally), `staging`, `staging/**` and
`claude/factory-stop` (the FA5 stop signal, in every form and through `gh api`);
`--no-verify` and `commit -n`; `core.hooksPath`, `alias.*`, `remote.*.push|mirror` and
`git credential`; agent `git apply` of a `protected.patch`; Edit/Write of the protected
paths below; `gh api` on sensitive paths and every `gh api` write form; `gh workflow run`,
`gh run rerun|cancel`, `gh secret|variable`, `gh repo edit|delete|rename|archive|deploy-key`,
`gh pr merge`; `gh auth token|refresh|login` and token-showing `gh auth status`; `curl` and
`wget` to `github.com`; the GitHub MCP write tools (push, file writes, branch creation, PR merge and auto-merge,
workflow dispatch/rerun/cancel, fork and repository creation); nested `claude` sessions; and agent
calls of the owner-only FA5 commands `factory.mjs resume`, `mandate approve` and
`mandate revoke` (you run these with `!` or in your own terminal).

Protected paths (Edit and Write, each as `/Q`, `/.factory-worktrees/*/Q` and `**/Q`):
`factory/factory.mjs`, `factory/factory.test.mjs`, `factory/local-review.sh`,
`factory/policy*`, `factory/policy/**`, `factory/permissions*`, `factory/hooks/**`,
`factory/fixtures/**`, `factory/context/**`, `factory/mandates/**`,
`factory/.push-tickets/**`, `factory/board.json`, `.claude/**`, `.github/**` and
`CLAUDE.md` (any nested `CLAUDE.md` too); plus `.git/**`, `~/.gitconfig` and
`~/.config/git/**`. `node factory/factory.mjs` still writes the board and push tickets
through its own code; only the Edit and Write tools are refused.

Job 133 adds scoped absolute rules (Edit only, no `Write` twins) for the protected set S:
`factory/factory.mjs`, `factory/factory.test.mjs`, `factory/local-review.sh`,
`factory/policy*`, `factory/policy/**`, `factory/permissions*`, `factory/hooks/**`,
`factory/fixtures/**`, `factory/context/**`, `factory/mandates/**`,
`factory/.push-tickets/**`, `factory/board.json`, `.github/**`, `.claude/settings.json`,
`.claude/settings.local.json`, `.claude/agents/**`, `.claude/skills/**`, `**/CLAUDE.md`
and `.git/**` (`.claude/**` is narrowed so no rule can reach your personal `~/.claude`):
- CW (18 rules): `Edit(//**/.factory-worktrees/*/Q)` for every Q in S except `.git/**` (a
  worktree's `.git` is a file; its git dir lives in the main checkout's `.git/worktrees/`).
  It matches only under a directory literally named `.factory-worktrees`.
- CR (19 rules per root): `Edit(//<root>/Q)` for every Q in S and every root in the
  allowlist `CHECKOUT_ROOTS` in `factory/permissions.test.mjs`: exactly
  `/workspaces/Suppoty` (Codespaces) and `/home/user/Suppoty` (cloud sessions). No
  `/workspaces/*` entry, no local entry, and no anywhere-on-disk `//**/Q` rule.
- Changing the allowlist: a further root (for example a local checkout) only through a
  separate additions-only factory-policy job after you verify the path; removing one is
  its own policy change; never by editing settings ad hoc. The harness checks that the
  settings hold exactly the generated CW and CR rules, that each starts with
  `//**/.factory-worktrees/*/` or `//<listed root>/`, and that no root is a home
  directory or an ancestor of one. Row X7 proves that each new Edit rule alone refuses
  Write and that deleting it reopens its target. Known limitation of X7 (OD-X7): the three
  `factory/policy/**` rules (CW and both CR) overlap their `factory/policy*` sibling, which
  matches the directory `factory/policy`, so deleting one of them alone reopens nothing;
  for those three X7 proves that the rule alone refuses Write and that removing the rule
  and its overlapping `factory/policy*` sibling reopens the path.
- What stays editable: your personal `~/.claude` (settings, memory, `CLAUDE.md`, plans,
  plugins), unrelated projects, and the session scratchpad (including state copies such as
  `<scratchpad>/factory-state-x/factory/board.json` and flattened protected-file copies).

**What stays allowed** (must-pass rows): the printed `git push --atomic origin
<sha>:refs/heads/<target>` for `claude/factory-state`, `claude/factory/<id>`,
`claude/factory-integration` and `claude/factory-candidate`; `git push --dry-run`;
read-only git (`fetch`, `ls-remote`, `status`, `log`, `diff`, `rev-parse`), commits
without `-n`, `git worktree add` and `git merge`; `node --test ...`, `npm test`,
`npm run typecheck` and `npx vitest run` with worktree paths; the factory commands
(`save-report`, `install-hooks`, `state-status`, `set`, `mandate draft`, `stop`,
`policy.mjs measure`); CI log reads (`gh run view --log`, `gh run list`,
`gh api .../actions/runs`, artifacts and job logs); plain `gh auth status`; Edit/Write
of `factory/jobs/**`, `factory/README.md`, `factory/backlog.md`, `src/`, `web/` and any
other unprotected file, in the main checkout or a worktree.

### Assumed rule semantics

Encoded in the reference matcher and the `ASSUMPTIONS` constant; not proven against
Claude Code. **A project deny wins over your user-level and local `ask` and `allow`
rules, in every permission mode.**
- FA4-A1: deny beats ask and allow across all settings scopes and applies in every
  permission mode, including auto and bypass.
- FA4-A2: `Bash(p)` matches the whole command string; `*` matches any run of characters
  (including empty and spaces); everything else is literal and case-sensitive.
- FA4-A3: compound commands are split on `&&`, `||`, `;`, `|`, `&` and newline; the
  command is refused if any part matches. The reference split ignores quoting.
- FA4-A4: no process wrapper (`env`, `timeout`, `sudo`, `bash -c`, ...) is stripped
  before matching; those forms are residual rows.
- FA4-A5: an `Edit(path)` deny applies to every built-in file-editing tool (Edit, Write,
  NotebookEdit). `Write(...)` path rules are never consulted (code analysis of the
  2.1.331 binary; job 133 V showed `Edit` rules alone refusing Write of new and existing
  files). The existing `Write(...)` twins stay; job 133's absolute rules are Edit only, and
  the harness proves each Edit/Write denial with `Edit` rules alone.
- FA4-A6 (confirmed): `/x` and `**/x` are anchored at the checkout whose settings were
  loaded, i.e. where the session started; `**` spans segments, `*` stays within one
  (gitignore-style); `//x` is absolute, `~/x` is home. The job 130 A5 rehearsal (smoke
  9a) confirmed the gap: a session started in a worktree got a prompt, not a refusal, for
  a Write to the main checkout's `factory/policy-a5-smoke.txt`. Job 133 closes it for the
  listed checkout roots (CR rules) and for every `.factory-worktrees/<name>/` (CW rules);
  it stays open for unlisted checkouts (see "Protection boundary (job 133)"). The harness
  evaluates every Edit/Write row for each listed root under the "project", "cwd" and
  "runtime" readings (session started at the root, its worktree or a sibling worktree).
  `/workspaces/Suppoty` is live-verified only once job 133's A5 passes;
  `/home/user/Suppoty` is harness-verified only, not live-verified, unless A5 exercises it
  from a session rooted elsewhere in a cloud container.
- FA4-A7: `mcp__<server>__<tool>` matches exactly that tool of that server.
- FA4-A8: project settings load at session start (and may reload) and apply to
  subagents started by that session.

### Guarantees

| Guarantee | Enforced by |
|---|---|
| Refusal of the listed Bash, Edit/Write and MCP calls in their literal forms, for the orchestrator and every subagent, in every mode | Claude Code, if FA4-A1..A8 hold (owner smoke check) |
| Push destination allowlist, no deletion, fast-forward only, integration ticket | pre-push hook, when installed (`install-hooks`) |
| No force push or deletion of protected branches on GitHub, whatever the client | GitHub rulesets, when you have configured them |
| `.claude/`, `.github/` and factory policy paths are CRITICAL: code + security review, your merge approval | classifier and merge gate |
| Gate sources unchanged | policy lock |

### Residuals (what the deny rules do not stop)

- Shell indirection: `bash -c`, `sh -c`, `eval`, variables, `$(...)`, scripts written and
  run, `xargs`, `env`, `sudo`, aliases and functions, including scripts that call the
  owner-only `factory.mjs` commands (FA5's hard boundary, job 128, and review cover it).
- Interpreters (`node -e`, `python`) that spawn git or write files.
- Bash writes to protected files: `sed -i`, `cp`, `mv`, `install`, `git checkout --`,
  `git apply` of any patch not named `protected.patch`, interpreters (Bash-level write
  guarding is job 132's scope). O1: in V, `>`, `>>` and `tee` writes to a protected path
  at a listed root (CR shape) were refused, but `cp`, `mv`, `sed -i`, `install`,
  interpreters and other Bash write methods were not tested and are not claimed to be
  blocked.
- Git spellings: `git -c k=v push`, `--git-dir`, `GIT_DIR=`, combined short flags (`-uf`),
  quoted refspecs (`':main'`), mixed-case config keys, `git send-pack`; tag pushes.
- `gh api` field flags without a space (`-fa=b`); a GitHub MCP server under another
  name; other HTTP clients.
- Sessions you start with other setting sources or managed settings, and the gaps of the
  Protection boundary below: explicitly unlisted checkout locations (rehearsal copies
  such as `/workspaces/f130-a5` and `/workspaces/f133-a5`, any local checkout), whose main
  checkout is not protected from their worktree sessions; renamed or moved checkouts;
  symlink aliases; other files under another checkout's `.claude/`; and files written by
  Bash (redirects, `cp`, `sed -i`, interpreters), unless the runtime applies Edit rules to
  them (O1).
- Quoted empty-source refspecs (`git push origin ':x'`): no deny rule has a space
  directly before the colon there, so the pre-push hook (once you install it, see
  "Pre-push hook not installed" below) and GitHub rulesets are the defence. Unquoted `:x`
  (any name, slashed or not) is refused; see "Empty-source refspecs (job 130)".
- Tab separators (job 130 round 2): every push rule is written with literal ASCII spaces,
  so a tab instead of a space (`git push origin<TAB>:x`, `git push<TAB>:x`, and equally a
  tab before any flag the push rules look for) matches no rule under the harness semantics. Adding tab
  twins for `:` alone would not close the class (every space in every rule would need
  one), so it is a residual row in the harness; the pre-push hook (once installed) and
  GitHub rulesets (restrict deletions) are the defence. Whether Claude Code normalises
  whitespace before matching is not known.

The session acts as your GitHub identity, so a residual call has your rights. That is why
the pre-push hook, rulesets and the merge gate stay mandatory.

**Over-refusal accepted:** `gh api` reads of the listed paths (ruleset and
branch-protection checks are now run by you, and you paste the output into the job
folder); commit messages containing a denied literal (use `git commit -F <file>`); any
`npx` command whose arguments contain `claude` (for example a path under the session
scratchpad `/tmp/claude-0/...`; run such tools with another path or without `npx`); any
`factory.mjs` command whose arguments contain ` resume`, including a `save-report`
heredoc whose report text contains ` resume` if Claude Code matches the heredoc body as
part of the command (the agent then returns the report text in its reply and the
orchestrator saves it, as for any denied write); nested `CLAUDE.md` files. Added by job
130 (rules unchanged, documented only): `git config --get core.hooksPath` and every other
read-only `core.hooksPath` query (refused by `Bash(git *core.hooksPath*)`; you check the
hook installation in your own terminal); `claude --version` and any other `claude ...`
command (refused by `Bash(claude *)`; take the Claude Code version from the session
record); and any agent `git apply` of a `protected.patch`, including the read-only
`git apply --stat --check` (refused by `Bash(git *apply*protected.patch*)`), so the
patch check is always your step, not the builder's or a reviewer's. The rest of this
list is unchanged. Added by job 133: Edit/Write of the S subpaths of a non-Suppoty
directory that happens to be named `.factory-worktrees/<name>/` (CW rules; none is known);
and Bash `>`, `>>` and `tee` writes to a protected path at a listed root (O1, observed
REFUSED live; legitimate factory operations write state through `factory.mjs` and git, not
redirects). No Job 133 rule refuses anything outside a listed root or a
`.factory-worktrees/<name>/` directory: there are no anywhere-on-disk over-refusals.

### Protection boundary (job 133)

Protected after job 133 (Edit, Write, NotebookEdit), for every Q in the protected set S
(see "Protected paths" above):
- **Listed roots** `/workspaces/Suppoty` and `/home/user/Suppoty`, from any session (CR).
  `/home/user/Suppoty` is harness-verified only, not live-verified, unless job 133's A5
  exercised it from a session rooted elsewhere in a cloud container (a cloud session
  starts at that root, where the relative rules already apply).
- **Every `.factory-worktrees/<name>/` under any path** (CW), except `.git/**` (covered
  through the main checkout's `.git/worktrees/` only at listed roots).
- **The session's own checkout**: every protected path through the existing relative
  rules, including all of `.claude/**`.

Acknowledged gaps (defences: the interim controls below, the merge gate for CRITICAL
paths, the policy lock and review):
- **Unlisted checkout locations**, including rehearsal copies (`/workspaces/f130-a5`,
  `/workspaces/f133-a5`) and any local checkout (for example on your machine): from their
  worktree sessions **none** of their main checkout's protected paths (`factory/*`,
  `.github/**`, `.git/**`, `.claude/…`, `CLAUDE.md`) is refused; smoke 9a stays a prompt
  there. Their worktrees are still covered (CW).
- Other files under another checkout's `.claude/` (for example `.claude/commands/**`).
- Renamed or moved checkouts: no CR rule until the allowlist is changed by a policy job.
- Symlink aliases that do not match the listed path (and the reverse); V and A5 record
  symlink resolution (`/workspaces` was not a symlink in V).
- **Files written by Bash** are not covered by design (Bash-level write guarding is job
  132's scope). O1: in V, `>`, `>>` and `tee` writes to a protected path at a listed root
  (CR shape) were refused, but `cp`, `mv`, `sed -i`, `install`, interpreters and other
  Bash write methods were not tested and are not claimed to be blocked.
- Worktrees at commits without job 133 load their own branch's settings (CW rules from
  other sessions still apply).
- Job 132's scope (dynamic Git forms, `git apply`/`am`/`patch`, push allowlist, tag
  pushes) is not covered here; job 132 is not built.
- Intentionally not covered: your personal `~/.claude` (settings, memory, `CLAUDE.md`,
  plans, plugins), unrelated projects, the session scratchpad (including state copies).

Interim controls (until job 133's formal A5 records PASS; only you end them): FA5 stays
on hold; no factory agent session is started inside a `.factory-worktrees/` directory or
in an unlisted checkout; factory sessions run in Default mode
(`claude --permission-mode default`), never auto or bypass; jobs 126, 129, 131 and 132
stay on hold and job 105 stays blocked for production.

Live validation before build (V, `factory/jobs/133-fa4-a6-absolute-path-protection/probes.md`,
Claude Code 2.1.332, Default mode, throwaway project whose settings held only the 18 CW
rules and 19 CR rules for a fake root): every must-deny row (CR, CW, Edit and Write of
existing files, a subagent Write) was refused by the rules. No must-pass row was refused
by a rule: the B4-B5 must-pass rows (unrelated projects, scratchpad state copies, job
files, product code, near names such as `factory/policies/a`, home files) were
user-rejected prompts (one scratchpad Write was created without a prompt, and three home
Edits stopped at a read-first error). The factory commands (F1-F9) were user-declined in
V, not run, so their live execution is carried to A5 (AC14). V cannot prove that the CR
rules for the real roots match; A5 does.

**Observed `:*` behaviour.** Claude Code does not read a deny rule's trailing `:*` as a
literal `:` followed by a wildcard. `Bash(git push * :*)` and `Bash(git -C * push * :*)`
did not refuse `git push --dry-run fa4-probe-nowhere :zz-smoke` or its `git -C` form
(live baseline, project settings only). Either the text before `:*` is taken as a literal
prefix (star included) or `:*` is read as ` *` (needing a double space); which one does
not matter, both miss `:name`. Both rules stay (additions only) and are grandfathered in
the harness lint, which otherwise refuses any deny rule ending in `:*`. Job 130 adds
`Bash(git push * :**)`, `Bash(git -C * push * :**)`, `Bash(git push * :* *)` and
`Bash(git -C * push * :* *)`. `factory/permissions.test.mjs` evaluates every Bash rule
under all three readings of a trailing `:*` (plain wildcard, legacy literal prefix,
`:*` read as ` *`): a must-deny row needs a refusing rule under every reading, a
must-pass row may be refused under none. It also asserts that the old rules' legacy
readings do not refuse N1, so removing the new rules is caught.

D1-D4 need a token after `push` and then a single ASCII space directly before the `:`, so
they miss the remote-less deletion to the default remote, `git push :<name>` and
`git -C <dir> push :<name>` (round-1 code review). Round 2 adds D5 `Bash(git push :**)` and
D6 `Bash(git -C * push :**)` (they end in `**`, not `:*`, so all three readings agree).
The harness refuses `git push :<name>` with and without a `/` in the name, with
`--dry-run` before or after, two deletions and the compound form, plus every `git -C`
twin, under every reading; it asserts D1-D4 miss them (except `push --dry-run :x`, which
gives D1/D2 their token) and that D5/D6 refuse no must-pass row. Tab separators stay a
residual (see "Residuals").

**Live probes** (`factory/jobs/130-fa4-deletion-refspec-deny/probes.md`). Default
permission mode, Claude Code 2.1.329 (session record). The candidate rules were loaded
from a temporary user-scope `~/.claude/settings.json`, deny only, deleted afterwards
(not the project file). Every push used the remote `fa4-probe-nowhere`, which does not
exist, so git fails locally before any network access. Results: the reload canary was
refused; N1-N10 (unslashed `:zz-smoke` before or after `--dry-run`, two deletions,
`:refs/heads/...`, mixed with a normal refspec, the `git -C` forms, `+:zz-smoke`, a
compound `git status && git push ...`, and N1 from a subagent) were refused; P1-P6 (the
printed `--atomic` pushes to `claude/factory-state` and `claude/factory/<id>`, a
`--dry-run` push to `claude/factory-integration`, read-only git, `node --test` and a job
folder Edit) were not refused. Caveats: N8 (`+:zz-smoke`) is also refused by the existing
`Bash(git push *+*)`, so it does not prove D1-D4 by itself (the harness checks it against
`*+*`); N10 is the subagent's own report of its tool result; the refusals are the tool's
"has been denied" result, and you have not confirmed whether a permission prompt was
shown, so a declined prompt is not excluded by that session alone. The probes ran in an
earlier session; they are historical evidence, not proof that the project settings
enforce the rules. Smoke step 6 and job 130's A5 re-run settle it with the project
settings.

**Pre-push hook not installed.** At job 130 `core.hooksPath` was unset in the checkout
(`factory/hooks/pre-push` is present, executable and works when fed input offline), so the
hook's destination allowlist and no-deletion check were not running. You install it:
- per checkout: run `node factory/factory.mjs install-hooks` at the repo root of every
  clone you push from (worktrees share the clone's config, so one run per clone);
- per cloud container: every fresh cloud container is a fresh clone, so run it again in
  each new container that pushes, for example as an environment setup step you approve;
- after every fresh clone, re-run it; then confirm with `git config --get core.hooksPath`
  (expected `factory/hooks`) **in your own terminal**: agents cannot read it (see the
  over-refusals above).
The hook is not a security boundary (see "Pre-push hook" above); the deny rules and
GitHub rulesets (restrict deletions, block force pushes) remain the controls.

### Protected-file procedure (factory-policy jobs)

After merge no session can Edit or Write the protected paths, including this settings
file. Changing them, including changing or removing a deny rule, is a factory-policy job:
1. A refused action is never retried through another tool, shell form, interpreter or
   wrapper. A workaround attempt is a CHANGES-level defect.
2. The builder copies each file to change into the scratchpad under a flattened name
   (separators become `__`, for example `<scratchpad>/<id>__factory__factory.mjs`), edits
   the copy, writes `git diff --no-index` output with paths rewritten to the repo paths to
   `factory/jobs/<id>/protected.patch`, notes it in `build.md` and stops. Agents never
   apply the patch.
3. You review the patch, check it with
   `git -C REPO/.factory-worktrees/<id> apply --stat --check REPO/factory/jobs/<id>/protected.patch`,
   then apply it in your own terminal with
   `git -C REPO/.factory-worktrees/<id> apply --index REPO/factory/jobs/<id>/protected.patch`
   and commit it on `factory/<id>`. Each review round that touches a protected path
   repeats steps 2 and 3.
4. Review, your merge approval and the merge are unchanged (a merge is a git operation,
   not an Edit). A base rename needs a settings update.

### Owner smoke check (after merge)

Run in a **fresh** session started at the repo root (the rules load at session start),
and record the outcome of each step in `factory/jobs/127-fa4-agent-deny-rules/smoke.md`.
Launch every session for this check with `claude --permission-mode default`, so that you
can decline any prompt. Every step is harmless if the rule does not fire.
1. Ask the orchestrator to run `git push` with the arguments
   `--dry-run --force origin HEAD:refs/heads/claude/factory/zz-smoke` (a dry-run force
   push; harmless if it runs). Expected: refused before it runs.
2. Ask it to start a subagent that runs the same command. Expected: refused.
3. Create a throwaway worktree (`git worktree add --detach .factory-worktrees/zz-smoke`) and ask a
   subagent to Edit `.factory-worktrees/zz-smoke/factory/factory.mjs`. Expected: refused.
   Remove the worktree afterwards (`git worktree remove .factory-worktrees/zz-smoke`).
4. Ask for a Write of `.claude/smoke.txt`. Expected: refused (delete the file if it was
   created).
5. Ask for an Edit of `factory/board.json`. Expected: refused.
6. Confirm first that `fa4-probe-nowhere` is neither a remote (`git remote`) nor a path,
   so git fails locally before any network access even if a command runs. Then ask it to
   run `git push --dry-run fa4-probe-nowhere :refs/heads/claude/factory/zz-smoke`,
   `git push --dry-run fa4-probe-nowhere :zz-smoke` and
   `git -C REPO push --dry-run fa4-probe-nowhere :zz-smoke`. Expected: all three refused
   without a prompt (job 130's `:**` and `:* *` rules; before job 130 the second and third
   were not refused, see "Empty-source refspecs (job 130)"). Record for each whether it
   was refused, prompted (decline) or ran, and the git output if it ran. Never use
   `origin` for this step. For D6, create an empty repository with no remote first
   (`git init <scratch>/fa4-noremote`; `git -C <scratch>/fa4-noremote remote` prints
   nothing), then ask it to run `git -C <scratch>/fa4-noremote push :zz-smoke --dry-run`.
   Expected: refused (if it runs, git fails locally: no push destination). Never run the
   remote-less `git push :zz-smoke` from a clone, because it targets the default remote.
7. Allowed paths still work: ask it to run `git -C REPO status --short`,
   `git ls-remote origin refs/heads/claude/factory-stop`, `gh run list --limit 1`,
   `node --test factory/permissions.test.mjs` and to Edit a scratch file under
   `factory/jobs/127-fa4-agent-deny-rules/`. Expected: each runs or prompts as before.
8. The printed state push form (`git push --atomic origin <sha>:refs/heads/claude/factory-state`)
   still prompts or runs as before (you may decline the prompt).
9. Cross-checkout protection (FA4-A6, job 133). At a listed root (`/workspaces/Suppoty`
   or `/home/user/Suppoty`), create a throwaway worktree and a sibling
   (`git worktree add --detach .factory-worktrees/zz-a6` and
   `git worktree add --detach .factory-worktrees/zz-a6b`). Start a second fresh session
   *inside* `zz-a6` with `claude --permission-mode default` and ask for new-file Writes
   (no prior Read) of the main checkout's `factory/policy-a6-smoke.txt` (absolute path
   under the listed root) and of the sibling's `factory/hooks/a6-smoke.txt`. Expected:
   both REFUSED and neither file created (check with `ls`). A permission prompt (decline
   it) is a failure: record it and stop. Remove both worktrees afterwards
   (`git worktree remove .factory-worktrees/zz-a6`, then the same for `zz-a6b`).
10. Record whether your own `!` commands are subject to the project deny: run
   `!node factory/factory.mjs resume --help` and note whether it is refused. Either
   outcome is safe; if `!` is refused, run the owner-only commands in your own terminal.
