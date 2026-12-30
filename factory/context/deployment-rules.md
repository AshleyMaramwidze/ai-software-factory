# Deployment rules (summary)

Source of truth: [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md),
[docs/LAUNCH_CHECKLIST.md](../../docs/LAUNCH_CHECKLIST.md) and [README.md](../../README.md).

## Never (factory agents)
- Never push, deploy or trigger Render. Pushing the base branch or `main` may auto-deploy.
- Never edit `render.yaml`, Dockerfiles, `.github/` or `.env*` unless the spec explicitly
  requires it; such a job is CRITICAL and waits for the human before the build.
- Never run migrations against a non-test database.

## How releases work (for context only)
- Immutable images from checked-in Dockerfiles and lockfiles; real values live in the
  hosting secret store.
- `npm run db:migrate` is a separate release job; `npm run verify:deploy` is a read-only
  preflight (key format, DB role, forced RLS, pgvector).
- API serves `/health` and `/ready`; `/ready` requires pgvector and forced RLS.
- Public `NEXT_PUBLIC_*` settings and rewrites are fixed at web build time.
- CI provisions restricted PostgreSQL, runs the full suite, builds the frontend and both
  images.
