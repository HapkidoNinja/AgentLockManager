# 10-minute quickstart

One developer, one agent: from a new tenant to Claude Code claiming and releasing a file. The target is **10 minutes or less**. It has not been timed by anyone other than the author; the timed run is tracked in [#86](https://github.com/HapkidoNinja/AgentLockManager/issues/86).

Were you invited to try a hosted deployment, and want to see two agents and a Slack message? Follow [First test](first-test.md) instead.

This path is **advisory**: nothing here stops an edit made without a lease. For the GitHub merge check, more agents and troubleshooting, use the [onboarding runbook](onboarding.md), which also lists [what enforces what](onboarding.md#read-this-first-what-enforces-what).

**You need**

- From the operator of the deployment: its URL, your tenant id, and a one-time enrollment code (valid 24 hours). Running your own single-team deployment instead? Follow the [README quick start](../README.md#quick-start).
- Claude Code, `curl`, and a password manager. Run the commands in bash (on Windows, Git Bash).

## 1. Redeem the enrollment code

```bash
export ALM_URL=https://<the deployment> ALM_TENANT=<your tenant id> ALM_WORKSPACE=quickstart
T=$ALM_URL/v1/tenants/$ALM_TENANT

read -rs ENROLL_CODE     # paste the code; it is not echoed
curl -X POST $T/enroll -d "{\"code\":\"$ENROLL_CODE\"}"
# -> {"tenant":{...},"credential":"almt_...","recoveryCode":"almrecover_..."}
```

**Save the credential and the recovery code now.** They are shown once, and the operator cannot reset them.

## 2. Create a workspace and register one agent

```bash
read -rs CRED            # paste the almt_ credential
curl -X POST $T/workspaces -H "authorization: Bearer $CRED" -d "{\"name\":\"$ALM_WORKSPACE\"}"
curl -X POST $T/workspaces/$ALM_WORKSPACE/agents -H "authorization: Bearer $CRED" -d '{"name":"my-laptop"}'
# -> {"id":...,"token":"alm_...",...}

read -rs ALM_TOKEN; export ALM_TOKEN    # paste the agent's alm_ token
```

(For the merge check, the workspace is named `<owner>.<repo>` instead: see the [runbook](onboarding.md#4-tenant-administrator-create-the-workspace).)

## 3. Connect Claude Code

From your project's folder, in the same shell:

```bash
claude mcp add --transport http agent-locks $ALM_URL/mcp/$ALM_TENANT/$ALM_WORKSPACE \
  --header "Authorization: Bearer $ALM_TOKEN"
claude
```

`claude mcp add` saves the token in Claude Code's configuration. To share the setup with a team without saving tokens, use a [`.mcp.json`](onboarding.md#9-developer-connect-claude-code) instead.

Run `/mcp`: `agent-locks` should be connected.

## 4. Claim and release

Ask Claude:

> Using agent-locks, claim `path:README.md` with the purpose "quickstart", show me the result, then release it.

You should see `"status": "granted"` with a fencing token, then `"released": true`.

## 5. See it refuse a second agent

Claim again, and this time do not release:

> Using agent-locks, claim `path:src/` with ttlSeconds 600 and keep it.

Register a second agent (repeat the `agents` call in step 2 with another name), then, as that agent:

```bash
curl -X POST $T/workspaces/$ALM_WORKSPACE/claim -H "authorization: Bearer <second agent's token>" \
  -d '{"key":"path:src/app.ts","nonce":"qs-1"}'
# -> {"status":"conflict","holders":[{"agentId":...,"key":"path:src/",...}]}
```

Then tell Claude to release its lease.

## Next

- Make your agents claim before they edit: the [`CLAUDE.md` block](onboarding.md#9-developer-connect-claude-code).
- [Install the `alm` CLI](onboarding.md#7-developer-install-the-cli), run `alm doctor`, and hold a lease around a command.
- [Add the Claude Code hook](onboarding.md#12-developer-block-edits-without-a-lease-claude-code-hook) to block edits made without a lease.
- [Turn on the GitHub merge check](onboarding.md#6-github-install-the-app-bind-it-require-the-check).
