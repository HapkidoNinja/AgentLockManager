/// <reference types="node" />
// Signs grants in ALM's format (docs/guarantees.md, G1), for the tests alone: also ones that ALM would never issue. The real
// ones come from src/core/grants.ts, and tests/grants.test.ts shows that both give the same text.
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
  /** Which approval, and of what. Only for a key that needs approval. ALM does not sign these yet. */
  approvalVersion?: number;
  release?: string;
}

/** `alm1.<key id>.<payload, hex>.<HMAC-SHA256 over what precedes it, hex>`. Hex, because PostgreSQL decodes it natively. */
export function signGrant(grant: Grant, kid: string, secret: Buffer): string {
  const payload = { ...grant, issued: new Date(grant.issued).toISOString(), expires: new Date(grant.expires).toISOString() };
  const body = `alm1.${kid}.${Buffer.from(JSON.stringify(payload)).toString("hex")}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("hex")}`;
}
