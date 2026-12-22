**DRAFT - for counsel review**

# Privacy notice (design-partner pilot)

This notice says what the hosted Agent Lock Manager pilot service stores about you, why, for how long, and how it is deleted. "We" is [OPERATOR LEGAL NAME AND ADDRESS]. "You" is the organization in the pilot and the people whose agents and pull requests it covers. Privacy contact: [PRIVACY CONTACT].

It is built from the [data inventory](data-inventory.md), row by row: the ids below (W1, R1, ...) are the inventory's, which also gives the exact fields and the code. If the two differ, tell us; the inventory is the more detailed one.

## In short

- The service coordinates software agents. It needs names of resources and agents, not your code. **It does not store source code or diffs.** It does store file paths, branch names, commit SHAs and repository names.
- **Personal data** it can hold: GitHub logins, names or other personal details your administrators and agents type into text fields, when each agent was last active, and IP addresses in request logs.
- The activity ledger is kept for **30 days** by default. You can change that.
- Request and error **logs are kept for at most 7 days**.
- Deleted data can be recovered by us for up to **30 days**, and is gone for good after that.
- We do not sell data, use it for advertising, or use it to train models. [Operator to confirm before signing.]

**Please do not put secrets or unnecessary personal data in purposes, names, labels, notes or metadata.** They are stored as written, other agents in the workspace can read them, and the merge check can show them on GitHub.

## What we store in your workspace

| Id | What | Why | How long |
|---|---|---|---|
| W1 | Resources you define: key, rank, allowed modes, description | To know what can be claimed, and in which order | Until the workspace is deleted |
| W2 | Agents: id, name, metadata (which can include a **GitHub login**), when registered and revoked | To identify agents, and match them to pull request authors | Until the workspace is deleted, even if the agent is revoked |
| W3 | Access tokens: id, hash (not the token), role, agent, label, when created, expired and revoked | To authenticate requests | Until the workspace is deleted, even if the token has expired or is revoked |
| W4 | Leases: id, key (can be a **file path**), agent, mode, rank, fencing token, times, estimated end, purpose or escalation reason | The service's purpose: who holds what | Until the lease is released, expires or is taken over |
| W5 | Replies to recent claims, takeovers and escalations, including purposes and holders | So that a retried request gets the same answer | 24 hours by default; you can set 1 minute to 30 days |
| W6 | Counters: the last fencing token, the time of the next clean-up, and how far the usage counts have read the ledger and since when | To issue increasing tokens, schedule clean-up and count usage once | Until the workspace is deleted |
| W7 | Workspace settings. Daily usage counts for the pilot: claims, conflicts, merge checks and so on, the **ids of agents active each day** and how long leases were held. For leases not yet counted as ended: agent and key (can be a **file path**) | To apply your choices, and to measure the pilot | Settings until changed. A day's counts until a later day reuses their place, 100 days or more later, with **no age limit**, so longer than the ledger. All until the workspace is deleted |
| W8 | Test ("gate") results: **commit SHA**, agent, status, time, note | For the merge check, if you use gates | The newest 1,000, with no age limit |
| W9 | The ledger: each change, with time, agent, key, lease, token, who acted, probe results, merge check results (commit SHA, verdict, pull request number), and a detail that can repeat names, purposes, reasons, labels and notes | An audit trail you can read | **30 days** and 100,000 rows by default; you can set 1 hour to 10 years, or no limit. Rows still in use are kept longer |
| W10 | Probes you configure: key prefix, URL, time limits, when defined | To ask your systems whether a resource is free | Until you remove them |
| W11 | The secret that signs probe requests, stored readable because the service must sign with it | So that your endpoint can trust the request | Until replaced, or the workspace is deleted |
| W12 | Each agent's last contact: time, kind of request, when it went silent | To show which agents are reachable | One entry per agent, until it is revoked |
| W13 | Open pull requests: **repository name**, number, commit, **branch name**, **author's GitHub login**, number of files, agent and fences named, last result posted, retry state | To run the merge check | While the pull request is open. If GitHub's notice that it closed never arrives, longer |
| W14 | The **paths of files** changed in those pull requests | To compare them with leases | As W13 |
| W15 | Merge check bookkeeping: a ledger position and a flag | To avoid re-reading | Until the workspace is deleted |
| W16 | Which tenant owns the workspace, and whether it is suspended | Isolation between tenants | Until the workspace is deleted |
| W17 | The next wake-up time; for each open dashboard, its position and a hash of its credential | To expire leases and update dashboards | Until it fires, or the dashboard closes |
| W18 | The last restore of the workspace: an id, whether it took effect, two counts | To finish a restore safely | Until the next restore |

## What we store about your organization's account

