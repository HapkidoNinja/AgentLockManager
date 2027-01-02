// Point-in-time restore of one workspace (docs/issues/078, docs/design.md "Restore", docs/runbooks/restore.md).
//
// Cloudflare restores a Durable Object's whole storage when the object next starts. Two parts make that safe:
//
//  - runRestore: the registry's side. It keeps the record, because the workspace's own storage cannot, and drives
//    the steps. Each step can be repeated, so an interrupted restore is finished by sending {"resume": true}.
//  - WorkspaceRestore: the workspace's side. It stops the workspace, reads what must survive, asks the platform for
//    the restore and restarts. On every start, before anything is answered, it asks the registry whether a restore
//    is unfinished. That question is what stops a restored workspace from handing out a fencing token twice.
//
// The platform calls are getCurrentBookmark, getBookmarkForTime and onNextSessionRestoreBookmark
// (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api).
// The last two do not work in local development.

import { APPROVAL_LIMITS, carryApproval, carryReasons, jsonBytes } from "../core/approvals";
import type { CoordinationEngine } from "../core/engine";
import { RESTORE_CARRY_BYTES, type RestoreCarry, type RestoreRecord, type RestoreRequest, type RestoreState } from "../core/restore";
import { TenantError, doNameFor, type TenantCaller, type TenantDirectory } from "../core/tenancy";
import type { GitHubWatcher } from "../github/watcher";
import { errorFields } from "../ops/events";
import type { Coordinator, Env } from "./coordinator";
import { SqlApprovals, type SqlStore } from "./sql-store";

export interface RestoreReply {
  tenantId: string;
  workspace: string;
  restored: true;
  restoreId: string;
  /** The moment asked for. Absent for an undo. */
  restoredTo?: number;
  undo: boolean;
  requestedAt: number;
  finishedAt: number;
  /** From the request to the workspace answering again. */
  durationMs: number;
  leasesEnded: number;
  /** Every fencing token granted from now on is above this. */
  fencingTokensAbove: number;
  /** Damaged credential rows whose revocation could not be read. More than 0: check the workspace's tokens. */
  unreadableCredentials: number;
}

const UNFINISHED = 'The restore has not finished. The workspace answers 503 until it does. Repeat the request with {"resume": true}.';
const OUTCOME_TRIES = 5;
const OUTCOME_PAUSE_MS = 200;

export async function runRestore(
  directory: TenantDirectory, coordinators: DurableObjectNamespace<Coordinator>, running: Set<string>,
  tenantId: string, workspace: string, request: RestoreRequest, by: TenantCaller,
): Promise<RestoreReply> {
  // A stub that saw an error stays broken, and the restart is one, so each call gets its own.
  const objectId = coordinators.idFromName(doNameFor(tenantId, workspace));
  const coordinator = () => coordinators.get(objectId);
  if (running.has(objectId.toString())) throw new TenantError("conflict", "A restore of this workspace is running.");
  running.add(objectId.toString());
  let record: RestoreRecord | undefined;
  try {
    record = directory.beginRestore(tenantId, workspace, objectId.toString(), crypto.randomUUID(), request, by);
    running.add(record.id);
    const unreadable = request.resume ? (record.carry?.unreadable ?? 0) : await prepare(directory, coordinator, record, request);

    let outcome = request.resume ? await coordinator().restoreOutcome(record.id) : undefined;
    if (!outcome) {
      // Repeating this is safe: the workspace's marker is still there, so its storage has not been replaced yet.
      const undoBookmark = await coordinator().armRestore(record.id, bookmarkOf(directory, record));
      directory.noteUndoBookmark(record, undoBookmark);
      // The call that restarts the object fails by design.
      await coordinator().restartForRestore(record.id).catch(() => undefined);
      for (let i = 0; i < OUTCOME_TRIES && !outcome; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, OUTCOME_PAUSE_MS * i));
        outcome = await coordinator().restoreOutcome(record.id).catch(() => undefined);
      }
    }
    if (!outcome) throw new TenantError("unavailable", UNFINISHED);
    const done = directory.finishRestore(record, outcome);
    return {
      tenantId, workspace, restored: true, restoreId: done.id,
      ...("at" in done.target ? { restoredTo: done.target.at } : {}),
      undo: "undo" in done.target,
      requestedAt: done.requestedAt, finishedAt: done.finishedAt!, durationMs: done.finishedAt! - done.requestedAt,
      leasesEnded: outcome.leasesEnded, fencingTokensAbove: outcome.fence, unreadableCredentials: unreadable,
    };
  } catch (err) {
    if (err instanceof TenantError) throw err;
    console.error("registry: restoring a workspace failed", errorFields(err));
    throw new TenantError("unavailable", UNFINISHED);
  } finally {
    running.delete(objectId.toString());
    if (record) running.delete(record.id);
  }
}

