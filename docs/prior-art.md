# Prior art

## Foundations

None of the core techniques here is new. This project applies long-published distributed-systems ideas to AI agents:

- **Deadlock avoidance by ordering resources.** J. W. Havender, "Avoiding deadlock in multitasking systems," *IBM Systems Journal* 7(2), 1968. E. G. Coffman, M. J. Elphick, A. Shoshani, "System Deadlocks," *ACM Computing Surveys* 3(2), 1971.
- **Leases.** C. Gray and D. Cheriton, "Leases: An Efficient Fault-Tolerant Mechanism for Distributed File Cache Consistency," SOSP 1989.
- **Hierarchical (multi-granularity) locking.** J. Gray, R. Lorie, G. Putzolu, I. Traiger, "Granularity of Locks and Degrees of Consistency in a Shared Data Base," 1976. Path resources lock directories and files in one hierarchy, using an overlap test and ranked spans in place of intention locks.
- **Fencing tokens / sequencers.** M. Burrows, "The Chubby lock service for loosely-coupled distributed systems," OSDI 2006.

## Agent coordination projects

Agent coordination is an active area, and these projects shaped our thinking. Descriptions reflect our reading as of December 2026; corrections are welcome by PR.

| Project | What it offers |
|---|---|
| MCP Agent Mail | Agent-to-agent messaging and file reservations over MCP (Python and Rust implementations). |
| Tirith | Coordination and guardrails for coding agents. |
| coord | Lightweight coordination for multiple agents in one repository. |
| CoordinationHub | A coordination server for multi-agent workflows. |
| task-graph-mcp | Task graphs and dependencies for agents over MCP. |
| Befall | Multi-agent orchestration. |
| Marcus | Board-driven coordination of agents. |
| coord-mcp-server | Locking and coordination exposed as an MCP server. |
| helix-agents (`DurableObjectLockManager`) | A lock manager built on Durable Objects. |

## Where we differ

- **Hosted and cross-machine.** One authority per workspace, reachable from laptops, CI and cloud agents. Local lock directories and single-host servers stop protecting you as soon as a second machine joins.
- **Deadlock freedom by construction.** Ranked acquisition rather than timeouts or detection.
- **Resources beyond files.** Migrations, deploy slots, environments, quotas.
- **Transactional ledger.** State and history can't disagree.
- **Enforcement at merge time.** A GitHub check that blocks a PR touching resources leased by another agent (issue 007).
