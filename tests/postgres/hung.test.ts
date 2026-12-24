/// <reference types="node" />
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { check, enter, grant, MARGIN, until, World, write } from "./harness";

// G2p: open issue 1 of docs/guarantees.md with nothing imitated but the clock's step: the real operator process, really
// frozen (SIGSTOP), the default limits, real time, and a write that is committed. Each run differs from the first in one
// thing only, so what is accepted there is accepted because of the two failures together, not because of an outage.

type Fault = { process: "hangs" | "dies"; clock: "steps back" | "is right" };

async function run(fault: Fault) {
  const w = await World.create({ simulated: false });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    // The real clock, plus a step that the test decides.
    await w.admin.query(`CREATE TABLE public.step (ms float8 NOT NULL); INSERT INTO public.step VALUES (0); GRANT SELECT ON public.step TO alm_owner;
      CREATE OR REPLACE FUNCTION alm.clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() + ms * interval '1 millisecond' FROM public.step $$`);
    child = spawn(process.execPath, ["examples/postgres-enforcement/operator.ts", "--id", "op1", "--state", join(w.server.root, "op1.json")], {
      env: { ...process.env, DATABASE_URL: `postgres://op@localhost/postgres?host=${encodeURIComponent(w.server.socket)}` },
      stdio: "ignore",
    });
    const a = await w.server.connect("agent_a");
    const session = async () => (await w.admin.query("SELECT FROM alm.operators o JOIN pg_stat_activity p ON p.pid = o.session AND p.backend_start = o.session_start")).rowCount === 1;
    await until("the operator process is there", session);
    let epoch = "";
    await until("it lets a grant in", async () => {
      epoch = await w.readEpoch(); // named in each grant, because three databases run at once here
      return (await enter(a, grant("a", 1, { issued: Date.now(), epoch }))) === "entered 1";
    });

    // Long enough to be accepted now, and expired by the time it is used again.
    const expires = Date.now() + MARGIN + 1_000;
    const token = grant("a", 1, { issued: Date.now(), expires, epoch });
    const before = await write(a, token, "in time");
    const frozenAt = Date.now();
    child.kill(fault.process === "hangs" ? "SIGSTOP" : "SIGKILL");
    await new Promise((r) => setTimeout(r, expires + 500 - Date.now()));
    if (fault.process === "hangs") await until("it is frozen", async () => / T /.test(readFileSync(`/proc/${child!.pid}/stat`, "utf8")));
    if (fault.clock === "steps back") await w.admin.query("UPDATE public.step SET ms = $1", [frozenAt - Date.now()]);

    const connected = await session();
    const expired = Date.now() > expires;
    const result = await write(a, token, "AFTER EXPIRY");
    const value = await w.value();
    let resumed: string | undefined;
    if (fault.process === "hangs") {
      child.kill("SIGCONT");
      // It counts the time it was frozen, or starts a new epoch if it was frozen inside a tick. Either way the grant is out.
      const out = ["expired", "clock_untrusted", "issued_before_recovery"];
      await until("it has noticed", async () => out.includes(await write(a, token, "x")));
      resumed = out.includes(await write(a, token, "x")) ? "refused" : "accepted";
    }
    return { before, expired, connected, result, value, resumed };
  } finally {
    child?.kill("SIGKILL");
    await w.destroy();
  }
}

describe.concurrent("G2p the real operator process hangs while the clock steps back", () => {
  const start = { before: "committed", expired: true };
  it("KNOWN LIMIT: an expired grant commits a write", async () => {
    check("G2p", "KNOWN LIMIT: process frozen, clock steps back. It still looks connected, and the expired grant's write is kept", await run({ process: "hangs", clock: "steps back" }), { ...start, connected: true, result: "committed", value: "AFTER EXPIRY", resumed: "refused" });
  });
  it("the same freeze with the clock right", async () => {
    check("G2p", "Only the process is frozen", await run({ process: "hangs", clock: "is right" }), { ...start, connected: true, result: "time_mark_stale", value: "in time", resumed: "refused" });
  });
  it("the same step with the process dead", async () => {
    check("G2p", "An ordinary outage: the process is dead, clock steps back", await run({ process: "dies", clock: "steps back" }), { ...start, connected: false, result: "operator_absent", value: "in time", resumed: undefined });
  });
});
