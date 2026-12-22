/// <reference types="node" />
// Counts what a workspace's ledger shows, for the demo's closing part (docs/partner-demo.md).
// Read-only. Prints counts only: no names, paths, purposes or tokens.
//   ALM_URL, ALM_WORKSPACE, ALM_TOKEN (any token of the workspace), and ALM_TENANT if it has one
//   npm run demo:history

import { AlmClient } from "../../src/client/client.ts";
import { checkUrl, readLedger } from "../demo/lib.ts";
import { formatUsage, usage } from "./lib.ts";

const { ALM_URL, ALM_WORKSPACE, ALM_TOKEN, ALM_TENANT } = process.env;
if (!ALM_URL || !ALM_WORKSPACE || !ALM_TOKEN) {
  console.error("Set ALM_URL, ALM_WORKSPACE and ALM_TOKEN first.");
  process.exitCode = 2;
} else {
  try {
    const client = new AlmClient({ baseUrl: checkUrl(ALM_URL.trim()), workspace: ALM_WORKSPACE, token: ALM_TOKEN.trim(), tenant: ALM_TENANT || undefined });
    for (const line of formatUsage(usage(await readLedger(client, 1000)))) console.log(line);
  } catch (e) {
    console.error(`Could not read the ledger: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
