# First test: two agents, one file, one Slack message

For someone who was sent a one-time code. Two Claude Code windows will want the same file. The second one has to wait, and a message in your own Slack tells you so. Aim: **20 minutes** from the code to that message.

> **Before you start**
>
> - This is an early prototype on a test service. It can break, change or be down, and nobody promises otherwise.
> - The person who runs it can read what you send: file paths, agent names, the purposes your agents write, and your Slack webhook address. **Put no secrets and no confidential names in any of them.** The contents of your files are not sent.
> - You can [delete your data](#delete-your-data) yourself at any time.
> - Questions, or something looks wrong? Reply to whoever invited you.

**You need**

- From your invitation: the service address, your tenant id, and the one-time code. The code works once, for 24 hours.
- [Claude Code](https://code.claude.com/docs/en/setup), signed in.
- A Slack workspace where you may add an app. If yours needs an admin's approval, a free workspace of your own is quicker.
- A Bash or Zsh terminal: Terminal on macOS or Linux, **Git Bash on Windows**. The commands do not work in PowerShell.

Copy each block whole, paste it, and press Enter. What you paste at a "not shown" prompt stays invisible.

## 1. Get a Slack webhook and test it

Do this first: it does not need the code, and it is the step most likely to need someone else.

1. Open <https://api.slack.com/apps>, choose **Create New App**, start with an empty app ("From scratch" or "Pick features"), and give it a name and your workspace.
2. Under **Incoming Webhooks**, switch them on, choose **Add New Webhook to Workspace**, and pick a channel.
3. Copy the webhook URL. It works like a password: whoever has it can post to that channel.
4. Open a terminal and keep it open until step 3 is done. We call it the **setup terminal**. Paste this:

```bash
{
printf 'Slack webhook URL (not shown): '; read -rs SLACK_URL; echo
curl -sS -X POST "$SLACK_URL" -H 'content-type: application/json' -d '{"text":"Hello from the setup guide."}'; echo
}
```

**You should see** `ok` in the terminal, and "Hello from the setup guide." in the channel. Anything else is between you and Slack: `invalid_token` or `no_service` means that the URL is incomplete or was removed, `action_prohibited` that an admin has blocked it.

## 2. Redeem the code

In the setup terminal:

```bash
{
printf 'Service address (https://...): '; read -r ALM_URL; ALM_URL=${ALM_URL%/}
case "$ALM_URL" in
https://*)
  printf 'Tenant id: '; read -r ALM_TENANT
  printf 'One-time code (not shown): '; read -rs CODE; echo
  T="$ALM_URL/v1/tenants/$ALM_TENANT"
  ANSWER=$(curl -sS -X POST "$T/enroll" -d "{\"code\":\"$CODE\"}")
  CRED=$(printf '%s' "$ANSWER" | sed -n 's/.*"credential":"\([^"]*\)".*/\1/p')
  RECOVERY=$(printf '%s' "$ANSWER" | sed -n 's/.*"recoveryCode":"\([^"]*\)".*/\1/p')
  if [ -n "$CRED" ]; then printf '\nCredential:    %s\nRecovery code: %s\n' "$CRED" "$RECOVERY"; else printf '%s\n' "$ANSWER"; fi
  ;;
*) unset T; echo 'Stopped: the address must start with https:// - nothing was sent. Paste the block again.' ;;
esac
}
```

**You should see** a credential that starts with `almt_` and a recovery code that starts with `almrecover_`. **Save both in your password manager now.** They are shown only once, and nobody can look them up for you.

`unauthorized` instead? Check the tenant id and run the block again. If it stays, tell whoever invited you: the code may have expired, or somebody else used it.

## 3. Create a workspace and two agents

In the setup terminal. This also makes a small test folder, `~/alm-first-test`, so that nothing touches your own projects:

```bash
{
W="$T/workspaces/first-test"; AUTH="authorization: Bearer $CRED"
ANSWER=$(curl -sS -X POST "$T/workspaces" -H "$AUTH" -d '{"name":"first-test"}'); printf '%s\n' "$ANSWER"
case "$ANSWER" in
*'"created":'*)
  mkdir -p ~/alm-first-test/project
  echo '# Test' > ~/alm-first-test/project/README.md
  curl -sS -X POST "$W/notice-address" -H "$AUTH" -d "{\"kind\":\"slack\",\"url\":\"$SLACK_URL\"}"; echo
  for A in a b; do
    ANSWER=$(curl -sS -X POST "$W/agents" -H "$AUTH" -d "{\"name\":\"agent-$A\"}")
    TOKEN=$(printf '%s' "$ANSWER" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    if [ -n "$TOKEN" ]; then
      (umask 077; printf 'export ALM_URL=%s ALM_TENANT=%s ALM_WORKSPACE=first-test ALM_TOKEN=%s\n' "$ALM_URL" "$ALM_TENANT" "$TOKEN" > ~/alm-first-test/agent-$A.env)
      echo "agent-$A is ready"
    else printf '%s\n' "$ANSWER"; fi
  done
  printf '{"mcpServers":{"agent-locks":{"type":"http","url":"%s","headers":{"Authorization":"Bearer ${ALM_TOKEN}"}}}}\n' "$ALM_URL/mcp/$ALM_TENANT/first-test" > ~/alm-first-test/project/.mcp.json
  ;;
esac
}
```

**You should see** four lines: one with `"created":true`, one with `"kind":"slack"`, then `agent-a is ready` and `agent-b is ready`. Once you have seen them, do not run this step again: it would make two new agents, and the file would still belong to the old one.

## 4. Window A: take the file

Open a **new terminal**:

```bash
cd ~/alm-first-test/project && . ../agent-a.env && claude
```

Claude Code may first ask two things:

- Whether you trust the folder: yes.
- Whether to use the new MCP server `agent-locks`. **Do not just press Enter:** "Continue without using this MCP server" is the choice already marked. Move up to **Use this MCP server** with the arrow key.

Then paste this. If Claude asks whether it may use the tool, allow it:

```text
Using agent-locks, claim path:README.md with ttlSeconds 1800 and the purpose "rewrite the intro". Show me the status of the claim. Keep the lease and do nothing else.
```

**You should see** the status `granted`. Leave the window open.

## 5. Window B: want the same file

Open **another new terminal**. It uses the other agent's token, which is what makes it a second agent. Answer the same two questions the same way:

```bash
cd ~/alm-first-test/project && . ../agent-b.env && claude
```

Then paste this:

```text
Using agent-locks, claim path:README.md with the purpose "fix a typo" and wait set to {"pingAfterSeconds": 30}. Show me the status and who holds it. Then stop: do not withdraw the wait.
```

**You should see** the status `conflict`, and who holds the file: another agent, shown by its id. About 30 seconds later a message arrives in your Slack channel:

> **`agent-b` has waited 30 s for `README.md`**

**That is the test.** Please tell whoever invited you how many minutes it took from step 2, and where you got stuck.

## If something goes wrong

| What you see | What to do |
|---|---|
| Window B says `granted` | Both windows are the same agent. Close window B and start it with the block in step 5, in a terminal of its own. |
| Claude finds no `agent-locks` tools | The server was not allowed, or the token is missing. Leave Claude Code (`/exit`), start it again with the block of that step, and choose **Use this MCP server**. |
| `conflict`, but no Slack message after two minutes | Tell window B `Show me the raw JSON of that answer.` Without `wait` in it, paste the prompt again. With `wait` but no `pingAt`, the Slack address is not set: run both blocks below, then paste the prompt of step 5 into window B again. Leave window A as it is. |
| No `"kind":"slack"` in step 3 | The Slack address was refused. Run both blocks below. |
| `unauthorized` or a `curl` error in step 3, and no agents | The setup terminal lost the credential, for example because it was closed. Nothing was changed. If you have already seen `agent-b is ready` once, go on with step 4. If not, run the first block below, then step 3. |
| Window A says `conflict` | Step 3 was run again, and the earlier agent-a still has the file, for up to 30 minutes. Do not wait: paste the prompts of steps 4 and 5 with `path:second.md` in place of `path:README.md`. |

Enter your details again:

```bash
{
printf 'Service address (https://...): '; read -r ALM_URL; ALM_URL=${ALM_URL%/}
case "$ALM_URL" in
https://*)
  printf 'Tenant id: '; read -r ALM_TENANT
  printf 'Credential, almt_... (not shown): '; read -rs CRED; echo
  printf 'Slack webhook URL (not shown): '; read -rs SLACK_URL; echo
  T="$ALM_URL/v1/tenants/$ALM_TENANT"
  ;;
*) unset T; echo 'Stopped: the address must start with https:// - nothing was sent. Paste the block again.' ;;
esac
}
```

Set the Slack address again, in the same terminal:

```bash
curl -sS -X POST "$T/workspaces/first-test/notice-address" -H "authorization: Bearer $CRED" -d "{\"kind\":\"slack\",\"url\":\"$SLACK_URL\"}"; echo
```

**You should see** `"kind":"slack"`.

## Next

- **See it end.** Tell window A `Release the lease.`, then window B `Claim it again, the same way.` B gets the file, and Slack says so.
- **Watch it live.** The dashboard is at `<service address>/dashboard/<tenant id>/first-test`. It asks for a token: use the `ALM_TOKEN` in `~/alm-first-test/agent-a.env`.
- **Install the command line, `alm`.** It needs Node 20 or newer. The second line checks your setup and should end with `all checks passed`. A warning about GitHub is fine:

  ```bash
  npm install -g https://github.com/HapkidoNinja/AgentLockManager/releases/download/v0.1.0/agent-lock-manager-cli-0.1.0.tgz
  . ~/alm-first-test/agent-a.env && alm doctor
  ```

- **Use it in a project of your own.** Copy `.mcp.json` there, and start each window with its own agent's file, as in steps 4 and 5. Then:
  - Agents only claim if they are told to: add the [`CLAUDE.md` block](onboarding.md#9-developer-connect-claude-code).
  - A lease does not stop an edit by itself. The [hook](onboarding.md#12-developer-block-edits-without-a-lease-claude-code-hook) does, in Claude Code. It needs `alm`.
  - On Windows and macOS, make `src/A.ts` and `src/a.ts` one file with the [`pathCase` setting](onboarding.md#settings).
  - Messages come after 5 minutes of waiting, unless the claim or the [`waiting` setting](onboarding.md#settings) says otherwise.

## Delete your data

This deletes your tenant with everything in it, and the folder `~/alm-first-test` with **everything** in it, also files that you put there yourself. It does not remove `alm`, or an `.mcp.json` that you copied to another project. It cannot be undone. Close windows A and B first. Then open a new terminal:

```bash
{
printf 'Service address (https://...): '; read -r ALM_URL; ALM_URL=${ALM_URL%/}
case "$ALM_URL" in
https://*)
  printf 'Tenant id: '; read -r ALM_TENANT
  printf 'Credential, almt_... (not shown): '; read -rs CRED; echo
  ANSWER=$(curl -sS -X DELETE "$ALM_URL/v1/tenants/$ALM_TENANT" -H "authorization: Bearer $CRED"); printf '%s\n' "$ANSWER"
  case "$ANSWER" in *'"deleted":true'*) rm -r ~/alm-first-test && echo "All deleted." ;; esac
  ;;
*) unset T; echo 'Stopped: the address must start with https:// - nothing was sent. Paste the block again.' ;;
esac
}
```

**You should see** `All deleted.` With `unauthorized` nothing was deleted: check the tenant id and the credential, and run the block again. With `"deleted":true` but no `All deleted.`, only the folder is left: delete it by hand (running the block again would only say `unauthorized`). If you have lost the credential, ask whoever invited you to delete the tenant.

What remains: the hosting provider keeps a recoverable copy for up to 30 days and request logs for up to 7. The person who runs the service keeps a note that the tenant existed and was deleted. Messages stay in your Slack; remove the app there to end the webhook.
