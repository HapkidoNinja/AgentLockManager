---
title: "Attribute admin and operator actions in the ledger"
labels: [type:security, area:worker]
milestone: "M2: v1.1"
---
`token_issued`, `token_revoked` and `agent_revoked` ledger rows (and `settings_changed`) record the affected agent and token, but not who acted: which admin token, or the operator. After an incident the ledger cannot say which credential issued a token or revoked an agent.

**Do**
- Record the acting principal on every admin or operator action: `admin` with its token id, or `operator`. Never the token secret or its hash.
- The Worker or Durable Object adapter passes the principal it already authenticated; the engine writes it in the same transaction as the state change (design rule 7). Agents cannot supply it.
- Show it in the dashboard ledger and the `ledger` API.
- Tests: each admin route writes a row naming the acting token; operator actions say `operator`; a revoked admin token's past rows still name it.
- Update `docs/design.md` (ledger) to match.
