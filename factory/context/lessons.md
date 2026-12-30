# Factory lessons (summary)

Distilled from the orchestrator notes and decisions of jobs 001-004
(`factory/jobs/00*/notes.md`, `decision.md`). Reuse these instead of rereading the jobs.

## Evidence
- Claim only what was run. Say "inferred" when a baseline wasn't measured (job 001).
- Check late or out-of-order agent claims against the spec stamp and file mtimes; job
  002's "no spec" claim was false. Record corrections in `notes.md`, not the agent's file.

## Checks and speed
- The repo is in iCloud-synced `~/Documents`. Cold runs are slow (worktree 10m, root
  typecheck 30m, full suite 22m in job 004). Run targeted tests while iterating and the
  full suite once at the end; report slow runs with timings instead of re-running.
- The DOCX extractor test (20s timeout) is flaky under a cold cache and also fails on base.
- Always run tests with `DATABASE_URL` unset.

## Git and files
- Worktree `node_modules` (and `web/node_modules`) are symlinks: stage files by path, never
  `git add -A`. Remove symlinks with `rm`, never `rm -r`.
- Use absolute paths and `git -C`; never `cd`.
- Quote shell values containing `[ ] * ?` (zsh globs): `'history=[]'`.

## Permissions
- A write can be denied for unknown reasons: return the full file text in the reply and
  the orchestrator saves it word for word.
- Agent and skill files load at session start; edits apply next session.

## Scope
- Keep diffs as small as the spec allows; reviewers stay in their own area.