function bookmarkOf(directory: TenantDirectory, record: RestoreRecord): string {
  const bookmark = directory.armedBookmark(record);
  if (!bookmark) throw new TenantError("conflict", "The restore was finished by another request.");
  return bookmark;
}

/** Stops the workspace and stores what must survive. On any failure nothing has changed, and the workspace goes on. */
async function prepare(directory: TenantDirectory, coordinator: () => DurableObjectStub<Coordinator>, record: RestoreRecord, request: Exclude<RestoreRequest, { resume: true }>): Promise<number> {
  const from = "at" in request.target ? { at: request.target.at } : { bookmark: record.previous!.undoBookmark! };
  let problem: TenantError;
  try {
    const ready = await coordinator().prepareRestore(record.id, record.tenantId, from);
    if (ready.ok) {
      if (directory.armRestore(record, ready.bookmark, ready.carry)) return ready.carry.unreadable;
      problem = new TenantError("conflict", "The workspace changed while the restore was being prepared. Nothing was restored.");
    } else {
      problem =
        ready.reason === "not_found"
          ? new TenantError("not_found", "No such workspace.")
          : ready.reason === "too_recent"
            ? new TenantError("invalid_input", "That moment is too recent to restore to. Choose an earlier one. Nothing was restored.")
            : ready.reason === "too_large"
              ? new TenantError("unavailable", "More must survive the restore than can be kept for it: revoked tokens and agents, and keys that need an approval. Nothing was restored.")
              : new TenantError("unavailable", "The platform could not find a point in time to restore to. Nothing was restored.");
    }
  } catch (err) {
    console.error("registry: preparing a restore failed", errorFields(err));
    problem = new TenantError("unavailable", "The workspace could not be prepared. Nothing was restored.");
  }
  directory.cancelRestore(record);
  await coordinator().cancelRestore(record.id).catch(() => undefined); // it also finds out by itself, at its next request
  throw problem;
}

// ---------------------------------------------------------------------------
// The workspace's side
// ---------------------------------------------------------------------------

/** The platform's bookmark API. Replaced in tests, because local storage keeps no history. */
export interface PointInTime {
  current(): Promise<string>;
  forTime(at: number): Promise<string>;
  /** Restores to the bookmark when the object next starts. Returns the bookmark of the state just before that. */
  onRestart(bookmark: string): Promise<string>;
}

export interface RestoreHost {
  store(): SqlStore;
  engine(): CoordinationEngine;
  github(): GitHubWatcher;
  tenantId(): string | undefined;
  bind(tenantId: string, suspended: boolean): void;
}

export type PrepareReply = { ok: true; bookmark: string; carry: RestoreCarry } | { ok: false; reason: "not_found" | "too_recent" | "too_large" | "unavailable" };

interface Marker {
  id: string;
  state: "stopped" | "applied";
  leasesEnded?: number;
  fence?: number;
}

/**
 * In the workspace's storage: which restore it was last stopped for. It is written after the moment restored to, so
 * the restored state never has it, and its absence is how a starting workspace knows its storage was replaced.
 */
const MARKER_KEY = "alm:restore";
/** Stopped because the registry could not be asked at start. Not a restore id. */
const UNCONFIRMED = "unconfirmed";

