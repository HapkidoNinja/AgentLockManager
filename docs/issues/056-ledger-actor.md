---
title: "Attribute admin and operator actions in the ledger"
labels: [type:security, area:worker]
milestone: "M2: v1.1"
---
`token_issued`, `token_revoked` and `agent_revoked` ledger rows (and `settings_changed`) record the affected agent and token, but not who acted: which admin token, or the operator. After an incident the ledger cannot say which credential issued a token or revoked an agent.

**Do**
- Record the acting principal in an `actor` field on every administrative ledger row: `{"role":"operator"}`, or `{"role":"admin","tokenId","label"?}` for an admin token. Never the token secret or its hash.
- Cover token issue and revoke, agent register and revoke (and the leases a revocation releases), resource definitions, `settings_changed`, `probe_defined`, `probe_removed` and `probe_secret_issued`. `gate_result` carries the agent token that recorded it (`{"role":"agent","tokenId","agentId"}`): only an agent can record a gate result, so an admin never appears on one.
- The Worker or Durable Object adapter passes the principal it already authenticated; the engine writes it in the same transaction as the state change (design rule 7). Agents cannot supply it: a body field named `actor` is ignored.
- Show it in the dashboard ledger ("Acted by") and in the `ledger` API. Retention treats these rows like any other.
- Tests: each admin route writes a row naming the acting token, over both stores and through the Worker; operator actions say `operator`; a revoked admin token's past rows still name it; no secret, hash or probe URL reaches the ledger.
- Update `docs/design.md` (Identity and access) and the security section of `docs/memo.md` to match.
