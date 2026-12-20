# Design

## Model

- **Workspace**: the unit of coordination, usually one repository or team. One Durable Object per workspace means every request for that workspace runs through a single, serialized authority, from any machine.
- **Resource**: anything agents contend for, identified by a `key` and given a numeric `rank`. Resources may allow `exclusive` and/or `shared` modes.
- **Agent**: a registered participant, identified by an id the service issues and authenticated by an agent token bound to that id.
- **Token**: a bearer credential for one workspace. An *admin* token manages the workspace; an *agent* token acts as exactly one agent. Only the SHA-256 hash of a token is stored.
- **Lease**: a time-bounded hold on a resource, with a heartbeat, a TTL, an optional ETA and purpose, and a fencing token.
- **Ledger**: an append-only log of every transition.

## Invariants

1. **The lock is the safety property.** Messages, notifications and dashboards are liveness hints only. Correctness never depends on a message being delivered or read.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim succeeds only if the requested resource is strictly after every live lease the agent holds. An agent that needs a lower resource must release first. With a total order, no cycle of waiters can form.
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease never blocks anyone, even before the alarm sweeps it.
4. **Takeover requires two independent signals:** the heartbeat is older than `staleFactor × heartbeatInterval` (default 3 × 60 s), *and* a probe confirms the resource is free. A stale heartbeat alone may just mean a slow network; a free-looking resource alone may just mean the holder hasn't written yet.
5. **Fencing.** Every grant or takeover issues a strictly increasing fencing token. Downstream systems should reject writes with an older token (`validateFence`).
6. **One clock.** All times come from the service.
7. **Transactional ledger.** A state change and its ledger entry are written in the same transaction (`transactionSync` in the Durable Object). The engine rejects ledger events outside `LEDGER_EVENTS`.
8. **Idempotent mutations.** `claim` and `takeover` require a nonce. The first result is stored, and a retry with the same `(agentId, nonce)` returns it unchanged.
9. **Coordination text is data.** Purposes, names and notes from one agent are shown to others, never executed or followed as instructions.
10. **Identity comes from the credential.** For claim, heartbeat, release and takeover, the server derives the acting agent from the agent token. An `agentId` in the request body must match it or the request is refused (`agent_mismatch`). Admin and operator credentials cannot act as an agent.

## Identity and access

| Principal | Credential | May |
|---|---|---|
| operator | the deployment secret `API_TOKEN` | everything an admin may, in every workspace |
| admin | a workspace admin token | define resources, register agents, issue, list and revoke tokens, read state and ledger |
| agent | an agent token | claim, heartbeat, release, take over (as its own agent only), read state and ledger |
| open | none, and `API_TOKEN` is unset | everything; agent routes trust the body's `agentId`. Local development only. |

- The operator mints the first admin token for a workspace with `POST tokens {"role":"admin"}`. Registering an agent (`POST agents`) returns its first agent token. Further agent tokens (rotation) come from `POST tokens {"role":"agent","agentId":...}`.
- A secret is returned once, at issue. The workspace's Durable Object stores only its SHA-256 hash and looks tokens up by hash. The operator secret is compared by hash in constant time. Neither secrets nor hashes appear in the ledger or in token listings.
- Tokens are scoped to the workspace that issued them: each workspace's Durable Object holds its own token table.
- **Revocation.** `POST revoke {"tokenId"}` revokes one token. If it was the agent's last active token, the agent's leases are released in the same transaction, since nobody is left to heartbeat them. Rotating one of several tokens keeps the leases. `POST revoke {"agentId"}` revokes the agent itself: all its tokens, all its leases, and any future claim or takeover, even in open mode. Released leases are logged as `release` with detail `revoked`, and their fencing tokens stop validating.
- Authentication and the operation run in one synchronous step inside the Durable Object, after all hashing is done, so a revocation cannot land between the check and the change.
- The ledger records `token_issued`, `token_revoked` and `agent_revoked`.

## Architecture

```
agent (MCP / HTTP) ──▶ Worker (routing) ──▶ Durable Object per workspace
                                            ├─ CoordinationEngine (rules, authn/authz)
                                            ├─ SqlStore (SQLite, transactionSync)
                                            └─ alarm → expireStale() → re-arm
```

The engine is runtime-agnostic and tested with an in-memory store. The Durable Object is a thin adapter. Three Vitest projects run the tests: `unit` (Node, in-memory store), `runtime` (workerd, real SQLite, open mode) and `runtime-operator` (workerd with `API_TOKEN` bound, covering every auth path over HTTP).

## Known limitations (v0.1)

- `probeConfirmedFree` is asserted by the client. Server-side probes are issue 016.
- Tokens do not expire on their own; revoke them. There is no OAuth or Cloudflare Access in front of the API yet. That belongs with the MCP endpoint (issue 003).
- Agent tokens can read the whole workspace state and ledger, including other agents' purposes.
- Conflicts are reported, not queued: callers retry. A fair queue is issue 013.
- The nonce table and ledger grow without bound (issue 020).
