**DRAFT - for counsel review**

# Privacy notice (design-partner pilot)

This notice says what the hosted Agent Lock Manager pilot service stores about you, why, for how long, and how it is deleted. "We" is [OPERATOR LEGAL NAME AND ADDRESS]. "You" is the organization in the pilot and the people whose agents and pull requests it covers. Privacy contact: [PRIVACY CONTACT].

It is built from the [data inventory](data-inventory.md), row by row: the ids below (W1, R1, ...) are the inventory's, which also gives the exact fields and the code. If the two differ, tell us; the inventory is the more detailed one.

## In short

- The service coordinates software agents. It needs names of resources and agents, not your code. **It does not store source code or diffs.** It does store file paths, branch names, commit SHAs and repository names.
- **Personal data** it can hold: GitHub logins and account names, names or other personal details your administrators and agents type into text fields, when each agent was last active and on which days, and IP addresses, in request logs and briefly to limit request rates.
- The activity ledger is kept for **30 days** by default, and its entries about approvals for **1 year** (approvals are not in use yet). You can change both. Daily usage counts, with the ids of the agents active each day, are kept for **90 days**.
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
| W5 | Replies to recent claims, takeovers and escalations, including purposes and holders. For a change of an approval (W23) also the request, with its reason | So that a retried request gets the same answer | 24 hours by default; you can set 1 minute to 30 days |
| W6 | Counters: the last fencing token, the token up to which older history may be missing, the times of the next clean-ups, how many older entries about approvals there are (W25), how far the usage counts have read the ledger and since when, and when the oldest day of them is due to be deleted | To issue increasing tokens, schedule clean-up and count usage once | Until the workspace is deleted |
| W7 | Workspace settings. Daily usage counts for the pilot: claims, conflicts, merge checks and so on, the **ids of agents active each day** and how long leases were held. For leases not yet counted as ended: agent and key (can be a **file path**) | To apply your choices, and to measure the pilot | Settings until changed. A day's counts for **90 days**, then deleted automatically, also if nobody uses the workspace. An open lease's entry until the first clean-up after the lease ends. All go when the workspace is deleted |
| W8 | Test ("gate") results: **commit SHA**, agent, status, time, note | For the merge check, if you use gates | The newest 1,000, with no age limit |
| W9 | The ledger: each change, with time, agent, key, lease, token, who acted, probe results, merge check results (commit SHA, verdict, pull request number), and a detail that can repeat names, purposes, reasons, labels and notes. For approvals (W23) also the release, the conditions and the reason. Derived from it: for each fencing token its key (can be a **file path**), agent, lease, mode, times and how it ended | An audit trail you can read, and to tell whether a token declared on a pull request still counts | **30 days** and 100,000 rows by default; you can set 1 hour to 10 years, or no limit. Rows still in use are kept longer, and so are those about approvals (W25) |
| W10 | Probes you configure: key prefix, URL, time limits, when defined | To ask your systems whether a resource is free | Until you remove them |
| W11 | The secret that signs probe requests, stored readable because the service must sign with it. If you set one, the address of your Slack channel for messages about waiting agents, also readable because we send to it, and how the last delivery went | So that your endpoint can trust the request, and to send those messages | Until replaced, or the workspace is deleted. The address until you remove it |
| W12 | Each agent's last contact: time, kind of request, when it went silent | To show which agents are reachable | One entry per agent, until it is revoked |
| W13 | Open pull requests: **repository name**, number, commit, **branch name**, **author's GitHub login**, number of files, agent and fences named, last result posted, retry state and whether we were alerted | To run the merge check | While the pull request is open and the GitHub App can see it. If GitHub's notice that it closed is lost, an hourly comparison with GitHub normally removes it; if we can no longer read the repository, it stays longer |
| W14 | The **paths of files** changed in those pull requests | To compare them with leases | As W13 |
| W15 | Merge check bookkeeping: a ledger position, a flag and a time | To avoid re-reading | Until the workspace is deleted |
| W16 | Which tenant owns the workspace, and whether it is suspended | Isolation between tenants | Until the workspace is deleted |
| W17 | The next wake-up time; for each open dashboard, its position and a hash of its credential (or your tenant id, for a tenant administrator) | To expire leases and old data, and update dashboards | Until it fires, or the dashboard closes |
| W18 | The last restore of the workspace: an id, whether it took effect, two counts | To finish a restore safely | Until the next restore |
| W19 | Open pull requests we could not check because the workspace is at its limit: **repository name**, number, commit, a link to your dashboard, retry state | To put a failing check on them, and check them once there is room | While the pull request is open and left out, at most 2,000 |
| W20 | Reports of writes that your resources refused: time, key (can be a **file path**), the token presented, the agents and leases concerned, why, and what we found. Never what was being written | To show you attempts to write without a valid lease | 30 days, and at most the newest 1,000 from trusted resources and 1,000 from other agents |
| W21 | Agents that said they are waiting for something another agent holds: agent, keys (can be **file paths**), mode, purpose, times | To let the agent that has waited longest go first, and to show who is blocked, and by whom | Until the agent gets it or stops asking, at most 7 minutes after it last asked |
| W22 | Messages to a person about a long wait: key, agents and leases concerned, times, and whether the message arrived. Only if you set an address for them | To send each message once, and to say when the wait is over | At least an hour after it opened and 30 minutes after it closed, then until the workspace is next used |
| W23 | Keys that need a person's approval: the release approved, conditions, reason, time, and who decided (a role, a token id and its label), and the same for what ended the last approval. **Not in use yet** | To record who allowed what. Nothing is checked against it yet | Until somebody unmarks the key, with no age limit |
| W24 | Open freezes of those keys: reason, time, who made them, conditions named. **Not in use yet** | To show why a key should stay closed. A freeze does not stop anything yet | Until somebody lifts them, with no age limit |
| W25 | Ledger entries about approvals that are older than W9 keeps them: who marked, approved, froze or cancelled what, when, for which release, with the conditions and the **reason** they typed. Changes of these limits, with who made them. With approvals in use, also the last restore, with the operator's reason | To answer later who allowed something, and why | **1 year** and 20,000 entries by default; you can set 30 days to 10 years, or no limit. Entries that explain a key's present state, and the last restore, are kept longer |

