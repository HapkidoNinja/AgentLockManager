/// <reference types="node" />
// Deploys a release to the demo's staging environment, holding the lock on it (docs/partner-demo.md).
//   npm run demo:deploy -- <release> [--wait 60]
// Scripted agents and real coding agents run this same command. It needs the settings the demo prints.
//
// Exit codes: 0 deployed; 3 another agent holds staging; 4 staging refused a write; 1 error; 2 usage.

import { existsSync, writeSync } from "node:fs";
import { AlmClient, LeaseDeniedError, LeaseLostError } from "../../src/client/client.ts";
import { STAGING_KEY } from "./lib.ts";
import { COMPONENTS, type StagingEvent } from "./staging.ts";

const { ALM_URL, ALM_WORKSPACE, ALM_TOKEN, STAGING_URL, DEMO_AGENT, DEMO_THAW_FILE, DEMO_TTL_MS } = process.env;
/** Synchronous, so a line is out before the process freezes. */
const say = (text: string) => void writeSync(1, `${text}\n`);

/**
 * Rehearsal only: this process stops completely, as a suspended or hung one does. The only thread is
 * blocked, so no timer, heartbeat or reply is handled until the thaw file appears.
 */
function freeze(thawFile: string): void {
  const nap = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(thawFile)) {
    process.kill(process.ppid, 0); // throws, ending this process, if the demo itself is gone
    Atomics.wait(nap, 0, 0, 100);
  }
}

async function deploy(release: string, token: number | undefined): Promise<StagingEvent | undefined> {
  for (const [i, component] of COMPONENTS.entries()) {
    if (i === 1 && DEMO_THAW_FILE) {
      // Keep working (and heartbeating) until the demo says freeze.
      await new Promise<void>((resolve) => process.once("message", () => resolve()));
      freeze(DEMO_THAW_FILE);
      say(`wakes up and carries on where it stopped`);
    }
    const res = await fetch(`${STAGING_URL}/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: DEMO_AGENT, release, component, token }),
    });
    if (res.status === 409) return (await res.json()) as StagingEvent;
    if (!res.ok) throw new Error(`staging answered HTTP ${res.status}`);
    say(`${component}: ${release} deployed`);
    if (!DEMO_THAW_FILE) await new Promise((r) => setTimeout(r, 400));
  }
  return undefined;
}

async function main(argv: string[]): Promise<number> {
  const [release, ...rest] = argv;
  const wait = rest[0] === "--wait" ? Number(rest[1]) : 0;
  const unlocked = rest[0] === "--without-alm"; // the demo's opening only
  if (!release || !/^[\w.-]{1,60}$/.test(release) || !Number.isFinite(wait) || (rest.length > 0 && rest[0] !== "--wait" && !unlocked)) {
    console.error("Usage: npm run demo:deploy -- <release name> [--wait <seconds>]");
    return 2;
  }
  if (!STAGING_URL || !DEMO_AGENT || !ALM_URL || !ALM_WORKSPACE || !ALM_TOKEN) {
    console.error("Start the demo first (npm run demo:partner -- --present --live) and set the variables it prints.");
    return 2;
  }
  if (unlocked) {
    await deploy(release, undefined);
    say("finished. No errors");
    return 0;
  }

  const client = new AlmClient({ baseUrl: ALM_URL, workspace: ALM_WORKSPACE, token: ALM_TOKEN });
  let refused: StagingEvent | undefined;
  try {
    await client.withLease(
      STAGING_KEY,
      async (h) => {
        say(`owns staging, token ${h.fencingToken}`);
        refused = await deploy(release, h.fencingToken);
      },
      { ttlMs: Number(DEMO_TTL_MS ?? 15_000), purpose: `deploy ${release}`, waitMs: wait * 1000, pollMs: 500 },
    );
  } catch (e) {
    if (e instanceof LeaseDeniedError && e.result.status === "conflict") {
      const holder = e.result.holders[0]?.agentId;
      const name = (await client.reachability(holder)).agents[0]?.name ?? holder;
      say(`refused: ${name} owns staging. Nothing was deployed`);
      return 3;
    }
    // Losing the lease is how the late agent finds out. Staging has already refused its write.
    if (!(e instanceof LeaseLostError && refused)) throw e;
  }
  if (refused) {
    say(`STAGING REFUSED the ${refused.component} write: token ${refused.token} is older than ${refused.newest}`);
    return 4;
  }
  say(`finished ${release} and released staging`);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`deploy failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
if (process.connected) process.disconnect?.();
