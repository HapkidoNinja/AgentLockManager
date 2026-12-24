# Guarantees

**Draft, December 2026. Phase 1 is not built.** This page says what ALM and a protected resource guarantee together, how each guarantee is tested, and where it stands. It is the acceptance criteria for PostgreSQL enforcement. Nothing outside this page (README, demo, pitch) should promise more than its status column.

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
- **Grant:** a statement signed by ALM: workspace, resource, key, agent, generation, expiry.
- **Mark:** the newest generation the resource has accepted for a key, stored in the resource.
- **Enter:** the first step of a protected transaction. The resource checks the grant and raises the mark.

**A valid, unexpired grant does not prove current ownership.** It proves that ALM issued it, to whom, for what and until when. Only the mark tells the resource that a newer owner exists.

## The guarantees

| # | Guarantee | Mechanism | Status today |
|---|---|---|---|
| **G1 Authenticity** | A write is refused unless ALM issued its grant, unaltered, for this resource and key | Signature checked inside the database | **Prototyped.** Today's tokens are plain integers, and the examples accept an invented one |
| **G2 Expiry** | A write is refused once its grant has expired, by the resource's clock | Expiry in the grant, checked against the wall clock at enter, at each write and at commit | ALM's own leases: **Holds**. At the resource: **Prototyped** |
| **G3 Supersession** | Once the resource has accepted generation N for a key, no lower generation can commit a write under that key | The mark is raised in the same transaction as the write, and its row lock is held until commit | **Example only** on SQLite, **Prototyped** on PostgreSQL |
| **G4 Identity** | A grant works only for the agent it names | One database role per agent, compared with the grant | ALM's API: **Holds**. At the resource: **Prototyped** |
| **G5 No bypass** | An agent's own database role cannot write to a protected table without a grant, or change what enforces this | Guard trigger; the agent's role owns nothing and cannot read the signing secret | **Prototyped** |
| **G6 Partition** | Losing contact with ALM never lets a second owner in, and never extends a grant | The resource decides alone, from the grant and the mark. No contact means no renewal | ALM and CLI: **Holds**. At the resource: **Missing** |
| **G7 Handoff** | A new owner is told how the previous lease ended, and that the outcome of its work is unknown unless the resource confirms it | Previous lease's end in the claim reply; a completion record committed with the work | **Missing.** ALM records how each token ended, but a claim's reply does not say |

## What each one does not cover

**G1.** Whoever holds the signing secret can issue grants. Use one secret per resource, so a leaked one affects only that resource.

**G2.**
- The window is the grant's remaining life plus the difference between the two clocks.
- This lets a resource use its own clock, which qualifies design rule 6 ("one clock"). See [Decisions](#decisions-for-the-owner).
- An agent can make PostgreSQL run its commit-time check early (`SET CONSTRAINTS`), then commit late. No newer owner can enter meanwhile, because G3's lock is still held. Not tested yet.

**G3.**
- **A newer generation that exists but has not entered fences nobody.** In the prototype, the old holder could still write after generation 2 was issued. So a new owner must enter, and commit that, *before* it reads or plans anything. In the prototype, entering without writing was enough to stop the old holder.
- This matters most after a takeover, because the old lease may have time left. With default settings a takeover is possible after 3 minutes, on a lease that would have run for 15. Revocation and release leave the same gap.
- An old transaction that is already open finishes before the new owner gets in. It is ordered before the new owner, not refused.
- Restoring the database from a backup restores an old mark. The runbook must raise the marks before agents reconnect.

**G4.**
- Two processes using the same agent's credentials are one agent. They are not fenced from each other.
- A grant can be stolen together with the agent's database login.

**G5.** Table owners and superusers can bypass everything, and in the prototype a superuser did. Agents must never have such a login. Other routes to the same data (another role, a replica that is promoted, an application's API) are outside the guarantee.

**G6.** This favours safety over availability:

| Situation | What happens |
|---|---|
| Agent cannot reach ALM | It writes until its grant expires, then is refused |
| Database cannot reach ALM | Nothing changes. The database never calls ALM |
| ALM is down | No new grants. Protected work stops within one grant lifetime |
| Owner freezes inside an open transaction | Nobody else can enter until it ends. **Safe, but blocked** |

The last case needs a server-side limit. PostgreSQL's idle-in-transaction timeout released the lock in the prototype, but an agent can switch it off for its own session, so an operator process must be able to end the session.

**G7.** `released` does not mean the work succeeded. ALM reports only how the lease ended: `released`, `expired`, `revoked`, `superseded`, `restored` or unknown.

## Tests

Phase 1 is done when every row passes in CI against a real PostgreSQL. "Exists" names today's nearest test.

| Test | Expected | Exists |
|---|---|---|
| **G1a** Raise the generation inside a real grant | Refused, and the mark is unchanged | Prototype |
| **G1b** Use a grant for another resource, workspace or key | Refused | Prototype, except workspace |
| **G1c** Plain integer, empty, truncated and malformed grants | Refused, and the mark is unchanged | No |
| **G2a** Enter with an expired grant | Refused | Prototype |
| **G2b** Grant expires between enter and a write, and between the write and commit | Refused, nothing is kept | Prototype |
| **G2c** Renew by heartbeat: same generation, later expiry | Accepted | No |
| **G2d** Resource clock ahead and behind by the allowed skew | Window is no longer than stated | No |
| **G3a** Owner stalls, a newer owner writes, the old one resumes with an *unexpired* grant | Refused, nothing is kept | Prototype; `tests/fenced-migration.test.ts` (SQLite, no expiry) |
| **G3b** New owner enters without writing, then the old one tries | Refused | Prototype |
| **G3c** Both enter at the same moment, many times over | Commits are never out of generation order | Prototype, one run |
| **G3d** One owner, many transactions under one generation | All accepted | Prototype; `tests/partner-demo.test.ts` (SQLite) |
| **G4a** Agent B presents agent A's grant | Refused | Prototype |
| **G5a** Write with no grant | Refused | Prototype |
| **G5b** As the agent: drop or disable the trigger, replace the guard, edit the mark, read the secret, issue a grant, truncate, switch role | All refused | Prototype |
| **G5c** Setup check finds an agent role that owns a protected table or is a superuser | Setup fails | No |
| **G6a** Stop ALM during protected work | Writes stop within one grant lifetime, and no second owner appears | No |
| **G6b** Owner freezes in an open transaction | New owner gets in within the stated limit, and the frozen write is not kept | Prototype |
| **G7a** Lease expires, then another agent claims | Reply says `expired`, outcome unknown | No |
| **G7b** Work commits its completion record, then its owner dies before releasing | New owner sees `expired`, outcome confirmed | No |

## Known failure in the examples

Both `examples/fenced-migration` and `examples/partner-demo` accept any positive integer as a token. Sending the largest one is accepted, and **every legitimate holder is refused from then on**. The examples show G3 only. They must not be presented as G1, and should not be copied into production.

## Decisions for the owner

1. **The resource's clock.** Allow a resource to judge expiry by its own clock, with a stated skew? Without this, G2 at the resource and G6's time limit are impossible. *Recommended: yes, for refusing only. A resource's clock never extends anything.*
2. **Grant lifetime.** Leases may last up to 7 days, which is too long a window. *Recommended: a grant never outlives its lease or 5 minutes, whichever is shorter, and is renewed by heartbeat.* Shorter means a smaller stale window, but work stops sooner when ALM is down.
3. **Signature.** PostgreSQL's `pgcrypto` can check an HMAC but not an Ed25519 signature. *Recommended: HMAC with one secret per resource.* ALM must then store that secret, as it already does for probes.
