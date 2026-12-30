# Product rules (summary)

Source of truth: [README.md](../../README.md) ("Current MVP contract"),
[docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) sections 1, 4, 5, and
[docs/MVP_RELIABILITY.md](../../docs/MVP_RELIABILITY.md).

## Platform (Business OS)
- Suppoty is a multi-tenant, AI-powered Business Operating System for small businesses,
  starting in Zimbabwe: one workspace where AI employees work alongside the owner. The AI
  Receptionist is a central AI employee, not the whole product; WhatsApp is the primary
  MVP channel. Direction and the vision/live/planned map: `factory/context/business-os.md`.
- Industry-agnostic core: no industry-specific fields or wording in core code. Domain
  knowledge lives in each business's Brain, not in code.
- One shared Business Brain per business feeds every AI employee and channel.

## Customer answers (strict approved-answer mode)
- Assistants return an approved source passage, a deterministic result of an allowed
  business operation, or a holding message that opens a staff escalation.
- No free-form model prose on the normal answer path.
- Only staff-approved, unexpired source revisions are used; editing, withdrawal or expiry
  removes a source from answers.

## Actions
- Tools are capability-gated. Prices come from the catalog, never from the model.
- Booking requests stay pending until staff confirm. Extracted leads/tickets need review.
- Digital and booking payments default off until live provider acceptance.

## Honesty
- UI and copy never claim a capability that isn't live (e.g. live calling is unavailable).
- Errors, empty states and loading states say what to do next.
