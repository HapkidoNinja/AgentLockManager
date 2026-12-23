/// <reference types="node" />
// What each agent on stage runs: `node deploy.mjs <release> [--wait N]`. It holds ALM's lease on
// staging while it writes, and staging decides about every write (../partner-demo/staging.ts).
//
// It differs from ../partner-demo/deploy.ts in pace only: each step takes seconds, so a viewer can
// follow it. The director freezes and thaws it with two files, because a coding agent starts this
// process and the director therefore has no channel to it.
//
// Exit codes: 0 deployed; 3 another agent holds staging; 4 staging refused a write; 1 error; 2 usage.

import { existsSync, writeSync } from "node:fs";
import { AlmClient, LeaseDeniedError, LeaseLostError } from "../../src/client/client.ts";
import { STAGING_KEY } from "../partner-demo/lib.ts";
import { COMPONENTS, type StagingEvent } from "../partner-demo/staging.ts";

const { ALM_URL, ALM_WORKSPACE, ALM_TOKEN, STAGING_URL, STAGE_AGENT, STAGE_FREEZE_FILE, STAGE_THAW_FILE } = process.env;
const TTL_MS = Number(process.env.STAGE_TTL_MS ?? 12_000);
const STEP_MS = Number(process.env.STAGE_STEP_MS ?? 7_000);
/** Longest freeze. After it the process ends, so an abandoned take leaves nothing behind. */
const MAX_FREEZE_MS = 180_000;
/** Writes that staging accepted from this process. */
let written = 0;
/** Synchronous, so a line is out before the process freezes. */
const say = (text: string) => void writeSync(1, `${text}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The only thread is blocked, so no timer, heartbeat or reply is handled until the thaw. */
function freeze(thawFile: string, onThaw: () => void): void {
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const giveUp = Date.now() + MAX_FREEZE_MS;
  while (!existsSync(thawFile)) {
    if (Date.now() > giveUp) process.exit(1);
    Atomics.wait(nap, 0, 0, 100);
  }
  onThaw();
  Atomics.wait(nap, 0, 0, 1500); // the rest of the step, so a viewer can read the line above
}

/** One step of work. The director can freeze the process during any of them, but only once. */
async function work(state: { frozen: boolean }, onThaw: () => void): Promise<void> {
  const freezable = STAGE_FREEZE_FILE && STAGE_THAW_FILE && !state.frozen;
  const until = Date.now() + (freezable ? MAX_FREEZE_MS : STEP_MS);
  while (Date.now() < until) {
    if (freezable && existsSync(STAGE_FREEZE_FILE)) {
      state.frozen = true;
      return freeze(STAGE_THAW_FILE, onThaw);
    }
    await sleep(50);
  }
}

async function deploy(release: string, token: number): Promise<StagingEvent | undefined> {
  written = 0;
  const state = { frozen: false };
  for (const [i, component] of COMPONENTS.entries()) {
    say(`${component}: deploying ${release} ...`);
    // Agent A is frozen here, before its first write: it owns staging and has changed nothing yet.
    if (i === 0 && !STAGE_FREEZE_FILE) await sleep(1500);
    else await work(state, () => say(`${component}: still deploying, token #${token} ...`));
    const res = await fetch(`${STAGING_URL}/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: STAGE_AGENT, release, component, token }),
    });
    if (res.status === 409) return (await res.json()) as StagingEvent;
    if (!res.ok) throw new Error(`staging answered HTTP ${res.status}`);
    written++;
    say(`${component}: ${release} is live`);
  }
  return undefined;
}

async function main([release, flag, seconds]: string[]): Promise<number> {
  const wait = flag === "--wait" ? Number(seconds) : 0;
  if (!release || !/^[\w.-]{1,60}$/.test(release) || !Number.isFinite(wait) || (flag && flag !== "--wait")) {
    console.error("Usage: node deploy.mjs <release name> [--wait <seconds>]");
    return 2;
  }
  if (!STAGING_URL || !STAGE_AGENT || !ALM_URL || !ALM_WORKSPACE || !ALM_TOKEN) {
    console.error("This command only works while the stage is running.");
    return 2;
  }
  const client = new AlmClient({ baseUrl: ALM_URL, workspace: ALM_WORKSPACE, token: ALM_TOKEN });
  let refused: StagingEvent | undefined;
  say(`asking for ownership of staging ...`);
  try {
    await client.withLease(
      STAGING_KEY,
      async (h) => {
        say(`owner of staging, token #${h.fencingToken}`);
        refused = await deploy(release, h.fencingToken);
      },
      { ttlMs: TTL_MS, purpose: `deploy ${release}`, waitMs: wait * 1000, pollMs: 500 },
    );
  } catch (e) {
    if (e instanceof LeaseDeniedError && e.result.status === "conflict") {
      say(`another agent owns staging. Nothing was deployed`);
      return 3;
    }
    // Losing the lease is how the late agent finds out. Staging has already refused its write.
    if (!(e instanceof LeaseLostError && refused)) throw e;
  }
  if (refused) {
    say(`STAGING REFUSED THE WRITE (${refused.component})`);
    say(`token #${refused.token} is stale, staging has seen #${refused.newest}`);
    say(`${release} wrote ${written} of ${COMPONENTS.length} components`);
    return 4;
  }
  say(`finished ${release}, released staging`);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`deploy failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
