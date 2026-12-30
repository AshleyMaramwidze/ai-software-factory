# Business OS direction (summary)

Owner decisions of 2026-11-14 (`factory/jobs/115-business-os-factory-reanchor/feature.md`).
Sources: [next-gen blueprint](../../docs/product/next-gen-blueprint.md) §3.3 (workspaces),
§13 (phases), §14 (BP- ids); [roadmap](../roadmap.md) (priorities vs release obligations).

## Principles (owner)
1. Suppoty is a unified AI-powered Business Operating System.
2. The AI Receptionist is one AI employee within the platform.
3. AI Agent Studio is the central place to configure and manage AI employees.
4. Business Intelligence is the central place for insights and AI-powered analysis.
5. Owners run Customers, Services, Bookings, Sales, Marketing, Finance, Accounting and
   operations through one consistent workspace.
6. AI employees act only with permissions, human approvals and audit trails.
7. UX stays simple, cohesive and usable by nontechnical owners.
8. Keep the exact labels "Business Intelligence" and "AI Agent Studio".
9. Reuse existing architecture, components and working features; don't rebuild.
10. Planned features are planned, not implemented.

The AI Receptionist stays a central AI employee with its own page; the product is not
receptionist-only. Never fold it away or present Suppoty as only a receptionist.

## Workspace map (tags: vision | live | integration-only | planned)
live = built and reachable on the base branch; production promotion is a release
obligation (roadmap.md), not implied by this tag.
- vision: one workspace for every business area, AI employees across it (§3.3)
- live: Home `/dashboard`, AI Receptionist `/receptionist`, Inbox, Bookings, Customers,
  Business Brain `/knowledge`, Reports `/analytics`, Review answers `/training`
  (`web/app/(app)/*/page.tsx`, `web/lib/navigation.ts`)
- live: AI Agent Studio v1 `/studio`, view and supervise (`web/app/(app)/studio/page.tsx`)
- live: M1 audit `src/platform/ai-actions/`, M2 approvals `src/platform/approvals/`
- integration-only: Sales and Support employee configs, no owner UI yet
  (`src/ai/orchestration/employee.ts`, `src/ai/permissions/capabilities.ts`)
- planned: Business Intelligence `/insights` (nav item is Coming soon; `/analytics` stays)
- planned: Services `/services`, Sales, Marketing, Finance, Documents, Ask Suppoty
  (mock screens only under `web/app/prototype/`, which never count as built)

## Protected labels
"Business Intelligence" and "AI Agent Studio", exact spelling, never removed or renamed.
Guarded by `src/home-ui/business-os-guard.test.ts`.

## AI answer paths
- The customer answer path stays strict approved-answer mode (see product-rules).
- Owner-facing AI (Ask Suppoty) is a separate path: permissioned, read-only first,
  grounded in authorized tenant-scoped data, and it separates evidence from inference.

## Planned is not implemented
- No dead links: every nav link has a page; planned items show "Coming soon".
- Never present a planned feature as available in UI, copy, specs or reports.
- Blueprint jobs are `BP-NNN` references (017-080), never factory job ids.
