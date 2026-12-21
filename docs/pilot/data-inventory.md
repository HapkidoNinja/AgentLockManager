# Data inventory

Every field the hosted service stores or logs, how long it is kept, and what deletes it. It was read from the code at commit `8605718` (2026-12-21); file and line references are to that commit, except the pilot metrics parts of rows W6, W7 and W9, which were added from commit `a0025e6`. The [privacy notice](privacy.md) and the [DPA](dpa.md) are built from it and use the same row ids (W1, R1, ...).

**Keep it current.** A change that adds a table, a stored field or a log line updates this file and the matching row of the privacy notice.

## Is source code stored?

**No table or log has a field for source code, and nothing in the service writes file contents or diffs to storage.** The existing claim, "source code is not stored; diff text passes through memory when file names are listed", is confirmed, with these limits:

- **What passes through memory.** To list a pull request's changed files the service calls GitHub's files endpoint, whose reply includes each file's diff (`src/github/api.ts:133`). Only the file names, old and new, are taken from it (`src/github/mapping.ts:96`) and stored (W14). The pull request's description arrives in the webhook and is read for the `ALM-Agent:` and `ALM-Fence:` lines only (`src/github/mapping.ts:82`). It is not stored.
- **What the service does store about your code:** file and directory paths, branch names, commit SHAs and repository names. These can be sensitive in themselves.
- **Free text is stored as written.** Purposes, escalation reasons, gate notes, names, labels, descriptions, metadata and probe notes are short text fields that your agents and administrators fill in. The service does not check them for code or secrets. If an agent puts a line of code in a purpose, it is stored (W4, W5, W9).
- **The GitHub App can read diffs.** It has read access to pull requests, not to repository contents. See [platform-level access](scope-and-limits.md#1-the-operator-has-platform-level-access).

## Where data is stored

| Store | What it is | Code |
|---|---|---|
| Workspace | One Cloudflare Durable Object per workspace, with its own SQLite database | `src/do/sql-store.ts`, `src/github/watcher.ts`, `src/do/coordinator.ts` |
| Registry | One Durable Object for the whole deployment, shared by all tenants | `src/do/tenant-sql-store.ts`, `src/core/tenancy.ts` |
| Logs | Cloudflare Workers Logs, on for the deployment (`wrangler.jsonc`, `observability`) | `console.*` calls listed below |
| Staging metrics | Cloudflare Analytics Engine, staging deployment only | `src/ops/canary.ts` |

The code sets no Durable Object jurisdiction or location, so it does not restrict which region holds the data.

## Workspace store

"Deleting the workspace" means `DELETE /v1/tenants/<tenant>/workspaces/<workspace>` or deleting the tenant. It removes every row in this section (`src/do/coordinator.ts:411`). See [Deletion](#deletion).

| Id | Table | Fields stored | Kept for | Also removed by |
|---|---|---|---|---|
| W1 | `resources` (`sql-store.ts:10`, `types.ts:14`) | `key`, `rank`, `modes`, `description` (free text) | No limit | Nothing: a resource can be redefined, not removed |
| W2 | `agents` (`sql-store.ts:11`, `types.ts:23`) | `id`, `name` (free text), `meta` (up to 16 entries, free text; `meta.github` is a **GitHub login**), `registeredAt`, `revokedAt` | No limit, **including after the agent is revoked** | Nothing: there is no route to edit or remove an agent |
| W3 | `tokens` (`sql-store.ts:12`, `types.ts:36`) | `id`, SHA-256 `hash` of the token (never the token), `role`, `agentId`, `label` (free text), `createdAt`, `expiresAt`, `revokedAt` | No limit, **including after expiry or revocation** | Nothing |
| W4 | `leases` (`sql-store.ts:14`, `types.ts:58`) | `id`, `key` (for `path:` keys, a **file or directory path**), `agentId`, `mode`, `rank`, `fencingToken`, `grantedAt`, `heartbeatAt`, `ttlMs`, `etaAt`, `purpose` (free text; the reason, for an escalation), `escalation` (`state`, `requestedAt`) | Until the lease ends. Without a heartbeat it lapses after its TTL: 15 minutes by default, 7 days at most | Release, expiry, takeover, revoking the holder |
| W5 | `nonces` (`sql-store.ts:22`, `sql-store.ts:49`) | `agent_id`, `nonce` (chosen by the client), `result`: the full reply to a claim, takeover or escalation (leases with their purposes, other holders' ids and keys, probe results with notes), `ts` | 24 hours by default. An administrator can set 1 minute to 30 days | Pruning, shortly after the window ends |
| W6 | `counters` (`sql-store.ts:23`) | `fence` (last fencing token), `prune_not_before` (a time), `metrics_cursor` (last ledger row counted for the pilot metrics), `metrics_since` (time of the first row counted) (`metrics.ts:28`, `metrics.ts:227`) | No limit | Nothing |
| W7 | `settings` (`sql-store.ts:24`) | `pathCase`, `mergeGate`, `retention`, `reachability`, `requireGithubBinding`. For the pilot metrics: `metrics_day_0` to `metrics_day_99`, one per UTC day (counts, the **ids of the agents active** that day, up to 2,000 lease hold times) (`metrics.ts:31`, `metrics.ts:47`), and `metrics_open`, for each lease granted and not yet counted as ended: lease id, start time, agent id and **key** (which can be a file path) (`metrics.ts:30`, `metrics.ts:69`) | No limit for settings. A day's entry is overwritten only when a later day with ledger rows reuses its slot, 100 days or more later: **no age limit**, so an idle workspace keeps it, longer than the ledger. An open-lease entry goes once the lease's end is counted | Overwritten by a new value |
| W8 | `gates` (`sql-store.ts:25`, `types.ts:383`) | `sha` (**commit SHA**), `agentId`, `status`, `recordedAt`, `detail` (free text) | The newest 1,000 results. **No age limit** | A newer result by the same agent for the same commit |
| W9 | `ledger` (`sql-store.ts:27`, `types.ts:154`) | `seq`, `ts`, `event`, `agentId`, `key`, `leaseId`, `fencingToken`, `detail`, `actor` (`role`, `tokenId`, `agentId`, `label`, `tenantId`), `probe` (each probe's `prefix`, `host`, `verdict`, `latencyMs`, `attempts`, `status`, `error`, `note`). **`detail` repeats free text**: agent names, purposes, escalation reasons, token labels, gate notes. Heartbeats are rows too. A `merge_check` row holds the agent id (if the pull request's agent is recognised) and, in `detail`, the **commit SHA**, verdict, pull request number and number of blocking leases (`engine.ts:1936`) | 30 days and 100,000 rows by default, whichever is reached first. An administrator can set 1 hour to 10 years and 1,000 to 100 million rows, or **no limit** | Pruning. Rows still needed are kept past the limit: those of a live lease, the gate results of a watched pull request, the `agent_dark` row of an agent still dark, rows the merge check has not read, and rows the pilot metrics have not counted |
| W10 | `probes` (`sql-store.ts:28`, `types.ts:542`) | `prefix`, `url` (whole, with its path and query), `timeoutMs`, `retries`, `definedAt` | Until removed | An administrator removing the probe |
| W11 | `secrets` (`sql-store.ts:29`) | The workspace's probe signing secret, **in the clear**, because the service signs with it | Until replaced. Removing the last probe does not remove it | Issuing a new one replaces it |
| W12 | `contacts` (`sql-store.ts:30`, `types.ts:452`) | `agent_id`, `last_at` (last request, to within 5 seconds), `via` (its kind, such as `claim`), `dark_since` | One row per agent, overwritten | Revoking the agent |
| W13 | `github_pulls` (`watcher.ts:83`, `watcher.ts:47`, `mapping.ts:32`) | Repository id and number of the pull request; `ref` (`workspace`, `repoId`, `repo` as **owner/name**, `number`, `installationId`); `facts` (`number`, `state`, `headSha`, `headRef` as **branch name**, `author` as **GitHub login**, `changedFiles`, `agent` named by the branch or description, `fences` declared); `files` (`sha`, `count`, `complete`); `detailsUrl`; `posted` (`sha`, `digest`, `checkRunId`, `conclusion`); `force`; `failures`; `due_at`, `mark`, `updated_at` | While the pull request is open, at most 500 per workspace | GitHub reporting it closed; the least recently requested going first when a workspace has 500. If that report never arrives, the row stays |
| W14 | `github_pull_files` (`watcher.ts:88`) | Repository id, pull request number, `path` of each changed file, and the old path of a renamed one | As W13 | As W13 |
| W15 | `github_meta` (`watcher.ts:92`) | `cursor` (last ledger row read), `paths_nfc` (a flag) | No limit | Nothing |
| W16 | Key-value entry `alm:tenant` (`coordinator.ts:562`) | `tenantId`, `suspended` | No limit | Nothing |
| W17 | Alarm and dashboard sockets (`coordinator.ts:541`, `live.ts:35`) | The time of the next wake-up. For each open dashboard connection: `cursor`, and the kind and SHA-256 hash of its credential | The alarm until it fires; a connection's entry until it closes | Closing the dashboard |

## Registry

| Id | Table | Fields stored | Kept for | Also removed by |
|---|---|---|---|---|
| R1 | `tenants` (`tenant-sql-store.ts:7`, `tenancy.ts:82`) | `id`, `label` (free text, set by the operator), `status`, `createdAt`, `credentialRotatedAt`, `enrolledAt`, `deletingSince`; SHA-256 hashes, never the secrets: `credentialHash`, `previousCredentialHash` (with `previousCredentialExpiresAt`), `recoveryHash`, and `enrollment` (`id`, `hash`, `expiresAt`, `usedAt`) | Until the tenant is deleted. The hashes of a used enrollment code and of a replaced credential stay after they stop working | Deleting the tenant. Rotation and recovery replace the hashes |
| R2 | `workspaces` (`tenant-sql-store.ts:8`, `tenancy.ts:129`) | `tenantId`, `name` (for the merge check, **owner.repo**), `createdAt`, `deletingSince` | Until the workspace is deleted | Deleting the workspace or the tenant |
| R3 | `installations` (`tenant-sql-store.ts:9`) | GitHub App `installation_id`, `tenant_id` | Until unbound | The operator unbinding it; deleting the tenant |
| R4 | `events` (`tenant-sql-store.ts:11`, `tenancy.ts:164`) | `seq`, `ts`, `event`, `tenantId`, `workspace` (name), `installationId`, `actor` (`role`, `tenantId`, `codeId`), `detail` | **No age limit.** The names of deleted workspaces stay here until the tenant is deleted | Deleting the tenant, except its `tenant_deleted` row |
| R5 | `events`, the `tenant_deleted` row (`tenancy.ts:680`) | Tenant id, time, who deleted it (`operator` or `tenant_admin`), and counts of workspaces and installations | **Indefinitely**, as the record of the deletion | Nothing |
| R6 | `pending_installations` (`tenant-sql-store.ts:13`, `tenancy.ts:138`) | `installationId`, `account` (**GitHub account name**), `createdAt` | Empty today: nothing calls the code that writes it (issue 076) | Binding the installation, or GitHub reporting it removed. Deleting a tenant does not clear it |

## Logs

All log lines go to Cloudflare Workers Logs (`security_event` and `ops_event` lines are written as JSON at `events.ts:45`). **Cloudflare keeps them for at most 7 days** ([limits](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), read 2026-12-21). Deleting a workspace or tenant does not remove log lines already written. No `console.*` call is passed a token, code, hash, request body, purpose or agent name. "Error text" is the message of an unexpected error, which the code does not filter.

| Id | Log line | Fields | Code |
|---|---|---|---|
| L1 | `security_event` `tenant_refused` | Time, `source`, `reason`, the tenant id the request named, the tenant id that owns the workspace, the workspace's name | `coordinator.ts:384`, `coordinator.ts:414` |
| L2 | `ops_event` `verify_result` (only when the check fails) | Time, number of violations, names of the rules broken | `coordinator.ts:168` |
| L3 | `ops_event` `canary_result`, `canary_alert_failed` (staging only) | Time, result, failed step, duration, target host, reason | `canary.ts:143`, `canary.ts:159`, `canary.ts:171` |
| L4 | Workspace errors (alarm, expiry, retention, contact, merge check notes) | Error text, retry count | `coordinator.ts:287`, `293`, `307`, `473`, `479`, `493`, `511`, `521`, `530` |
| L5 | Probe gave no usable answer | The probe's **prefix (a resource key or path)** and **host**, error code, HTTP status, attempts | `prober.ts:51` |
| L6 | Registry errors | Error text; for a failed purge, whether it was refused and the rows left | `registry.ts:69`, `246`, `250` |
| L7 | Merge check errors | **Repository owner/name and pull request number**, failure count, error text (which can include up to 300 characters of GitHub's error message) | `watcher.ts:267`, `353`, `360`, `401`, `444` |
| L8 | Webhook errors | Tenant id, or a configuration error that can name a repository from the operator's own mapping | `webhook.ts:151`, `163` |
| L9 | Cloudflare's own record of each request ("invocation log"), on by default | Request URL (so **tenant id and workspace name**, which can be owner.repo), method, status, request headers and connection data, which can include the caller's **IP address** and approximate location. No request or response bodies. Cloudflare masks values whose names look like credentials, by pattern. It calls this heuristic, so do not assume it catches everything | Platform, `wrangler.jsonc` |
| L10 | Analytics Engine dataset `alm_canary` (staging only) | Target host, ok or fail, failed step, durations. No partner data | `canary.ts:120` |

L10 is not a log. Cloudflare keeps it for [three months](https://developers.cloudflare.com/analytics/analytics-engine/limits/).

A full review of the logs, including L9, is [issue 079](https://github.com/HapkidoNinja/AgentLockManager/issues/79). It is open.

## Handled in memory, not stored

| Id | Data | When |
|---|---|---|
| M1 | Diffs of changed files, and GitHub's other pull request data | While the merge check lists a pull request's files (`api.ts:133`) |
| M2 | GitHub webhook deliveries, including pull request descriptions, up to 1 MiB | While a delivery is handled (`webhook.ts:106`) |
| M3 | Bearer tokens, tenant credentials, enrollment and recovery codes in the clear | While a request is handled: when one is presented, and once when it is issued. Only the hash is stored |
| M4 | GitHub installation tokens | For one run of the merge check (`api.ts:117`) |
| M5 | Request counters for rate limits, by token id | Until Cloudflare unloads the workspace (`limits.ts:274`) |

## Copies outside the service

| Id | Where | What | Who controls it |
|---|---|---|---|
| X1 | GitHub check runs | Agent names and ids, lease keys, purposes, escalation reasons, gate notes, author login, changed file paths, workspace name, and a dashboard link containing the tenant id. **Public on a public repository** (`report.ts:191`, `watcher.ts:329`) | You, on GitHub. Deleting the tenant does not remove them |
| X2 | Your own probe endpoints | `probeId`, `prefix`, `key`, lease id, holder and taker ids, fencing token, times (`prober.ts:61`) | You |
| X3 | Your machines | The dashboard page keeps its token in the browser tab's `sessionStorage` (`page.ts:483`). MCP client settings can hold a token | You |
| X4 | Cloudflare point-in-time recovery | A recoverable history of the workspace stores and the registry, for [30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) | The operator |

## Deletion

- **A workspace:** the tenant administrator deletes it. Every W row goes. The service counts the rows left and reports the deletion only if the count is 0 (`coordinator.ts:411`, `registry.ts:241`). The R2 row goes, and R4 gains a `workspace_deleted` event with the name.
- **A tenant:** the tenant administrator or the operator deletes it. Every workspace goes as above, then R1, R3 and R4. One R5 row stays.
- **What remains after a deletion:**
  - Log lines, for up to 7 days.
  - Recoverable history (X4), for up to 30 days. **Deletion is final only after that.** The same applies to rows removed by retention: a ledger row pruned at 30 days can stay recoverable for about 30 more. Cloudflare's page does not say what `deleteAll()` does to the history, so this inventory assumes that it stays recoverable.
  - The R5 row, indefinitely.
  - GitHub check runs (X1), and the App itself until you uninstall it.
- **Not possible today:**
  - Removing or correcting one person's data alone. A GitHub login in `meta` (W2) or a name in a token label (W3) goes only when the workspace is deleted.
  - Exporting everything in one step. The API returns state, tokens (without hashes), settings, probes, reachability and the ledger, 500 rows at a time.
  - Restoring a workspace on request. The restore procedure is [issue 078](https://github.com/HapkidoNinja/AgentLockManager/issues/78), which is open.
