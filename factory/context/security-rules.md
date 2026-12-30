# Security rules (summary)

Source of truth: [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) sections 2.2-2.5,
[docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md) and `.claude/agents/security-reviewer.md`.
This file holds rules only: never put secrets, keys, connection strings or tenant data here.

## Tenant isolation
- Every query on a tenant table goes through the data-access layer with a `TenantContext`.
- RLS stays forced on tenant tables; the app role is `NOSUPERUSER NOBYPASSRLS`.
- No code path lets one tenant read or write another's rows, embeddings, memory,
  conversations or checkpoints.

## AuthN / AuthZ
- Dashboard routes require a verified Supabase JWT; the token seeds the `TenantContext`.
- Each request checks tenant scope and role permission (`can(...)`).
- Inbound channel traffic resolves the tenant from the contacted channel address.
- Webhooks verify signatures on the raw body (WhatsApp, payment callbacks).

## Secrets
- No keys in code, logs, fixtures or docs. `.env*` is never edited by agents.
- Nothing secret in `NEXT_PUBLIC_*`; never the service-role key in the browser.
- Channel tokens are stored encrypted (`SECRETS_KEY`).

## Input and output
- Validate input with zod. Build SQL safely (Drizzle / parameters). No SSRF or path traversal.
- Customer answers keep strict approved-answer mode (see product-rules).

## Always flag for a human
- Migrations, RLS policies, auth, payments, secrets, `render.yaml`, Dockerfiles, CI.
- Destructive data changes (drop, truncate, purge, delete existing data).
