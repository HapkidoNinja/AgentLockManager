# Prior art

## Foundations

None of the core techniques here is new. This project applies long-published distributed-systems ideas to AI agents:

- **Deadlock avoidance by ordering resources.** J. W. Havender, "Avoiding deadlock in multitasking systems," *IBM Systems Journal* 7(2), 1968. E. G. Coffman, M. J. Elphick, A. Shoshani, "System Deadlocks," *ACM Computing Surveys* 3(2), 1971.
- **Leases.** C. Gray and D. Cheriton, "Leases: An Efficient Fault-Tolerant Mechanism for Distributed File Cache Consistency," SOSP 1989.
- **Hierarchical (multi-granularity) locking.** J. Gray, R. Lorie, G. Putzolu, I. Traiger, "Granularity of Locks and Degrees of Consistency in a Shared Data Base," 1976. Path resources lock directories and files in one hierarchy, using an overlap test and ranked spans in place of intention locks.
- **Fencing tokens / sequencers.** M. Burrows, "The Chubby lock service for loosely-coupled distributed systems," OSDI 2006.

## Agent coordination projects

Agent coordination is an active area, and these projects shaped our thinking. Where a project is linked, its description follows its own README or package listing as of December 2026. The others reflect our reading. Corrections are welcome.

| Project | What it offers |
|---|---|
| [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail) ([Rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)) | Agent-to-agent messaging over MCP, with inboxes, searchable history and advisory file reservations on files or globs. The Rust rewrite adds an optional pre-commit guard that blocks commits touching files other agents have reserved. |
| Tirith | Coordination and guardrails for coding agents. |
| [coord](https://github.com/amittell/coord) | A small coordination layer for teams running several agent sessions against the same codebase, with file claims and, in newer versions, symbol-scope claims. |
| [CoordinationHub](https://pypi.org/project/coordinationhub/) | A declarative multi-agent coordination hub: YAML/JSON graphs, file ownership and live visibility, served over MCP with lock tools (acquire, release, refresh, status). |
| task-graph-mcp | Task graphs and dependencies for agents over MCP. |
| Befall | Multi-agent orchestration. |
| Marcus | Board-driven coordination of agents. |
| [coord-mcp-server](https://pypi.org/project/coord-mcp-server/) | A coordination service for multi-engineer agent teams, with an HTTP API, MCP and a dashboard. Published on PyPI from the coord repository. |
| [Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html) (`DurableObjectLockManager`) | An agent framework whose distributed coordination guide offers lock managers, including one built on Durable Objects (`@helix-agents/store-cloudflare`), alongside in-memory and Redis ones. |
| [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager) | An MCP server that provides file-level exclusive locks across several Claude Code instances in one project (`lock_acquire`, `lock_release`). |
| [mcp-mcp-locks](https://glama.ai/mcp/servers/mattbaylor/mcp-mcp-locks) | An MCP server that wraps the `mcp-locks` CLI and exposes its coordination primitives as MCP tools. State, locking and reaping stay in the CLI. |

## Where we differ

- **Hosted and cross-machine.** One authority per workspace, reachable from laptops, CI and cloud agents. Local lock directories and single-host servers stop protecting you as soon as a second machine joins.
- **Deadlock freedom by construction.** Ranked acquisition rather than timeouts or detection.
- **Resources beyond files.** Migrations, deploy slots, environments, quotas.
- **Transactional ledger.** State and history can't disagree.
- **Enforcement at merge time.** A GitHub check that blocks a PR touching resources leased by another agent (issue 007).
