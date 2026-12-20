// Core domain types for the coordination engine.
//
// The engine is plain TypeScript with no Cloudflare dependency, so its rules can be
// tested directly. The Durable Object (src/do/coordinator.ts) supplies a Store backed
// by SQLite and calls the engine inside a single storage transaction.

export type LeaseMode = "exclusive" | "shared";

/**
 * A named shared resource. Rank fixes the global acquisition order.
 * Keys under `path:` are path resources (src/core/paths.ts): they need no definition,
 * overlap by prefix and glob, and all share the rank `EngineConfig.pathRank`.
 */
export interface ResourceSpec {
  key: string;
  /** Lower ranks are acquired first. Equal ranks are ordered by key (path keys segment by segment). */
  rank: number;
  /** Modes this resource accepts. Defaults to both. */
  modes?: LeaseMode[];
  description?: string;
}

export interface Agent {
  id: string;
  name: string;
  meta?: Record<string, string>;
  registeredAt: number;
  /** Set when an admin revokes the agent. A revoked agent can no longer claim or take over. */
  revokedAt?: number;
}

/** A workspace credential. "admin" manages the workspace; "agent" acts as exactly one agent. */
export type TokenRole = "admin" | "agent";

/** A stored credential. Only the SHA-256 hash of the secret is kept, never the secret itself. */
export interface TokenRecord {
  /** Public identifier, used to list and revoke the token without knowing its secret. */
  id: string;
  /** Hex SHA-256 of the bearer secret. */
  hash: string;
  role: TokenRole;
  /** The agent this token acts as. Present exactly when role is "agent". */
  agentId?: string;
  label?: string;
  createdAt: number;
  revokedAt?: number;
}

/** What callers may see about a token: everything except its hash. */
export type TokenInfo = Omit<TokenRecord, "hash">;

export interface Lease {
  id: string;
  key: string;
  agentId: string;
  mode: LeaseMode;
  rank: number;
  /** Monotonic across the workspace. A stale holder's token is always lower. */
  fencingToken: number;
  /** Stamped by the service at the moment of the grant, never by the client. */
  grantedAt: number;
  /** Updated by heartbeats. The single clock for liveness. */
  heartbeatAt: number;
  /** Hard expiry: a lease with no heartbeat for this long is reclaimed. */
  ttlMs: number;
  /** Optional estimate of when the holder expects to release, for waiters. */
  etaAt?: number;
  purpose?: string;
}

/** The ledger's closed vocabulary. Anything else is rejected. */
export const LEDGER_EVENTS = [
  "agent_registered",
  "resource_defined",
  "claim_granted",
  "claim_denied",
  "heartbeat",
  "release",
  "expire",
  "takeover",
  "takeover_denied",
  "token_issued",
  "token_revoked",
  "agent_revoked",
] as const;
export type LedgerEventName = (typeof LEDGER_EVENTS)[number];

export interface LedgerEvent {
  seq?: number;
  ts: number;
  event: LedgerEventName;
  agentId?: string;
  key?: string;
  leaseId?: string;
  fencingToken?: number;
  detail?: string;
}

export type ClaimResult =
  | { status: "granted"; lease: Lease }
  /** `key` is the holder's key, which differs from the requested key when paths overlap. */
  | { status: "conflict"; holders: Pick<Lease, "agentId" | "key" | "mode" | "etaAt" | "heartbeatAt">[] }
  | { status: "rank_violation"; requested: { key: string; rank: number }; highestHeld: { key: string; rank: number } }
  | { status: "unknown_resource"; key: string }
  | { status: "invalid_key"; key: string; reason: string }
  | { status: "unknown_agent"; agentId: string }
  | { status: "mode_not_allowed"; key: string; mode: LeaseMode };

export type TakeoverResult =
  | { status: "granted"; lease: Lease; previousHolder: string }
  | { status: "denied"; reason: "heartbeat_fresh" | "probe_not_confirmed" | "no_such_lease" | "unknown_agent" };

export interface EngineConfig {
  /** Expected heartbeat interval. Takeover needs a heartbeat older than staleFactor x this. */
  heartbeatIntervalMs: number;
  staleFactor: number;
  defaultTtlMs: number;
  /** The one rank every `path:` resource has. Path resources must share a rank to stay deadlock-free. */
  pathRank: number;
}

export const DEFAULT_CONFIG: EngineConfig = {
  heartbeatIntervalMs: 60_000,
  staleFactor: 3,
  defaultTtlMs: 15 * 60_000,
  pathRank: 0,
};
