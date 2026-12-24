# Guarantees

**Draft, December 2026. These are acceptance criteria, not achieved guarantees: Phase 1 is not built.** This page says what ALM and a protected resource are to guarantee together, how each guarantee is tested, and where it stands. The repository's passing tests say nothing about the PostgreSQL guarantees. Nothing outside this page (README, demo, pitch) should promise more than its status column.

| Status | Meaning |
|---|---|
| **Holds** | Implemented in this repository, with a test in CI |
| **Example only** | Implemented and tested, but only in `examples/`, not as something a customer installs |
| **Prototyped** | Tried by hand on PostgreSQL 16 with a throwaway schema. No code or test in this repository |
| **Missing** | Not implemented |

## Scope

Phase 1 covers **one exclusive lease on one exact key, protecting named tables in one PostgreSQL database.** Not covered:

- **Shared leases.** Two shared holders have different generations, so a resource that keeps only the newest refuses the older holder.
- **Overlapping path keys and escalation.** The resource compares generations per exact key and does not know that `path:src/` covers `path:src/a.ts`.
- **Schema changes.** PostgreSQL table triggers do not fire for DDL. Migrations need a runner that holds the credentials.
- **Several resources at once.** There is no atomicity across databases or systems.

## Terms

- **Generation:** the fencing token. ALM issues a higher one on every grant and takeover.
- **Grant:** a statement signed by ALM: signing-key id, workspace, resource, key, agent, generation, time of issue, expiry.
- **Mark:** the newest generation the resource has accepted for a key, stored in the resource.
- **Skew limit (S):** the largest difference between ALM's clock and the resource's that is tolerated.
- **Transaction limit (L):** the longest a protected transaction may stay open, enforced by the operator.
- **Time mark:** the latest time the resource has seen on its own clock, stored in the resource and never lowered.
- **Operator process:** a small process the operator runs beside the database, under a role no agent can use. About once a second it advances the time mark and ends transactions older than L.
- **Enter:** the first step of a protected transaction. The resource checks the grant and raises the mark.

**A valid, unexpired grant does not prove current ownership.** It proves that ALM issued it, to whom, for what and until when. Only the mark tells the resource that a newer owner exists.

## The guarantees

| # | Guarantee | Mechanism | Status today |
|---|---|---|---|
| **G1 Authenticity** | A write is refused unless ALM issued its grant, unaltered, for this resource and key | Signature checked inside the database | **Prototyped.** Today's tokens are plain integers, and the examples accept an invented one |
| **G2 Expiry** | No protected write statement starts once its grant has expired by the resource's clock. A write made *before* expiry can still commit after it, within L and only while no newer generation has entered | Expiry in the grant, checked at enter and at each write against the later of the clock and the time mark. The operator ends transactions older than L | ALM's own leases: **Holds**. At the resource: **Prototyped** |
| **G3 Supersession** | Once the resource has accepted generation N for a key, no lower generation can commit a write under that key. After a restore or failover, writes are refused until an operator reopens the resource | The mark is raised in the same transaction as the write, and its row lock is held until commit. The resource stores which database instance it belongs to | **Example only** on SQLite, **Prototyped** on PostgreSQL |
| **G4 Identity** | A grant works only for the agent it names | One database role per agent, compared with the grant | ALM's API: **Holds**. At the resource: **Prototyped** |
| **G5 No bypass** | An agent's own database role cannot write to a protected table without a grant, or change what enforces this | Guard trigger; the agent's role owns nothing and cannot read the signing secret | **Prototyped** |
| **G6 Partition** | Losing contact with ALM never lets a second owner in, and never extends a grant | The resource decides alone, from the grant and the mark. No contact means no renewal | ALM and CLI: **Holds**. At the resource: **Missing** |
| **G7 Handoff** | A new owner is told how the previous lease ended, and that the outcome of its work is unknown unless the resource confirms it | Previous lease's end in the claim reply; a completion record committed with the work | **Missing.** ALM records how each token ended, but a claim's reply does not say |

