/// <reference types="node" />
// Signs grants the way ALM would (docs/guarantees.md, G1). ALM itself does not issue grants yet: until it does, this file
// stands in for it, and only the tests use it.
import { createHmac } from "node:crypto";

export interface Grant {
  workspace: string;
  resource: string;
  key: string;
  agent: string;
  generation: number;
  /** Milliseconds, on ALM's clock. */
  issued: number;
  expires: number;
  /** The resource's epoch when the agent asked (`SELECT alm.epoch()`). ALM signs it as it is. */
  epoch: string;
}

/** `alm1.<key id>.<payload, hex>.<HMAC-SHA256 over what precedes it, hex>`. Hex, because PostgreSQL decodes it natively. */
export function signGrant(grant: Grant, kid: string, secret: Buffer): string {
  const payload = { ...grant, issued: new Date(grant.issued).toISOString(), expires: new Date(grant.expires).toISOString() };
  const body = `alm1.${kid}.${Buffer.from(JSON.stringify(payload)).toString("hex")}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("hex")}`;
}
