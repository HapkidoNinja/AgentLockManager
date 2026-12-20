# Design

## Model

- **Workspace**: the unit of coordination, usually one repository or team. One Durable Object per workspace means every request for that workspace runs through a single, serialized authority, from any machine.
- **Resource**: anything agents contend for, identified by a `key` and given a numeric `rank`. Resources may allow `exclusive` and/or `shared` modes.
- **Path resource**: a resource whose key starts with `path:`, such as `path:src/api/` or `path:src/**/*.test.ts`. Path resources need no definition, overlap by prefix and glob, and all share one rank (`pathRank`). See [Path resources](#path-resources).
- **Agent**: a registered participant, identified by an id the service issues and authenticated by an agent token bound to that id.
- **Token**: a bearer credential for one workspace. An *admin* token manages the workspace; an *agent* token acts as exactly one agent. Only the SHA-256 hash of a token is stored.
- **Lease**: a time-bounded hold on a resource, with a heartbeat, a TTL, an optional ETA and purpose, and a fencing token.
- **Ledger**: an append-only log of every transition.
- **Merge check**: a GitHub check run on each pull request that fails while another agent's live lease covers a file the pull request changes. See [Merge check](#merge-check).

## Invariants

1. **The lock is the safety property.** Messages, notifications and dashboards are liveness hints only. Correctness never depends on a message being delivered or read.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim succeeds only if the requested resource is strictly after every live lease the agent holds. An agent that needs a lower resource must release first. With a total order, no cycle of waiters can form. A path resource takes up a span of the order rather than a point, and a claim must lie entirely after the spans already held (see [Path resources](#path-resources)). **Mode upgrades** (issue 035): re-claiming a key the agent holds is a refresh, and the ranking check leaves that key out. Exclusive to shared, or the same mode again, is always granted. Shared to exclusive is a second acquisition of a resource already held, which ordering cannot rank: two shared holders upgrading would each wait on the other forever. So an upgrade is granted only if no other agent holds an overlapping lease at that moment. Otherwise it is refused with `upgrade_conflict`, the shared lease is kept, and the ledger records `claim_denied` with detail `upgrade_conflict`. The agent must release its shared lease and then claim exclusive, which is ordinary ranked acquisition: it holds nothing on the key while it waits, so no cycle can form, and the first exclusive claim that finds the key free wins. An upgrade is never queued (issue 013 must keep it that way). A granted upgrade keeps the lease id, issues a new fencing token like any grant, and logs `upgrade` (`shared -> exclusive`) after its `claim_granted`. Refusing is preferred over granting one holder by a rule (for example the oldest): either the chosen holder would wait on the others, which needs a queue the service does not have, or the others would lose their shared leases without releasing them, invalidating work done under their fencing tokens. **Takeover** (issue 034): a takeover is an acquisition too, so the same ranking check applies to it. The taken-over lease must lie entirely after every other live lease the taker holds, or the takeover is denied with `rank_violation` and logged as `takeover_denied`. Unlike a re-claim, which leaves its own key out of the check, only the lease being taken over is left out: a taker that already holds the same key in another lease is refused, so a takeover never gives an agent a second lease on a key it holds, and never gets around `upgrade_conflict`. Ranking is checked before the heartbeat, so an out-of-order taker is never told to wait and retry, which would let it wait on a lower resource while holding a higher one.
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease never blocks anyone, even before the alarm sweeps it. The sweep removes exactly the leases that are not live, each with one `expire` row (see [Expiry and the alarm](#expiry-and-the-alarm)).
4. **Takeover requires two independent signals:** the heartbeat is older than `staleFactor × heartbeatInterval` (default 3 × 60 s), *and* a probe confirms the resource is free. A stale heartbeat alone may just mean a slow network; a free-looking resource alone may just mean the holder hasn't written yet. The taker must also pass the ranking check (invariant 2).
5. **Fencing.** Every grant or takeover issues a strictly increasing fencing token. Downstream systems should check each write's token and reject the write unless a live lease with that token covers what it writes (`fence`, `validateFence`; see [Fencing writes](#fencing-writes)).
6. **One clock.** All times come from the service.
7. **Transactional ledger.** A state change and its ledger entry are written in the same transaction (`transactionSync` in the Durable Object). The engine rejects ledger events outside `LEDGER_EVENTS`.
8. **Idempotent mutations.** `claim` and `takeover` require a nonce. The first result is stored, and a retry with the same `(agentId, nonce)` returns it unchanged.
9. **Coordination text is data.** Purposes, names and notes from one agent are shown to others, never executed or followed as instructions. It is bounded and validated on the way in, and marked as untrusted on the way out (see [Untrusted text and limits](#untrusted-text-and-limits)).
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

## Path resources

Keys under `path:` name files and directories. Two path leases conflict when some path is covered by both and their modes conflict.

- **What a key covers.** A key ending in `/` is a directory: it covers that path and everything beneath it, so `path:src/api/` conflicts with `path:src/api/user.ts` and the reverse. Any other key covers exactly the paths it matches. `path:src/api` is the entry `src/api` only, so a lock meant to cover a directory's contents must end in `/` (or `/**`).
- **Syntax.** Paths are relative and `/`-separated. Empty, `.` and `..` segments, backslashes and control characters are refused with `invalid_key`, so each path has one spelling.
- **Globs.** `*` matches within one segment, `?` matches one character, and `**` (a whole segment) matches zero or more segments. Other glob syntax (`[...]`, `{...}`, leading `!`) is refused rather than guessed at. The overlap test is exact for every accepted key: it searches the product of the two patterns for a common path (`src/core/paths.ts`).
- **Ranking.** Every path resource has rank `pathRank` (default 0). Within that rank, path keys compare segment by segment, so a directory sorts just before its contents and before its look-alike siblings (`src/` < `src/a.ts` < `src-old/`). A path key spans the subtree of its literal prefix: the leading segments with no wildcard (`src/**/*.test.ts` spans `src/`). A claim is ranked after a held lease only if its span lies entirely after that lease's span.
- **Why spans.** Overlapping keys always have overlapping spans. So if A waits on B, the start of what A wants is at or before the end of something B holds, and that is strictly before whatever B is waiting for. The starting points of the claims along any chain of waiters strictly increase, so the chain cannot loop back. Ranking by depth, then key, would not be enough: A holding `a/` and waiting for `b/c`, while B holds `b/` and waits for `a/x`, is a cycle that order permits.
- **Consequences.** An agent holding `path:src/` cannot also claim `path:src/a.ts` (it already covers it), and an agent holding `path:src/a.ts` must release it before claiming `path:src/`. A glob's span is its literal prefix, so holding `path:src/**/*.test.ts` rules out claiming another key under `src/`. Claiming keys sorted by `compareOrder` always passes the ranking check when no two of them overlap.
- **Definitions are optional.** Claiming a path key is an ordinary agent operation and needs no prior definition. Defining one (`POST resources`, an admin operation like any definition) only sets modes or a description, and its rank must be omitted or equal `pathRank`.
- **Who holds.** `holders(key)` (`GET holders?key=`, the MCP tool `who_holds`) lists the live leases that overlap a key, in acquisition order: for a path key, every lease on an overlapping path key; for any other key, leases on exactly that key.

## Fencing writes

`fence(key, fencingToken)` (`POST fence {key, fencingToken}`, the MCP tool `validate_fence`, issue 036) answers whether a write to `key` may go ahead under a token. `validateFence` returns only its `valid` flag.

- **A covering lease.** The token is valid when a live lease with that token covers all of `key`. For an ordinary key that is a lease on exactly that key. For a path key it is a lease on any path key that covers it, by the rules claims use: `path:src/api/` covers `path:src/api/user.ts`, `path:src/api` and `path:src/api/v2/`, and `path:src/**/*.test.ts` covers `path:src/a/b.test.ts`. A write to a directory or glob needs a lease covering all of it (pattern containment, `patternCovers` in `src/core/paths.ts`). The containment test is sound and fails closed: a few equivalent spellings it cannot line up, such as `*?` and `?*`, count as not covered.
- **Staleness.** Every live lease that overlaps `key` counts. A token is `superseded` when a newer token is live on any of them (a takeover, a re-grant, or a new claim after expiry), `not_held` when no overlapping live lease has it (released or expired), and `not_covering` when its lease overlaps `key` but covers only part of it. A refusal carries `currentToken`, the newest live token among the overlapping leases, when there is one. A lapsed lease's token stops validating at its due time, before any sweep (invariant 3).
- **Whose lease.** The reply names the lease the token belongs to (id, key, agent, mode, token), so a caller can tell its own token from another agent's. The check does not look at the mode: a shared lease's token is valid too, and a system that accepts only exclusive writers checks `lease.mode`.
- **Read-only.** It writes no ledger row, nonce or token. Any credential for the workspace may call it (the `read` operation). Invalid keys and tokens are `invalid_input`.
- **Merge check fences differ.** An `ALM-Fence:` line names the lease's own key, and the merge check compares it exactly (see [Merge check](#merge-check)).

## Merge check

A GitHub App (issue 007, [github-app.md](github-app.md)) checks each pull request against the live path leases of the repository's workspace. The rules are the engine's `checkChange`. `src/github/` only maps GitHub's view onto it and posts the answer as a check run.

- **A change is a write.** Each changed file, and the old name of a renamed file, is checked as the path resource `path:<file>`, read literally: a `*` or `[` in a file name is part of the name. Another agent's live lease covering it blocks the change in either mode, because applying the change writes the file.
- **The change's agent.** A pull request names its agent with a branch `alm/<agent id>/...` or a description line `ALM-Agent: <agent id>`. A recognised agent is never blocked by its own leases. An unknown or revoked agent, two different names, or no name exempts nothing.
- **Identity binding.** If the agent's `meta` has an entry for the provider (`meta.github`), the change counts as the agent's only when the author login GitHub authenticated matches it, case-insensitively. Only admins set `meta`, at registration. Without a binding, the agent a pull request names is asserted, not authenticated.
- **Fencing (invariant 5).** A pull request may declare `ALM-Fence: <lease key> <token>`. The check fails unless a live lease on exactly that key has that token and belongs to the change's agent. A token superseded by a takeover or a new grant is stale even when the same agent holds the key again, because the work was done under the older grant.
- **Read-only.** `checkChange` writes nothing: no ledger entry, no nonce, no fencing token.
- **Pull request text is untrusted (issue 011).** The agent id, author login and fence keys taken from a pull request meet the same limits as any id or key (`checkId`, `checkKey`); otherwise the check fails with `invalid_input`. Changed file names are the repository's and may hold any character git allows, so they are bounded and parsed but not refused. In the check run every value written by an agent or author is a Markdown code span, with controls, invisible and bidi characters replaced by spaces, and the summary ends with the data rule. The check run's counterpart of the `untrusted_text` wrapper.
- **Freshness.** The Coordinator keeps each open pull request it was asked about and re-checks it after any grant, release, expiry or takeover on an overlapping path key. It posts a new check run only when the outcome changes. GitHub I/O runs in the Coordinator's alarm, never on an agent's request, and is retried with backoff. The check lags lease state by seconds, so it is a guard at merge, not the safety property (invariant 1). Liveness is the expiry rule (`leaseDueAt`): a lease due now blocks nothing, swept or not.
- **Entry points.** The Worker reads at most 1 MiB of webhook body (`LIMITS.webhookBytes`, with the shared bounded reader), verifies its HMAC-SHA256 signature over the bytes as sent, then calls the Coordinator over Durable Object RPC (`githubTrack`, `githubForget`). These are not HTTP routes. The App's key and webhook secret are Worker secrets. Installation tokens are fetched for each sync, scoped to one repository, and never stored.

## Untrusted text and limits

Every agent reads text other agents wrote, which makes that text a prompt-injection channel (issue 011). The rules are in `src/core/limits.ts` and `src/core/untrusted.ts`. Adapters only apply them.

- **Validation on input.** The engine checks every input before its transaction, so refused input never reaches storage or the ledger. It also does not use up a nonce. A refusal is `InputError`, which becomes HTTP 400 `{"error":"invalid_input","field",...}`.
  - Lengths: key 1024, name 128, purpose 512, description 512, label 128, nonce 200, ids 128. Metadata takes at most 16 entries, with keys of `[A-Za-z0-9._:-]{1,64}` and values up to 256 characters.
  - Text is one line of visible characters. C0 and C1 controls (tab and newline included), DEL, U+2028/2029, zero-width and bidi characters (U+200B–200F, U+202A–202E, U+2060–2064, U+2066–2069), the BOM and unpaired surrogates are refused.
  - Keys and names may not start or end with whitespace, so two values cannot differ only by it.
  - `mode` must be `exclusive` or `shared`. `ttlMs` must be a whole number from 1 s to 7 days, and `etaAt` a finite, non-negative number.
  - A resource definition keeps only its known fields.
  - Path syntax errors are still the claim result `invalid_key`, as before.
- **Ledger details** are clamped to 1024 characters, with controls replaced, as defense in depth for text composed from older values.
- **Body size.** The Coordinator and the MCP endpoint read at most 64 KiB of request body. They check `Content-Length` first and then count streamed bytes. A larger body gets 413 `payload_too_large`.
- **One wrapper on output.** Values of `purpose`, `name`, `description`, `detail`, `label` and `meta` are wrapped as `{"untrusted_text": ...}`. MCP tool results and dashboard frames are always wrapped. The page unwraps the frames and renders the text as text nodes only. REST replies keep their plain shape, so existing clients keep working. They carry `x-untrusted-fields` naming those fields, and `?untrusted=wrap` returns the wrapped shape. Keys are not wrapped, because callers must pass them back. They are bounded and validated like the other text.
- **Rate limits.** Each workspace's Coordinator keeps token buckets in memory: one per credential (each workspace token, the operator secret, or open mode as one caller), 120 burst at 10/s, and one for the workspace, 1200 burst at 100/s. A request is charged only after its credential authenticates, so callers without a valid token cannot drain a workspace's budget. A refusal charges neither bucket. Over the limit, the reply is 429 `{"error":"rate_limited","scope":"token"|"workspace","retryAfterMs"}` with `Retry-After`. A dashboard `resync` over the limit is ignored. The buckets are a guard, not a safety property (invariant 1): they reset when the object is evicted.
- **Kept credentials follow the deployment secret.** An operator credential records the hash of the secret it matched. A dashboard socket's credential is re-checked against the `API_TOKEN` configured now before every frame. Rotating the secret therefore closes sockets opened with the old one, with code 1008, and so does setting a secret where there was none (open mode).

## Expiry and the alarm

The rules live in the engine (`leaseDueAt`, `expireStale`, `planAlarm`). The Durable Object only reads its alarm, asks the engine what to do, and does it.

- **One rule, one clock.** A lease is due at `heartbeatAt + ttlMs`, on the service clock. It is live while `due > now`, and the sweep removes exactly the leases with `due <= now`, so the two can never disagree, even at the boundary. A due time that is not a number counts as lapsed, so a malformed stored lease (for example one written before `ttlMs` was validated) can neither block anyone nor stall the alarm.
- **The alarm is a wake-up, not evidence.** Its scheduled time is never used as "now". An alarm that fires early, by the service clock, sweeps nothing and re-arms. An alarm that fires twice finds nothing the second time. Clock steps between hosts can only delay an expiry: they cannot repeat or skip one.
- **Exactly once.** `expireStale` deletes each lapsed lease and writes its `expire` row in one transaction. A throw rolls back every deletion with its row, and a retry finds only what is still there. `claim` sweeps first too, so re-claiming after a lapse logs the old lease's `expire` and grants a new lease id. Each lease ends with at most one `expire`, `release` or takeover.
- **Planning.** `planAlarm(current)` runs synchronously after the adapter's last await, so it sees every commit, including one made while an alarm ran. It wakes for the earliest due time of any stored lease, or now if one has lapsed but not yet been swept (time moves on between a sweep and the plan). An alarm already set at or before that time is kept, so heartbeats and later claims never rewrite it: waking early costs one empty sweep and a re-plan. With no leases the alarm is deleted. The alarm never sleeps longer than `MAX_ALARM_DELAY_MS` (one day).
- **Merge checks.** The adapter brings the plan forward to the next due merge check, if that is sooner, and otherwise leaves it as the engine planned it. The sweep, re-arm and dashboard frames come first; due checks are posted after them, and the plan is written again from the state as it is then. Posting handles GitHub errors itself, with backoff. Should it throw anyway, the due checks wait `EXPIRY_RETRY_MS` so a persistent fault cannot spin the alarm.
- **Failure.** Inside `alarm()` the plan is always written, because the alarm that fired is cleared when the handler returns. If the sweep throws, the handler still sets a backstop alarm `EXPIRY_RETRY_MS` (30 s) ahead, logs the error and rethrows so that the platform retries. Outside the handler a failure never postpones an alarm that is already set sooner. Each socket receives only events past its cursor, so retries never repeat a dashboard frame. After a request, a failed sweep or re-arm is logged and not returned: the request's own change has already committed.
- **Fencing.** Tokens come from a stored counter that expiry never touches, so they keep increasing across expiry, takeover and eviction, whatever the clocks do.
- `GET state` returns `nextExpiryAt`: when the earliest live lease lapses, or nothing if no lease can lapse.

## Architecture

```
agent (MCP / HTTP) ──▶ Worker (routing) ──────────▶ Durable Object per workspace
GitHub webhook ──────▶ Worker (signature check) ─RPC─▶ │
                                                   ├─ CoordinationEngine (rules, authn/authz)
                                                   ├─ SqlStore (SQLite, transactionSync)
                                                   ├─ alarm → expireStale() → planAlarm() → re-arm
                                                   │        → post due merge checks → re-arm
                                                   ├─ dashboard sockets (hibernation API)
                                                   └─ merge check watches ──▶ GitHub REST API
```

The engine is runtime-agnostic and tested with an in-memory store. The Durable Object is a thin adapter. The MCP endpoint (`/mcp/<workspace>`, `src/mcp/`, [mcp.md](mcp.md)) is another: each tool call becomes a Coordinator request on the HTTP routes, carrying the caller's own bearer token, so MCP and HTTP share one authentication and authorization path. It stores nothing about the caller, and returns agent-written text wrapped as `untrusted_text`. The typed client and `alm` CLI (`src/client/`, [client.md](client.md)) are a third thin adapter: they call the HTTP routes with the agent's token and hold no rules. Retrying a network error reuses the nonce (invariant 8), and `withLease` stops work when a heartbeat shows the lease gone, which is only a local stop, never an authority. The GitHub merge check (`src/github/`, [github-app.md](github-app.md)) is a fourth: its webhook is authenticated by GitHub's signature and reaches the Coordinator over RPC, and its decisions come from `checkChange` (see [Merge check](#merge-check)). Three Vitest projects run the tests: `unit` (Node, in-memory store), `runtime` (workerd, real SQLite, open mode) and `runtime-operator` (workerd with `API_TOKEN` and test GitHub App secrets bound, covering every auth path over HTTP and the merge check against a fake GitHub API).

**Live dashboard (issue 006).** `GET /v1/workspaces/<ws>/live` upgrades to a WebSocket accepted with the hibernation API. The Coordinator authorizes it as the `read` operation, exactly like `GET state`, so any valid credential for the workspace may watch. Browsers cannot set `Authorization` on a WebSocket, so the page sends its token as the subprotocol `bearer.<base64url>`, and the Worker moves it into the header. The socket's attachment keeps its credential (the token hash, never the secret). The engine re-checks it before every frame (`reauthenticate`), and closes a socket with code 1008 if its token or agent has been revoked, or if it was opened with an operator secret that has since been rotated. Agent text in frames is wrapped as `untrusted_text`. After each request that may have committed, and after each alarm, the object sends every socket the ledger events it has not yet seen, with the current state. Each socket's cursor (the last seq it was sent) lives in its serialized attachment, so nothing is lost when the object hibernates. The stream is read-only, and like every dashboard it is a hint (invariant 1). The page at `/dashboard/<ws>` is a static shell with no data. It renders agent text only as text nodes, under a nonce-based CSP.

## Known limitations (v0.1)

- `probeConfirmedFree` is asserted by the client. Server-side probes are issue 016.
- Tokens do not expire on their own; revoke them. There is no OAuth or Cloudflare Access in front of the API or the MCP endpoint yet: MCP clients send a workspace bearer token (follow-up to issue 003).
- Agent tokens can read the whole workspace state and ledger, including other agents' purposes.
- Rate limits live in each workspace's Durable Object and count only authenticated requests. Floods of anonymous or invalid-token requests are left to Cloudflare's edge protections (WAF, or a Workers rate-limiting binding in front of the Worker).
- Text validation is not Unicode normalization: visually similar characters from different scripts (homoglyphs) are accepted.
- Conflicts are reported, not queued: callers retry. A fair queue is issue 013.
- The nonce table and ledger grow without bound (issue 020).
- Path keys are case-sensitive and not Unicode-normalized, so on case-insensitive file systems `src/A.ts` and `src/a.ts` do not conflict (issue 037). Clients should send paths exactly as the repository records them (for example from `git ls-files`).
- A path claim, `holders`, `fence` and the merge check each scan every live lease for overlap, and each sweep and alarm plan reads every lease. All are linear in the number of leases.
- The merge check does not handle merge queues (`merge_group` events), and it lags lease changes by seconds. See [github-app.md](github-app.md#limitations).