## What we store about your organization's account

| Id | What | Why | How long |
|---|---|---|---|
| R1 | Tenant id, label, status, dates, any limits we set for you, and hashes of your credential, the one it replaced, your recovery code and your enrollment code | To administer the account and authenticate you | Until the tenant is deleted |
| R2 | Your workspaces' names (often **owner.repo**) and dates | To route requests | Until the workspace is deleted |
| R3 | Your GitHub App installation id | To send your pull requests to your tenant only | Until unbound, you uninstall the App, or the tenant is deleted |
| R4 | Account events: created, enrolled, suspended, rotated, limits changed, GitHub App linked or removed, workspaces created, deleted and restored, your security webhook changed (its host), and so on, with time, role of who acted, and the reason we gave when it was us | An audit trail you can read | Until the tenant is deleted, with no age limit |
| R5 | One deletion record: tenant id, time, who deleted it (a role), the reason if it was us, counts | To show that the deletion happened | **Indefinitely** |
| R6 | GitHub App installations not linked to a tenant: id, **GitHub account name**, date. We record one when the App is installed, and also if you delete your tenant, or we unlink the installation, while the App is still installed | To link an installation to the right tenant | Until it is linked or you uninstall the App, with no age limit |
| R7 | The last restore of each workspace: its name, the moment restored to, the reason we gave, who did it (a role), times and technical markers; until it finishes, also the ids of revoked tokens and agents, and for keys that need an approval the open freezes, what ended the last approval, the start of the reasons given, and who gave them (a role, a token id and its label) | To finish or undo a restore safely | Until the next restore, or the workspace is deleted |
| R8 | The times of recent GitHub notices whose signature was wrong, for all tenants together, and of our last alert. Nothing about who sent them | To notice a wrong secret or an attack | At most 11 times, until a later one replaces them |
| R9 | Your security webhook, if you set one: its full address, the secret we sign with (readable, because we sign with it), and how the last delivery went | To tell you at once what we do to your account | Until you remove it or the tenant is deleted |
| R10 | Notices on their way to that address, with a copy of the address and secret | To send them, and to try again if your endpoint is down | Until delivered, at most about an hour |

## Logs

Logs are kept by Cloudflare for **at most 7 days** and are not removed early when you delete a workspace or tenant. Our own log lines (L1 to L8 and L11) hold ids, counts and error details, not names, file paths, tokens or the text your agents write. "Error details" are the kind of error and where in our code it happened.

| Id | What | Why |
|---|---|---|
| L1 | Refused cross-tenant requests: tenant ids, an internal workspace id, reason | Security |
| L2 | Failed consistency checks: a count and rule names | Reliability |
| L3 | Results of our own test runs, in staging only, and alerts we could not send | Reliability |
| L4 | Workspace errors: error details, retry count | Fixing faults |
| L5 | Failed probes: lease and probe ids, error | Fixing faults |
| L6 | Account registry errors and failed rate limit checks: error details, counts | Fixing faults |
| L7 | Failed merge checks: GitHub's installation and **repository ids**, pull request number, error details | Fixing faults |
| L8 | GitHub deliveries and resyncs: tenant id, GitHub's installation and **repository ids**, counts, error details | Fixing faults |
| L9 | Cloudflare's record of each request: address requested (with tenant and workspace name), method, status, headers and connection data, which can include your **IP address** and approximate location. Credentials are masked, and query strings are left out. Not the content of requests or replies | Security and fixing faults |
| L10 | Timing of our own test runs, in staging only; no data about you. Kept three months | Reliability |
| L11 | Security webhook notices we could not deliver: tenant id, notice id, kind of event, error. Not the address or the reason | Fixing faults |

## What we handle but do not store