## Open issues

None of these is settled. Each limits what may be claimed today.

1. **"Expired grants stay expired" is not yet true.** If the resource's clock steps back after a grant expires and before the time mark next advances, the grant works again. This is a gap in G2, not part of the skew allowance. The aim is to remove it.
2. **A failed operator process leaves open transactions without a limit.** New protected writes stop within S, but a transaction that is already open can block the new owner indefinitely. Monitoring detects that and does not fix it. Something that does not depend on the failed process must be able to end the session.
3. **Recovery can move ownership backward.** If it does, G3 fails. There are three separate cases, and evidence for one says nothing about the others:

| Case | Evidence |
|---|---|
| A standby is promoted without the newest generation | Prototype: the old owner could write until the instance check was added |
| A base backup is restored | None |
| A disk or volume snapshot is put back in place | None. The instance check cannot see it |

## What each one does not cover

**G1.** Signatures are HMAC, with a separate secret per resource. It is an ordinary technique, chosen because PostgreSQL can check it without calling anything.
- ALM and the protected database can both read the secret, so either could forge a grant for that resource. Neither can for another resource.
- An agent's role must not be able to read the secret, run a privileged function that reveals it or signs with it, or change the guard or its state (G5).
- The key id in the grant lets two secrets be valid during a rotation. The old one is removed once every grant signed with it has expired.

**G2.** Expiry and supersession are different protections. Expiry limits how long an old grant is usable. Supersession (G3) stops an old generation once a newer one has entered. Both are needed.
- **Commit is not covered, because a PostgreSQL trigger cannot enforce it.** A deferred check at commit catches an honest client, but an agent can run it early with `SET CONSTRAINTS ALL IMMEDIATE`, wait, and commit. In the prototype that write was kept after its grant had expired. The commit-time check stays as a safeguard, not as part of the guarantee.
- A late commit cannot overwrite a newer owner's work: the open transaction holds the mark's lock, so nobody newer has entered.
- **The window.** After ALM stops renewing, a write statement can start for at most the grant's remaining life plus S. It can commit for at most L more, plus the time the operator's process takes to act.

**The resource's clock.** The resource may decide that a grant has expired. It may never extend one: only ALM issues and renews. A clock that runs behind ALM's lengthens the window, so skew is a security limit, not an operational detail.

| Resource clock | Rule |
|---|---|
| Behind ALM's by up to S | Accepted. The window grows by the difference |
| Behind by more than S | A grant whose time of issue is more than S in the future is refused, and the operator is alerted |
| Ahead | Grants are refused early, or always. Safe, but blocked |
| Moves backward by up to S | The time mark is used instead, so a grant that had expired by the time mark stays expired. See open issue 1 |
| More than S behind the time mark | Every protected write is refused until an operator resets it. A clock that jumps far ahead and returns ends here too |
| More than S ahead of the time mark | Refused: either the clock jumped or the operator process has stopped |

- **Why the operator process keeps the time mark.** A refused request rolls back, so it cannot record the time at which it was refused. The process advances the mark whether or not anyone is writing.
- **What remains.** If the clock steps back after a grant expires but before the next advance, about a second, that grant can work again for up to the size of the step, at most S. A clock an attacker controls defeats G2, but not G1, G3 or G4.
- **Isolation level.** Protected transactions must use `READ COMMITTED`. Under a stricter level PostgreSQL would show the check an old time mark, so enter refuses them.

