# Client and CLI

A typed TypeScript client and an `alm` command line for scripts, CI jobs and agents that prefer HTTP to MCP (issue 012). Both only call the REST API in [README](../README.md#api-v01). They hold no coordination rules: ranking, conflicts, takeover, expiry and every timestamp come from the service.

Code: `src/client/client.ts` (the library, portable `fetch` code), `src/client/cli.ts` (command logic with injected I/O), `src/client/doctor.ts` (`alm doctor`), `src/client/hook.ts` (the Claude Code hook) and `src/client/bin.ts` (the Node entry point).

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
- `withLease(key, fn, options)` claims the key, runs `fn` while heartbeating in the background, and releases in `finally`. That is also so if the agent held the key before: the claim refreshed that lease, and it is over afterwards.
  - **Fencing.** `fn` receives the lease's `fencingToken`. Send it with writes to any downstream system that rejects stale tokens.
  - **Heartbeats.** One every third of the lease TTL, at most every 60 s (`heartbeatIntervalMs` overrides). They refresh all of the agent's leases, as the API does.
  - **Lease lost.** If a heartbeat shows the lease is gone (expired, taken over, token revoked), or heartbeats keep failing for longer than the TTL, the `signal` given to `fn` aborts and `withLease` rejects with `LeaseLostError`, even if `fn` returned: what it did may no longer have been protected. Stop work when the signal aborts. This is only a local "stop working" rule. The service decides who holds a lease.
  - **Waiting.** By default a held resource rejects with `LeaseDeniedError` (its `result` is the service's answer). `waitMs` and `pollMs` retry a conflict until granted or out of time, with a fresh nonce for each attempt, and [declare a wait](#waiting-for-a-held-key) while they do. Rank violations, `upgrade_conflict` and other refusals are never retried: release what you hold first.
  - **Errors.** If `fn` throws, that error is rethrown after the release. A failed release is reported only when `fn` succeeded. A `signal` option aborts waiting and `fn`'s signal.
- **Waiting without `withLease`.** `claimAndWait(key, options)` is the same waiting, and returns the last answer instead of throwing. See [Waiting for a held key](#waiting-for-a-held-key).
- **Nonces and retries.** `claim`, `takeover` and `escalate` get a nonce automatically. A network error or a `502`/`503`/`504` is retried (3 times, doubling from 200 ms) with the **same** nonce, so the service returns the original answer instead of acting twice. Pass your own `nonce` to retry across process restarts. Other errors are not retried.
- **Rate limits.** On `429` the client waits for the service's `retryAfterMs` (or the `Retry-After` header), at most `maxRetryAfterMs` (default 30 s), and retries with the **same** nonce and body, up to `rateLimitRetries` times (default 3). This budget is separate from the network retries. The wait honours the call's abort `signal`. If the limit still holds, the call throws `RateLimitedError` (an `AlmError`; `scope` and `retryAfterMs` carry the service's hint). Inside `withLease`, a `429` on a heartbeat is not a refusal about the lease: it is treated like a network error, so the lease is declared lost only once the TTL could have run out.
- **Refused input.** `400 invalid_input` throws `InvalidInputError` (`field` names the offending field) and `413` throws `PayloadTooLargeError`. Neither is ever retried, because the same input fails again. Other `AlmError` statuses are unchanged.
- **Fencing writes.** `fence(key, fencingToken)` calls `POST fence` and returns the service's answer ([design.md](design.md#fencing-writes)): `{ key, fencingToken, valid: true, lease }` when a live lease with that token covers all of `key`, or `valid: false` with `problem` (`superseded`, `not_held` or `not_covering`), `currentToken` (the newest live token on an overlapping lease, when it differs) and `lease` (the lease the token belongs to, when it is live). A refusal is a result, not an exception. Compare `lease.agentId` with your own agent to tell your token from another agent's. The check is read-only, so it sends no nonce. Auth, retries, `429`, `400` and `413` work as for the other calls. Any workspace token may call it, so a downstream system can check the tokens writers send it.
  ```ts
  const check = await alm.fence(pathKey("src/api/user.ts"), fencingToken);
  if (!check.valid) throw new Error(`stale write: ${check.problem}`);
  ```
- **Reporting a refused write (issue 130).** A resource that refuses a write can say so, and people see it on the dashboard. `reportRefusedWrite({ key, fencingToken, reason, attemptedBy?, nonce? })` calls `POST write-refused` with the resource's **own** agent token. Give the token as the writer presented it, or `null` if it presented none. `reason` is `missing_token`, `expired_lease`, `stale_token`, `conflicting_exclusive_lease` or `other`. The service sets the time and answers `{ id, reportedAt, finding, confidence, contradicted? }`: what its records say about the token, and how far it can confirm the report ([design.md](design.md#refused-writes)). A report changes no lease, and is not contact. A nonce is generated, and a retry with the same one is recorded once.
  ```ts
  // In the resource, for each write it receives with `presented`, the writer's token (or null):
  const check = presented === null ? null : await alm.fence(key, presented);
  if (!check?.valid) {
    const reason = presented === null ? "missing_token" : check?.problem === "superseded" ? "stale_token" : "other";
    await alm.reportRefusedWrite({ key, fencingToken: presented, reason }).catch(() => {}); // refuse the write even if the report fails
    throw new Error("write refused");
  }
  ```
  - **There is no field for content.** An unknown field is refused, and a key must not carry content either: name the file or resource, never what was being written.
  - **Trusted resources.** Reports are `unverified` unless an admin registered the resource as trusted: `registerAgent("orders-db", { resource: "trusted" })`. It cannot be added to an agent later. Even `verified` is about the token: ALM did not see the write.
  - **Reading them.** `refusedWrites({ limit?, before? })` calls `GET write-refused` and returns `{ reports, nextBefore? }`, newest first, at most 500 at a time (default 100). Each names the lease that was current when the report arrived. The reply to the reporter never does.
- **Path keys.** `pathKey("src/api/")` returns `path:src/api/`; any key is passed through unchanged, and the service validates it and decides overlap ([design.md](design.md#path-resources)).
- **Several keys at once (issue 096).** `claimBatch(keys, options)` calls `POST claim/batch`. Give the keys in any order: the service sorts them into its [acquisition order](#acquisition-order) and grants all or none. `granted` carries `leases`, one per key in acquisition order, each with its own fencing token. A refusal is the single-claim result for the first key that failed (`conflict` with `holders`, `rank_violation`, `unknown_resource`, ...) plus `failedKey` and `order`. Nothing new is held and leases you already held are unchanged, so retry the whole batch, or let `claimBatchAndWait` do it ([waiting](#waiting-for-a-held-key)). Keys you already hold are refreshed, as `claim` does; anything else you hold must sort before the batch. One `mode`, `ttlMs` and `purpose` apply to every key, at most 100 keys. `sortKeys(keys)` calls `POST sort` and returns `{ order, invalid }`: the keys in acquisition order, each once with its rank, and the keys that cannot be claimed. Both use the service's comparator: the client never compares keys itself.
  ```ts
  const r = await alm.claimBatch([pathKey("README.md"), pathKey("docs/design.md"), pathKey("src/index.ts")], { ttlMs: 2 * 3_600_000, purpose: "release notes" });
  if (r.status !== "granted") throw new Error(`nothing claimed: ${r.status}`);
  ```
- **Takeover and probes.** `takeover({ leaseId, probeConfirmedFree? })` returns the service's answer. Its `probe` says whether the service's own probe confirmed the resource free (`source: "server"`, with `verdict`, `latencyMs` and one `check` per probe) or the client asserted it (`source: "client"`). Where a probe covers the key, `probeConfirmedFree` is ignored and a probe that says busy or does not answer refuses the takeover (`probe_busy`, `probe_failed`). See [design.md](design.md#probes).
- **Escalation (issue 017).** `escalate(reason, { ttlMs?, etaMs?, nonce? })` is one attempt at the whole workspace, for a destructive operation; `granted`, `pending` (with `waitingOn`), `escalation_conflict` and `rank_violation` come back as results. `withEscalation(reason, fn, options)` does the rest: it asks again every `pollMs` (default 2 s) for up to `waitMs` (default 0) while the escalation is pending or another agent's is live, heartbeating so the pending escalation stays alive; then it runs `fn` like `withLease` (heartbeats, loss, release in `finally`). `fn`'s `fencingToken` is valid for writes to every key while the escalation is active. Giving up, or an abort while waiting, releases the pending escalation and rejects with `EscalationDeniedError` (its `result` is the last answer) or the abort reason. Hold no other lease when you call it. See [design.md](design.md#escalation).
  ```ts
  await alm.withEscalation("drop the legacy tables", ({ fencingToken }) => dropLegacyTables({ fence: fencingToken }), { waitMs: 5 * 60_000 });
  ```
- **Finish times (issue 014).** `etaMs` on `claim`, `claimBatch`, `claimAndWait`, `withLease` and the escalation calls says how much longer you expect to need, counted from the grant. `heartbeat(etaMs)` changes it, for every lease you hold; the heartbeats that `withLease` sends keep it as it is. An estimate that the service cannot use fails a claim or an escalation (`InvalidInputError`), but never a heartbeat: the leases come back refreshed, with the earlier estimate and `etaIgnored: { field, message }`. The estimate is for others and never ends your lease. Agents that are refused read each holder's `etaInMs` (negative: overdue) and `heldMs` in `holders`. The service stamps the time, and refuses `etaAt`. A service without this feature ignores `etaMs`. See [design.md](design.md#finish-times).
- **Signed grants.** `grant({ leaseId, resource, epoch })` returns a grant that a resource can check by itself, or `denied` with a `reason`. `epoch` is what the resource says its current one is. Ask again after a heartbeat to renew it. `not_owner` means the lease is over: stop working. See [design.md](design.md#signed-grants).
- **Reachability.** `reachability(agentId?)` calls `GET reachability` and returns `{ serverTime, quietAfterMs, darkAfterMs, agents }`, each agent with its `state` (`active`, `quiet`, `dark`, `unseen` or `signed_off`), `lastContactAt`, `via` and live `leases` ([design.md](design.md#reachability)). Every call the client makes with an agent token counts as that agent's contact, so `withLease`'s heartbeats keep it active. Use the view to decide whether to wait for a holder or try a takeover. It is information only: a dark agent's leases end only by release, expiry or takeover.
- **Signing off (issue 148).** `signOff({ releaseLeaseIds? })` calls `POST sign-off`: this agent is done for now. Make it the last call. It ends the agent's waits, and the agent is no longer shown as gone dark. If the agent holds a lease that is not named, the result is `holding` with `leases` and nothing changed; otherwise `signed_off` with `released`. Any later call with the same token, a read included, brings the agent back, so nothing is lost by signing off too early ([design.md](design.md#reachability)).
- **Token expiry.** Agent tokens expire 90 days after they are issued (admins may ask for another lifetime with `expiresInSeconds` on `POST agents` or `POST tokens`). Past that, every call gets `401`, the same as for a revoked token, and `withLease` treats it as a definite refusal. Ask an admin for a new token before the old one lapses; `GET tokens` shows each token's `expiresAt`. Tokens issued before expiry existed never expire.
- **Pilot metrics (issue 087).** `metrics(days?)` calls `GET metrics` and returns totals and calendar weeks for the last `days` UTC days (default 7, at most 90). It needs a workspace admin's, tenant administrator's or (default tenant) operator token: an agent token gets `403`. What each number means: [pilot/metrics.md](pilot/metrics.md).
- Admin helpers: `defineResource` (throws `AlmError` with code `resource_held` if it would [change the rank of a held resource](design.md#changing-a-rank)), `registerAgent`, `revoke`, and for probes `defineProbe` (the first returns the workspace's probe `secret`, once), `listProbes`, `removeProbe`, `rotateProbeSecret`, and for signed grants `defineGrantTarget` (a new one returns its signing `secret`, once), `listGrantTargets`, `removeGrantTarget`, `issueGrantKey`, `activateGrantKey`. Reads: `state`, `ledger`.

## Waiting for a held key

`withLease`, `claimAndWait` or `claimBatchAndWait` with `waitMs`, and `alm claim <key> --wait 20m`, say that the agent is waiting ([design.md](design.md#waiting-agents)). That gives it a place in line ([the queue](design.md#the-queue)): when the key is freed, it is kept for the agent that has waited longest, which gets it at its next attempt. The holder sees the wait in `state`, and where the workspace has an address for notices a person may be told.

- **Every attempt declares it,** with `pingAfterMs` (`--ping-after 2m`): how long the agent may be kept waiting before a person is told, from 30 s to 24 h. That also goes for an agent that is only behind others in line: the message names who holds what those wait for, or says for whom the key is kept. A person is told once about a blockage, not once for each agent. Left out, the workspace's setting applies (5 minutes by default). Without `waitMs` or `--wait` nothing is declared, and the claim has no place: everyone who waits goes first.
- **A `conflict` can have no `holders`.** Then nobody has the key, and it is kept for the first in `ahead`. You do not have it either. `alm` says `free, but kept for <agent>, which has waited 3m for <key>`. `wait.place` is your own place: 1 goes next. It is absent if an administrator has turned the queue off ([onboarding](onboarding.md#5-tenant-administrator-settings-agents-and-tokens)).
- **When you may be served.** `wait.estimate` is worked out from what the holders said about when they will be done ([the rule](design.md#how-long-a-wait-may-take)): `inMs` from now, and with `notBefore` that is the earliest, since those ahead do not say how long they will need. `unknown` says why there is no time: `no_finish_time`, `overdue` or `others_first`. It is a hint that promises nothing. `onWaiting(wait)` is called for every refusal that has the wait on record. `alm` writes one line to stderr when your place changes, such as `alm: waiting for <key>: place 2 in line, not before about 12m from now`.
- **To see the whole line,** use `alm line`, or `waits` and `kept` in `state()` ([fields](design.md#the-line-as-shown)). What is `kept` is not refused to everybody: with `shareable`, a shared claim can get it.
- **Keep `pollMs` under 2 minutes.** An agent that has not asked for 2 minutes is passed over until it asks again. The default is 2 seconds.
- **It is withdrawn** when the time is up, on Ctrl-C or SIGTERM (an aborted `signal`), when a later attempt is refused for another reason, and on an error. A grant ends it by itself.
- **A withdrawal that fails changes nothing.** The result, the output and the exit code are the same, and the wait lapses 7 minutes after the last attempt. A withdrawal is given 3 s.
- **On an interruption** an attempt already sent has 2 s to answer, so that there is a wait to withdraw. The leases it newly grants are released. One that the agent held before stays, in the mode of the claim, because another part of the agent may be working under it. A service older than this rule does not say which are new; then none is released, and a new one lapses by itself. v0.1.0 of `alm` and the client can still release a lease that the agent already held if a wait is interrupted just as the claim is granted; updating fixes it. If there is no answer, a wait that the service did record lapses by itself.
- **Being told.** `onNotified` is called once when the service says that a person was notified. The CLI writes `alm: a person was notified about what is blocking <key>` to stderr, once. It learns of it from a refused attempt, so a message delivered just before the grant goes unmentioned. stdout and exit codes are the same as without a wait; interrupted while waiting, `alm` exits `1`.
- **Not on record.** The service may answer a claim but not record its wait: too many are open, or it had a fault ([limits](design.md#waiting-limits)). `onNotRecorded` is called once with the reason, and the CLI writes one line to stderr: `alm: your wait for <key> is not on record, so it has no place in line, and nobody sees it or is told: <why>. ...`. Asking goes on, and the wait is recorded once there is room.
- **One wait per agent, mode and set of keys.** Two processes with the same token waiting for the same key share it. When one gives up, it withdraws it, and the other's next attempt starts a new one, at the end of the line, and its `pingAfterMs` counts from then.
- **Several keys.** `claimBatchAndWait(keys, options)` and `alm claim <key> <key>... --wait 20m` ask for the whole set each time, all or none, with one wait for all of it. Nothing is held until everything is granted. `state()` shows the wait with `keys`, and with `key`, the one that was refused at the last attempt.
- **By hand.** `claim(key, { wait: { pingAfterMs } })` or `claimBatch(keys, { wait: {} })` is one attempt that declares a wait; its `conflict` carries `wait` (`id`, `since`, `lapsesAt`, `place`, `estimate`, `pingAt`, `notifiedAt`, or `notRecorded`). A grant for only some of its keys uses the place up. Ask again about once a minute, a heartbeat does not keep it, and call `withdrawWait(wait.id)` when you stop. `state()` lists `waits`, each with `blockedBy`, the leases in its way.
- **An older service** ignores the field, or ignores it for several keys. The client waits as before and has nothing to withdraw. One without the queue sends no `place` and no `ahead`: whoever claims first gets the key. One without estimates sends no `estimate`, and `alm line` then shows the waits without what is missing.

## Acquisition order

The ranked rule (claim only what sorts after everything you hold) uses one order, `compareOrder` in `src/core/engine.ts`:

1. Lower rank first. Every path key has rank `pathRank` (0 by default); named resources have the rank they were defined with.
2. Within a rank, path keys compare **segment by segment** (split on `/`), so a directory comes just before its contents: `src/` < `src/a.ts` < `src-old/`.
3. Segments compare as strings after normalizing to NFC. Case follows the workspace's `pathCase` setting: `sensitive` (the default) compares as is, so ASCII uppercase sorts before lowercase; `insensitive` folds case first.
4. Other keys compare as plain strings.

A plain string sort of whole keys gets two common cases wrong:

| Keys | Plain sort | ALM's order |
|---|---|---|
| `path:README.md`, `path:docs/design.md` | `README.md` first (`R` < `d`) | `docs/design.md` first in an `insensitive` workspace (`docs` < `readme.md`); `README.md` first in a `sensitive` one |
| `path:tests/runtime-operator/y`, `path:tests/runtime/x` | `tests/runtime-operator/y` first (`-` < `/`) | `tests/runtime/x` first in every workspace: the segment `runtime` comes before `runtime-operator` |

Claiming one key at a time in a plain-sorted order gets `rank_violation`; its `message` names the key that should have come first. Don't sort keys yourself. Claim the set with `claimBatch`, `alm claim` with several keys, or the MCP tool `claim_batch`, all of which sort on the service, or ask for the order with `sortKeys` or `alm sort`.

## CLI

### Install from a release tarball

Each release (a `v*` tag) attaches `agent-lock-manager-cli-<version>.tgz` to its GitHub Release. It holds the CLI built to plain JavaScript, has no dependencies and needs **Node 20 or newer**. No TypeScript, no clone.

```
V=0.1.0     # a version from https://github.com/HapkidoNinja/AgentLockManager/releases
npm install -g https://github.com/HapkidoNinja/AgentLockManager/releases/download/v$V/agent-lock-manager-cli-$V.tgz
alm --version
export ALM_URL=https://<your-worker> ALM_WORKSPACE=my-repo ALM_TOKEN=alm_...
alm claim migrations --ttl 10m -- npm run migrate
```

On Windows, npm scripts need `-- cmd /c npm run migrate` (in Git Bash, `cmd //c`), and PowerShell needs the separator quoted: `'--'` ([why](onboarding.md#10-first-claim-and-release)).

It is not published to npm. To build one yourself, run `npm run build:cli`: it writes `build/agent-lock-manager-cli-<version>.tgz` (`scripts/pack-cli.mjs`, `tsconfig.build.json`). To check a tarball:

```
node scripts/smoke-cli.mjs build/agent-lock-manager-cli-<version>.tgz          # against a local stand-in for the service
node scripts/smoke-cli.mjs build/agent-lock-manager-cli-<version>.tgz --live   # against ALM_URL, ALM_WORKSPACE, ALM_TOKEN (and ALM_TENANT)
```

It installs the tarball in an empty folder, checks that it holds exactly the expected files and no secrets, email addresses or local paths, then claims a key through the installed `alm` and releases it. `--live` uses one random key under `path:.alm-smoke/`.

### Publish a release

Pushing a `v*` tag publishes; nothing else does. From an up-to-date `main` with green CI:

1. The tag must match `version` in `package.json`. For a new version, run `npm version <version> --no-git-tag-version`, and merge that change first.
2. Tag and push:
   ```
   git switch main && git pull --ff-only
   git tag v<version> && git push origin v<version>
   ```
3. The release workflow (`.github/workflows/release.yml`) refuses a tag that does not match, runs the tests, builds the tarball once, runs it on Linux, macOS and Windows with Node 20 and 24 (`cli-package.yml`), and only then creates the GitHub Release with that same tarball.
4. Check the published file: `gh release download v<version> --pattern '*.tgz'`, then `node scripts/smoke-cli.mjs <file> --live` with a staging agent token.
5. Check it as a new user gets it: run the workflow **Release check** by hand (Actions, or `gh workflow run release-check.yml -f version=<version>`). On fresh Linux, macOS and Windows machines with Node 20 and no clone, it installs the file from the release address and runs `alm --version`, `alm help` and both Claude Code hooks. It needs no secrets.

If the workflow fails, no Release exists. Fix `main`, delete the tag (`git push origin :v<version>` and `git tag -d v<version>`) and tag again. Once a Release exists, don't move its tag: release a new version.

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
| `alm claim <key> [--ttl 10m] [--eta 25m] [--mode exclusive\|shared] [--purpose text] [--wait 30s [--ping-after 2m]] [--heartbeat 30s] -- <command...>` | Holds the lease while the command runs. Heartbeats in the background, releases afterwards, and exits with the command's exit code. With `--wait`, a held key is [waited for](#waiting-for-a-held-key). `--eta` is how much longer you expect to need: an estimate for agents that wait for you, which never ends the lease. A refusal shows the holder's. |
| `alm claim <key> [options]` | One claim, no command. Prints the result. With `--wait`, it asks until granted or out of time and prints the last result. The lease lapses without heartbeats. |
| `alm claim <key> <key>... [--ttl 10m] [--eta 25m] [--mode exclusive\|shared] [--purpose text] [--wait 30s [--ping-after 2m]]` | Several keys, no command: one batch claim. The service sorts the keys and grants all or none. Prints the result. With `--wait`, it asks for them all until granted or out of time ([waiting](#waiting-for-a-held-key)). On a refusal nothing is held: exit `3`, with the failed key and the reason (such as its holder) on stderr. Release each lease when done. With `-- <command>`, give one key. |
| `alm sort <key>...` | Prints the keys in the service's [acquisition order](#acquisition-order), one per line. Keys that cannot be claimed go to stderr, with exit `1`. Claims nothing. |
| `alm heartbeat [--eta 10m]` | Refreshes your leases. With `--eta`, sets how much longer you expect to need, for all of them. An `--eta` that cannot be used is ignored: the leases are refreshed, a note goes to stderr, and the exit code is `0`. |
| `alm release <leaseId>` | Releases one lease. |
| `alm takeover <leaseId> [--probe-confirmed-free]` | Asks for a takeover. Prints the result, and on stderr how the resource was confirmed free: by the service's probe (with its latency) or client-asserted. Where the workspace has a probe for the resource, the service asks it and ignores the flag. Elsewhere, only pass the flag if you checked that the resource is free. |
| `alm line` | Lists the agents that wait, one per line, in the order in which they go: place, keys, how long each has waited, what is in its way, and [when it may be served](design.md#how-long-a-wait-may-take) or why that is not known. Then what is free but kept, for whom and for how long, and whether others can share it or may still get it first. |
| `alm state`, `alm ledger [--since N]` | Print JSON. In all JSON that `alm` prints, characters that people cannot see are escaped, such as `\u00ad`; the values stay the same. In messages on stderr and in the lines of `alm doctor` they show as codes, such as `<U+00AD>`. |
| `alm agents [<agentId>]` | Prints JSON: which agents are active, quiet, dark, unseen or signed off, their last contact and live leases. |
| `alm sign-off [<leaseId>...]` | This agent is done for now: ends its waits, and it is not shown as gone dark. Releases the leases named. While it holds any other, nothing changes: it prints them and exits `1`. |
| `alm metrics [--days N]` | Prints the [pilot metrics](pilot/metrics.md) as JSON: per calendar week and in total, for the last `N` UTC days (default 7, at most 90). Needs an admin token in `ALM_TOKEN`; an agent token is refused (exit `1`). |
| `alm fence [<key> [<token>]]` | Asks whether a write to `<key>` may go ahead under `<token>`. Prints the result as JSON. Exits `0` when valid, `6` when refused, with the reason on stderr. |
| `alm report-refused <key> --reason <code> (--fencing-token N \| --no-token) [--attempted-by agentId] [--nonce id]` | For a resource that refused a write: reports it, with the token the writer presented. Prints what the service found as JSON. `ALM_FENCING_TOKEN` is not used, because it is this process's own token. |
| `alm refused-writes [--limit N] [--before SEQ]` | Prints the reports as JSON, newest first. |
| `alm escalate --reason text [--ttl 5m] [--eta 2m] [--wait 5m] [--heartbeat 30s] -- <command...>` | Escalates the whole workspace for a destructive operation (hold no other lease), waits up to `--wait` for other agents' leases to drain, runs the command once the escalation is active, then releases it. The command also sees `ALM_ESCALATION=1`, and its `ALM_FENCING_TOKEN` is valid for writes to every key. Giving up releases the pending escalation and exits `3`. |
| `alm escalate --reason text [--ttl 5m] [--eta 2m]` | One attempt, no command. Prints the result (`granted` or `pending`, exit `0`; a refusal, exit `3`). Release the escalation's lease when done. |
| `alm doctor [--json]` | Checks the whole setup and claims and releases a canary key. One line per check; exits `1` if any check fails. See [alm doctor](#alm-doctor). |
| `alm hook pretooluse` | The Claude Code `PreToolUse` hook. Reads the tool call on stdin; exits `0` only under a held lease, `2` otherwise. See [Claude Code hook](#claude-code-hook-fail-closed). |
| `alm hook sessionend` | The Claude Code `SessionEnd` hook: signs off if no lease is held. Always exits `0`. See [Signing off when a session ends](#signing-off-when-a-session-ends). |

The wrapped command runs without a shell and sees `ALM_RESOURCE_KEY`, `ALM_LEASE_ID` and `ALM_FENCING_TOKEN`. If the lease is lost, the command gets SIGTERM. Ctrl-C and SIGTERM stop the command and release the lease.

Path keys work as is: `alm claim path:src/api/ -- ./refactor.sh`.

Inside `alm claim <key> -- <command>`, `alm fence` defaults the key to `ALM_RESOURCE_KEY` and the token to `ALM_FENCING_TOKEN`. With one argument, that argument is the key, so a script holding `path:src/api/` can check a single file before writing it:

```
alm claim path:src/api/ -- sh -c 'alm fence path:src/api/user.ts && ./write-user.sh'
```

Exit codes: the wrapped command's own code; `1` error (and `alm doctor` with a failed check); `2` from `alm hook pretooluse` means "block"; `2` usage; `3` lease not granted (held, rank violation, unknown resource, denied takeover, escalation not granted); `4` lease lost while the command ran; `5` rate limited (the service kept answering 429 after the client's waits; try again later); `6` fence refused (`alm fence`: superseded, not held or not covering); `130` interrupted.

In PowerShell, a bare `--` passed to a function or script is dropped before the program sees it. If `alm` is a PowerShell function (as in the demo, [demo.md](demo.md)), quote it: `alm claim migrations '--' npm run migrate`. Calling `node src/client/bin.ts` directly keeps a bare `--`.

Refused input (`invalid input in <field>: ...`) and an oversized request (`request too large: ...`) exit `1` with that message on stderr.

## alm doctor

Run it after setting `ALM_URL`, `ALM_WORKSPACE`, `ALM_TOKEN` (and `ALM_TENANT` for a tenant's workspace), and whenever something does not work. Code: `src/client/doctor.ts`.

```
$ alm doctor
ok    url       https://alm.example.workers.dev answers as Agent Lock Manager 0.1.0.
ok    tls       https, certificate accepted.
ok    workspace workspace my-repo: pathCase sensitive, mergeGate off.
FAIL  token     ALM_TOKEN is an admin token, not an agent token: it cannot claim or hold leases. Fix: Register an agent (POST agents) and use that agent's token; keep admin tokens out of agent sessions.
ok    mcp       https://alm.example.workers.dev/mcp/my-repo lists the coordination tools.
ok    github    the GitHub App is configured on this deployment. ...
skip  canary    needs an agent token
alm doctor: 1 check(s) failed.
```

| Check | What it does | Fails when |
|---|---|---|
| `url` | `GET /health` | `ALM_URL` is unset, not a URL, has a path (`/mcp/...`, `/v1/...`), cannot be reached, or is not the service. |
| `tls` | The scheme and the handshake | The certificate is refused, or `ALM_URL` is plain `http` to a host other than localhost (the token is then never sent). Open mode (no `API_TOKEN` on the deployment) fails too, and only warns on localhost. |
| `workspace` | `GET settings` | `ALM_WORKSPACE` or `ALM_TENANT` is malformed, the deployment is hosted and `ALM_TENANT` is unset (404), or the tenant is suspended. |
| `token` | Its prefix, then `GET settings` and `POST heartbeat` | `ALM_TOKEN` is unset, is the operator secret or a tenant administrator's credential, is refused (unknown, revoked, expired, or another workspace's: the service gives the same `401` for each, so the line names all four), or is an admin token rather than an agent token. |
| `mcp` | `tools/list` on `/mcp/[<tenant>/]<workspace>` with the token | The endpoint is missing, refuses the token, or lists no tools. |
| `github` | `GET /github/webhook` (`405` when the GitHub App is configured, `404` when not) and the workspace's settings | The App is missing and the workspace relies on the merge check (`mergeGate` set to `required`, or `requireGithubBinding` on). Otherwise a missing App is a warning. An agent token cannot read its own `meta.github` binding, so the line reminds you to have it set, and warns when `requireGithubBinding` is on ([github-app.md](github-app.md)). |
| `canary` | Claims `path:~alm-doctor/<uuid>` (exclusive, 60 s) and releases it | The claim or the release fails. While the agent holds a key that sorts after the canary (ranked rule) or the workspace is escalated, it warns instead. |

Each failure is one line that names the problem and ends with `Fix:`. A check that depends on a failed one is skipped. Warnings do not change the exit code. `--json` prints `{ checks, failed }`. The heartbeat refreshes any leases the agent holds; nothing else changes.

## Claude Code hook (fail closed)

The MCP tools and `alm claim` are **advisory**: an agent that never claims, or ignores a `conflict`, can still edit the file. For Claude Code, `alm hook pretooluse` turns the lease into a guard on the editor itself. Claude Code runs it before each `Edit`, `Write`, `MultiEdit` and `NotebookEdit` call (`src/client/hook.ts`):

- It **lets the edit through** (exit `0`, no output, so Claude Code's own permission checks still apply) only if this agent holds a live **exclusive** lease whose `path:` key covers the file: the exact file (`path:src/api/user.ts`), a directory above it (`path:src/api/`) or a glob (`path:src/**/*.ts`). Coverage uses the service's own path rules (`src/core/paths.ts`): NFC, file names taken literally, and the workspace's `pathCase` setting. A live workspace escalation the agent holds covers every file.
- It **blocks** (exit `2`) in every other case, and the reason, on stderr, is shown to the agent: no covering lease (it names the key to claim, or a folder if the file's path has characters that people cannot see, since no key may have them), only a shared lease, a file outside the project, a missing setting, a refused or revoked token, any service error, no answer within `ALM_HOOK_TIMEOUT` (default 3000 ms), unreadable input, or a crash.
- It makes **one request**, `POST heartbeat`: the only call that returns the token's own agent's leases. It also refreshes them, which is right for an agent that is editing; an expired or taken-over lease is not revived. A second request (`GET settings`) is made only when a lease matches the file once case is ignored.

Paths: the file is made relative to `ALM_PROJECT_ROOT`, else `CLAUDE_PROJECT_DIR` (Claude Code sets it for hooks), else the call's `cwd`. Lease keys are relative to the same root, normally the repository root. Windows paths are handled. A file outside the root is blocked unless `ALM_HOOK_OUTSIDE=allow`.

### Setup

1. Install the CLI from the release tarball (see [Install from a release tarball](#install-from-a-release-tarball)), so `alm` is on the `PATH` Claude Code runs hooks with. From a clone, use `node <clone>/src/client/bin.ts hook pretooluse` as the command instead.
2. Set `ALM_URL`, `ALM_WORKSPACE`, `ALM_TOKEN` (this agent's token) and, for a tenant's workspace, `ALM_TENANT` in the environment you start Claude Code from. Hooks inherit Claude Code's environment. Keep the token out of settings files you commit.
3. Run `alm doctor` in that environment. Fix everything it fails.
4. Add the hook to the project's `.claude/settings.json` (or `.claude/settings.local.json` to keep it to yourself):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit|NotebookEdit",
        "hooks": [
          { "type": "command", "command": "alm hook pretooluse", "timeout": 10, "onFailure": "block" }
        ]
      }
    ]
  }
}
```

`"onFailure": "block"` matters. By default Claude Code lets a tool call through when a hook fails to start (for example `alm` is not on the `PATH`), exits with a code other than `0` or `2`, or times out. With `"block"`, each of those blocks the call as exit `2` does. It needs Claude Code v2.1.295 or newer; on an older version, a hook that cannot start fails open. The hook itself answers within `ALM_HOOK_TIMEOUT`, well inside the `timeout` above, and turns its own crashes into exit `2`. See the [hooks reference](https://code.claude.com/docs/en/hooks) ("Exit code 2", "Block the action when a hook fails").

Then, in Claude Code, claim before editing (MCP `claim` with `path:src/api/`, or `claim_batch` for several files at once, mode `exclusive`), and release when done. An edit without a lease is blocked with a message that says what to claim.

### What the hook does not cover

- Only the matched tools. `Bash` and other tools that change files (`sed -i`, `git checkout`, a script) are not checked: the hook cannot tell which files a command touches. Restrict them with Claude Code's permission rules. The merge check ([github-app.md](github-app.md)) looks at what reaches a pull request; it is advisory.
- It guards one editor for one agent. The service decides who holds what; the hook only asks.

### Signing off when a session ends

An agent whose window is closed goes quiet and then dark, exactly like one that crashed. `alm hook sessionend` tells them apart: Claude Code runs it when a session ends, and it signs the agent off. Add it next to the hook above:

```json
{
  "hooks": {
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "alm hook sessionend", "timeout": 5 }] }
    ]
  }
}
```

Give it no `matcher`. The hook reads the reason itself: after `clear` and `resume` the same window works on, so it does nothing. On every other reason it signs off, `other` included, which is what closing the window gives. Keep the `timeout`: without one, Claude Code allows 1.5 seconds, which starting the program can use up on a busy machine.

- **It never holds up or fails the end of a session.** The hook starts a second process that sends the sign-off, and exits `0` at once, whatever the network does. If it cannot start it, for example because a setting is missing, it says why in one line on stderr.
- **The second process** makes one request, without a retry, and is gone after 5 seconds at most. It opens no window and prints nothing, so a refused token or an unreachable service shows only as an agent that is not signed off. To see the reason, run `alm sign-off` yourself. The token is passed in the environment, not on the command line.
- **Opening the session again at once is safe.** The sign-off may then arrive late, up to 5 seconds after the window closed. It never frees a lease. If the agent holds none, it shows as signed off and its waits end, until its next call.
- **It releases nothing.** An agent that still holds a lease is not signed off. Its work may be unfinished, and the window may be opened again to go on. The lease ends as it always does, by release, expiry or takeover.
- **It is the second line, not the first.** Tell your agents to sign off themselves as their last call (MCP `sign_off`, or `alm sign-off`). A window that stays open for days after the work is done runs no hook.
- **What cannot sign off:** a killed process, a lost connection, a machine that was switched off. Such an agent still goes dark. Whether to remove it is for the workspace's administrator to decide ([runbook](runbooks/agent-revocation.md)).
- **One agent for each window.** Two windows that share a token are one agent to the service. Closing one signs both off and ends the waits of the other, until its next call.
- **Any later call brings the agent back**, a read with its token included. To look at the state without doing that, use the dashboard with an administrator's token.

### Cursor: advisory only

Claude Code is the only editor the hook enforces in. Cursor can use the MCP tools ([mcp.md](mcp.md#cursor)), but nothing stops a Cursor agent from editing a file it has not claimed. Treat leases taken from Cursor as coordination hints. At the repository, the merge check ([github-app.md](github-app.md)) is a further guard; it is advisory too.