export class WorkspaceRestore {
  /** Why the workspace is stopped: a restore's id, or UNCONFIRMED. */
  private stoppedFor?: string;
  pointInTime: PointInTime;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly host: RestoreHost) {
    this.pointInTime = {
      current: () => ctx.storage.getCurrentBookmark(),
      forTime: (at) => ctx.storage.getBookmarkForTime(at),
      onRestart: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
    };
  }

  /**
   * Asks the registry whether a restore of this workspace is unfinished, and makes a restored state safe. Runs
   * before the first request, and again at each request while the workspace is stopped. If the registry cannot be
   * asked, the workspace stays stopped: it cannot know which fencing tokens were already handed out.
   */
  async start(): Promise<void> {
    const before = this.stoppedFor;
    let state: RestoreState | undefined;
    try {
      state = await this.env.TENANTS.get(this.env.TENANTS.idFromName("registry")).restoreState(this.ctx.id.toString());
    } catch (err) {
      console.error("workspace: the registry could not be asked about restores", errorFields(err));
      if (this.stoppedFor === undefined) this.stop(UNCONFIRMED);
      return;
    }
    if (this.stoppedFor !== before) return; // a restore began, or another request settled it, meanwhile
    const marker = this.marker();
    if (!state || (marker?.id === state.id && marker.state === "applied")) return this.go();
    if (state.phase === "preparing" || !state.carry || marker?.id === state.id) return this.stop(state.id);
    this.apply(state, state.carry);
  }

  /** Whether the workspace must refuse everything for now. */
  async stopped(): Promise<boolean> {
    if (this.stoppedFor !== undefined) await this.start();
    return this.stoppedFor !== undefined;
  }

  private stop(why: string): void {
    this.stoppedFor = why;
    this.host.store().frozen = true;
  }

  private go(): void {
    // Called off: nothing planned the alarm while the workspace was stopped, so let it plan itself.
    if (this.stoppedFor !== undefined && this.stoppedFor !== UNCONFIRMED) void this.ctx.storage.setAlarm(Date.now());
    this.stoppedFor = undefined;
    this.host.store().frozen = false;
  }

  /** The dashboard reconnects (1012, "service restart"), which takes a new ticket and so a credential that is valid then. */
  closeSockets(): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1012, "workspace restoring");
      } catch {
        // Already closing.
      }
    }
  }

  private marker(): Marker | undefined {
    return this.ctx.storage.kv.get<Marker>(MARKER_KEY);
  }

  /** The storage is the restored one. All or nothing; a failure leaves the workspace stopped. */
  private apply(state: RestoreState, carry: RestoreCarry): void {
    this.closeSockets(); // any that outlived the restart was opened on the state that was replaced
    this.go();
    try {
      this.ctx.storage.transactionSync(() => {
        this.host.bind(state.tenantId, state.suspended);
        const by = state.actor.role === "open" ? ({ role: "open" } as const) : ({ role: "operator" } as const);
        const done = this.host.engine().applyRestore(carry, { id: state.id, target: state.target, reason: state.reason }, by);
        this.host.github().restored();
        this.ctx.storage.kv.put<Marker>(MARKER_KEY, { id: state.id, state: "applied", ...done });
      });
      // The docs do not say that an alarm is restored with the storage, so set one: it plans the next itself.
      void this.ctx.storage.setAlarm(Date.now());
    } catch (err) {
      console.error("workspace: the restored state could not be made safe; it stays stopped", errorFields(err));
      this.stop(state.id);
    }
  }

  // ----- Steps, called by the registry -----

  async prepare(id: string, tenantId: string, from: { at: number } | { bookmark: string }): Promise<PrepareReply> {
    if (this.host.tenantId() !== tenantId) return { ok: false, reason: "not_found" };
    let bookmark: string;
    try {
      bookmark = "at" in from ? await this.pointInTime.forTime(from.at) : from.bookmark;
      // Bookmarks sort by time. The marker below is written after `current`, so it is not in the state restored to.
      if (bookmark > (await this.pointInTime.current())) return { ok: false, reason: "too_recent" };
    } catch (err) {
      console.error("workspace: no bookmark for the restore", errorFields(err));
      return { ok: false, reason: "unavailable" };
    }
    // No await from here to the return: no token can be handed out between stopping and reading the highest one.
    this.stop(id);
    this.closeSockets();
    this.ctx.storage.kv.put<Marker>(MARKER_KEY, { id, state: "stopped" });
    const carry = readCarry(this.ctx.storage.sql);
    // The registry then calls the restore off, and the workspace goes on.
    if (jsonBytes(carry) > RESTORE_CARRY_BYTES) return { ok: false, reason: "too_large" };
    return { ok: true, bookmark, carry };
  }

  cancel(id: string): void {
    if (this.marker()?.id === id) this.ctx.storage.kv.delete(MARKER_KEY);
    if (this.stoppedFor === id) this.go();
  }

  async arm(id: string, bookmark: string): Promise<string> {
    const marker = this.marker();
    if (marker?.id !== id || marker.state !== "stopped") throw new Error("This workspace is not stopped for that restore.");
    this.stop(id);
    const undo = await this.pointInTime.onRestart(bookmark);
    await this.ctx.storage.sync();
    return undo;
  }

  restart(id: string): void {
    if (this.stoppedFor === id) this.ctx.abort("Restarting to restore the workspace.");
  }

  /** What this restore did, once it is in effect. */
  async outcome(id: string): Promise<{ leasesEnded: number; fence: number } | undefined> {
    if (await this.stopped()) return undefined;
    const marker = this.marker();
    return marker?.id === id && marker.state === "applied" ? { leasesEnded: marker.leasesEnded ?? 0, fence: marker.fence ?? 0 } : undefined;
  }
}

