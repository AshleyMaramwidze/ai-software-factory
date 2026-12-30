# Architecture (summary)

Curated summary for factory agents. Source of truth: [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)
(sections 2, 9, 10, 12) and [README.md](../../README.md). Read the source section only if
this summary isn't enough.

## Shape
- Modular monolith in TypeScript (strict, ESM, extensionless imports). One deployable.
- Backend: Hono API in `src/api`, LangGraph/LangChain AI in `src/ai`, platform concerns in
  `src/platform` (tenancy, auth, authorization, organizations, billing, data-access).
- Business Brain in `src/business-brain` (knowledge, documents, retrieval, embeddings).
- Channels in `src/channels` (WhatsApp primary; voice is a disabled prototype).
- Frontend: Next.js + Tailwind in `web/` (own package, own typecheck).
- Top-level modules talk through `contracts/` interfaces, not each other's internals.

## Business OS foundations
- AI employees are configuration over one engine (`src/ai/orchestration/employee.ts`):
  a new employee is a config and capability set, never a forked graph.
- The Business Brain, M1 audit (`src/platform/ai-actions`) and M2 approvals
  (`src/platform/approvals`) are reusable OS foundations for every module and employee.
- New modules are additive, behind the existing app shell and navigation (`web/lib/navigation.ts`).

## Tenancy (prime directive)
- Organization = tenant. Every tenant-owned row has `organization_id`; no business may read,
  write or infer another's data, including through the AI.
- One data-access layer requires a `TenantContext` and injects the org filter.
- Postgres RLS keyed on a session variable is the safety net (forced on tenant tables).
- Tenant is resolved from the user's token (dashboard) or from the channel address the
  customer contacted (WhatsApp/voice, no logged-in user).
- Retrieval, memory and LangGraph checkpoints must be tenant-scoped; `organization_id`
  lives inside the graph state.

## Two permission systems
- User RBAC (Owner, Admin, Agent, Viewer) on Membership, via `can(user, action, resource)`.
- AI employee capability permissions (what the assistant may do), enforced in the tool
  layer. Never conflate them.

## Data
- PostgreSQL 16 + pgvector, Drizzle migrations in `drizzle/`, one shared schema.

## Tests and checks
- Colocated `src/**/*.test.ts` (Vitest). DB tests skip without a test database.
- `npm run typecheck`, `env -u DATABASE_URL npm test`; `npm run typecheck --prefix web`
  when `web/` changes.