| Id | What |
|---|---|
| M1 | Diffs. GitHub includes them when we ask which files a pull request changes. We keep only the file names |
| M2 | GitHub's notifications, and hourly lists of your open pull requests, both including pull request descriptions. We read two kinds of line from a description (`ALM-Agent:` and `ALM-Fence:`) and keep only the id, key and number |
| M3 | Your tokens, credentials and codes as you send them, and once when we issue them. We store only hashes, except the secret of your security webhook (R9) |
| M4 | Short-lived GitHub access tokens: for one repository to run the merge check, and read-only for the repositories you gave the App to compare open pull requests |
| M5 | Request counts, to limit rates: by access token, by tenant, and by the **IP address** a request comes from (for IPv6, its first half). Cloudflare counts addresses for us over 10-second periods. We do not store them |
| M6 | A single-use ticket that opens your dashboard's live view, for up to 30 seconds |
| M7 | Your tenant's and workspace's names, status and limits, and a hash of a tenant credential, reused for up to 5 seconds so that not every request asks the account registry |
| M8 | When your tenant last asked for a comparison with GitHub, to limit how often |

## Copies outside the service

| Id | What |
|---|---|
| X1 | The merge check posts its result to your pull request on GitHub, with agent names, keys, purposes, reasons, notes, the author's login, file paths, the workspace name and a link containing your tenant id. **On a public repository anyone can read it.** We cannot remove it; GitHub's terms apply |
| X2 | If you configure a probe, we send your endpoint the key, lease id, agent ids, token and times |
| X3 | Your own browser and tools can keep your token |
| X4 | Cloudflare keeps a recovery history of the stored data for **30 days** |
| X5 | If a merge check keeps failing, an alert goes to our own alert channel, if we have set one up: your tenant id, workspace name, and the **repository names** and numbers of the pull requests. [Operator: name the channel and how long it keeps messages.] |
| X6 | If you set a security webhook, we send that address a notice of what we do to your account and of changes to its credentials: ids, event, time, workspace name, role of who acted, and our reason |
| X7 | If you set a Slack address for messages about waiting agents, we send that channel a message when an agent has waited too long, and another when it is over: the workspace name, the key (can be a **file path**), the names and purposes of the agents that hold it and wait for it, the name of an agent it is kept for or that is next in line, how long they have waited or been silent, and when they expect to be done or to have their turn. The start of an agent's id is sent only if its name does not tell it apart. Everyone in the channel can read it. We cannot remove it; your agreement with Slack applies |

## Who can see it

- **Every agent and administrator of a workspace** can read its state and ledger, including other agents' purposes.
- **Other tenants** cannot.
- **We can.** The operator credential does not open your workspaces, but we run the deployment and control its Cloudflare account, so we have the technical ability to read or change stored data and logs. We do so only to operate, secure and support the service, or when the law requires it. See [scope and limits](scope-and-limits.md#1-the-operator-has-platform-level-access).
- **Cloudflare** hosts the service, its storage and its logs. **GitHub** receives check results and sends pull request notifications if you install the App. **Slack** receives messages about waiting agents if you set an address for them. See the [DPA](dpa.md#annex-c-subprocessors).

We do not restrict which country the data is stored in. [Counsel: transfers.]

## Deletion and the 30-day recovery window

You can delete a workspace or your whole tenant at any time, with your own credential. Requests stop being served at once and the stored data is removed. After that:

- **For up to 30 days** the deleted data can still be recovered from Cloudflare's point-in-time history. After that nobody can recover it. This also applies to data removed when it reaches its age limit, so a ledger row or a day's usage counts can stay recoverable for about 30 days after they are deleted.
- **A workspace you have not deleted** can be put back by us to an earlier moment in those 30 days, for example after damage. Data removed since that moment returns, and you see the restore in your account events. What is past its age limit is then removed again automatically, normally within minutes.
- **For up to 7 days** log lines remain.
- **For up to about an hour** notices of the deletion can still be on their way to your security webhook (R10).
- **Indefinitely**, one record remains that a tenant with your id was deleted (R5).
- Results on GitHub remain until you remove them, and alerts already sent to our alert channel (X5) and messages in your Slack channel (X7) are not removed. Uninstall the GitHub App yourself: until you do, we keep a record of the installation with your GitHub account name (R6).

## Your choices and rights

You can read the state, ledger, settings and account events at any time through the API, change retention, revoke agents and tokens, and delete a workspace or tenant.

Depending on where you are, people may have rights to access, correct, delete or object to the use of their personal data. Contact [PRIVACY CONTACT], or your organization, which decides what is put into the service. **A limit to know about:** the service cannot today correct or remove one person's details inside a workspace, such as a GitHub login on an agent. That needs the workspace to be deleted, or for ledger entries, the retention period to pass.

[Counsel: controller and processor roles, legal bases, supervisory authority, and any wording required by state or national law.]

## Changes

We will tell pilot partners before a change that stores new kinds of data or keeps data longer. Version: draft of 2026-12-21.
