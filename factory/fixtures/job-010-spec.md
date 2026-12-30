# Reword the FAQs empty-state line

## Goal
Business owners viewing the FAQs list in the knowledge area see the empty-state line
"No FAQs added yet." instead of "No FAQs yet.", matching the wording of the sibling
documents and offerings empty states. Text-only change; nothing else moves.

## Scope
- In `web/components/knowledge/faqs-section.tsx` line 47, change the paragraph text
  `No FAQs yet.` to `No FAQs added yet.`
- Keep the element, `className`, condition and surrounding JSX exactly as they are.
- Assumption: this copy alignment is the "one harmless one-line frontend copy change"
  the request asks for.

## Out of scope
- Any other file, string, component, style, logic, or behaviour.
- Backend, API, tests, docs.

## Surfaces
frontend

## Acceptance criteria
- [ ] AC1 `grep -n "No FAQs added yet." web/components/knowledge/faqs-section.tsx` returns exactly one match.
- [ ] AC2 `grep -rn "No FAQs yet\." web/` returns no matches.
- [ ] AC3 `git diff --stat feat/platform-and-business-brain...HEAD` shows only `web/components/knowledge/faqs-section.tsx`, 1 insertion and 1 deletion.
- [ ] AC4 `npm run typecheck --prefix web` passes.

## Targeted checks
- `npm run typecheck --prefix web`
- The greps and diff stat in AC1-AC3.

## Likely files
- web/components/knowledge/faqs-section.tsx

## Risks
None. A single string literal in JSX changes.
