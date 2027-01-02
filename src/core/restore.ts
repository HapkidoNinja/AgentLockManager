// Point-in-time restore of one workspace (docs/issues/078, docs/design.md "Restore").
//
// The platform's restore puts a workspace's whole storage back to an earlier moment. Some facts must not go
// back with it: fencing tokens already handed out, ledger sequence numbers already used, and credentials already
// revoked. They are read just before the restore (RestoreCarry), kept in the tenant registry while the
// workspace's storage is replaced, and put back by the engine (applyRestore) before the workspace answers anyone.
//
// This file holds the request's rules and the record. No Cloudflare imports: unit tests run it in Node.

import type { CarriedApproval } from "./approvals";
import { checkOperatorReason, InputError } from "./limits";
import type { TenantActorRecord } from "./tenancy";

/** How far back Cloudflare keeps a Durable Object's history. */
export const RESTORE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** The closest to now a restore may aim: a bookmark for a time is approximate, and must fall before the restore itself began. */
export const RESTORE_MIN_AGE_MS = 60 * 1000;
/**
 * A tenant's workspace is not restored to a moment this soon after it was created. The name may have been used
 * before, by a workspace since deleted, and a bookmark for a time is approximate: deleted data must not come back.
 */
export const RESTORE_CREATION_MARGIN_MS = 5 * 60 * 1000;

/**
 * The most that a RestoreCarry may take as JSON, in bytes. The registry keeps it in one row, which the platform limits to 2 MB,
 * with a few other fields.
 */
export const RESTORE_CARRY_BYTES = 1_900_000;

/** What a restore must not undo. */
export interface RestoreCarry {
  /** The highest fencing token handed out. Tokens granted after the restore are above it (design rule 5). */
  fence: number;
  /** The highest ledger sequence number ever used, or a higher one. It is also above every version of an approval. */
  ledgerSeq: number;
  /** Credentials and agents revoked by now, with when. */
  revokedTokens: { id: string; revokedAt: number }[];
  revokedAgents: { id: string; revokedAt: number }[];
  /** Stored credential or agent rows too damaged to read: whether they were revoked is not known. */
  unreadable: number;
  /** The address for notices in force now, by id (docs/design.md "Waiting agents"). Another one in the restored state is dropped. */
  noticeAddressId?: string;
  /** Every key that needs an approval, with its open freezes (docs/design.md "Approvals"). Absent if an older version of the service read the carry. */
  approvals?: CarriedApproval[];
}

/** Where to restore to: a moment, or the state just before the workspace's last restore. */
export type RestoreTarget = { at: number } | { undo: true };

export type RestoreRequest = { resume: true } | { resume?: undefined; target: RestoreTarget; reason: string };

/**
 * One restore, kept in the registry, which the restore itself does not touch.
 *   preparing  the workspace is stopping; nothing has been changed yet
 *   armed      the target and the carry are stored: from here the restore is finished, never abandoned
 *   done       the workspace is running on the restored state
 */
export interface RestoreRecord {
  id: string;
  tenantId: string;
  workspace: string;
  /** The Coordinator's Durable Object id: how it finds its own record when it starts. */
  objectId: string;
  phase: "preparing" | "armed" | "done";
  target: RestoreTarget;
  reason: string;
  actor: TenantActorRecord;
  requestedAt: number;
  bookmark?: string;
  /** From `armed` until `done`. */
  carry?: RestoreCarry;
  /** The state just before this restore: what `undo` goes back to. */
  undoBookmark?: string;
  /** Tokens granted since are above this. */
  fence?: number;
  finishedAt?: number;
  leasesEnded?: number;
  /** The finished restore this one follows, until this one is armed: put back if this one is cancelled. */
  previous?: RestoreRecord;
}

/** What a workspace's Coordinator is told when it starts and a restore of it is not finished. */
export interface RestoreState {
  id: string;
  phase: "preparing" | "armed";
  tenantId: string;
  suspended: boolean;
  target: RestoreTarget;
  reason: string;
  actor: TenantActorRecord;
  carry?: RestoreCarry;
}

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Reads the body of a restore request: a reason and exactly one of `minutesAgo`, `at` or `undo`, or `resume` alone.
 * `at` chooses a moment in the past to go back to, copied from a ledger row or a log. It is never used as the
 * time of anything: the service stamps those itself (design rule 6).
 */
export function parseRestoreRequest(body: Record<string, unknown>, now: number): RestoreRequest {
  if (body.resume !== undefined) {
    if (body.resume !== true || Object.keys(body).length > 1) throw new InputError("resume", 'To finish an interrupted restore send {"resume": true} alone.');
    return { resume: true };
  }
  const given = ["minutesAgo", "at", "undo"].filter((k) => body[k] !== undefined);
  if (given.length !== 1) throw new InputError("at", "Send exactly one of minutesAgo, at or undo.");
  const reason = checkOperatorReason(body.reason);
  if (given[0] === "undo") {
    if (body.undo !== true) throw new InputError("undo", "undo must be true.");
    return { target: { undo: true }, reason };
  }
  let at: number;
  if (given[0] === "minutesAgo") {
    const m = body.minutesAgo;
    if (typeof m !== "number" || !Number.isFinite(m)) throw new InputError("minutesAgo", "minutesAgo must be a number of minutes.");
    at = Math.round(now - m * 60_000);
  } else {
    at = typeof body.at === "string" && ISO_WITH_ZONE.test(body.at) ? Date.parse(body.at) : typeof body.at === "number" ? body.at : NaN;
    if (!Number.isSafeInteger(at)) throw new InputError("at", "at must be milliseconds since the epoch, or an ISO 8601 time with a zone, such as 2026-01-31T14:05:00Z.");
  }
  if (at > now - RESTORE_MIN_AGE_MS) throw new InputError(given[0], "The time to restore to must be at least 1 minute ago.");
  if (at < now - RESTORE_WINDOW_MS) throw new InputError(given[0], "The time to restore to must be within the last 30 days.");
  return { target: { at }, reason };
}

/** For events and ledger rows. The time is the operator's choice of moment, not when the restore ran. */
export function describeTarget(target: RestoreTarget): string {
  return "undo" in target ? "restored to just before the last restore" : `restored to ${new Date(target.at).toISOString()}`;
}
