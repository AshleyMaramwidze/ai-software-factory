# Negation-aware, surface-aware factory routing
## Goal
The factory's classifier in `factory/factory.mjs` will ignore keywords that appear only inside an explicit exclusion clause in the request or the spec prose. It will choose reviewers and Context Lake files from the job's surfaces: the paths under Likely files, the Surfaces section, and later the changed paths. Example words in prose no longer decide them. A human risk override recomputes reviewers and context. It never loses the security reviewer while a real security-type signal exists in the request, the spec or the last diff check. The factory docs will state one rule: the approver runs at every risk level, and the human gate follows it. Only the factory tooling and its docs change. Suppoty product behaviour does not.

## Scope
- **Exclusion clauses.**
  - Add an exported pure helper `stripNegated(text) -> { text, negated }` that blanks out keywords only inside explicit exclusion clauses. The trigger forms are "without changing ...", "do not change/touch/modify ..." and "no ... changes", each scoped to its own clause.
  - `classify()` uses it on feature.md and on the spec's Goal and Scope prose. The trigger forms, list grammar and clause boundaries are in AC1.
  - A signal `negated (ignored): <keywords>` lists what was ignored.
- **Never stripped:**
  - the CRITICAL categories, which always match the unstripped text;
  - path-like tokens;
  - the Surfaces and Likely files sections;
  - changed paths in the diff check.
  - The no-match MEDIUM default runs on the stripped feature text.
- **Short-text rule.** No broad single keyword is added. The LOW `copy` category gains one paired rule: a short-text word within three words of a product-surface word, in the same sentence of non-negated prose (word lists in AC2). The existing `copy` patterns don't change.
- **Surfaces.**
  - `classify()` derives the job's surfaces from the Likely files paths and the Surfaces section. The three surfaces are frontend, backend and factory (exact path rules in AC4).
  - A job is factory-only when Likely files lists at least one path and every path is under `factory/` or `.claude/`. `factory/dashboard.html` counts as frontend.
- **Reviewers.**
  - The frontend reviewer pair is selected only when the frontend surface is present, at MEDIUM or above. Matches in prose alone no longer select it.
  - The diff check still adds the pair when the changed paths prove it is relevant (unchanged).
  - `code` is always selected.
  - `security` is selected when any of these hold:
    - the risk is HIGH or above;
    - a security-type category matches in non-negated prose;
    - the last diff check recorded a security-type category.
- **Minimal context.**
  - Jobs that are not factory-only keep today's rules.
  - Factory-only jobs get only two files: `lessons` for the factory surface, and `security-rules` when a security-type category matched or the risk is HIGH or above.
  - For factory-only jobs, the product context files are skipped and named in one signal. This applies to the files that come from matched categories and to the MEDIUM+ `product-rules` addition.
  - Exact rules are in AC5.
- **Override recompute.**
  - `--risk` recomputes reviewers and context from the overridden risk, plus the non-negated categories, plus the security-type categories from the last diff check.
  - The rule that kept `security` because the computed risk was HIGH or above is removed.
  - The manifest records `override.droppedReviewers: [{ name, reason }]`, and the CLI prints the dropped names.
  - The lowering alert and `criticalSeen` stay as they are.
  - `classify` carries an existing manifest `diff` block forward unchanged.
- **Diff-check context.**
  - When every changed path is factory-only, `raiseFromDiff` adds only `security-rules` and `lessons` context.
  - Its risk and reviewer logic, `DIFF_RULES` and the raise-only rule don't change.
- **Approver rule.** The approver runs for every risk level after all selected reviews pass, and the human `/factory approve` step always follows it. The per-risk flow lines and the classification text in `.claude/skills/factory/SKILL.md` and `factory/README.md` are made consistent with this, with the surfaces and the minimal context.
- **Fixtures.** Verbatim copies of the feature.md and spec.md of jobs 007 and 008 go under `factory/fixtures/` for the regression tests.

## Out of scope
- Any file outside `factory/` and `.claude/skills/factory/`. No `src/`, `web/`, `drizzle/`, `.claude/agents/` or settings changes.
- `DIFF_RULES`, the diff-path security check, the CRITICAL rules' patterns, `gate`, `criticalSeen` stickiness, the `buildApproved` and `set` alerts.
- Reclassifying jobs 001-007 or editing their job folders.
- Pushing, deploying or merging.

## Surfaces
backend (factory tooling only: the Node script under factory/ and its tests; no product source changes), docs