| Id | What | Why | How long |
|---|---|---|---|
| R1 | Tenant id, label, status, dates, and hashes of your credential, the one it replaced, your recovery code and your enrollment code | To administer the account and authenticate you | Until the tenant is deleted |
| R2 | Your workspaces' names (often **owner.repo**) and dates | To route requests | Until the workspace is deleted |
| R3 | Your GitHub App installation id | To send your pull requests to your tenant only | Until unbound, or the tenant is deleted |
| R4 | Account events: created, enrolled, suspended, rotated, workspaces created, deleted and restored, and so on, with time and role of who acted | An audit trail you can read | Until the tenant is deleted, with no age limit |
| R5 | One deletion record: tenant id, time, who deleted it (a role), counts | To show that the deletion happened | **Indefinitely** |
| R6 | GitHub App installations not yet linked to a tenant: id, **GitHub account name**, date | To link an installation to the right tenant | Not used today |
| R7 | The last restore of each workspace: its name, the moment restored to, the reason we gave, who did it (a role), times and technical markers | To finish or undo a restore safely | Until the next restore, or the workspace is deleted |

## Logs

Logs are kept by Cloudflare for **at most 7 days** and are not removed early when you delete a workspace or tenant. Our own log lines (L1 to L8) hold ids, counts and error details, not names, file paths, tokens or the text your agents write. "Error details" are the kind of error and where in our code it happened.

| Id | What | Why |
|---|---|---|
| L1 | Refused cross-tenant requests: tenant ids, an internal workspace id, reason | Security |
| L2 | Failed consistency checks: a count and rule names | Reliability |
| L3 | Results of our own test runs, in staging only, and alerts we could not send | Reliability |
| L4 | Workspace errors: error details, retry count | Fixing faults |
| L5 | Failed probes: lease and probe ids, error | Fixing faults |
| L6 | Account registry errors and failed rate limit checks: error details, counts | Fixing faults |
| L7 | Failed merge checks: GitHub's **repository id**, pull request number, error details | Fixing faults |
| L8 | GitHub deliveries and resyncs: tenant id, GitHub's installation and **repository ids**, counts, error details | Fixing faults |
| L9 | Cloudflare's record of each request: address requested (with tenant and workspace name), method, status, headers and connection data, which can include your **IP address** and approximate location. Credentials are masked, and query strings are left out. Not the content of requests or replies | Security and fixing faults |
| L10 | Timing of our own test runs, in staging only; no data about you. Kept three months | Reliability |

## What we handle but do not store

| Id | What |
|---|---|
| M1 | Diffs. GitHub includes them when we ask which files a pull request changes. We keep only the file names |
| M2 | GitHub's notifications, including pull request descriptions. We read two kinds of line from a description (`ALM-Agent:` and `ALM-Fence:`) and keep only the id, key and number |
| M3 | Your tokens, credentials and codes as you send them, and once when we issue them. We store only hashes |
| M4 | Short-lived GitHub access tokens for your repository |
| M5 | Request counts, to limit rates |
| M6 | A single-use ticket that opens your dashboard's live view, for up to 30 seconds |

## Copies outside the service

| Id | What |
|---|---|
| X1 | The merge check posts its result to your pull request on GitHub, with agent names, keys, purposes, reasons, notes, the author's login, file paths, the workspace name and a link containing your tenant id. **On a public repository anyone can read it.** We cannot remove it; GitHub's terms apply |
| X2 | If you configure a probe, we send your endpoint the key, lease id, agent ids, token and times |
| X3 | Your own browser and tools can keep your token |
| X4 | Cloudflare keeps a recovery history of the stored data for **30 days** |

## Who can see it

- **Every agent and administrator of a workspace** can read its state and ledger, including other agents' purposes.
- **Other tenants** cannot.
- **We can.** The operator credential does not open your workspaces, but we run the deployment and control its Cloudflare account, so we have the technical ability to read or change stored data and logs. We do so only to operate, secure and support the service, or when the law requires it. See [scope and limits](scope-and-limits.md#1-the-operator-has-platform-level-access).
- **Cloudflare** hosts the service, its storage and its logs. **GitHub** receives check results and sends pull request notifications if you install the App. See the [DPA](dpa.md#annex-c-subprocessors).

We do not restrict which country the data is stored in. [Counsel: transfers.]

## Deletion and the 30-day recovery window

You can delete a workspace or your whole tenant at any time, with your own credential. Requests stop being served at once and the stored data is removed. After that:

- **For up to 30 days** the deleted data can still be recovered from Cloudflare's point-in-time history. After that nobody can recover it. This also applies to ledger rows removed when they reach their age limit, so a row can stay recoverable for about 30 days after it leaves the ledger.
- **A workspace you have not deleted** can be put back by us to an earlier moment in those 30 days, for example after damage. Data removed since that moment returns, and you see the restore in your account events.
- **For up to 7 days** log lines remain.
- **Indefinitely**, one record remains that a tenant with your id was deleted (R5).
- Results on GitHub remain until you remove them. Uninstall the GitHub App yourself.

## Your choices and rights

You can read the state, ledger, settings and account events at any time through the API, change retention, revoke agents and tokens, and delete a workspace or tenant.

Depending on where you are, people may have rights to access, correct, delete or object to the use of their personal data. Contact [PRIVACY CONTACT], or your organization, which decides what is put into the service. **A limit to know about:** the service cannot today correct or remove one person's details inside a workspace, such as a GitHub login on an agent. That needs the workspace to be deleted, or for ledger entries, the retention period to pass.

[Counsel: controller and processor roles, legal bases, supervisory authority, and any wording required by state or national law.]

## Changes

We will tell pilot partners before a change that stores new kinds of data or keeps data longer. Version: draft of 2026-12-21.
