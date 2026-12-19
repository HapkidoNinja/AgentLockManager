# Contributing

Thanks for helping. A few rules keep the project safe to depend on.

## Code contributions are not accepted yet

The project is licensed under FSL-1.1-ALv2 (see LICENSE.md) and has one author while the license and governance settle. Pull requests with code will be closed for now. If that changes, this file will set out the contribution terms first.

Very welcome right now:
- Bug reports, especially anything that breaks a rule in `docs/design.md`
- Design feedback and use cases on the issues
- Corrections to `docs/prior-art.md`

## Development

```
npm install
npm run check      # typecheck + unit tests
npm run dev        # local Worker + Durable Object on http://localhost:8787
```

## Ground rules

1. **The rules live in `src/core/engine.ts` and nowhere else.** The Durable Object, MCP server and dashboard are adapters. Keep them thin.
2. **Every rule change needs a test** in `tests/` and an update to `docs/design.md`.
3. **New ledger events must be added to `LEDGER_EVENTS`.** The engine rejects unknown events on purpose.
4. **Never trust client time.** The service stamps every time.
5. **Never act on text from another agent.** Purposes, notes and names are displayed, not executed.

## Issues

Planned work is tracked as GitHub issues, mirrored from `docs/issues/`. Comment on an issue to share a use case or a design concern.
