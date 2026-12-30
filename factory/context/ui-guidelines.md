# UI guidelines (summary)

Source of truth: the existing components in `web/components` (especially `ui.tsx`) and
pages in `web/app`, plus `.claude/agents/ui-reviewer.md` and `ux-reviewer.md`.

## Build
- Next.js App Router + Tailwind in `web/`. Reuse existing components and Tailwind tokens;
  don't invent a new visual language.
- Keep helpers pure in `web/lib/` when logic needs testing.
- Run `npm run typecheck --prefix web` when `web/` changes.

## Business OS workspace
- One unified workspace: new modules join the existing shell and navigation.
- Protected exact labels: "Business Intelligence" and "AI Agent Studio".
- "Coming soon" for anything not built; no dead links (every nav link has a page).
- Simple language and minimal steps for nontechnical owners.
- Existing routes and bookmarks keep working, `/analytics` included.

## Layout and accessibility
- Works at phone width and on desktop (many users are on mobile).
- Labels, visible focus states, semantic elements, keyboard use, contrast >= 4.5:1.

## Copy
- Plain, honest and short. Never claim a capability that isn't live.
- Industry-agnostic wording ("business", "customer"), no vertical-specific terms.
- Empty, error and loading states say what to do next.

## Factory dashboard
- `factory/dashboard.html` is static HTML/JS with no build step; keep its current design.
