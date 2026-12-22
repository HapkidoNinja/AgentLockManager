**DRAFT - for counsel review**

# Support and incident escalation (design-partner pilot)

How to get help, and what happens when something goes wrong. "Escalation" here means raising a problem with a person. The product feature called [escalation](../design.md#escalation) is something else.

Response times are **targets for a pilot run by a small team**, not a service level agreement. Those in [brackets] are proposals to be confirmed before signing.

## Contacts

| For | Use |
|---|---|
| Questions, bugs, requests | [SHARED CHANNEL WITH THE PARTNER], or a GitHub issue if it contains nothing confidential. **The issue tracker is public.** |
| The service is down or blocking your work | [URGENT CONTACT] |
| A security vulnerability | GitHub's **Report a vulnerability** on the repository ([security policy](../../SECURITY.md)). Never a public issue. |
| A suspected leak or misuse of your data | [SECURITY CONTACT], and [URGENT CONTACT] |
| Privacy requests | [PRIVACY CONTACT] |

Support hours: [HOURS, TIME ZONE]. There is no on-call rota outside them.

## Severity and targets

| Severity | Examples | First reply | Updates |
|---|---|---|---|
| **S1** | Two agents were granted conflicting leases. Another tenant's data was visible. A credential was exposed by the service. The service is down for everyone. | [2 support hours] | [Every 4 support hours] |
| **S2** | Your workspace is unusable. The merge check blocks all your merges. The hook blocks all edits while the service seems healthy. | [4 support hours] | [Daily] |
| **S3** | One feature fails and there is a workaround. | [2 working days] | [Weekly] |
| **S4** | Questions, ideas, documentation. | [5 working days] | As agreed |

Vulnerability reports are acknowledged within 3 business days, as the security policy says.

## Before you contact us

1. Run `alm doctor`. Each failure says how to fix it.
2. Look at the [troubleshooting table](../onboarding.md#troubleshooting).
3. For a stuck lease, see who holds it (`alm state`, `alm agents`). It expires by itself, or your administrator can revoke the holder's token.

Then send: the time and time zone, tenant and workspace, what you ran and what you got, the `alm doctor` output, and any agent id, lease id or ledger `seq`.

**Never send a token, credential, recovery code or enrollment code.** If you did, revoke or rotate it and tell us.

## Get working again first

If the service is blocking your team, you do not need to wait for us:

| Blocked by | Way out | Who can |
|---|---|---|
| The Claude Code hook | Remove it from `.claude/settings.json` or `.claude/settings.local.json`, and restart Claude Code | Any developer |
| The required merge check | Make the check not required in the ruleset or branch protection | A repository administrator |
| `alm claim -- <command>` | Run the command directly, after checking that nobody else is running it | Whoever runs it |
| A lease held by a dead agent | Wait for its TTL, or `POST revoke` for its token | Your tenant administrator |
| A workspace escalation | Its holder releases it, it lapses (10 minutes at most without a heartbeat), or your administrator revokes the holder | Its holder, or your tenant administrator |

Agents are uncoordinated while a guard is off. Put it back afterwards.

## How an incident is handled

1. **Report or alert.** You tell us, or our monitoring does. The canary that watches the service runs from a staging deployment, and is still being set up ([#75](https://github.com/HapkidoNinja/AgentLockManager/issues/75), [#88](https://github.com/HapkidoNinja/AgentLockManager/issues/88)). Until then we may learn of an outage from you.
2. **Triage.** We confirm the severity and name one person who owns the incident.
3. **Contain.** We may suspend your tenant if that protects your data. Suspension stops all requests, keeps your data, and leases still expire. We tell you when we do it. If you set a [security webhook](../onboarding.md#security-webhook), the service also tells you at once, with the reason.
4. **Fix and check.** For a correctness problem we ask you to run, or let us talk you through, the read-only check `GET .../verify` on your workspace. The operator credential cannot call it.
5. **Close.** For S1 and S2 you get a short written account: what happened, what was affected, what changes. [Within 5 working days.]

**If nobody replies** within the target, use [URGENT CONTACT], then [SECOND CONTACT].

**Personal data.** If an incident affects personal data, the notice terms in the [DPA](dpa.md#7-personal-data-breaches) apply.

**Platform access during support.** We ask you before we use platform-level access to look at your stored data, unless waiting would put you or others at risk. In that case we tell you afterwards what we looked at and why.

## What we cannot do

- **Reset your credential.** Use your recovery code. If you have lost both, see the [recovery policy](agreement.md#5-credentials-and-recovery).
- **Read your workspace with the operator credential.** The service refuses it. You may have to send us the output we need.
- **Promise a restore.** The platform keeps 30 days of recovery history, and a restore procedure is built, but it has not been rehearsed on the deployed service yet ([#78](https://github.com/HapkidoNinja/AgentLockManager/issues/78)).
- **See old logs.** They are kept for at most 7 days, so report problems soon.
- **Fix GitHub, Cloudflare or your editor.** We help you work out which one it is.