**G3.**
- **A newer generation that exists but has not entered fences nobody.** In the prototype, the old holder could still write after generation 2 was issued. So a new owner must enter, and commit that, *before* it reads or plans anything. In the prototype, entering without writing was enough to stop the old holder.
- This matters most after a takeover, because the old lease may have time left. With default settings a takeover is possible after 3 minutes, on a lease that would have run for 15. Revocation and release leave the same gap.
- An old transaction that is already open finishes before the new owner gets in. It is ordered before the new owner, not refused.
- **Restore and failover can lose the mark, and the time mark with it.** In the prototype, a standby was promoted that had not received generation 2. The old owner could then write again with its unexpired grant. So the resource stores its system identifier and timeline, and refuses every protected write once they differ. The operator then raises each mark to the highest generation ALM has issued for its key, and reopens.
- The timeline must come from the current write-ahead log position. PostgreSQL's checkpoint record still showed the old timeline just after promotion.
- **Not detected:** a disk or volume snapshot put back under the same identifier and timeline. That needs the runbook. Until the marks are raised, G2 and G3 do not hold.

**G4.**
- Two processes using the same agent's credentials are one agent. They are not fenced from each other.
- A grant can be stolen together with the agent's database login.

**G5.** Table owners and superusers can bypass everything, and in the prototype a superuser did. Agents must never have such a login. Other routes to the same data (another role, a replica that is promoted, an application's API) are outside the guarantee.

**G6.** This favours safety over availability:

| Situation | What happens |
|---|---|
| Agent cannot reach ALM | It writes until its grant expires, then is refused |
| Database cannot reach ALM | Nothing changes. The database never calls ALM |
| ALM is down | No new grants. No new protected write starts after one grant lifetime plus S, and open transactions end within L |
| Owner freezes inside an open transaction | Nobody else can enter until it ends. **Safe, but blocked** |

**The last case blocks the new owner, so L is a requirement and not a tuning option.** PostgreSQL's own timeouts are not enough: an agent can switch them off for its session. An operator process, under a role the agent cannot use, must end any agent transaction older than L, whether it is idle or running. In the prototype such a process ended a frozen session that had switched its timeout off, the write was not kept, and the waiting owner entered. It records each one it ends: when, which role, how old, the limit, and the reason. It does not record the grant, which other sessions cannot see until the transaction commits.

**If the operator process stops,** the time mark goes stale and new protected writes are refused within S. A transaction already open then has no limit until the process returns, so it must be monitored. That is open issue 2.

**Prepared transactions must be off** (`max_prepared_transactions = 0`, PostgreSQL's default). One would keep the lock after its session was ended. The setup check verifies this.

**G7.** `released` does not mean the work succeeded. ALM reports only how the lease ended: `released`, `expired`, `revoked`, `superseded`, `restored` or unknown.

## Tests

Phase 1 is done when every row passes in CI against a real PostgreSQL. "Exists" names today's nearest test.

| Test | Expected | Exists |
|---|---|---|
| **G1a** Raise the generation inside a real grant | Refused, and the mark is unchanged | Prototype |
| **G1b** Use a grant for another resource, workspace or key | Refused | Prototype, except workspace |
| **G1c** Plain integer, empty, truncated and malformed grants | Refused, and the mark is unchanged | No |
| **G1d** Unknown key id, a removed key, and two valid keys during a rotation | Refused, refused, both accepted | Prototype |
| **G2a** Enter with an expired grant | Refused | Prototype |
| **G2b** Grant expires between enter and a write | Refused, nothing is kept | Prototype |
| **G2c** Renew by heartbeat: same generation, later expiry | Accepted | Prototype, without the heartbeat |
| **G2d** Resource clock behind ALM's by less than S, by more than S, and ahead | As the clock table | Prototype, with a simulated clock |
| **G2i** A grant is accepted, expires, and the clock moves back by 1, 2 and 4 seconds | The grant remains expired | Prototype, with a simulated clock |
| **G2j** Clock becomes untrusted: far behind the time mark, or jumps an hour ahead and returns | Every protected write is refused, also with a fresh grant, until an operator resets it | Prototype, with a simulated clock |
| **G2k** Grant expires between two transactions | The next transaction is refused | Prototype |
| **G2l** Enter under `REPEATABLE READ` | Refused | Prototype |
| **G2e** **Adversary:** enter, write, force the deferred check early, let the grant expire, commit | The write **may** commit, but only within L, and no newer generation has entered | Prototype: it committed |
| **G2f** G2e, then try another write in the same transaction after expiry | Refused, nothing is kept | Prototype |
| **G2g** A transaction passes L with every timeout switched off by the agent, idle and running | The session is ended within L plus 5 seconds, nothing is kept, and the reason is recorded | Prototype: with L at 60 seconds, ended at 60.4 |
| **G2m** Agent tries to change the time mark, the limit, the record, or end the operator process's session | All refused | Prototype, except the limit |
| **G2n** Stop the operator process | New protected writes are refused within S | Prototype |
| **G2h** Grant with a life over the maximum | Refused, even when signed | Prototype |
| **G3a** Owner stalls, a newer owner writes, the old one resumes with an *unexpired* grant | Refused, nothing is kept | Prototype; `tests/fenced-migration.test.ts` (SQLite, no expiry) |
| **G3b** New owner enters without writing, then the old one tries | Refused | Prototype |
| **G3c** Both enter at the same moment, many times over | Commits are never out of generation order | Prototype: 200 generations over 8 connections, one run. Must be automated and repeatable in CI |
| **G3d** One owner, many transactions under one generation | All accepted | Prototype; `tests/partner-demo.test.ts` (SQLite) |
| **G3e** Fail over to a standby that never received the newest generation, then the old owner writes | Refused until reopened, and still refused after the marks are raised | Prototype |
| **G3f** Restore from a base backup | As G3e | No |
| **G3g** Put a snapshot back in place, same identifier and timeline | As G3e | No |
| **G6c** The operator process is dead and an open transaction blocks the new owner | The session is ended without that process | No |
| **G4a** Agent B presents agent A's grant | Refused | Prototype |
| **G5a** Write with no grant | Refused | Prototype |
| **G5b** As the agent: drop or disable the trigger, replace the guard, edit the mark, read the secret, issue a grant, truncate, switch role | All refused | Prototype |
| **G5c** Setup check finds an agent role that owns a protected table or is a superuser, or prepared transactions switched on | Setup fails | No |
| **G6a** Stop ALM during protected work | No write starts after one grant lifetime plus S, none commits more than L later, and no second owner appears | No |
| **G6b** Owner freezes in an open transaction | New owner gets in within the stated limit, and the frozen write is not kept | Prototype |
| **G7a** Lease expires, then another agent claims | Reply says `expired`, outcome unknown | No |
| **G7b** Work commits its completion record, then its owner dies before releasing | New owner sees `expired`, outcome confirmed | No |

## Known failure in the examples

Both `examples/fenced-migration` and `examples/partner-demo` accept any positive integer as a token. Sending the largest one is accepted, and **every legitimate holder is refused from then on**. The examples show G3 only. They must not be presented as G1, and should not be copied into production.

## Decisions

Accepted by the owner, December 2026:

1. **The resource's clock** may be used to refuse a grant, never to extend one. This qualifies design rule 6 ("one clock"), so `docs/design.md` and `CLAUDE.md` change together with the implementation.
2. **Grant lifetime** is at most the lease's remaining time or 5 minutes, whichever is shorter. Renewal is a newly signed grant with the same generation and a later expiry. Five minutes is a first ceiling, configurable downward, to be tested under real workloads.
3. **Signature:** HMAC, one secret per resource, with a key id. ALM stores the secret, as it already does for probes.

4. **S = 5 seconds**, as the largest permitted difference between ALM's clock and the resource's.
5. **L = 60 seconds**, as an operational default only. A long job commits in batches shorter than L, all under one generation (G3d). A grant's life and a transaction's life are separate limits.

**The numbers are provisional.** Neither is a design invariant, both are configurable by the operator, and no customer workload supports them yet. What is fixed is that enforcement does not depend on the agent's cooperation, and that every failure above is tested.
