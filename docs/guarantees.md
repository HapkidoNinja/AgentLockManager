# Guarantees

**Draft, December 2026. These are acceptance criteria, not achieved guarantees: Phase 1 is not finished.** This page says what ALM and a protected resource are to guarantee together, how each guarantee is tested, and where it stands. A prototype in [examples/postgres-enforcement](../examples/postgres-enforcement/README.md) passes them in CI where the table below says so. It is not a product. ALM issues the grants it checks ([design.md](design.md#signed-grants)). Nothing outside this page (README, demo, pitch) should promise more than its status column.

| Status | Meaning |
|---|---|
| **Holds** | Implemented in this repository, with a test in CI |
| **Example only** | Implemented and tested, but only in `examples/`, not as something a customer installs |
| **Prototype in CI** | A prototype in `examples/postgres-enforcement` does it, and CI tests it on a real PostgreSQL 16. The table under [Tests](#tests) says where the grants were issued by ALM, and where the tests signed them |
| **Missing** | Not implemented |

## Scope

Phase 1 covers **one exclusive lease on one exact key, protecting named tables in one PostgreSQL database.** Not covered:

- **Shared leases.** Two shared holders have different generations, so a resource that keeps only the newest refuses the older holder.
- **Overlapping path keys and escalation.** The resource compares generations per exact key and does not know that `path:src/` covers `path:src/a.ts`.
- **Schema changes.** PostgreSQL table triggers do not fire for DDL. Migrations need a runner that holds the credentials.
- **Several resources at once.** There is no atomicity across databases or systems.
- **How an approval or a freeze is recorded in ALM, and how it reaches the database.** G8 starts where the database has been told. Today a person tells it, by hand: ALM does not reach the database, and the database does not reach ALM ([#176](https://github.com/HapkidoNinja/AgentLockManager/issues/176)).

## Terms

- **Generation:** the fencing token. ALM issues a higher one on every grant and takeover.
- **Grant:** a statement signed by ALM: signing-key id, workspace, resource, key, agent, generation, time of issue, expiry, and the resource's epoch.
- **Mark:** the newest generation the resource has accepted for a key, stored in the resource.
- **Skew limit (S):** the largest difference between ALM's clock and the resource's that is tolerated.
- **Transaction limit (L):** the longest a protected transaction may stay open, enforced by the operator.
- **Time mark:** how far time has come, stored in the resource. It follows the later of the resource's clock and what the operator process counts on its own monotonic clock. Only a person can lower it.
- **Mark age limit (M):** the longest the time mark may go without being advanced. 2 seconds.
- **Epoch:** a random name that the resource makes each time it is opened: when an operator process starts, and when a person reopens it. A grant that names another epoch is refused, whatever its expiry.
- **Operator process:** a small process the operator runs beside the database, under a role no agent can use. Twice a second it advances the time mark and ends transactions older than L.
- **Approval:** a row in the resource that says which release may be written under a key, its version, and which freezes are open in ALM. ALM makes every version, and the resource only stores what it is told. A freeze that is made in the resource has a name and a random id, and gets its number from ALM later. A freeze that has begun and is not finished is **pending**. The approval is separate from the generation, which says who owns the work, and from the epoch, which changes at a recovery: an agent can get a new grant with a new epoch, but that does not make its work approved.
- **Enter:** the first step of a protected transaction. The resource checks the grant and raises the mark.

**A valid, unexpired grant does not prove current ownership.** It proves that ALM issued it, to whom, for what and until when. Only the mark tells the resource that a newer owner exists.

## The guarantees

| # | Guarantee | Mechanism | Status today |
|---|---|---|---|
| **G1 Authenticity** | A write is refused unless ALM issued its grant, unaltered, for this resource and key | Signature checked inside the database | **Prototype in CI**, with grants ALM issued. The other examples still accept an invented integer |
| **G2 Expiry** | No protected write statement starts once its grant has expired by ALM's clock, **under the clock and operator conditions in open issue 1**. This is a bound under tested assumptions, not an absolute guarantee. A write made *before* expiry can still commit after it, within L and only while no newer generation has entered | Expiry in the grant, checked at enter and at each write against the later of the clock and the time mark, plus a margin of M + S. The operator ends transactions older than L | ALM's own leases: **Holds**. At the resource: **Prototype in CI** |
| **G3 Supersession** | Once the resource has accepted generation N for a key, no lower generation can commit a write under that key. After a restore or failover, no grant from before it is accepted | The mark is raised in the same transaction as the write, and its row lock is held until commit. The resource stores which database instance it belongs to, and makes a new epoch each time it is opened | **Example only** on SQLite, **Prototype in CI** on PostgreSQL |
| **G4 Identity** | A grant works only for the agent it names | One database role per agent, compared with the grant | ALM's API: **Holds**. At the resource: **Prototype in CI** |
| **G5 No bypass** | An agent's own database role cannot write to a protected table without a grant, or change what enforces this | Guard trigger; the agent's role owns nothing and cannot read the signing secret | **Prototype in CI** |
| **G6 Partition** | Losing contact with ALM never lets a second owner in, and never extends a grant | The resource decides alone, from the grant and the mark. No contact means no renewal | ALM and CLI: **Holds**. At the resource: **Prototype in CI** |
| **G7 Handoff** | A new owner is told how the previous lease ended, and that the outcome of its work is unknown unless the resource confirms it | Previous lease's end in the claim reply; a completion record committed with the work | **Missing.** ALM records how each token ended, but a claim's reply does not say |
| **G8 Approval** | Under a key that needs approval, only the approved release can be written, with a grant that names it and the current version, and only into the columns a person listed. Once `alm.freeze` has succeeded in the resource, nothing more commits under that key until the resource has been told ALM's number for that freeze and a later approval | The guard compares the grant with the approval row, and locks that row until the transaction ends. A second trigger compares every row written. For new rows, the guard also requires that the login's column privileges allow no more. No agent may be able to set a sequence that the table uses. A freeze first closes the key to everyone who has not entered | **Prototype in CI**, with grants the tests signed. ALM does not sign the version and the release yet ([#175](https://github.com/HapkidoNinja/AgentLockManager/issues/175)) |

## Open issues

1. **Unresolved: the clock steps back while the operator process hangs.** If both happen over the same moment, and the process hangs for longer than M, **an expired grant is accepted**. Tests in CI show it: one millisecond past M on a simulated clock, and in real time with the real process frozen, where the expired grant's write is committed. The 7-second margin (M + S) limits this risk. It does not prove that an expired grant can never be revived.
   - **It holds if** the resource's clock is within S of ALM's when the resource is opened, and the operator process is never silent for longer than M while that clock steps back. Under those conditions the tests find no revived grant: at every boundary up to M, and in 2,000 random steps of the clock and the process.
   - **It does not hold** under arbitrary clock behaviour, and nothing may describe it as unconditional.
   - **A process that has died is noticed** by its missing database session, whatever the clock says. One that hangs, is suspended, or sits on a host that vanished without closing the connection still looks present.
   - Two operator processes on separate hosts make the combination less likely, not impossible.
2. **An open transaction no longer depends on the operator process.** A waiting owner can end the session that blocks it, once that is over L (`alm.evict`). Writing still needs an operator process: without one, new protected writes are refused. So a dead operator process blocks work, but no longer without a remedy for the open transaction.
3. **Recovery** has three separate cases, each tested in CI with a control that shows the old owner writing when the protection is off:

| Case | What PostgreSQL shows | What keeps the old owner out |
|---|---|---|
| A standby is promoted without the newest generation | A new timeline | The instance check, then the new epoch |
| A base backup is started | **Nothing**, unless it goes through archive recovery | The server's start time, the operator process's memory, then the new epoch |
| A snapshot is put back in place | **Nothing** | The same. If the operator process lost its memory too, the new epoch alone |

Still open: a virtual machine snapshot that includes memory, where PostgreSQL never restarts and could make the same random epoch twice; and a failover where the old primary goes on accepting writes. Neither is tested, and neither is claimed. What the tests establish is that the *recovered* database refuses old grants. They say nothing about an old primary that is still running: it has its own marks and its own operator process, so it would go on accepting grants that name its own epoch. The failover procedure must shut it off. The tests run on one machine, with a data directory copied after a crash in place of a real disk snapshot.

## What each one does not cover

**G1.** Signatures are HMAC, with a separate secret per resource. It is an ordinary technique, chosen because PostgreSQL can check it without calling anything.
- ALM and the protected database can both read the secret, so either could forge a grant for that resource. Neither can for another resource.
- An agent's role must not be able to read the secret, run a privileged function that reveals it or signs with it, or change the guard or its state (G5).
- The key id in the grant lets two secrets be valid during a rotation. The old one is removed once every grant signed with it has expired.

**G2.** Expiry and supersession are different protections. Expiry limits how long an old grant is usable. Supersession (G3) stops an old generation once a newer one has entered. Both are needed.
- **Commit is not covered, because a PostgreSQL trigger cannot enforce it.** A deferred check at commit catches an honest client, but an agent can run it early with `SET CONSTRAINTS ALL IMMEDIATE`, wait, and commit. In CI, a test does this and the write is kept. The commit-time check stays as a safeguard, not as part of the guarantee.
- A late commit cannot overwrite a newer owner's work: the open transaction holds the mark's lock, so nobody newer has entered.
- **The window.** After ALM stops renewing, a write statement can start for at most the grant's remaining life. It can commit for at most L more, plus the time it takes to end the session.
- **The margin has a price.** Agents must renew at least M + S before expiry, and a grant shorter than that is useless.
- **A renewal inside an open transaction does not save it.** Its writes go on, but the check at commit looks at every grant that the transaction has entered with, and refuses once the first has expired. This errs on the safe side. Agents must renew between transactions.

**The resource's clock.** The resource may decide that a grant has expired. It may never extend one: only ALM issues and renews. A clock that runs behind ALM's by more than S would lengthen the window, so skew is a security limit, not an operational detail.

| Resource clock | Rule |
|---|---|
| Behind ALM's by up to S | Accepted. The margin covers it |
| Behind by more than S | A grant whose time of issue is more than S in the future is refused |
| Ahead | Grants are refused early, or always. Safe, but blocked |
| Moves backward by up to S | The time mark goes on, counted by the operator process, and is used instead |
| More than S behind the time mark | Every protected write is refused until a person mends the clock and reopens the resource. A clock that jumps far ahead and returns ends here too |
| More than M ahead of the time mark | Refused: either the clock jumped or the operator process has stopped |
| Any, and no operator process has a session | Refused |
| Steps back while the operator process hangs for longer than M | **Not noticed.** Open issue 1 |

- **Why the operator process keeps the time mark.** A refused request rolls back, so it cannot record the time at which it was refused. The process counts on whether or not anyone is writing.
- **Starting it makes a new epoch.** Nobody counted while it was away, so every grant from before is refused, and agents go on as soon as ALM has renewed theirs.
- A clock an attacker controls, together with the operator process's host, defeats G2, but not G1, G3 or G4.
- **Isolation level.** Protected transactions must use `READ COMMITTED`. Under a stricter level PostgreSQL would show the check an old time mark, so enter refuses them.

**G3.**
- **A newer generation that exists but has not entered fences nobody.** The old holder can still write after generation 2 was issued. So a new owner must enter, and commit that, *before* it reads or plans anything. Entering without writing is enough to stop the old holder.
- This matters most after a takeover, because the old lease may have time left. With default settings a takeover is possible after 3 minutes, on a lease that would have run for 15. Revocation and release leave the same gap.
- An old transaction that is already open finishes before the new owner gets in. It is ordered before the new owner, not refused.
- **Restore and failover can lose the mark, and the time mark with it.** The old owner's unexpired grant would then be good again. So the resource stores its system identifier, timeline and server start time, and refuses every protected write once one differs.
- **After a plain restart** the operator process opens the resource again. **After anything else** it refuses, and a person must check that this is the right database and reopen it. The operator process tells the two apart by the timeline, and by remembering, outside the database, how many ticks the database has confirmed.
- **Either way there is a new epoch, and that is what restores G3.** ALM renews only for the current owner, so a superseded owner holds nothing but grants that name an old epoch. No mark has to be raised by hand.
- **It survives the recovery** because the epoch is random and made *after* it. The restored data cannot contain it, no earlier grant can name it, and a crash before it is saved leaves the resource closed. It does not depend on any clock. An earlier version compared times of issue, and with a clock 10 seconds slow at the reopening it let the old owner overwrite data.
- **Its life, step by step:**
  - It changes in the same database transaction as the rest of the opening. An opening that fails changes nothing, and one cut short by a crash leaves the resource closed.
  - Openings happen one at a time, and no tick happens during one. If whoever is opening it dies, its opening is undone and the next one goes ahead. If it stays alive and does not finish, for example a person who leaves a transaction open, protected writes are refused until that session ends.
  - A protected transaction checks its grant's epoch and locks it until it ends. An opening first ends the agent sessions that hold that lock. So once a new epoch can be seen, nothing commits under the old one.
  - Only the database session that started last under an operator's name may tick. After a reopening, a running operator process is refused and has to start again.
  - It is 256 bits from pgcrypto's `gen_random_bytes`, which uses the operating system's cryptographic source.
- **The price, paid on purpose:** every opening ends the agents' open protected transactions, also when an operator process merely restarts. Waiting for them instead would let one frozen agent keep the resource closed, and letting them commit would break the rule above. What an agent should do is in the [prototype's README](../examples/postgres-enforcement/README.md#when-the-resource-is-opened-again). Two processes started under the same name keep replacing each other, which is safe but blocks work.
- **It depends on ALM** signing only for the current owner. The agent reads the epoch from the resource and passes it on. ALM signs it as it is: a wrong one only makes the grant useless. CI tests this with ALM's engine, and with a careless signer as the control: there the old owner writes. If ALM's own state is put back, that is a separate problem, not covered here.
- The timeline must come from the current write-ahead log position. PostgreSQL's checkpoint record still shows the old one just after promotion.
- What the lost transactions did is lost. The new owner has to be told (G7).

**G4.**
- Two processes using the same agent's credentials are one agent. They are not fenced from each other.
- A grant can be stolen together with the agent's database login.

**G5.** Table owners and superusers can bypass everything. Agents must never have such a login, and `alm.check_setup()` looks for it. Partitioned and inherited tables cannot be protected, because writing to a child directly does not fire the parent's trigger. Other routes to the same data (another role, a replica that is promoted, an application's API) are outside the guarantee.

**G6.** This favours safety over availability:

| Situation | What happens |
|---|---|
| Agent cannot reach ALM | It writes until its grant expires, then is refused |
| Database cannot reach ALM | Nothing changes. The database never calls ALM |
| ALM is down | No new grants. No new protected write starts after one grant lifetime, and open transactions end within L |
| Owner freezes inside an open transaction | Nobody else can enter until it ends. **Safe, but blocked** |

**The last case blocks the new owner, so L is a requirement and not a tuning option.** PostgreSQL's own timeouts are not enough: an agent can switch them off for its session. An operator process, under a role the agent cannot use, must end any agent transaction older than L, whether it is idle or running. It records each one it ends: when, which role, how old, the limit, and the reason. It does not record the grant, which other sessions cannot see until the transaction commits.

**The waiting owner does not depend on that process.** `alm.evict` ends the session that holds the key, if it is over L. It takes a valid grant that is not superseded, and it lets nobody write: enter still decides that. Enter is refused inside a savepoint, because a savepoint would hide the session that holds the key.

**L is measured on the database's clock,** so a backward step makes a session last that much longer.

**Waiting counts.** An owner that waits for the key in one long attempt uses up its own L, and can be ended with the holder. It should wait in short attempts.

**If the resource cannot tell that an operator process is current, it refuses.** One that died is noticed at the next write, because its session is gone. One that hangs is noticed within M, unless the clock steps back (open issue 1). If it is suspended and resumes, it goes on by itself.

**Prepared transactions must be off** (`max_prepared_transactions = 0`, PostgreSQL's default). One would keep the lock after its session was ended. The setup check verifies this.

**G7.** `released` does not mean the work succeeded. ALM reports only how the lease ended: `released`, `expired`, `revoked`, `superseded`, `restored` or unknown.

**G8.** It says what may be written, and G1 to G4 say by whom. A key that needs no approval works as before.
- **It counts from the commit in the resource.** An approval, a freeze or a cancellation in ALM changes nothing here until a person has told the database with `alm.apply`. Until then, the old approval goes on working here with the grants that name it. To stop work at once, freeze in the database. A deployment that committed before that stays.
- **Only the text in one column is compared.** That the row names the approved release does not prove that this release is what runs.
- **The agent must not decide which row is current.** An `UPDATE` may change only the release and the columns a person listed. For an `INSERT`, a trigger cannot tell a chosen value from a default, so the guard refuses a login that may insert into any other column, directly, through `PUBLIC` or through any role it is a member of, or that may create triggers on the table. Every write is refused while any agent, not only the one that writes, may set a sequence that the table uses. What was set before stays.
- **It rests on a person's choices.** `alm.check_setup()` reports a sequence with `CYCLE` or a `CACHE` above 1, and nothing refuses the write. These defeat the guarantee and nothing reports them: a listed column that decides the order, or a generated one that is built from a listed one; a default that the agent can influence, such as `now()` or a `timestamp without time zone`; a sequence named by a text value or inside a function or a domain. The lists go by column name, so a new column with an old name is allowed.
- **Taking a privilege away does not stop a statement that is already running.** It has passed PostgreSQL's check, and the guard then sees that the privilege is gone. A person must lock the table in the same transaction, as the [README](../examples/postgres-enforcement/README.md#taking-a-privilege-away) shows. For `setval` even that does not help.
- **One key and one table for each service.** Writing the approved release to another service's row under the same key is not prevented. A view or function that writes with its owner's rights is another route to the same data, as in G5.
- **Removing rows is refused,** because an earlier release could become the newest one. Rows of an earlier release cannot be changed either, unless the approved one is written into them.
- **A freeze has two halves.** The first commits a record that it is pending, and waits for no agent. Enter looks for that record after it has locked the key's mark, so nobody who was waiting slips through. So at most one deployment can still be in the way: the one that had entered. The second half locks the approval, and marks the freeze as finished.
- **A freeze that fails or is cut short leaves the key closed.** Nobody enters, whatever ALM has approved, and a write by someone who had entered is refused if it starts more than 0.9 seconds after the freeze began. What that one had written before can still commit until the freeze succeeds. Any later freeze of the key finishes it, whatever its name, and each keeps an id of its own.
- **The 0.9 seconds are measured like a grant's expiry,** by the later of the clock and the time mark. If the clock steps back, they can last longer by the age of the time mark, which is at most M while the operator process works. Under open issue 1 they can last longer than that. The freeze itself needs no operator process.
- **If the mark on the key is cleared or the approval row is lost while a freeze is pending,** the key stays closed and the freeze is refused. The way out is `alm.require_approval` again, and then the same freeze. A row that is made again is closed, and starts at the last version that ALM told. That version is kept in a table of its own, so older news cannot open the key. What the lost row said is not known, so it lifts no freeze before ALM's state is told again.
- **The lock order, and why there is no deadlock.** Everything that locks more than one of these takes them in this order: the operator's rows and the time mark, the key's mark, the epoch, the approval, the freeze records, the table's rows. A deployment has locked the table itself before its write comes to the approval, and so does whoever switches the check off.

| Who | Locks |
|---|---|
| A deployment | The key's mark, the epoch, the approval (shared), its rows |
| A freeze, first half | Its own new record |
| A freeze, second half | The approval, then the pending records |
| `alm.apply` | The approval, the last version of the key, the freeze records |
| `alm.note_freeze` | The approval, then that freeze's record |
| `alm.protect` | The key's mark (shared), and the new table against writes. It first waits for an agent that has entered the key |
| `alm.require_approval` | The table's row in `alm.protected`, the key's mark, the approval if it makes a new one, and the table against writes |
| `alm.waive_approval` | The rows of all the key's tables in `alm.protected`, the key's mark, the tables against everything, the approval, the freeze records |
| Operator start, reopen | The operator's rows and the time mark, then the epoch. Reopening and starting end the agents that hold it |
| Tick | The operator's row, then the time mark |
| Evict | None. It ends a session |

`alm.freeze`, `alm.apply` and `alm.note_freeze` never wait for a mark, the epoch or a table, so they cannot be part of a circle when each commits by itself. This is why the last version is not kept with the mark, and has no foreign key to it. A person who calls `alm.apply` inside a longer transaction and then locks other things, one who calls `alm.require_approval` twice in one transaction while another calls `alm.waive_approval`, an agent that enters several keys in different orders, or one that locks a table before it enters while a person calls `alm.require_approval` or `alm.waive_approval` for it, can cause one. PostgreSQL then ends one of the two transactions.
- **A freeze does not wait for ever.** It waits for the approval at most three times, 0.9 seconds each. After the first wait it ends the session of the agent that holds the approval, if one does. That limits the waits for locks and not the whole call, which takes longer on a loaded server. Then it has either succeeded or failed with `freeze_not_done`, and in that case it is still pending.
- **It ends only a session that is in its way:** one that has entered the key and has the lock on a table under it that a write takes, while nobody holds the approval exclusively. An agent that took this lock without writing, with `LOCK TABLE` or `EXPLAIN`, is not told apart. It is ended if someone else shares the approval at that moment. The record of it is committed even if the freeze then fails.
- **It never reports success early.** It is a procedure that commits before it answers, and it is refused when nothing checks the approval. If the answer is lost, the same name and reason return the first id. A name whose freeze was lifted is refused, and so is one that is used with another reason.
- **A freeze made here is lifted only through ALM.** It needs the number that ALM gave to it, a higher version, and no freeze at all that is open in ALM. Without the number it stays, whatever ALM approves. So an approval by someone who has not heard of it does not lift it. Who must name which freeze is ALM's rule, and is not checked here.
- **Old news cannot undo a freeze.** A state with a version that is not higher changes nothing, and the same version with other content is refused.
- **The database believes the person who tells it.** It cannot see whether a state or a number is really ALM's. It refuses a number that is not above the version from before the freeze, and one that another freeze has. Any other wrong number is believed, and a wrong one that is too low can lift a freeze. A correction closes nothing that was lifted: the way back is a new freeze. Any higher version is believed too. One that was typed too high makes all of ALM's real ones old news, so the key stays closed until a superuser resets it, and the setup check does not see it.
- **The later end of two grants counts only for the same approval.** A transaction that enters again with a grant for another approval gets that one's end, also when it is sooner. A condition with an age, when ALM has one, will rely on that.
- **Switching the check off follows the rules of an approval:** a superuser, a newer version, and no freeze from here that it does not cover. Switched on again, the key is closed.
- **A restore or failover can lose the newest freeze or state,** like any other transaction, and so can a crash of a server that runs with `synchronous_commit` off. The new epoch makes the old grants useless. A new grant names ALM's current version, so a database with an older state refuses it until it is told again. **The exception is a database that was put back to before `alm.require_approval`: it checks no approval.** Once it is reopened, any release lands with a new grant, and nothing reports it. So a person must call `alm.require_approval` for every table that needs it, and then `alm.apply`, before `alm.reopen`. From before `alm.protect`, it does not even ask for a grant. The [README](../examples/postgres-enforcement/README.md#after-a-promotion-or-a-restore) has the steps. What is lost for good is a freeze made here that nobody recorded in ALM. A person must look for one before reopening the resource.
- **Three statements set these rules aside,** for a version that was typed too high, for an ALM that does not come back, and for a workspace that was deleted and made again. All are for a superuser, and are in the [README](../examples/postgres-enforcement/README.md#when-a-version-was-typed-too-high). After the first and the last, nothing is approved until the database is told again, and it takes whatever version it is told first, also an old one.
- **The mark on the key is what switches it on.** A superuser who clears it switches the check off. `alm.check_setup()` reports that, and nothing refuses it. Superusers and table owners are outside this guarantee, as in G5.

## Tests

Phase 1 is done when every row passes in CI against a real PostgreSQL, with grants that ALM issued. **CI** means that `npm run test:postgres` covers the row today, with grants signed by the tests. **CI, ALM** means that it also does so with grants that ALM's engine decided on and ALM's code signed, in a database that holds no other key. Each run writes down what was expected and what happened.

**Between the two:** a unit test shows that the tests' signer and ALM's produce the same text for the same grant. The rows marked CI alone need grants ALM would not issue, or test what the database does with any valid grant.

**The service itself:** `tests/postgres/service.test.ts` runs the ALM service locally, with its real HTTP API, the operator process's code and the real clock: claim, write, renewal, key replacement, a restart of the operator process, handover, revocation, and ALM going away. It also races grant requests against a release. `tests/runtime-operator/grants.test.ts` holds a request open just before and just after the decision, and ends the lease in between. That is not the same as a deployment on Cloudflare, which no test covers.

| Test | Expected | Today |
|---|---|---|
| **G1a** Raise the generation inside a real grant | Refused, and the mark is unchanged | CI, ALM |
| **G1b** Use a grant for another resource, workspace or key | Refused | CI |
| **G1c** Plain integer, empty, truncated and malformed grants | Refused, and the mark is unchanged | CI |
| **G1d** Unknown key id, a removed key, and two valid keys during a rotation | Refused, refused, both accepted | CI, ALM |
| **G2a** Enter with an expired grant | Refused | CI, ALM |
| **G2b** Grant expires between enter and a write | Refused, nothing is kept | CI |
| **G2c** Renew by heartbeat: same generation, later expiry | Accepted | CI, ALM |
| **G2c** Renew inside an open transaction, and commit after the first grant has expired | The write is accepted, and the commit is refused | CI |
| **G2d** Resource clock behind ALM's by less than S, by more than S, and ahead | As the clock table | CI, with a simulated clock, also in random mixes |
| **G2e** **Adversary:** enter, write, force the deferred check early, let the grant expire, commit | The write **may** commit, but only within L, and no newer generation has entered | CI: it commits |
| **G2f** G2e, then try another write in the same transaction after expiry | Refused, nothing is kept | CI |
| **G2g** A transaction passes L with every timeout switched off by the agent, idle and running | The session is ended within L plus 5 seconds, nothing is kept, and the reason is recorded | CI, with the limit at 0 and at 2 seconds. By hand once at 60 seconds: ended at 60.4 |
| **G2h** Grant with a life over the maximum | Refused, even when signed | CI |
| **G2i** A grant is accepted, expires, and the clock moves back by 1, 2 and 4 seconds | The grant remains expired, also when nothing has observed the expiry | CI, with a simulated clock |
| **G2j** Clock becomes untrusted: far behind the time mark, or jumps an hour ahead and returns | Every protected write is refused, also with a fresh grant, until an operator resets it | CI, with a simulated clock |
| **G2k** Grant expires between two transactions | The next transaction is refused | CI |
| **G2l** Enter under `REPEATABLE READ` | Refused | CI |
| **G2m** Agent tries to change the time mark, the limit, the record, or end the operator process's session | All refused | CI |
| **G2n** Stop the operator process | New protected writes are refused, at once if it died and within M if it hangs | CI |
| **G2o** The clock steps back over a silence of the operator process, at 0, 1, M - 1, M, M + 1 ms and beyond, with the resource's clock already S behind | Up to M: nothing expired is accepted. Beyond M: refused if the process died. **If it hangs, an expired grant is accepted** | CI, with a simulated clock. Known limit |
| **G2p** The same with the real operator process frozen, in real time, with the default limits | **The expired grant's write is committed.** Refused when only the process is frozen, and when it is dead instead | CI. Known limit |
| **G3a** Owner stalls, a newer owner writes, the old one resumes with an *unexpired* grant | Refused, nothing is kept | CI, ALM: after a takeover, a release and a revocation; also `tests/fenced-migration.test.ts` (SQLite, no expiry) |
| **G3b** New owner enters without writing, then the old one tries | Refused | CI, ALM |
| **G3c** Both enter at the same moment, many times over | Commits are never out of generation order | CI: 5 seeds of 200 generations over 8 connections, all 8 waiting at once in every round |
| **G3d** One owner, many transactions under one generation | All accepted | CI, ALM; also `tests/partner-demo.test.ts` (SQLite) |
| **G3e** Fail over to a standby that never received the newest generation, then the old owner writes | Refused until a person reopens it, and still refused afterwards | CI. With ALM: the refusal to renew, after a loss that is imitated by lowering the mark |
| **G3f** Restore from a base backup | As G3e | CI, started as it is and through archive recovery |
| **G3g** Put a snapshot back in place, same identifier and timeline | As G3e | CI, with a copied data directory, with and without the operator process's memory |
| **G3h** PostgreSQL restarts and loses nothing | Refused until the operator process is back, then opened without a person | CI. With ALM: a restart of the operator process only |
| **G3i** After losing the newest generation: open with the clock up to an hour off, restore one copy four times, crash during the opening, open while a transaction is running | The old grant is refused every time, as the clock goes on too | CI, with a control that puts the old epoch back |
| **G3j** PostgreSQL recovers from a crash without restarting, and loses the newest generation | As G3i. The start time does not change, so the instance check cannot see it | CI |
| **G3k** The life of an epoch: an opening abandoned or cut short, eight openings at once, the death of whoever holds the opening lock, an operator process from before, one that starts by itself, a transaction in progress, a race of 60 openings against writers | Nothing changes or the resource stays closed; one epoch; the next opening goes ahead; it must start again; it has a new epoch before any write; its session is ended; no commit under a replaced epoch | CI |
| **G4a** Agent B presents agent A's grant | Refused | CI, ALM |
| **G5a** Write with no grant | Refused | CI |
| **G5b** As the agent: drop or disable the trigger, replace the guard, edit the mark, read the secret, issue a grant, truncate, switch role | All refused | CI |
| **G5c** Setup check finds an agent role that owns a protected table or is a superuser, or prepared transactions switched on | Setup fails | CI |
| **G5d** Weaken a limit without a reason, with one, and set a margin longer than a grant | Refused; accepted, and reported by the setup check and the operator process; refused | CI |
| **G6a** Stop ALM during protected work | No write starts after one grant lifetime, none commits more than L later, and no second owner appears | CI, ALM |
| **G6b** Owner freezes in an open transaction | New owner gets in within the stated limit, and the frozen write is not kept | CI |
| **G6c** The operator process is dead and an open transaction blocks the new owner | The session is ended without that process | CI |
| **G7a** Lease expires, then another agent claims | Reply says `expired`, outcome unknown | No |
| **G7b** Work commits its completion record, then its owner dies before releasing | New owner sees `expired`, outcome confirmed | No |
| **G8a** Deploy the approved release with the current version; another release, an old version, a freeze from here and one from ALM, nothing approved, and a grant without the fields | Accepted; each refused, with a reason of its own | CI |
| **G8b** An approved grant, but another release is written: insert, update, upsert, merge, several rows, no release. Delete and truncate | Refused | CI |
| **G8c** Call `alm.enter` directly, enter twice with different grants, enter before a freeze and write after it | Refused | CI |
| **G8d** A freeze and a deployment race, 300 times for each of 2 seeds | Nothing lands after the freeze has committed | CI, with a control without the lock, where it does |
| **G8e** Deployments, writes under another key, and every call that locks more than one thing, from 11 sessions at once for at least 5 seconds, for each of 2 seeds | No deadlock, each call succeeds at least 10 times, and the key works afterwards | CI. Two wrong lock orders are found by the same test |
| **G8e** A freeze meets a deployment that is about to commit; an agent stuck in its transaction with no operator process; a person's open transaction that holds the approval exclusively or shared, with an agent that has only entered, has read, has written, or has written under another key; a way that is free only during the third wait | It waits, and the deployment is kept; the session is ended, and nothing of it is kept; it fails with `freeze_not_done` and stays pending, only an agent that holds the approval is ended, and that stays on record; it succeeds | CI. Known limits: an agent that only locked the table is ended too, and one that entered while a person's `alm.protect` was not yet committed is not found |
| **G8f** The same freeze again: after a lost answer, twice at once, after it was lifted, also while it waits; with another reason; one new name by two people at once; one name on two keys, and after the database was put back | One freeze and one id. Refused when it was lifted or the reason is another. A freeze of its own each time | CI |
| **G8g** Two people freeze here, and ALM has heard of only one when it approves, also when one person's call finished the other's freeze; the number comes before or after the state; a second freeze in ALM joins the first | Closed until each freeze has its number and ALM has no open freeze | CI |
| **G8g** Grants that name the versions before a freeze; tell a state or a number while someone holds the approval, in a transaction that cannot see the newest, or for a key that needs none | Refused, each with a reason of its own | CI |
| **G8h** As the agent: change or remove an approval, freeze, tell a state or a number, or switch the check off | All refused | CI |
| **G8i** Setup check finds a table under the key that does not check the release, a missing approval, a key that is no longer marked, and a sequence with `CYCLE` or a `CACHE` above 1 | Reported. The first two also refuse every write, and under the third a freeze is refused | CI |
| **G8j** A key that needs no approval, during a freeze of another | As before | CI |
| **G8k** Take each rule out of the database in turn, or move it before the wait that it must follow | The test for that rule fails | CI, as controls |
| **G8l** Decide which row is current: change the number or the service of a row, insert a number that no later one reaches, with a privilege on the table, through `PUBLIC`, through a role, or with a trigger of the agent's own; set the table's sequence, also by another agent than the one that writes | Refused, and the setup check reports the privilege | CI. Known limits: a statement that was running when its privilege was taken away without the lock, a new column with an old name, and an order that the check cannot see |
| **G8m** A freeze is pending: agents wait for the key; the freeze is cut short between its commits, by a lost session and by a crash of the server; two are pending at once; an old one is asked for again; an approval waits; the resource is opened again; the clock steps back; the mark on the key or the approval row is lost | Nobody enters until it is finished, whatever ALM approves. Asking again finishes it, and each request keeps its own answer | CI |
| **G8n** Note a number that is too low, missing, or another freeze's; correct one that was mixed up or far too high; correct one after the freeze was lifted | Refused; the key opens; it stays lifted | CI |
| **G8o** Tell an older state, the same one again, the same version with other content, and states that ALM never gives; lose the approval row during an approval, a freeze in ALM and a freeze from here | Changes nothing; accepted; refused; the new row is closed, and older news does not open it | CI |
| **G8p** Enter with a long grant, and again with a shorter one: for another approval, for the same one, and for a key that needs none | The shorter one's end counts; the longer one's does, as before | CI |
| **G8q** Switch the check off: with an old version, during each kind of freeze, as someone who is not a superuser, while another person sets it up, also for two tables in one transaction, while a freeze comes, and after a lost answer; then on again | Refused where it must be, no deadlock except with two tables in one transaction, the freeze does not claim success, done once, and closed afterwards | CI |
| **G8r** Put the database back to before a freeze and two states; run the statements for an ALM that is gone and for a workspace that was made again | No old grant is accepted, and a new one only after the database is told again; the statements do what the README says | CI |
| **G8s** Follow the prototype's README from an empty server, with its own commands: the set-up, the first release that is accepted and the first that is refused, and a freeze | Each step answers what the README says | CI. The first writes are made with a grant from the running service, and the releases with one that is signed as the README shows |
| **G8t** Run the README's statement for a version that was typed too high, its steps after a restore to before `alm.require_approval`, and its statement for a workspace that was made again, where a new freeze gets the number of a lifted one | The key can be used again, and nothing lands in between; another release is refused; the number is accepted | CI, each with a control without the statement: the key stays closed, the other release lands, and the number is refused |

## Known failure in the examples

Both `examples/fenced-migration` and `examples/partner-demo` accept any positive integer as a token. Sending the largest one is accepted, and **every legitimate holder is refused from then on**. The examples show G3 only. They must not be presented as G1, and should not be copied into production.

## Decisions

Accepted by the owner, December 2026:

1. **The resource's clock** may be used to refuse a grant, never to extend one. This qualifies design rule 6 ("one clock"), so `docs/design.md` and `CLAUDE.md` say so since ALM issues grants.
2. **Grant lifetime** is at most the lease's remaining time or 5 minutes, whichever is shorter. Renewal is a newly signed grant with the same generation and a later expiry. Five minutes is a first ceiling, configurable downward, to be tested under real workloads.
3. **Signature:** HMAC, one secret per resource, with a key id. ALM stores the secret, as it already does for probes.
4. **S = 5 seconds**, as the largest permitted difference between ALM's clock and the resource's.
5. **L = 60 seconds**, as an operational default only. A long job commits in batches shorter than L, all under one generation (G3d). A grant's life and a transaction's life are separate limits.
6. **M = 2 seconds**, and a margin of M + S = 7 seconds before expiry. Accepted as a provisional engineering limit: it bounds a risk and proves nothing about arbitrary clock behaviour.
7. **Limits can be changed, but not weakened silently.** A larger M, L or grant life, or a smaller S, than the values here is refused unless a reason is recorded with it. The setup check then fails and the operator process warns at each start, for as long as it stands. The tests vouch only for the values here.

**The numbers are provisional.** None is a design invariant, all are configurable by the operator, and no customer workload supports them yet. What is fixed is that enforcement does not depend on the agent's cooperation, and that a failure which is not tested is named as such.
