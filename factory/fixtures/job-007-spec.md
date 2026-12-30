# Clearer dashboard helper sentence
## Goal
Business users on the dashboard home page see a slightly clearer helper line under the greeting, which tells them what the page is for.

## Scope
- One file, one static JSX string, at `web/app/(app)/dashboard/page.tsx` line 57:
  - Old: `Here’s what you can do today.`
  - New: `Here’s what you can set up and manage today.`
- Keep the curly apostrophe (’) and the existing `<p className="mt-2 text-slate-500">` element exactly as they are.

## Out of scope
- No behaviour, logic, layout or styling changes. No other strings or files change.

## Surfaces
frontend

## Acceptance criteria
- [ ] AC1 `git diff feat/platform-and-business-brain...HEAD --stat` shows only `web/app/(app)/dashboard/page.tsx`, with 1 line changed.
- [ ] AC2 That file contains `Here’s what you can set up and manage today.` and no longer contains `Here’s what you can do today.`
- [ ] AC3 `npm run typecheck --prefix web` passes.

## Likely files
- web/app/(app)/dashboard/page.tsx

## Risks
None. This is a static copy change. No test in `web/` asserts the old string.
