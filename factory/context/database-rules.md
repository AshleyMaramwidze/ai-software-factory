# Database rules (summary)

Source of truth: [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) sections 2.2 and 9,
[docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md) ("Release sequence") and [README.md](../../README.md).

## Model
- PostgreSQL 16 + pgvector, one shared schema, Drizzle ORM and migrations (`drizzle/`).
- Every tenant table has `organization_id` plus an index on it, and forced RLS keyed on
  the org session variable.
- Org-owned data: a business, not a user, owns its Brain, customers and AI employees.

## Migrations
- Forward-only changes. New tenant tables ship with `organization_id`, the index and an
  RLS policy in the same migration.
- `npm run db:migrate` is an explicit release task under a migration lock. Agents never
  run it against a real database.
- Rehearse risky migrations on a restored staging copy; don't promise zero downtime.
- Destructive changes (drop table/column, truncate, purge) are CRITICAL and need the
  human before the build.

## Tests
- Always run tests with `DATABASE_URL` unset: vitest's globalSetup migrates any reachable
  database. DB tests then skip.
- The release DB suite (`npm run test:release`) runs only against the disposable test DB
  and is a manual human step.
