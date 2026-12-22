# Runbooks

Procedures for the operator of a deployment. Each one says when to use it, the steps, and how to check the result.

| Runbook | Use it when |
| --- | --- |
| [restore.md](restore.md) | A workspace's data is damaged or was changed by mistake. Also has the staging drill. |
| [secret-rotation.md](secret-rotation.md) | A deployment secret leaked, or is due to be replaced. |
| [tenant-suspension.md](tenant-suspension.md) | A tenant must stop at once: a leaked credential, abuse, or work that needs its agents quiet. |
| [agent-revocation.md](agent-revocation.md) | One agent or one token must stop. |
| [deploy.md](deploy.md) | Releasing or rolling back the Worker. |

Monitoring and alerts are in [operations.md](../operations.md).

## Conventions

The commands are for bash, with `curl` and `jq`. On Windows, use Git Bash and install `jq` first (`winget install jqlang.jq`).

```bash
export BASE=https://agent-lock-manager.<subdomain>.workers.dev   # staging: agent-lock-manager-staging
read -rs OPERATOR && export OPERATOR                             # paste the API_TOKEN of that deployment; it is not shown
export TENANT=acme                                               # "default" for workspaces that belong to no tenant
export WS=main
curl -s $BASE/health                                             # expect "secured": true
```

**Every operator call that changes a tenant needs a `reason`** in its JSON body, `DELETE` too: one line, at most 512 characters. Without one it answers `400` and changes nothing. The tenant reads the reason in its events, and its [security webhook](../design.md#security-webhook) sends it at once. Write what you would tell the tenant, and quotes inside it as `\"`.

Never put a secret in a ticket, a commit or a `reason`.
