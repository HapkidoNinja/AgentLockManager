# Client and CLI

A typed TypeScript client and an `alm` command line for scripts, CI jobs and agents that prefer HTTP to MCP (issue 012). Both only call the REST API in [README](../README.md#api-v01). They hold no coordination rules: ranking, conflicts, takeover, expiry and every timestamp come from the service.

Code: `src/client/client.ts` (the library, portable `fetch` code), `src/client/cli.ts` (command logic with injected I/O) and `src/client/bin.ts` (the Node entry point).

## Identity

Use an agent token (see [design.md](design.md), "Identity and access"). The service derives the agent from the token, so the client never sends an agent id. Keep the token in the environment, not in files or on the command line.

## Library

```ts
import { AlmClient, pathKey } from "./src/client/client";

const alm = new AlmClient({
  baseUrl: "https://<your-worker>",
  workspace: "my-repo",
  // tenant: "acme",   // only for a workspace a tenant owns; omit it for a workspace that predates tenants
  token: process.env.ALM_TOKEN,
});

const result = await alm.withLease(
  "migrations",
  async ({ fencingToken, signal, assertHeld }) => {
    await runMigration({ fence: fencingToken, signal });
    assertHeld(); // throws LeaseLostError if the lease was lost meanwhile
    return "done";
  },
  { ttlMs: 10 * 60_000, purpose: "run migration 42" },
);
```

- `claim`, `heartbeat`, `release` and `takeover` map one to one to the routes. A conflict, rank violation or denied takeover comes back as a result with a `status`, like the API. Error statuses throw `AlmError` (`status`, `code`).
- `withLease(key, fn, options)` claims the key, runs `fn` while heartbeating in the background, and releases in `finally`.
  - **Fencing.** `fn` receives the lease's `fencingToken`. Send it with writes to any downstream system that rejects stale tokens.
  - **Heartbeats.** One every third of the lease TTL, at most every 60 s (`heartbeatIntervalMs` overrides). They refresh all of the agent's leases, as the API does.
  - **Lease lost.** If a heartbeat shows the lease is gone (expired, taken over, token revoked), or heartbeats keep failing for longer than the TTL, the `signal` given to `fn` aborts and `withLease` rejects with `LeaseLostError`, even if `fn` returned: what it did may no longer have been protected. Stop work when the signal aborts. This is only a local "stop working" rule. The service decides who holds a lease.
  - **Waiting.** By default a held resource rejects with `LeaseDeniedError` (its `result` is the service's answer). `waitMs` and `pollMs` retry a conflict until granted or out of time, with a fresh nonce for each attempt. Rank violations, `upgrade_conflict` and other refusals are never retried: release what you hold first.
  - **Errors.** If `fn` throws, that error is rethrown after the release. A failed release is reported only when `fn` succeeded. A `signal` option aborts waiting and `fn`'s signal.
- **Nonces and retries.** `claim`, `takeover` and `escalate` get a nonce automatically. A network error or a `502`/`503`/`504` is retried (3 times, doubling from 200 ms) with the **same** nonce, so the service returns the original answer instead of acting twice. Pass your own `nonce` to retry across process restarts. Other errors are not retried.
- **Rate limits.** On `429` the client waits for the service's `retryAfterMs` (or the `Retry-After` header), at most `maxRetryAfterMs` (default 30 s), and retries with the **same** nonce and body, up to `rateLimitRetries` times (default 3). This budget is separate from the network retries. The wait honours the call's abort `signal`. If the limit still holds, the call throws `RateLimitedError` (an `AlmError`; `scope` and `retryAfterMs` carry the service's hint). Inside `withLease`, a `429` on a heartbeat is not a refusal about the lease: it is treated like a network error, so the lease is declared lost only once the TTL could have run out.
- **Refused input.** `400 invalid_input` throws `InvalidInputError` (`field` names the offending field) and `413` throws `PayloadTooLargeError`. Neither is ever retried, because the same input fails again. Other `AlmError` statuses are unchanged.
- **Fencing writes.** `fence(key, fencingToken)` calls `POST fence` and returns the service's answer ([design.md](design.md#fencing-writes)): `{ key, fencingToken, valid: true, lease }` when a live lease with that token covers all of `key`, or `valid: false` with `problem` (`superseded`, `not_held` or `not_covering`), `currentToken` (the newest live token on an overlapping lease, when it differs) and `lease` (the lease the token belongs to, when it is live). A refusal is a result, not an exception. Compare `lease.agentId` with your own agent to tell your token from another agent's. The check is read-only, so it sends no nonce. Auth, retries, `429`, `400` and `413` work as for the other calls. Any workspace token may call it, so a downstream system can check the tokens writers send it.
  ```ts
  const check = await alm.fence(pathKey("src/api/user.ts"), fencingToken);
  if (!check.valid) throw new Error(`stale write: ${check.problem}`);
  ```
- **Path keys.** `pathKey("src/api/")` returns `path:src/api/`; any key is passed through unchanged, and the service validates it and decides overlap ([design.md](design.md#path-resources)).
- **Takeover and probes.** `takeover({ leaseId, probeConfirmedFree? })` returns the service's answer. Its `probe` says whether the service's own probe confirmed the resource free (`source: "server"`, with `verdict`, `latencyMs` and one `check` per probe) or the client asserted it (`source: "client"`). Where a probe covers the key, `probeConfirmedFree` is ignored and a probe that says busy or does not answer refuses the takeover (`probe_busy`, `probe_failed`). See [design.md](design.md#probes).
- **Escalation (issue 017).** `escalate(reason, { ttlMs?, etaAt?, nonce? })` is one attempt at the whole workspace, for a destructive operation; `granted`, `pending` (with `waitingOn`), `escalation_conflict` and `rank_violation` come back as results. `withEscalation(reason, fn, options)` does the rest: it asks again every `pollMs` (default 2 s) for up to `waitMs` (default 0) while the escalation is pending or another agent's is live, heartbeating so the pending escalation stays alive; then it runs `fn` like `withLease` (heartbeats, loss, release in `finally`). `fn`'s `fencingToken` is valid for writes to every key while the escalation is active. Giving up, or an abort while waiting, releases the pending escalation and rejects with `EscalationDeniedError` (its `result` is the last answer) or the abort reason. Hold no other lease when you call it. See [design.md](design.md#escalation).
  ```ts
  await alm.withEscalation("drop the legacy tables", ({ fencingToken }) => dropLegacyTables({ fence: fencingToken }), { waitMs: 5 * 60_000 });
  ```
- **Reachability.** `reachability(agentId?)` calls `GET reachability` and returns `{ serverTime, quietAfterMs, darkAfterMs, agents }`, each agent with its `state` (`active`, `quiet`, `dark` or `unseen`), `lastContactAt`, `via` and live `leases` ([design.md](design.md#reachability)). Every call the client makes with an agent token counts as that agent's contact, so `withLease`'s heartbeats keep it active. Use the view to decide whether to wait for a holder or try a takeover. It is information only: a dark agent's leases end only by release, expiry or takeover.
- **Token expiry.** Agent tokens expire 90 days after they are issued (admins may ask for another lifetime with `expiresInSeconds` on `POST agents` or `POST tokens`). Past that, every call gets `401`, the same as for a revoked token, and `withLease` treats it as a definite refusal. Ask an admin for a new token before the old one lapses; `GET tokens` shows each token's `expiresAt`. Tokens issued before expiry existed never expire.
- Admin helpers: `defineResource`, `registerAgent`, `revoke`, and for probes `defineProbe` (the first returns the workspace's probe `secret`, once), `listProbes`, `removeProbe`, `rotateProbeSecret`. Reads: `state`, `ledger`.

## CLI

### Install from a release tarball

Each release (a `v*` tag) attaches `agent-lock-manager-cli-<version>.tgz` to its GitHub Release. It holds the CLI built to plain JavaScript, has no dependencies and needs **Node 20 or newer**. No TypeScript, no clone.

```
# download the tarball from the Release page, then:
npm install -g ./agent-lock-manager-cli-<version>.tgz     # or: npm install ./agent-lock-manager-cli-<version>.tgz && npx alm ...
alm --version
export ALM_URL=https://<your-worker> ALM_WORKSPACE=my-repo ALM_TOKEN=alm_...
alm claim migrations --ttl 10m -- npm run migrate
```

It is not published to npm. To build one yourself: `npm run build:cli` writes `build/agent-lock-manager-cli-<version>.tgz` (`scripts/pack-cli.mjs`, `tsconfig.build.json`). The release workflow (`.github/workflows/release.yml`) refuses a tag that does not match the `version` in `package.json`.

### From a clone

Needs Node 22.18 or newer, which runs the TypeScript sources directly. The examples below use `npm run alm --`; with the tarball, type `alm` instead.

```
export ALM_URL=https://<your-worker> ALM_WORKSPACE=my-repo ALM_TOKEN=alm_...
# export ALM_TENANT=acme   # only for a workspace a tenant owns (docs/design.md, "Tenants")
npm run alm -- claim migrations --ttl 10m -- npm run migrate
```

| Command | What it does |
|---|---|
| `alm --version` | Prints the release version. Needs no URL or workspace. |
| `alm claim <key> [--ttl 10m] [--mode exclusive\|shared] [--purpose text] [--wait 30s] [--heartbeat 30s] -- <command...>` | Holds the lease while the command runs. Heartbeats in the background, releases afterwards, and exits with the command's exit code. |
| `alm claim <key> [options]` | One claim, no command. Prints the result. The lease lapses without heartbeats. |
| `alm heartbeat` | Refreshes your leases. |
| `alm release <leaseId>` | Releases one lease. |
| `alm takeover <leaseId> [--probe-confirmed-free]` | Asks for a takeover. Prints the result, and on stderr how the resource was confirmed free: by the service's probe (with its latency) or client-asserted. Where the workspace has a probe for the resource, the service asks it and ignores the flag. Elsewhere, only pass the flag if you checked that the resource is free. |
| `alm state`, `alm ledger [--since N]` | Print JSON. |
| `alm agents [<agentId>]` | Prints JSON: which agents are active, quiet, dark or unseen, their last contact and live leases. |
| `alm fence [<key> [<token>]]` | Asks whether a write to `<key>` may go ahead under `<token>`. Prints the result as JSON. Exits `0` when valid, `6` when refused, with the reason on stderr. |
| `alm escalate --reason text [--ttl 5m] [--wait 5m] [--heartbeat 30s] -- <command...>` | Escalates the whole workspace for a destructive operation (hold no other lease), waits up to `--wait` for other agents' leases to drain, runs the command once the escalation is active, then releases it. The command also sees `ALM_ESCALATION=1`, and its `ALM_FENCING_TOKEN` is valid for writes to every key. Giving up releases the pending escalation and exits `3`. |
| `alm escalate --reason text [--ttl 5m]` | One attempt, no command. Prints the result (`granted` or `pending`, exit `0`; a refusal, exit `3`). Release the escalation's lease when done. |

The wrapped command runs without a shell and sees `ALM_RESOURCE_KEY`, `ALM_LEASE_ID` and `ALM_FENCING_TOKEN`. If the lease is lost, the command gets SIGTERM. Ctrl-C and SIGTERM stop the command and release the lease.

Path keys work as is: `alm claim path:src/api/ -- ./refactor.sh`.

Inside `alm claim <key> -- <command>`, `alm fence` defaults the key to `ALM_RESOURCE_KEY` and the token to `ALM_FENCING_TOKEN`. With one argument, that argument is the key, so a script holding `path:src/api/` can check a single file before writing it:

```
alm claim path:src/api/ -- sh -c 'alm fence path:src/api/user.ts && ./write-user.sh'
```

Exit codes: the wrapped command's own code; `1` error; `2` usage; `3` lease not granted (held, rank violation, unknown resource, denied takeover, escalation not granted); `4` lease lost while the command ran; `5` rate limited (the service kept answering 429 after the client's waits; try again later); `6` fence refused (`alm fence`: superseded, not held or not covering); `130` interrupted.

In PowerShell, a bare `--` passed to a function or script is dropped before the program sees it. If `alm` is a PowerShell function (as in the demo, [demo.md](demo.md)), quote it: `alm claim migrations '--' npm run migrate`. Calling `node src/client/bin.ts` directly keeps a bare `--`.

Refused input (`invalid input in <field>: ...`) and an oversized request (`request too large: ...`) exit `1` with that message on stderr.