/**
 * What the restore must not undo, read from storage that may be damaged: that can be why it is being restored. The
 * highest fencing token is the highest of the counter, the leases and the ledger, so a counter that was lost or
 * lowered does not decide alone. Rows that do not parse are skipped, and counted where they are credentials.
 */
export function readCarry(sql: SqlStorage): RestoreCarry {
  const max = (query: string) => Number((sql.exec(query).toArray()[0] as { v: number | null } | undefined)?.v ?? 0) || 0;
  const token = (table: string, column: string) =>
    max(`SELECT MAX(CASE WHEN json_valid(${column}) THEN CAST(json_extract(${column}, '$.fencingToken') AS INTEGER) END) AS v FROM ${table}`);
  let unreadable = 0;
  const revoked = (table: "tokens" | "agents", column: "token" | "agent") =>
    (sql.exec(`SELECT id, ${column} AS body FROM ${table}`).toArray() as { id: string; body: string }[]).flatMap(({ id, body }) => {
      try {
        const at = (JSON.parse(body) as { revokedAt?: unknown }).revokedAt;
        return typeof at === "number" ? [{ id, revokedAt: at }] : [];
      } catch {
        unreadable++;
        return [];
      }
    });
  const approvals = new SqlApprovals(sql);
  const address = sql.exec("SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.id') END AS id FROM secrets WHERE name = 'notice_address'").toArray()[0]?.id;
  const carry = {
    ...(typeof address === "string" ? { noticeAddressId: address } : {}),
    fence: Math.max(max("SELECT CAST(value AS INTEGER) AS v FROM counters WHERE name = 'fence'"), token("leases", "lease"), token("ledger", "body")),
    ledgerSeq: highestLedgerSeq(sql),
    revokedTokens: revoked("tokens", "token"),
    revokedAgents: revoked("agents", "agent"),
    unreadable,
    approvals: approvals.listApprovals().map(carryApproval),
  };
  // Keys, versions and counts always go along. Reasons only as far as there is room.
  const room = Math.min(APPROVAL_LIMITS.carriedBytes, RESTORE_CARRY_BYTES - jsonBytes(carry));
  carryReasons(carry.approvals, (before, key) => approvals.newestFreezes(before, key, 1_000), room);
  return carry;
}

/** How many numbers a restore skips if SQLite's own count of them cannot be read or trusted. */
export const LEDGER_SEQ_JUMP = 10_000;
/**
 * From here on a number is damage: no workspace comes near it. Going on above one close to 2^53 would leave the range in which
 * numbers are exact, and then no version of any key could be read.
 */
const NOT_A_SEQ = 2 ** 52;

/**
 * The highest ledger sequence number ever used, or a higher one. None may be used twice, because the number of a row is also the
 * version of an approval. The highest row is not enough: retention may have deleted it. SQLite counts by itself (AUTOINCREMENT,
 * https://sqlite.org/autoinc.html), and that count stays when rows go.
 *
 * It is never the only source. Each other place that holds a ledger number is looked at too, and the highest counts. Among them
 * is how far the pilot metrics have read the ledger: retention deletes no row that they have not read, so together with the rows
 * that are left it gives the highest number even without SQLite's count. The jump is for a workspace that is damaged as well.
 * Anything that cannot be a number of a row is left out, so that one damaged row does not decide for the workspace.
 */
export function highestLedgerSeq(sql: SqlStorage): number {
  const highest = (table: string, column: string, only = "1"): number => {
    // Text in a damaged row would count as the highest.
    const v = sql.exec(`SELECT MAX(${column}) AS v FROM ${table} WHERE ${only} AND typeof(${column}) = 'integer' AND ${column} < ${NOT_A_SEQ}`).toArray()[0]?.v;
    return Number(v ?? 0);
  };
  const known = Math.max(
    highest("ledger", "seq"),
    highest("approval_rows", "seq"),
    highest("counters", "value", "name IN ('metrics_cursor', 'history_seq')"),
    highest("token_history", "seq"),
    highest("lease_spans", "seq"),
    highest("approvals", "version"),
    highest("approval_freezes", "version"),
  );
  let counted = 0;
  try {
    counted = highest("sqlite_sequence", "seq", "name = 'ledger'");
  } catch (err) {
    console.error("workspace: SQLite's count of the ledger could not be read; the restore skips numbers", errorFields(err));
  }
  return counted > 0 && counted >= known ? counted : known + LEDGER_SEQ_JUMP;
}
