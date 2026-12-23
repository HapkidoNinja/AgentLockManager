# GitHub App: merge check

The merge check surfaces coordination where it matters: at merge. It is **advisory**: a guard, not a guarantee (the lease is the safety property, and the check can lag it). A GitHub App sends pull request events to the Worker. The Worker checks every changed file against the workspace's live leases and posts a check run named **Agent Lock Manager**. Make that check required, and GitHub does not merge a pull request while the check reports that another agent holds a lease on a file it changes.

This page is the hand-off for creating and installing the App. The code is in `src/github/`, and the rules it applies are in the engine (`checkChange` in `src/core/engine.ts`, see [design.md](design.md#merge-check)).

## What the check does

- **Changed files are path resources.** Each file the pull request adds, modifies or deletes is the path resource `path:<file>`, and so is the old name of a renamed file. File names are read literally: `app/[slug]/page.tsx` is that file, not a glob.
- **It fails** when:
  - another agent's live lease covers a changed file, in either mode (merging is a write, so a shared lease blocks it too);
  - a fencing token the pull request declares does not pass, or a changed file that its agent has leased has no passing token (see **Fencing** below);
  - the pull request names a recognised agent while the workspace's lease history is still being built ("Lease history is still being built"). ALM cannot yet tell which files that agent has leased, so it does not guess. The check runs again by itself, and there is nothing to fix;
  - GitHub cannot list every changed file (it lists at most 3,000);
  - the workspace requires a green gate and there is no passed gate result for the pull request's exact head commit (see **Green gate** below);
  - another agent's workspace escalation is active (issue 017), whatever files the pull request changes. A pending escalation is shown but does not fail it, because holders may need to merge to finish. The escalating agent's own pull requests are not blocked;
  - the workspace already watches as many open pull requests as it may, so this one is not checked ("Not checked: the workspace is at its watch limit"). An earlier pass on the commit is replaced (issue 116);
  - the check cannot run at all (the output says why), or has failed to update 8 times in a row ("Could not re-check leases").
- **The pull request's own agent is never blocked by its own leases.** The agent is named by either:
  - a branch called `alm/<agent id>/<anything>` (or just `alm/<agent id>`), or
  - a line `ALM-Agent: <agent id>` in the pull request description.

  If the two name different agents, neither is used.
- **Identity binding.** Register agents with `meta.github` set to the GitHub login that opens their pull requests (a bot account's login looks like `my-bot[bot]`). Then the agent is recognised only on pull requests that login authored. Without a binding, anyone who can open a pull request can name any agent and so get past that agent's leases. Set it for every agent that opens pull requests.
- **Requiring bindings (issue 077).** To make bindings mandatory, turn on the workspace setting with an admin token: `POST /v1/workspaces/<workspace>/settings {"requireGithubBinding": true}` (`false` turns it off; off is the default). Then a pull request counts as an agent's only if that agent has `meta.github` and the pull request's author is that login. A pull request naming an agent with no binding is treated as naming no agent: every lease on a changed file blocks it, that agent's own included, and the check says the agent has no `meta.github`. Bind every agent that opens pull requests before turning it on.
- **Fencing (issue 129).** A line `ALM-Fence: <lease key> <fencing token>` in the description declares a lease of the pull request's agent, for example `ALM-Fence: path:src/api/ 42`. Write one line per lease, with the key exactly as it was claimed. The key may contain spaces: the token is the last number on the line. At most 100 lines are read, so for more files than that lease directories.
  - **When it is needed.** If the recognised agent has leased a changed file, now or earlier, that file needs a passing token whose lease covers it. The check run names each such file and the line to add. Files the agent never leased need none, and neither does a pull request with no recognised agent.
  - **When it passes.** While the lease is live, and after the agent released it, as long as no other agent has since been granted a lease that could write on the same changed files (an exclusive lease, a takeover of one, or an active escalation). So release your leases when you are done; the pull request keeps passing.
  - **When it fails.** The check run gives the reason: it expired, was revoked, ended in a restore, was superseded (taken over, or claimed again while held), belongs to another agent or another key, has no record, needs revalidation because another agent was granted a file since, or its history is no longer complete. To fix it, claim the files again with an exclusive lease, review the change against what is there now, and declare the new token instead.
  - **Shared leases do not cover changes.** A token from a shared lease, or of a lease whose mode was never recorded, does not cover a changed file. Declare one from an exclusive lease.
  - **What it does not show.** The check shows that the agent had authority over the files, not which lease the content was made under. An agent can declare a newer token for changes it made under an earlier one. It can also leave its name out of the pull request.
- **Green gate (issue 018).** A workspace can require that the pull request's exact head commit passed its gate (tests and lint) before it merges. Turn it on with an admin token: `POST /v1/workspaces/<workspace>/settings {"mergeGate": "required"}` (`"off"` turns it off; off is the default). Then:
  - The pull request's agent records its result for the commit it pushed, with its own agent token: `POST /v1/workspaces/<workspace>/gates {"sha": "<full head SHA>", "status": "pending" | "passed" | "failed", "detail": "optional note"}`, the MCP tool `record_gate`, or `client.recordGate(sha, status, detail)`. Record `pending` when the gate starts and `passed` or `failed` when it ends.
  - Or CI records it: register an agent for CI with `meta.gate` set to `ci` (`POST agents {"name": "ci", "meta": {"gate": "ci"}}`, admin only) and give CI that agent's token. Its results count for every pull request. Give it no `meta.github` binding unless it also opens pull requests.
  - The check passes only when every counted result for the head SHA passed. A failed result fails it, a pending one keeps it failing ("Waiting for the gate"), no result fails it ("No gate result for this commit"), and a result only for an older commit fails it as stale ("Gate result is for another commit"). Results from any other agent are ignored.
  - Every push changes the head SHA, so record again after every push. The check re-runs by itself when a result for its head commit is recorded.
  - With the setting off, the check run still shows gate results once any are recorded, for information.
- **It keeps itself current.** It re-runs:
  - when the pull request is opened, reopened, pushed to (`synchronize`), edited or marked ready for review;
  - when someone clicks **Re-run**;
  - when a lease on a path key overlapping one of its files is granted, released, expires or is taken over;
  - when a gate result for its head commit is recorded, a workspace setting changes, or a workspace escalation is requested, becomes active or ends.

  A lease change posts a new check run only if the outcome changed.
- **The output names each blocking holder:** its agent name and id, the lease key and mode, the fencing token, its purpose, when it was granted, its last heartbeat and its ETA, and the changed files under it. Text written by agents and authors is quoted in code spans and never acted on.

The check is derived from lease state and can lag it by a few seconds. The lease is still the safety property (design invariant 1).

## 1. Create the App

On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App**. For an organization: **Organization settings → Developer settings → GitHub Apps**.

| Setting | Value |
|---|---|
| GitHub App name | Any free name, for example `Agent Lock Manager`. The check run is called **Agent Lock Manager** whatever the App is called. |
| Homepage URL | The repository's URL. |
| Callback URL | Leave empty. |
| Expire user authorization tokens | Leave as is (unused). |
| Request user authorization (OAuth) during installation | Off. |
| Enable Device Flow | Off. |
| Setup URL | Leave empty. |
| Webhook → Active | On. |
| Webhook URL | `https://agent-lock-manager.<subdomain>.workers.dev/github/webhook` (the deployed Worker, issue #33). |
| Webhook secret | A new random value. See step 2. |
| SSL verification | Enabled. |
| Repository permissions → **Checks** | **Read and write** |
| Repository permissions → **Pull requests** | **Read-only** |
| Repository permissions → Metadata | Read-only (mandatory, preselected) |
| Every other repository, organization and account permission | No access |
| Subscribe to events | **Check run**, **Check suite**, **Pull request**. `installation` and `installation_repositories` are not in this list and need no tick: GitHub sends them to every GitHub App (see [Lifecycle and resync](#lifecycle-and-resync)). |
| Where can this GitHub App be installed? | **Only on this account** for your own repositories. **Any account** if other organizations will install it, such as tenants of a shared deployment; then also set `HOSTED_MODE` or `GITHUB_REQUIRE_TENANT`, so a delivery from an unbound installation is refused (see [Tenants](#tenants)). |

Contents permission is not needed: the check reads the file list from the pull request API. Source code is not stored; diff text passes through memory when file names are listed, because GitHub's reply carries each file's diff and the service keeps only the names. The green gate (issue 018) needs no further permission or event: gate results are recorded with the Agent Lock Manager API, not read from GitHub's commit statuses or check runs.

After **Create GitHub App**:

1. Note the **App ID** on the App's General page. The Client ID works too.
2. Under **Private keys**, click **Generate a private key**. GitHub downloads a file named like `<app-name>.<date>.private-key.pem`. Keep it out of the repository.

## 2. Set the Worker's secrets

From a clone of the repository on Windows (PowerShell), after the first deploy (issue #33):

```powershell
# A webhook secret: 32 random bytes, hex. Put the same value in the App's "Webhook secret" field.
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Paste each value at the prompt.
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_APP_ID

# The private key has several lines, so pipe the file in instead of pasting it.
Get-Content -Raw "$HOME\Downloads\<app-name>.<date>.private-key.pem" | npx wrangler secret put GITHUB_APP_PRIVATE_KEY
```

Then delete the downloaded `.pem`, or move it into a password manager. You can generate a new key in the App's settings at any time and revoke the old one.

| Secret | Required | Value |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | yes | The App's webhook secret. Surrounding whitespace is ignored. |
| `GITHUB_APP_ID` | yes | The App ID (a number) or the Client ID. |
| `GITHUB_APP_PRIVATE_KEY` | yes | The private key PEM, as downloaded (PKCS#1, `BEGIN RSA PRIVATE KEY`) or converted to PKCS#8 (`BEGIN PRIVATE KEY`). A value with literal `\n` escapes is accepted. |
| `GITHUB_WORKSPACES` | no | A JSON object from repository to workspace, for example `{"owner/repo": "my-workspace"}`. When set, only the repositories listed are checked. When unset, every repository the App is installed on uses the workspace `<owner>.<repo>`. It maps workspaces of the default tenant only; an installation a tenant owns ignores it (see [Tenants](#tenants)). Not a secret, so it can also go in `vars` in `wrangler.jsonc`. |
| `GITHUB_REQUIRE_TENANT` | no | `true` rejects (403 `unknown_installation`) a delivery from an installation no tenant owns. Unset, such an installation belongs to the default tenant, as before tenants. Set it once every installation you serve is bound to a tenant. `HOSTED_MODE=true` forces it. Not a secret. |
| `ALERT_WEBHOOK_URL` | no | An https URL that accepts `POST {"text": "..."}` (a Slack incoming webhook works). It receives the alerts under [Lifecycle and resync](#lifecycle-and-resync). Unset, they are only logged. |
| `GITHUB_API_URL` | no | The REST API base for GitHub Enterprise Server, for example `https://github.example.com/api/v3`. Defaults to `https://api.github.com`. |

Until all three required secrets are set, `/github/webhook` returns 404 and nothing else changes.

## 3. Install the App and require the check

1. On the App's page, click **Install App**, choose the account, then **Only select repositories** and pick the repository.
2. Choose the workspace. Agents must claim in the workspace the repository maps to: `<owner>.<repo>` by default (MCP URL `https://<worker>/mcp/<owner>.<repo>`). To keep an existing workspace, map the repository to it with `GITHUB_WORKSPACES`.
3. Bind each agent to its GitHub login when you register it:
   ```
   POST /v1/workspaces/<workspace>/agents   {"name": "laptop-agent", "meta": {"github": "<login>"}}
   ```
4. Open a test pull request so the check runs once. GitHub offers a check as "required" only after it has seen it.
5. Require it. Either:
   - **Rulesets** (Settings → Rules → Rulesets → New branch ruleset, targeting the default branch): turn on **Require status checks to pass**, click **Add checks**, choose **Agent Lock Manager**, and select the App as its source.
   - **Classic branch protection** (Settings → Branches → Add rule): turn on **Require status checks to pass before merging** and add **Agent Lock Manager**.

## 4. Verify

1. In the App's settings, **Advanced → Recent Deliveries** shows the `ping` delivery answered with 200.
2. Agent B claims a path, for example `path:README.md`.
3. Agent A opens a pull request from a branch `alm/<agent A's id>/test` that changes `README.md`. The check fails within seconds and names agent B, its purpose and its ETA.
4. Agent B releases the lease. Within seconds a new check run passes.

Troubleshooting:

| Symptom | Cause |
|---|---|
| Deliveries get 404 | One of the three required secrets is not set. |
| Deliveries get 401 | The webhook secret in the App differs from `GITHUB_WEBHOOK_SECRET`. |
| Deliveries get 500 `bad_config` | `GITHUB_WORKSPACES` is not a valid JSON object of valid workspace names. |
| Deliveries get 202, but no check appears | `npx wrangler tail` shows `github:` lines. Usually a wrong App ID or key (the token exchange fails with 401), the App not installed on the repository, or a missing permission. |
| Check says "No gate result for this commit" or "Gate result is for another commit" | The workspace's `mergeGate` is `required`, and nobody counted recorded a gate for the head SHA. Record one with the pull request agent's token or a CI agent's (`meta.gate` `ci`), using the full 40-character SHA of the head commit. |
| Check says "Fencing token needed for N changed files" | The pull request's agent has leased those files, and no declared token covers them. Add the `ALM-Fence:` lines the check lists to the description. If it lists none for a file, claim the file again with an exclusive lease, review it, and declare the new token. |
| Check says "Lease history is still being built" | Reading the workspace's ledger into its lease history failed, after an upgrade or a rollback. Authors have nothing to do: ALM tries again every 5 minutes, and then checks every watched pull request again. If it stays, `npx wrangler tail` shows why on the lines that start with `lease history:`. |
| Check says "Stale fencing token" | A declared token does not pass. The line under "Fencing tokens" says why, and what to do. After an expiry or another agent's lease, claim again, review and declare the new token. |
| Alert: "deliveries failed signature verification" | More than 10 in an hour. Usually the webhook secret was changed on one side only. Fix it, then resync to recover the events that were refused. |
| Alert: "the merge check failed to update 8 times in a row" | The same cause as the next line. One alert per run of failures. |
| An open pull request has no check, though deliveries work | Its delivery was lost. The hourly resync picks it up, or `POST /v1/tenants/<tenant>/github/resync` does so now. |
| Check says "Not checked: the workspace is at its watch limit" | The workspace watches as many open pull requests as it may: the tenant's `watchesPerWorkspace`, 500 at most. Close pull requests that are no longer needed, or have the operator raise the limit. The one that has waited longest is checked as soon as a watched one closes; the hourly resync fills any other room, and a push, edit or **Re-run** uses it at once. In the default tenant a push, edit or **Re-run** always works: the least recently updated pull request gives up its place and gets this check instead. |
| Check says "Could not re-check leases" | GitHub failed 8 times in a row while the check tried to update. `npx wrangler tail` shows the `github:` errors. It keeps retrying every 15 minutes; push, edit or **Re-run** to retry at once. |
| Check passes, or stays green, while an agent holds a lease on a changed file | First compare workspaces: the check run names the one it checked, and agents must claim in that same workspace **and tenant** (the path of their MCP URL, `/mcp/<workspace>` or `/mcp/<tenant>/<workspace>`). "No live leases", or a known agent called "not an active agent in this workspace", points to a mismatch. For a tenant, bind the installation to it and use a workspace named `<owner>.<repo>` (see [Tenants](#tenants)). Otherwise it is the update delay, or GitHub failing (`npx wrangler tail`). |
| Check says "Agent: none" | The branch is not `alm/<id>/...` and the description has no `ALM-Agent:` line, or the id is not an active agent in the mapped workspace, or the agent's `meta.github` is another account than the author, or `requireGithubBinding` is on and the agent has no `meta.github`. |

## How it works

```
GitHub ──webhook──▶ Worker /github/webhook ──RPC──▶ Coordinator (workspace) ──alarm──▶ GitHub REST API
         (signed)    verify HMAC, map repo           record the pull request         installation token,
                     to workspace                    ("watch"), mark it due          files, check run
```

- **Signature first.** The Worker computes the HMAC-SHA256 of the raw body with the webhook secret and compares it with `X-Hub-Signature-256` in constant time before it parses anything. Bodies over 1 MiB are refused with 413, using the same bounded reader as the API (whose own cap is 64 KiB; a pull request event can carry a 65,536-character description).
- **RPC, not HTTP.** The Worker hands each pull request to its workspace's Coordinator through Durable Object RPC (`githubTrack`, `githubForget`). An uninstall, a repository removal and a resync use `githubForgetInstallation` and `githubResync` in the same way. Those methods are not HTTP routes, so no API client can reach them; GitHub is authenticated by the signature alone. The calls name the tenant, and a workspace that belongs to another tenant refuses them.
- **Posting from the alarm.** The Coordinator stores the pull request (its head SHA, agent claim, fences and changed files) in its own tables beside the engine's, and makes it due. Its alarm then does the GitHub I/O: an installation token limited to the one repository and the two permissions, the pull request and its files when needed, the engine's `checkChange`, and a new check run if the outcome changed. A failure is retried with backoff (30 seconds, doubling, up to 15 minutes) for as long as the pull request is watched, and the next delivery for the pull request retries it at once. After 8 failures in a row, unless the last run on the head commit is known to be a failing one, the Coordinator posts a failing "Could not re-check leases" run on it when GitHub accepts that, so a pass that may be stale cannot be used to merge (issue 057). Nothing on the agents' request path waits for GitHub.
- **Lease changes.** After every commit the Coordinator reads the new ledger events. A grant (single or batch), release, expiry or takeover on a path key makes due every watched pull request with a changed file under that key, and an escalation makes all of them due. The request only marks them; the alarm does the rest. The changed files are stored before a check is decided and posted, so a claim that lands while a run is being posted is not lost: the pull request stays due and is checked again (issue 107). All changes that land before the alarm runs, or while a run is being posted, share one re-check. Ledger retention never deletes a row the watcher has not read: the watcher's cursor is the line it may not cross ([design.md](design.md#retention)).
- **How long it takes (issue 107).** A re-check is due at once. Expect the new check run within 10 seconds of the claim or release while GitHub answers normally. That is a target, not a guarantee: each alarm run checks up to 10 pull requests one after another, so a change that affects more takes longer, and if GitHub fails the retry waits 30 seconds, doubling, up to 15 minutes. During that time the previous run stands, even if it passed, until the update succeeds or the 8th failure replaces it.
- **Gate results.** The merge check passes the head SHA to `checkChange`, which looks up the gate results recorded for exactly that commit. A `gate_result` ledger row makes due every watched pull request whose head is that commit. Retention keeps the `gate_result` rows of every commit a pull request is still watched at.
- **What is stored.** Per open pull request: repository id and name, number, installation id, head SHA and branch, author login, the agent and fences parsed from the description, the changed file paths, and the digest and conclusion of the last outcome posted. The workspace also keeps, for each fencing token, its key, agent, lease id, mode, times and how it ended ([design.md](design.md#token-history)): as long as its ledger, and longer where a watched pull request needs it. Not stored: the description itself, access tokens, or the App's key. A closed pull request is forgotten. A workspace watches at most 500 pull requests. In the default tenant the least recently updated is dropped first; in any other a new one is refused. For one left out: repository id and name, number, installation id, head SHA, the dashboard link and the limit, for at most 2,000 of them.
- **At the watch limit (issue 116).** A pull request that is refused or dropped gets a failing check from the alarm, retried until GitHub confirms it: ten at once, then ten a minute for each workspace. While GitHub accepts nothing, or in a flood until its turn comes, an earlier pass still shows. See [design.md](design.md#merge-check), "Refused at the watch limit".

## Security notes

- The App's private key and webhook secret live only in Worker secrets. Installation tokens are fetched for each sync, scoped to one repository and the Checks and Pull requests permissions, and never stored. A resync uses a second kind, also never stored: read-only (Pull requests), over the repositories the installation can access.
- **Check output is visible to anyone who can see the repository.** On a public repository that means agent names and ids, lease keys, purposes and ETAs are public. Keep secrets out of lease purposes.
- Pull request text is data (design rule 9). Only the branch name and the exact `ALM-Agent:` and `ALM-Fence:` lines are read, as an id, a key and a number. Agent names, purposes, keys and file names appear in the output only inside code spans, where Markdown, HTML, links and @mentions do nothing.
- Without `meta.github` bindings the pull request's agent is asserted, not authenticated. The check then protects cooperating agents from collisions, but it is not an access control. Turn on `requireGithubBinding` to refuse unbound agents.

## Tenants

Issue 049. A signature shows that a delivery came from GitHub, not whose repository it is: anyone can install a public App. So with tenants, the **installation** decides which tenant's workspaces a delivery may reach.

- The operator binds an installation to a tenant: `POST /v1/tenants/<tenant>/installations {"installationId": 12345, "reason": "their pilot repository"}` (find the id in the installation's URL on GitHub, or in a delivery's `installation.id`). Only the operator can, and one installation belongs to one tenant.
- A delivery from a bound installation is checked against the tenant's workspace named `<owner>.<repo>`, and only if the tenant created it (`POST /v1/tenants/<tenant>/workspaces {"name":"<owner>.<repo>"}`). A repository the tenant has no such workspace for is ignored, and nothing is created for it. `GITHUB_WORKSPACES` does not apply, so there is no per-repository mapping for a tenant yet (deferred).
- The check run's link goes to `/dashboard/<tenant>/<workspace>`.
- A delivery from an installation no tenant owns is handled as before tenants, in the default tenant's workspaces, unless `GITHUB_REQUIRE_TENANT` is `true`, which rejects it. An installation bound to a tenant can never reach the default tenant's workspaces or another tenant's.
- A suspended tenant's deliveries are ignored.

## Lifecycle and resync

Issue 076.

**Installing and uninstalling.** GitHub reports these with `installation` and `installation_repositories` events, which every GitHub App receives without subscribing.

| On GitHub | What the service does |
|---|---|
| The App is installed, or installed again | Records the installation as **pending**. GitHub gives a reinstalled App a **new** installation id, so the old binding does not carry over. The operator lists pending installations with `GET /v1/github/installations/pending` and binds one with `POST /v1/tenants/<tenant>/installations {installationId, reason}`. A delivery never binds an installation by itself. |
| The App is uninstalled | Forgets every pull request watched through that installation, then unbinds it from its tenant (tenant event `installation_deleted`, actor `github`). If a workspace cannot be reached the delivery is answered 500 and the installation stays bound: redeliver it from **Advanced → Recent Deliveries**. |
| Repositories are removed from the installation | Forgets those repositories' pull requests. The installation stays bound. |
| Repositories are added | Nothing at once. Their open pull requests are picked up by their next event or the next resync. |

Once the App is gone, or a repository is removed from it, the service cannot change the check runs it posted there. GitHub keeps showing the last result on each commit, a pass included, until a new commit or a reinstall and resync. Remove the App only after you stop relying on the check.

**Resync.** GitHub does not retry a delivery that failed. A resync recovers from lost ones. It lists the open pull requests of every repository the installation can access, starts watching those it missed, and fetches again those that differ from what is stored or are no longer open. It runs:

- **hourly**, from the Worker's cron (`7 * * * *` in `wrangler.jsonc`), for every installation. It also records an unowned installation as pending;
- **on request**: `POST /v1/tenants/<tenant>/github/resync` with the tenant administrator's credential, at most once a minute. For the default tenant, the operator calls it as `/v1/tenants/default/github/resync`. The reply counts `installations`, `repositories`, `openPulls`, `tracked`, `refreshed`, `skipped` (open pull requests left out, with a failing check, because the workspace watches as many as it may: the tenant's `watchesPerWorkspace`, 500 by default) and `failures`. If any part failed the reply is 502 with the same counts.

Run one after binding an installation, so pull requests that were already open get their check. A resync only adds work. It never forgets a pull request or posts a result because of a list, so a failed or partial one cannot turn a check green. It lists at most the 500 most recently updated open pull requests of a repository. Check runs it starts from the cron have no dashboard link until the next event for the pull request.

**Alerts** go to `ALERT_WEBHOOK_URL`, and to the logs either way:

- a merge check that failed to update 8 times in a row: one alert per run of failures, and again only after it has recovered and failed anew (log: `ops_event` `merge_check_stuck`);
- more than 10 deliveries in an hour with a bad or missing signature: at most one alert an hour (log: `security_event` `github_signature_failures`).

An alert the webhook does not accept is tried again at the next failure.

**Upgrading an App created before issue 076.** The permissions do not change, so no installation has to approve anything. In the App's settings, check that the subscribed events are still the three in step 1. Set `ALERT_WEBHOOK_URL` if you want the alerts.

## Limitations

- **Merge queues are not supported yet.** The check runs on pull request events and lease changes, not on `merge_group` events. Don't make it required in a merge queue: GitHub would wait for a check this App never posts on the merge group's commit.
- **A short window.** A lease granted moments before a merge may not have updated the check yet. The update normally follows within 10 seconds (see **How long it takes** above).
- **What a fencing token shows.** The check shows that the agent had authority over the files, not which lease the content was made under. An agent can declare a newer token for changes it made under an earlier one. It can also leave its name out of the pull request.
- **Large pull requests.** GitHub lists at most 3,000 changed files, so a larger pull request fails the check.
- **Path spelling.** Changed file names and lease keys are compared in NFC, so a file name in NFD (as some macOS tools write it) matches a lease on the NFC spelling, and the other way round. Case is compared as the workspace's `pathCase` setting says: `sensitive` by default, as git compares, so a lease on `path:src/api.ts` does not block a change to `src/Api.ts`. Workspaces whose checkouts live on case-insensitive file systems can set it to `insensitive` (`POST settings {"pathCase":"insensitive"}` with an admin token). An `ALM-Fence:` key matches its lease under any such spelling. See [design.md](design.md#path-resources).
- **All repositories narrowed to selected.** When an installation goes from all repositories to selected ones, GitHub does not say which were removed. Their watched pull requests are not forgotten; they fail to update and alert once.
- **A lost uninstall.** If the `installation.deleted` delivery itself is lost, the binding and the watches stay, and the watches fail and alert. Redeliver it, or unbind the installation by hand.
- **Forks.** Pull requests from forks are checked on every event, but **Re-run** on a fork pull request does nothing, because GitHub sends no pull request with that event. Push again instead.

## Local development

Put the three secrets in `.dev.vars` (never committed), run `npm run dev`, and forward deliveries to `http://localhost:8787/github/webhook`, for example with a Cloudflare Tunnel. The tests need none of this: `tests/github-*.test.ts` and `tests/runtime-operator/github.test.ts` run the whole flow against recorded payloads (`tests/fixtures/github/`) and a fake GitHub API (`tests/github-fake.ts`), with a key pair generated for each run.