## Acceptance criteria
- [ ] AC1 Exclusion-clause grammar in `stripNegated`:
  - **Triggers:**
    - T1: `without|not` + `changing|touching|modifying|altering|affecting` + LIST.
    - T2: `do not|don't|does not|doesn't|must not|should not|never` + `change|touch|modify|alter|affect` + optional `the|any` + LIST.
    - T3: `no` + LIST + `change(s)|edit(s)|modification(s)`.
  - **LIST:** items of 1 to 3 words, joined by `,` / `, or` / `, and` / ` or ` / ` and ` / ` nor `.
  - **The clause ends at:**
    - `.` `!` `?` `;` `:` or a newline;
    - the words `but`, `and also`, `then`, `unless`, `except`, `while`, `instead`, `however`, `plus`;
    - an action verb: add, create, change, update, implement, introduce, build, make, remove, delete, fix, refactor, rewrite, move, rename, replace, enable, allow, support, expose, store, send, use;
    - an item longer than 3 words.
  - Path-like tokens (containing `/`, or a leading or inner `.`) are never blanked.
- [ ] AC2 The paired `copy` rule matches on stripped text.
  - It needs one word from {text, string(s), message(s), sentence(s), helper, heading, tooltip, placeholder, caption} within 3 words of one from {dashboard, page, screen, button, banner, modal, dialog, header, footer, sidebar, form, ui, frontend}, in either order and within one sentence.
  - "Change one dashboard sentence" matches `copy`.
  - "Change one sentence" and "Rewrite the helper text" (no product-surface word) match no category, so they keep the MEDIUM default.
- [ ] AC3 Regression and adversarial tests:
  - The exact string "Change one dashboard sentence without changing auth, billing, permissions, API, database or security-sensitive code." classifies `LOW`.
    - Reviewer names are exactly `["code"]` and context names exactly `["ui-guidelines"]`.
    - There is a `negated (ignored)` signal, and no `auth`/`billing`/`permissions`/`api` category.
  - The job-007 fixtures (feature.md + spec.md) give `LOW`, `["code"]`, `["ui-guidelines"]`.
  - "Add a new auth provider" gives `HIGH`, with `security` selected.
  - "Change auth flow without changing billing" matches `auth` only of the two.
  - "Do not change billing but add a new auth provider" matches `auth` and not `billing`.
  - "Without changing billing, add login and permissions" matches `auth` and `permissions`, not `billing`.
  - "Do not change billing. Add an invoice export" matches `billing`.
  - "no auth changes, but update the session timeout" matches `auth`.
  - "no migration changes" matches no `database`.
  - "Do not touch secrets" and "without changing render.yaml" stay `CRITICAL`.
  - Likely files `drizzle/0010.sql` still matches `database` when the prose says "no database changes".
- [ ] AC4 Surfaces and the frontend reviewer pair:
  - Frontend means a `web/` path or `factory/dashboard.html` in Likely files, or the word `frontend` in Surfaces.
  - Backend means a `src/` path in Likely files.
  - Factory means a `factory/` or `.claude/` path in Likely files.
  - Tests:
    - Feature "Tune the dashboard button text examples in the classifier tests" with Likely files `factory/factory.mjs`, at computed MEDIUM and with `--risk=HIGH`, selects neither `ui` nor `ux`, and has no `ui-guidelines` context.
    - An API-related feature with Likely files `web/app/x.tsx` at MEDIUM selects `ui` and `ux`.
    - Prose "settings page button" with Likely files `src/api/x.ts` at MEDIUM selects neither.
- [ ] AC5 Context:
  - **Factory-only jobs:**
    - Context is exactly `lessons`, plus `security-rules` only when a security-type category matched or the risk is HIGH or above.
    - `architecture`, `product-rules`, `ui-guidelines`, `database-rules` and `deployment-rules` are skipped and named in a `surface factory-only: product context skipped (...)` signal.
    - Test: a factory-only LOW or MEDIUM job with no security-type category gets `["lessons"]`.
  - **Other jobs:** today's rules apply unchanged (category union, `product-rules` at MEDIUM+, `lessons` at HIGH+). `ui-guidelines` comes from `ui`/`copy` prose only when the job is not factory-only.
  - **Diff check:** `raiseFromDiff({risk:"LOW", reviewers:[{name:"code",reason:"always"}], context:[]}, ["factory/factory.mjs"])` returns risk `HIGH`, reviewers `["code","security"]`, and context names exactly `["security-rules","lessons"]`.
  - **Diff check, frontend path:** `raiseFromDiff` from LOW with only `["web/app/(app)/dashboard/page.tsx"]` stays `LOW` with `["code"]`.
- [ ] AC6 Job-008 self-test: the `factory/fixtures/` copies of this job's feature.md and this spec.md classify as:
  - risk `CRITICAL`, jobType `security`;
  - reviewers exactly `["code","security"]` (no `ui`, no `ux`);
  - context exactly `["security-rules","lessons"]`.
