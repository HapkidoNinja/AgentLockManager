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

Never put a secret in a ticket, a commit or a `reason`. Tenants can read the `reason` of a restore.
