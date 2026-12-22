**DRAFT - for counsel review**

# Scope and limitations (design-partner pilot)

What the pilot service does, what it does not do, and what you should not rely on it for. It is part of the [design-partner agreement](agreement.md). The technical detail is in the [onboarding runbook](../onboarding.md#read-this-first-what-enforces-what) and [design.md](../design.md). Statements describe the code as of 2026-12-21.

## In scope

- One tenant for you on a hosted deployment **shared with the other design partners**, with workspaces you create and administer.
- Leases on files and named resources, takeover, fencing tokens, escalation and the ledger, through MCP, the `alm` CLI, the HTTP API and the dashboard.
- The Claude Code hook, and the GitHub merge check.
- [Support](support.md) during the pilot.

## What enforces, and what only advises

| Part | Standing | What that means |
|---|---|---|
| **MCP tools** | **Advisory** | They work only if the agent claims first and obeys a refusal. If the service is unreachable the tool returns an error, and the agent can still edit. |
| **Claude Code hook** | **Enforced, fail-closed** | With `"onFailure": "block"` and Claude Code 2.1.295 or newer, `Edit`, `Write`, `MultiEdit` and `NotebookEdit` are blocked unless the agent holds an exclusive lease on the file. They are blocked too when the service is unreachable. **It does not cover `Bash`** or other tools that change files, and a developer can remove it. |
| **Cursor** | **Advisory only** | Cursor can use the MCP tools. Nothing stops it from editing without a lease. Claude Code is the only editor where edits are blocked. |
| **`alm claim <key> -- <command>`** | Enforced for that command only | The command does not start without the lease, and is stopped if the lease is lost. Nothing stops someone from running it without `alm`. |
| **GitHub merge check** | **Advisory** | It blocks a merge only if you make it a required check. It lags lease changes by seconds, reads path leases only, and your repository administrators control it. If the service cannot reach GitHub, the last result stands. |
| **Merge queues** | **Not supported** | The check never runs on a merge group. Do not require it on a branch with a merge queue: merges would wait for a result that never comes. |
| **Fencing (`alm fence`, `validate_fence`)** | **Advisory** | The answer can be out of date by the time you write. A stale write is stopped only by a system that checks the token inside its own write, as in the [fenced migration example](../../examples/fenced-migration/README.md). |
| **Takeover** | Depends on your probe | With a probe configured, the service asks your system whether the resource is free. Without one it takes the agent's word, and records that. |
| **Escalation** | Stops new claims, takeovers and guarded merges | It does not stop a process that ignores the service, and any agent in the workspace can ask for one. |

## Things you should know before you sign

### 1. The operator has platform-level access

The operator secret cannot open your workspaces: the service refuses it, and it cannot rotate or reset your credential. **That is a rule in the software, not a barrier against the people who run it.** Whoever controls the deployment's Cloudflare account can:

- read or change stored data and logs, and restore earlier states within the 30-day recovery window;
- deploy different code, which could read credentials and requests as they arrive;
- use the GitHub App's private key, which gives access to pull requests (diffs included) and to check runs in repositories where you installed the App.

There are no customer-held encryption keys, and such access does not appear in your ledger. If this is not acceptable for a repository, do not connect it, or [run your own copy](../../README.md#quick-start) under the project's license.

### 2. The operator sees your enrollment code once

Creating your tenant shows the operator a one-time enrollment code, which the operator passes to you. A replacement code, if the first expires unused, is also shown once. Whoever redeems a code first becomes the tenant's administrator. So redeem it promptly, and check that your tenant's events show `tenant_enrolled` with the code id you were given. If your code is refused, stop and tell us: someone else may have used it. The operator never sees the credential or recovery code you receive in exchange, and cannot issue another code after you have enrolled.

### 3. The operator can suspend, delete and link

With the operator secret, the operator can suspend or delete your tenant and link or unlink GitHub installations. These appear in your tenant's events, which you can read; after a deletion only the operator can read what remains. The operator must give a reason each time, which is in the event. If you set a [security webhook](../onboarding.md#security-webhook), each of these is also sent to you, normally within seconds. The operator cannot see, change or remove it. Without one you are not notified.

### 4. Losing both secrets means starting again

The operator cannot reset your credential. See the [recovery policy](agreement.md#5-credentials-and-recovery).

### 5. Everyone in a workspace sees everything in it

Any agent token can read the whole workspace, including other agents' purposes. Use separate workspaces for work that must stay apart. Check results are visible to everyone who can read the repository, and **public on a public repository**.

## Not available in the pilot

- Merge queue support ([#51](https://github.com/HapkidoNinja/AgentLockManager/issues/51)).
- Single sign-on and OAuth ([#50](https://github.com/HapkidoNinja/AgentLockManager/issues/50)). Access is by token.
- Quotas between tenants ([#72](https://github.com/HapkidoNinja/AgentLockManager/issues/72), open). Requests are limited per token and per workspace only, so another tenant's load could affect you.
- A tested restore procedure ([#78](https://github.com/HapkidoNinja/AgentLockManager/issues/78), open), and a full data export.
- Correcting or removing one person's data without deleting the workspace.
- A choice of storage region.
- An uptime commitment, certification such as SOC 2, or an independent security audit.

## Not suitable for

- Being the only safeguard on a production system. Keep your existing controls: reviews, backups, deploy approvals, database permissions.
- Safety-critical systems.
- Special categories of personal data, payment card data, health data or secrets in any field.
- Repositories whose file paths, branch names or repository name are themselves confidential, unless you accept that they are stored.

## If the service is down

| You use | What happens | What you can do |
|---|---|---|
| Claude Code hook | Edits are blocked | Wait, or remove the hook from the settings file. Your team decides |
| `alm claim -- <command>` | The command does not start. One already running is stopped once heartbeats have failed for longer than the lease TTL | Wait, or run the command without `alm`, having checked that nobody else is |
| MCP only | Tool calls fail and edits continue uncoordinated | Tell your agents to stop, or accept the risk |
| Required merge check | New commits get no result, so merging waits | A repository administrator can make the check not required |
