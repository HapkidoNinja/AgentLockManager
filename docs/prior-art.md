# Prior art

## Foundations

None of the core techniques here is new. This project applies long-published distributed-systems ideas to AI agents:

- **Deadlock avoidance by ordering resources.** J. W. Havender, "Avoiding deadlock in multitasking systems," *IBM Systems Journal* 7(2), 1968. E. G. Coffman, M. J. Elphick, A. Shoshani, "System Deadlocks," *ACM Computing Surveys* 3(2), 1971.
- **Leases.** C. Gray and D. Cheriton, "Leases: An Efficient Fault-Tolerant Mechanism for Distributed File Cache Consistency," SOSP 1989.
- **Hierarchical (multi-granularity) locking.** J. Gray, R. Lorie, G. Putzolu, I. Traiger, "Granularity of Locks and Degrees of Consistency in a Shared Data Base," 1976. Path resources lock directories and files in one hierarchy, using an overlap test and ranked spans in place of intention locks.
- **Fencing tokens / sequencers.** M. Burrows, "The Chubby lock service for loosely-coupled distributed systems," OSDI 2006.

## Agent coordination projects

Agent coordination is an active area, and these projects shaped our thinking. Where a project is linked, its description follows its own README or package listing as of December 2026, re-checked on 2026-12-20. The others reflect our reading. Corrections are welcome.

| Project | What it offers |
|---|---|
| [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) ([original Python](https://github.com/Dicklesworthstone/mcp_agent_mail)) | A mail-like coordination layer for coding agents: messaging, inboxes and threads, and advisory file leases. The Rust server is local by default and can be deployed on a network with bearer-token auth. Its pre-commit and pre-push guards enforce reservations at commit time, and agents can override them. The Python original says it is superseded by the Rust version. |
| Tirith | Coordination and guardrails for coding agents. |
| [coord](https://github.com/amittell/coord) | A shared coordination service (FastAPI, SQLite, MCP) for Claude Code, Codex CLI and Cursor: one instance that many machines reach, with file, module and symbol-level claims, a FIFO wait queue, a pre-push hook and an optional pull request comment adapter. Apache-2.0. |
| [CoordinationHub](https://pypi.org/project/coordinationhub/) | A declarative coordination hub that runs locally as a small MCP server backed by SQLite. It has TTL'd file and region locks, taken through Claude Code hooks on every write, plus task and dependency tracking. Its page says development is paused (0.8.0). |
| task-graph-mcp | Task graphs and dependencies for agents over MCP. |
| Befall | Multi-agent orchestration. |
| Marcus | Board-driven coordination of agents. |
| [coord-mcp-server](https://pypi.org/project/coord-mcp-server/) | The PyPI package of coord: a coordination service for multi-engineer agent teams, with an HTTP API, MCP and a dashboard. |
| [Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html) (`DurableObjectLockManager`) | An agent framework whose optional lock managers (including a Durable Object one, alongside in-memory and Redis) are leases that carry a monotonically increasing fencing token. The protected resource has to check the token itself. |
| [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager) | A local MCP server for file-level exclusive locks across several Claude Code instances, stored in a `.locks/` directory. Agents take locks cooperatively, following instructions in `CLAUDE.md`. The listing marks it inactive. |
| [mcp-mcp-locks](https://glama.ai/mcp/servers/mattbaylor/mcp-mcp-locks) | An MCP wrapper for the `mcp-locks` CLI, which coordinates single-host, advisory claims on MCP instances that hold exclusive OS resources (for example browser profiles). The listing marks it inactive. |

## Where we differ

- **Hosted and cross-machine.** One authority per workspace, reachable from laptops, CI and cloud agents. Local lock directories and single-host servers stop protecting you as soon as a second machine joins. (coord is also a shared service; most other projects here are local by default.)
- **Deadlock freedom by construction.** Ranked acquisition rather than timeouts or detection.
- **Resources beyond files.** Migrations, deploy slots, environments, quotas.
- **Transactional ledger.** State and history can't disagree.
- **A check at merge time.** An advisory GitHub check that fails a PR touching resources leased by another agent; a repository can make it required (issue 007).
