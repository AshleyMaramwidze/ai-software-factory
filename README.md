# AI Software Factory

An AI software factory that turns a plain feature request into a reviewed, tested code branch. It runs inside Claude Code, using a team of specialised AI agents, and it is still a work in progress. The long-term goal is a factory that runs on its own, safely. Today it works with a human owner approving the key steps.

## What it does today

You give it a request such as `/factory Add a "last updated" date to each source in the staff screen`. The factory then:

1. **Classifies the job** by type and risk (LOW, MEDIUM, HIGH or CRITICAL) and picks only the background notes and reviewers that job needs.
2. **Writes a spec** (spec-writer agent).
3. **Builds it** on its own branch in a separate worktree (builder agent).
4. **Reviews it** with code, security, UI and UX reviewer agents, chosen by risk and run in parallel. If any reviewer asks for changes, the builder fixes them and the reviewers check again, up to two rounds.
5. **Recommends a decision** (approver agent): approve, or escalate to the owner.
6. **Waits for the owner** before anything is merged.

Everything is tracked on a board (`factory/board.json`) with a local dashboard (`factory/dashboard.html`), and each job keeps a full record in `factory/jobs/<id>/`: the request, spec, build notes, every review round and the decision. This public copy starts with an empty board. To see a filled one, open `dashboard.html?board=fixtures/board.sample.json`.

So far the factory has run 70 jobs: 63 merged, 4 discarded and 3 waiting for the owner to approve their specs. Their job records stay private, because they review a live product. Its own test suite has 266 tests, and all of them pass in the original repository.

## What still needs the owner's approval

- **Every merge.** Nothing merges without the owner's `/factory approve <id>`, at every risk level.
- **CRITICAL specs.** A CRITICAL job (for example database, auth, permissions, secrets, billing or infrastructure) waits for the owner to approve the spec before any code is built.
- **Every push to GitHub.** The factory prepares the push and prints the command. It never pushes to protected branches, never force-pushes, and needs a real permission prompt for its own `claude/` branches.
- **Deploys, live databases, migrations and data deletion** are owner-only.
- **Changes to the factory's own rules**, its policy file and its records are owner-only.

Some of these limits are enforced in code and settings (deny rules for risky git commands, a pre-push hook, protected-file checks). Others are instructions to the agents, and the docs say which is which.

## The road to autonomy

Full autonomy is the goal, and it is being built in measured stages rather than switched on at once:

- **FA1, CI evidence:** each integration commit must show a green CI run with database-test evidence. Built; not yet verified.
- **FA2, risk classification:** calibrating how the factory rates the risk of a job and its changed files.
- **FA3, policy engine (shadow mode):** for each approval point, the engine records whether it *would* have been AUTO, OWNER or NEVER, and compares that with what the owner actually decided. Shadow mode grants nothing: no gate reads it.
- **FA4, hardened agent permissions:** enforceable deny rules and protected-path checks, so agents can't push, delete branches or edit protected files.
- **FA5, mandates and stops (spec awaiting approval):** an exception queue and fail-closed stops.

Approvals will only be automated where the shadow measurements show the policy matches the owner's own decisions, with zero unsafe AUTO results. Some steps, such as production deploys and anything on the NEVER list, are meant to stay with a human.

## How it's built

| Piece | Where |
|---|---|
| Orchestrator (the loop) | `.claude/skills/factory/SKILL.md` |
| Agents | `.claude/agents/*.md` (spec-writer, builder, code, security, UI and UX reviewers, approver) |
| Board helper, classifier and gates | `factory/factory.mjs` (Node, no dependencies) |
| Policy engine (shadow) | `factory/policy.mjs`, `factory/policy/autonomy-policy.json` |
| Curated context for agents | `factory/context/*.md` |
| Dashboard | `factory/dashboard.html` |

Run the tests:

```bash
node --test factory/factory.test.mjs factory/policy.test.mjs factory/permissions.test.mjs
```

This repository is a snapshot copied from the private repository where the factory runs, with a fresh git history. In this copy, 239 of the 266 tests pass. The other 27 compare the code with specific earlier commits, which only exist in the original history, so they fail here with "invalid object name".

Some links in the factory's docs point to product files and job records that aren't part of this copy.

View the dashboard:

```bash
python3 -m http.server 8787 --bind 127.0.0.1 --directory factory
# then open http://localhost:8787/dashboard.html
```

The full guide is in `factory/README.md`.

## Status

Work in progress, shared for feedback. Feedback on the review loop, the risk routing and the path to safe autonomy is very welcome.
