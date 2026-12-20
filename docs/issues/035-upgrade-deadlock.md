---
title: "Upgrading a shared lease to exclusive can deadlock"
labels: [type:bug, area:core]
milestone: "M1: Week-1 MVP"
---
An agent may claim again a key it already holds, and the new claim may ask for a stronger mode. `decideClaim` leaves the agent's own lease on that key out of the ranking check (`.filter((l) => l.key !== req.key)`), so a shared-to-exclusive upgrade always passes ranking and meets only the conflict check.

**The deadlock**: agents A and B both hold `db:schema` shared. Both try to upgrade to exclusive. A's upgrade conflicts with B's shared lease, and B's with A's. Each keeps its shared lease and retries, and neither can ever succeed. This is the classic lock-upgrade deadlock. Resource ordering does not prevent it, because an upgrade is a second acquisition of a resource already held, not one strictly after everything held. Path keys behave the same (two shared holders of `path:src/` upgrading). Today conflicts are reported rather than queued, so the agents spin; once claims can wait in a queue (#13) it becomes a hard deadlock.

**Do** (owner to choose)
- Option 1 (suggested): refuse an upgrade that cannot be granted at once with a new outcome, for example `upgrade_conflict`, telling the agent to release its shared lease and then claim exclusive. That is ordinary ranked acquisition, so one of the two agents wins.
- Option 2: refuse every mode upgrade (`mode_change_not_allowed`): release, then claim.
- Either way, a downgrade (exclusive to shared) and a same-mode refresh stay allowed.
- Tests for the two-agent case over both stores. Document the rule in `docs/design.md` (invariant 2) and in the MCP `claim` tool description.

**Decision**: Option 1. An upgrade that cannot be granted at once is refused with `upgrade_conflict` (holders listed), and the shared lease is kept. The refusal is logged as `claim_denied` with detail `upgrade_conflict`. A granted upgrade keeps the lease id, gets a new fencing token, and logs `upgrade` (`shared -> exclusive`) after `claim_granted`. Upgrades are never queued. Covered by unit tests over both stores (two and three holders, path keys, nonce retry, downgrade and refresh) and a runtime test through the Worker. The CLI and `docs/client.md` also name the new outcome.