- [ ] AC7 Override tests:
  - A database-only HIGH job overridden to LOW gets `["code"]`. Its CLI manifest has `override.droppedReviewers` containing `security` with a reason that includes `<from> -> <to>` and the human reason.
  - A MEDIUM job with a frontend surface, overridden to LOW, drops `ui` and `ux` (recorded the same way).
  - "Fix the login screen heading" overridden to LOW keeps `security`, and the reason names `auth`.
  - A prior manifest whose `diff.signals` contains `diff auth: src/auth/x.ts`, re-classified with `--risk=LOW` on a feature that has no security keyword, keeps `security`. Its reason names the diff signal, and the `diff` block is preserved.
  - The lowering alert is still added.
- [ ] AC8 A test reads `.claude/skills/factory/SKILL.md` and `factory/README.md`. It asserts that the `- LOW:`, `- MEDIUM:`, `- HIGH:` and `- CRITICAL:` lines under "Per-risk flows" each contain `approver`, and that SKILL.md has step 7 "Approver".
- [ ] AC9 `node --test factory/factory.test.mjs` passes. Pre-existing assertions that encoded the removed rules are updated, and each one is named in build.md. The removed rules are: the frontend pair selected from prose, `ui-guidelines`/`product-rules`/`architecture` for factory-only jobs, and the computed-HIGH rule that kept `security`. `npm run typecheck` and `npm test` run once at the end and pass.
- [ ] AC10 `git diff --name-only feat/platform-and-business-brain...HEAD` lists only paths under `factory/` and `.claude/skills/factory/`.

## Likely files
- factory/factory.mjs
- factory/factory.test.mjs
- factory/fixtures/job-007-feature.md
- factory/fixtures/job-007-spec.md
- factory/fixtures/job-008-feature.md
- factory/fixtures/job-008-spec.md
- .claude/skills/factory/SKILL.md
- factory/README.md

## Risks
- **Weakened safety gate.** Exclusion stripping could hide a real signal. This is mitigated by:
  - the narrow triggers and clause boundaries (an action verb or `but` ends the clause);
  - CRITICAL categories and paths never being stripped;
  - the diff check staying raise-only, with its path security check unchanged;
  - the adversarial tests in AC3.
- **Surface-based reviewers.** A frontend change whose spec leaves `web/` out of Likely files no longer gets the frontend pair from prose. The diff check still adds the pair when `web/` files change, at MEDIUM+.
- **Factory-only context.** Product context is skipped only when every Likely files path is under `factory/` or `.claude/`. A diff that touches product paths adds that context back, because the factory-only diff context rule applies only when every changed path is factory-only.
- **Removed computed-HIGH rule.** Only a HIGH that came from a non-security category (`database`) can lose `security` under a human override. The drop is recorded in `droppedReviewers` and raises an alert, and the diff check adds `security` back if the changed paths call for it.
- **Self-modification.** This job edits `factory.mjs` and SKILL.md, which are factory gate files. It is already CRITICAL with `criticalSeen`, so the human must approve the build, and the merge stays human-only.
- **Known false positive, left in place:** the phrase "security reviewer" matches the factory-safeguard pattern, so any request that names that reviewer is CRITICAL. This is out of scope; for this job it is correct.
- No tenancy/RLS, auth, secrets, migrations or deploy config are touched.

## Expected classification of this job: current classifier vs after build
- **Current classifier** (what `classify 008` gives now, with this spec):
  - risk `CRITICAL`, jobType `security`. The trigger is "security reviewer" in feature.md and the Goal.
  - context `architecture, product-rules, security-rules, ui-guidelines, lessons`. The un-negated auth/billing/permissions/API words and the "UI/copy" words in feature.md cause the extra files.
  - reviewers `code, security, ui, ux`. The frontend pair comes from the `ui`/`copy` prose categories.
  - `criticalSeen` stays true, so the build needs `/factory approve`.
- **After the build** (the new classifier on the same feature.md and spec.md; asserted by AC6):
  - risk `CRITICAL`, jobType `security`, with `criticalSeen` kept.
  - context `security-rules`: a security-type signal is present, and this job changes a safety gate, so the security rules apply to it.
  - context `lessons`: the factory surface needs the factory's own lessons (worktrees, gate files, test runner).
  - No `architecture`, `product-rules`, `ui-guidelines`, `database-rules` or `deployment-rules`. Every Likely files path is factory-only, and no product behaviour changes.
  - reviewers `code`, plus `security` (CRITICAL, and a security category matched). No `ui`/`ux`, because there is no frontend surface.
- **After the build's own diff check** (when the new code is in use): the changed paths are all factory-only, so the risk stays `CRITICAL`, the reviewers stay `code, security`, and the context stays `security-rules, lessons`.
