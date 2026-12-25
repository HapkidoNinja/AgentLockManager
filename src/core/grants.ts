// Signed grants (docs/design.md "Signed grants", docs/guarantees.md).
//
// A grant is ALM's signed statement that an agent held an exclusive lease on a key, for a resource that checks it by itself,
// such as a PostgreSQL database (examples/postgres-enforcement). Who may have one is decided in the engine (issueGrant).
// This file has the format, the limits and the signature.
//
// Runtime-agnostic: Web Crypto only, so the unit tests and the PostgreSQL tests run it in Node.

import { checkKey, InputError } from "./limits";
import { isPathKey } from "./paths";
import { hmacHex } from "./probe-protocol";
import { ESCALATION_KEY, type GrantResult, type GrantTargetInfo } from "./types";

export const GRANT_LIMITS = {
  maxTargets: 20,
  maxKeys: 100,
  /** A key in UTF-8. Shorter than a lease key may be, so that every grant fits in the 4096 characters a resource reads. */
  keyBytes: 256,
  epoch: 128,
  /** A resource refuses a grant some seconds before it expires (7 in the prototype), so a shorter life would be useless. */
  minLifeMs: 10_000,
  /** The ceiling, and the default. It can only be lowered. */
  maxLifeMs: 5 * 60_000,
} as const;

export interface GrantKey {
  kid: string;
  /** Kept as it is, because the service signs with it. Returned once, when issued. Never listed or logged. */
  secret: string;
  createdAt: number;
}

/** A resource that checks grants, as stored. */
export interface GrantTarget {
  resource: string;
  /** What its grants name as the workspace. Set when it is first defined. */
  workspace: string;
  keys: string[];
  maxLifeMs: number;
  definedAt: number;
  /** Signs every grant. */
  current: GrantKey;
  /** Issued, but not signing until it is activated, so that the resource can be given it first. */
  next?: GrantKey;
}

/** What a grant says. Times are on the service's clock. */
export interface GrantPayload {
  workspace: string;
  resource: string;
  key: string;
  agent: string;
  /** The lease's fencing token. */
  generation: number;
  issued: number;
  expires: number;
  /** The resource's epoch, as the agent passed it on. The service cannot judge it: a wrong one makes the grant useless. */
  epoch: string;
}

/** The engine's decision. `sign` still holds the secret: only signDecision may turn it into a reply. */
export type GrantDecision = { status: "sign"; payload: GrantPayload; key: GrantKey } | Extract<GrantResult, { status: "denied" }>;

export function newGrantKey(createdAt: number): GrantKey {
  const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
  const kid = "k" + [...random(8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const secret = "almgrant_" + btoa(String.fromCharCode(...random(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { kid, secret, createdAt };
}

/** Without the secrets. */
export function grantTargetInfo(t: GrantTarget): GrantTargetInfo {
  const { resource, workspace, keys, maxLifeMs, definedAt, current, next } = t;
  return { resource, workspace, keys, maxLifeMs, definedAt, kid: current.kid, ...(next ? { nextKid: next.kid } : {}) };
}

/** `alm1.<key id>.<payload as JSON, hex>.<HMAC-SHA256 of what precedes it, hex>`. The HMAC key is the secret's text in UTF-8. */
export async function signGrant(payload: GrantPayload, kid: string, secret: string): Promise<string> {
  const { workspace, resource, key, agent, generation, issued, expires, epoch } = payload;
  const json = JSON.stringify({ workspace, resource, key, agent, generation, issued: new Date(issued).toISOString(), expires: new Date(expires).toISOString(), epoch });
  const body = `alm1.${kid}.${[...new TextEncoder().encode(json)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  return `${body}.${await hmacHex(secret, body)}`;
}

/** The reply to a grant request. */
export async function signDecision(d: GrantDecision): Promise<GrantResult> {
  if (d.status === "denied") return d;
  const { generation, issued, expires } = d.payload;
  return { status: "granted", grant: await signGrant(d.payload, d.key.kid, d.key.secret), fencingToken: generation, issuedAt: issued, expiresAt: expires };
}

export function checkTargetName(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) {
    throw new InputError("resource", "resource must be 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit.");
  }
  return v;
}

export function checkEpoch(v: unknown): string {
  if (typeof v !== "string" || v.length > GRANT_LIMITS.epoch || !/^[A-Za-z0-9_-]+$/.test(v)) {
    throw new InputError("epoch", `epoch must be the resource's current epoch: 1 to ${GRANT_LIMITS.epoch} letters, digits, '_' or '-'.`);
  }
  return v;
}

/** Exact keys only: a resource compares generations per exact key, and does not know that one path covers another. */
export function checkTargetKeys(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > GRANT_LIMITS.maxKeys) throw new InputError("keys", `keys must list 1 to ${GRANT_LIMITS.maxKeys} keys.`);
  const keys = v.map(checkKey);
  for (const key of keys) {
    if (isPathKey(key)) throw new InputError("keys", "Signed grants do not cover path keys: use an exact key.");
    if (key === ESCALATION_KEY) throw new InputError("keys", `'${ESCALATION_KEY}' is reserved.`);
    if (new TextEncoder().encode(key).length > GRANT_LIMITS.keyBytes) throw new InputError("keys", `A key for signed grants is at most ${GRANT_LIMITS.keyBytes} bytes.`);
  }
  return [...new Set(keys)];
}

export function checkGrantLife(v: unknown): number {
  if (v === undefined || v === null) return GRANT_LIMITS.maxLifeMs;
  if (typeof v !== "number" || !Number.isInteger(v) || v < GRANT_LIMITS.minLifeMs || v > GRANT_LIMITS.maxLifeMs) {
    throw new InputError("maxLifeMs", `maxLifeMs must be a whole number from ${GRANT_LIMITS.minLifeMs} to ${GRANT_LIMITS.maxLifeMs}.`);
  }
  return v;
}
