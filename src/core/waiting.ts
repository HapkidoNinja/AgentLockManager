// Waiting agents (docs/issues/143, docs/design.md "Waiting agents"): who is waiting for what, and when a person is told.
//
// Nothing here grants, refuses, shortens or ends a lease. The engine reads the open waits to decide whose turn it is
// (docs/design.md "The queue"), and those rules are in engine.ts.
// The engine runs every call in here so that a fault undoes only what this file did (CoordinationEngine.waiting).
//
// Two records. A wait is one agent asking for one key, or for several at once, in one mode. A notice is one blockage a
// person is told about: it exists from the moment its ping is first handed out, so a wait that ends before that leaves
// nothing to call off.
// Sending is the adapter's: it takes the next message (take) and says how that went (settle).
//
// No Cloudflare imports: unit tests run this in Node.

import { InputError } from "./limits";
import { pathsOverlap, type PathPattern } from "./paths";
import { probeHost, probeUrlProblem } from "./probes";
import { slackUrlProblem } from "./slack";
import { WEBHOOK_LIMITS } from "./tenant-webhook";
import {
  NOTICE_ADDRESS_KINDS,
  WAIT_QUEUE_MODES,
  type Actor,
  type Lease,
  type LeaseMode,
  type LedgerEvent,
  type NoticeAddressInfo,
  type NoticeAddressKind,
  type NoticeError,
  type NoticeHolder,
  type NoticeKind,
  type NoticeMessage,
  type NoticeOutcome,
  type NoticeWaiter,
  type ReachabilityState,
  type WaitAsk,
  type WaitEnd,
  type WaitEstimate,
  type WaitingPolicy,
  type WaitNotice,
  type WaitQueueMode,
  type WaitReply,
  type WaitView,
} from "./types";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const WAIT_LIMITS = {
  /**
   * A wait lapses this long after the agent last asked. A heartbeat does not count: a live agent may have moved on. Longer
   * than an agent often goes quiet, during a build say: a wait that lapses starts again from nothing.
   */
  lapseMs: 7 * MINUTE,
  /** A wait has a turn, and opens a notice, only this soon after the agent last asked: one that is gone holds up nobody for long. */
  freshMs: 2 * MINUTE,
  /**
   * A wait for more than one file or one named resource, while something is in its way: up to the first age it keeps only the
   * keys that are fought over. Between the two it keeps all of them, so that it has its chance to find them all free. After
   * that it keeps nothing, so that it cannot hold up others for as long as it waits.
   */
  keepsAllAfterMs: 10 * MINUTE,
  keepsAllUntilMs: 30 * MINUTE,
  /** Open waits of one agent, and of the workspace. */
  perAgent: 20,
  perWorkspace: 200,
  /** Keys in those waits. Each is looked up on every commit while a message is due, and `state` lists them all. */
  keysPerAgent: 200,
  keysPerWorkspace: 1_000,
  /** Bounds on `pingAfterMs`, in the settings and in a claim. */
  minPingAfterMs: 30 * SECOND,
  maxPingAfterMs: 24 * HOUR,
  /** After a notice a person was told about closes, its leases cause no new one for this long. */
  cooldownMs: 30 * MINUTE,
  /** Notices a workspace opens in any hour. A ping over it waits, and is sent if it is still true then. */
  noticesPerHour: 10,
  /** Holders, and waiters, that one notice lists. The rest are counted. */
  listed: 20,
  /** The longest pause an address can ask for. */
  maxRetryAfterMs: 30 * MINUTE,
  /** Attempts and age of one message: the tenant webhook's (docs/issues/074). */
  retryDelaysMs: WEBHOOK_LIMITS.retryDelaysMs,
  maxAgeMs: WEBHOOK_LIMITS.maxAgeMs,
} as const;

export const DEFAULT_WAITING: WaitingPolicy = { pingAfterMs: 5 * MINUTE };

/** The `waitQueue` setting of a workspace whose admin never set it. The one place to change that. */
export const DEFAULT_WAIT_QUEUE: WaitQueueMode = "on";

// ----- Input -----

function checkPingAfter(field: string, v: unknown): number {
  const { minPingAfterMs: min, maxPingAfterMs: max } = WAIT_LIMITS;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new InputError(field, `${field} must be a whole number of milliseconds from ${min} to ${max}.`);
  }
  return v;
}

function onlyField(field: string, input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new InputError(field, `${field} must be an object, such as {"pingAfterMs": 300000}.`);
  const other = Object.keys(input).find((k) => k !== "pingAfterMs");
  if (other !== undefined) throw new InputError(field, `${field} takes only pingAfterMs, a duration.`);
  return (input as { pingAfterMs?: unknown }).pingAfterMs;
}

/** `wait` in a claim. Undefined: none was declared. A field it does not know, such as a time, is refused. */
export function checkWaitAsk(input: unknown): WaitAsk | undefined {
  if (input === undefined || input === null) return undefined;
  const pingAfterMs = onlyField("wait", input);
  return pingAfterMs === undefined ? {} : { pingAfterMs: checkPingAfter("wait.pingAfterMs", pingAfterMs) };
}

/** The `waiting` workspace setting. */
export function checkWaiting(input: unknown): WaitingPolicy {
  return { pingAfterMs: checkPingAfter("waiting.pingAfterMs", onlyField("waiting", input)) };
}

/** The stored setting. One that is no longer valid falls back to the default. */
export function readWaiting(stored: string | undefined): WaitingPolicy {
  if (!stored) return { ...DEFAULT_WAITING };
  try {
    return checkWaiting(JSON.parse(stored));
  } catch {
    return { ...DEFAULT_WAITING };
  }
}

/** The `waitQueue` workspace setting: whether the first to wait goes first. */
export function checkWaitQueue(input: unknown): WaitQueueMode {
  if (!(WAIT_QUEUE_MODES as readonly unknown[]).includes(input)) throw new InputError("waitQueue", `waitQueue must be one of: ${WAIT_QUEUE_MODES.join(", ")}.`);
  return input as WaitQueueMode;
}

/** The stored setting. Not set, or no longer valid: the default. */
export const readWaitQueue = (stored: string | undefined): WaitQueueMode => WAIT_QUEUE_MODES.find((m) => m === stored) ?? DEFAULT_WAIT_QUEUE;

// ----- Records -----

export interface WaitRecord {
  id: string;
  agentId: string;
  /** What it waits for. If that is several keys, the one that was refused when it last asked: the one to name to a person. */
  key: string;
  /** Only if there are several: all of them, `key` included, in acquisition order. */
  keys?: string[];
  mode: LeaseMode;
  purpose?: string;
  /** Only if the last ask gave one. */
  pingAfterMs?: number;
  since: number;
  askedAt: number;
  /** The notice it is in. */
  noticeId?: string;
}

/** One of a notice's two messages. */
export interface MessageState {
  /**
   *  - waiting: to be sent, or sent again, at `nextAt`.
   *  - sending: handed out, and its outcome not known. Handed out again at `nextAt` if that stays so.
   *  - delivered, failed: settled.
   */
  state: "waiting" | "sending" | "delivered" | "failed";
  createdAt: number;
  attempts: number;
  nextAt: number;
  /** An attempt may have arrived without us knowing. */
  maybe?: true;
  deliveredAt?: number;
}

export interface NoticeRecord {
  id: string;
  key: string;
  openedAt: number;
  /**
   * The live leases it is about, or if nobody holds anything the open wait whose turn it is, by id. While it is open they draw
   * later waits into it, and afterwards they are in cooldown.
   */
  leases: string[];
  ended: Omit<NoticeWaiter, "name" | "purpose" | "waitedMs">[];
  /** Ended waits that `ended` has no room for. */
  endedMore: number;
  ping: MessageState;
  closedAt?: number;
  /** Once it is closed and a person was, or may have been, told. */
  resolved?: MessageState;
  /** Nothing more to send. Kept, without its waiters, for as long as the cooldown and the hourly limit need it. */
  done?: true;
}

export interface NoticeAddressRecord {
  /** New whenever the kind or URL changes, so that a restore can tell whether it is still the same address. */
  id: string;
  kind: NoticeAddressKind;
  /** A secret. Never listed, logged or written to the ledger. */
  url: string;
  dashboardUrl?: string;
  setAt: number;
  undelivered: number;
  lastDeliveredAt?: number;
  lastFailure?: NoticeAddressInfo["lastFailure"];
  /** It asked for a pause: nothing is sent before this. */
  notBefore?: number;
}

/** The part of a Store that holds them. Lists come in any order. */
export interface WaitStore {
  getWait(id: string): WaitRecord | undefined;
  waitsForAgent(agentId: string): WaitRecord[];
  listWaits(): WaitRecord[];
  putWait(wait: WaitRecord): void;
  deleteWait(id: string): void;
  getNotice(id: string): NoticeRecord | undefined;
  listNotices(): NoticeRecord[];
  putNotice(notice: NoticeRecord): void;
  deleteNotice(id: string): void;
  getNoticeAddress(): NoticeAddressRecord | undefined;
  putNoticeAddress(address: NoticeAddressRecord): void;
  deleteNoticeAddress(): void;
}

/** Why an agent goes on waiting although no lease is in its way: older waits go first (docs/design.md "The queue"). */
export interface Behind {
  /** The oldest wait ahead of it. */
  first: WaitRecord;
  /** The key, of those it waits for, that is kept for that one. */
  key: string;
  /** The leases that the waits ahead of it wait for, or that those ahead of them do. */
  leases: ReadonlySet<Lease>;
  /** If there are none, nobody holds anything: the id of the wait whose turn it is. */
  turn: string;
}

/** Where a wait stands in the queue, to be shown. */
export type InLine = Pick<WaitView, "place" | "noPlace" | "next" | "behind" | "estimate">;
/** Finds the leases in the way of a wait. */
export type Blockers = (w: WaitRecord) => Lease[];

/** What the rules need from the engine. */
export interface WaitHost {
  now(): number;
  newId(): string;
  /** Appends a ledger row. Every call in here runs in a transaction, so it commits with the change. */
  log(event: Omit<LedgerEvent, "ts">): void;
  policy(): WaitingPolicy;
  allowLocal: boolean;
  /** The same for every spelling of a key. */
  spelling(key: string): string;
  /** The agent's live leases. */
  heldBy(agentId: string): Lease[];
  /** Whether holding `lease` is as good as holding `key` in `mode`. */
  covers(lease: Lease, key: string, mode: LeaseMode): boolean;
  /** Reads the live leases once, and finds those of other agents in the way of any of these keys, in acquisition order: what a claim's `conflict` is about. */
  blockerFinder(): (wanted: { agentId: string; keys: string[]; mode: LeaseMode }) => Lease[];
  /** By id, those of these waits, oldest first, that are behind others in the queue and have no lease in their way. */
  behind(waits: WaitRecord[]): ReadonlyMap<string, Behind>;
  /** By id, where each of these waits, oldest first, stands. For a message only: it decides nothing, and never throws. */
  places(waits: WaitRecord[], blockers: Blockers): ReadonlyMap<string, InLine>;
  /** The ids of those of `others` that clash with this wait: a key of one overlaps a key of the other, and one of the two is exclusive. For a message only, like `places`. */
  clashing(wait: WaitRecord, others: WaitRecord[]): ReadonlySet<string>;
  liveLeaseIds(): ReadonlySet<string>;
  leaseEndsAt(lease: Lease): number;
  contact(agentId: string): { state: ReachabilityState; lastContactAt?: number };
  agentName(agentId: string): string | undefined;
}

/** What was asked for, by whom: the keys that the agent does not hold yet, at least one, in acquisition order. */
interface Asker {
  agentId: string;
  keys: string[];
  /** The one that a `conflict` was about. */
  refused?: string;
  mode?: LeaseMode;
  purpose?: string;
}

/** Something that is, or will be, due. */
interface Due {
  at: number;
  /** `open`: a wait's ping, which opens a notice. `join`: a wait goes into an open one. `send`: a notice's message. `settle`: an outcome that never came. */
  act: "open" | "join" | "send" | "settle";
  wait?: WaitRecord;
  notice?: NoticeRecord;
}

export const keysOf = (w: Pick<WaitRecord, "key" | "keys">): string[] => w.keys ?? [w.key];
const lapsesAt = (w: WaitRecord): number => w.askedAt + WAIT_LIMITS.lapseMs;
export const freshUntil = (w: WaitRecord): number => w.askedAt + WAIT_LIMITS.freshMs;
export const byAge = (a: WaitRecord, b: WaitRecord): number => a.since - b.since || (a.id < b.id ? -1 : 1);
const freshMessage = (now: number): MessageState => ({ state: "waiting", createdAt: now, attempts: 0, nextAt: now });
const isPending = (m: MessageState): boolean => m.state === "waiting" || m.state === "sending";
const wholeSeconds = (ms: number): number => Math.max(0, Math.round(ms / 1000));
/** Failures after which the message may have arrived all the same: the answer was lost, not the request. */
const MAYBE_ARRIVED: ReadonlySet<NoticeError> = new Set(["timeout", "network"]);

/** The waits, notices, blocking leases and the queue as they are now, read once and used for one decision. */
export class Board {
  readonly waits: WaitRecord[];
  readonly notices: NoticeRecord[];
  private readonly found: Map<string, Lease[]>;
  private find?: ReturnType<WaitHost["blockerFinder"]>;
  private line?: ReturnType<WaitHost["behind"]>;

  /** `before`: a board from the same step. No lease and no place in the queue changed since, so what it found still holds. */
  constructor(store: WaitStore, private readonly host: WaitHost, before?: Board) {
    this.found = before?.found ?? new Map();
    this.find = before?.find;
    this.line = before?.line;
    this.waits = store.listWaits().sort(byAge);
    this.notices = store.listNotices().sort((a, b) => a.openedAt - b.openedAt || (a.id < b.id ? -1 : 1));
  }

  blockers(w: WaitRecord): Lease[] {
    let leases = this.found.get(w.id);
    if (!leases) this.found.set(w.id, (leases = (this.find ??= this.host.blockerFinder())({ agentId: w.agentId, keys: keysOf(w), mode: w.mode })));
    return leases;
  }
  /** What is ahead of a wait in the queue, if no lease is in its way. The line is read only once that is needed. */
  behind(w: WaitRecord): Behind | undefined {
    return this.blockers(w).length > 0 ? undefined : (this.line ??= this.host.behind(this.waits)).get(w.id);
  }
  /** The leases that keep a wait waiting: those in its way, or else those in the way of the waits ahead of it. */
  leasesFor(w: WaitRecord): Lease[] {
    return [...(this.behind(w)?.leases ?? this.blockers(w))];
  }
  /** What a notice about this wait would be about (NoticeRecord.leases). Nothing: the agent only has to ask. */
  reasons(w: WaitRecord): string[] {
    const [leases, turn] = [this.leasesFor(w), this.behind(w)?.turn];
    return leases.length > 0 || turn === undefined ? leases.map((l) => l.id) : [turn];
  }
  members(n: NoticeRecord): WaitRecord[] {
    return this.waits.filter((w) => w.noticeId === n.id);
  }
  /**
   * What a notice is about: what is on record, and what is in its waits' way now, since a resource can change hands. Not the
   * leases that they are behind now without being in their way: those are another blockage, which a person may not know of.
   */
  subjectOf(n: NoticeRecord): Set<string> {
    const about = new Set(n.leases);
    if (n.closedAt !== undefined) return about;
    for (const w of this.members(n)) if (!this.behind(w)?.leases.size) for (const id of this.reasons(w)) about.add(id);
    return about;
  }
}

/**
 * The rules. Call every method inside a transaction, except those that change nothing: `look`, `openWaits`, `placeOf`,
 * `list`, `address` and `nextAt`.
 */
export class Waits {
  constructor(
    private readonly store: WaitStore,
    private readonly host: WaitHost,
  ) {}

  /** Everything on record, for `sweep` to start from, or undefined if that is nothing: then there is nothing to sweep. */
  look(): Board | undefined {
    const board = new Board(this.store, this.host);
    return board.waits.length === 0 && board.notices.length === 0 ? undefined : board;
  }

  // ----- Waits -----

  /** The open waits, oldest first: the order of the queue. */
  openWaits(): WaitRecord[] {
    const now = this.host.now();
    return this.store.listWaits().filter((w) => lapsesAt(w) > now).sort(byAge);
  }

  /** Of these waits, oldest first, the one that a claim belongs to: the agent's oldest in that mode that has every key it wants. */
  placeOf({ agentId, keys, mode = "exclusive" }: Pick<Asker, "agentId" | "keys" | "mode">, open: WaitRecord[]): WaitRecord | undefined {
    const { spelling } = this.host;
    const wanted = keys.map(spelling);
    return open.find((w) => {
      if (w.agentId !== agentId || w.mode !== mode) return false;
      const has = new Set(keysOf(w).map(spelling));
      return wanted.every((k) => has.has(k));
    });
  }

  /** A claim that declared a wait got `conflict`: records the wait, or notes that the agent is still asking. */
  ask(req: Asker, ask: WaitAsk): WaitReply {
    const now = this.host.now();
    const known = this.refresh(req, ask);
    if (known) return this.replyTo(known);
    for (const w of this.store.listWaits()) if (lapsesAt(w) <= now) this.end(w, "lapsed");
    const full = (waits: WaitRecord[], most: number, mostKeys: number) =>
      waits.length >= most || waits.reduce((n, w) => n + keysOf(w).length, req.keys.length) > mostKeys;
    const own = this.store.waitsForAgent(req.agentId);
    // One wait for one key is always recorded, so that nobody is shut out of the queue by the waits of others.
    if (req.keys.length > 1 || own.some((w) => keysOf(w).length === 1)) {
      if (full(own, WAIT_LIMITS.perAgent, WAIT_LIMITS.keysPerAgent)) return { notRecorded: "agent_limit" };
      if (full(this.store.listWaits(), WAIT_LIMITS.perWorkspace, WAIT_LIMITS.keysPerWorkspace)) return { notRecorded: "workspace_limit" };
    }
    const wait: WaitRecord = { id: this.host.newId(), agentId: req.agentId, mode: req.mode ?? "exclusive", since: now, askedAt: now, ...asked(req, ask) };
    this.store.putWait(wait);
    this.host.log({ event: "wait_started", agentId: wait.agentId, key: wait.key, mode: wait.mode, waitId: wait.id, detail: wait.purpose });
    return this.replyTo(wait);
  }

  /**
   * Notes that the agent asked again, if it has a wait for these keys: the same ones, or some of them. The oldest such wait,
   * if there are several. Its keys, purpose and limit become those of this ask. Writes no ledger row.
   */
  refresh(req: Asker, ask: WaitAsk): WaitRecord | undefined {
    const now = this.host.now();
    const { spelling } = this.host;
    const known = this.placeOf(req, this.store.waitsForAgent(req.agentId).filter((w) => lapsesAt(w) > now).sort(byAge));
    if (!known) return undefined;
    const { key, keys: _keys, purpose: _purpose, pingAfterMs: _limit, ...rest } = known;
    const refused = req.refused ?? req.keys.find((k) => spelling(k) === spelling(key));
    const wait: WaitRecord = { ...rest, askedAt: now, ...asked({ ...req, refused }, ask) };
    this.store.putWait(wait);
    return wait;
  }

  /**
   * An agent got a lease, however that came about: ends its waits for which it now holds everything. `used`: the wait that
   * gave its claim a place, and the keys it claimed. A place is used once, so that wait ends even if it has more keys.
   */
  granted(agentId: string, used?: { place: WaitRecord; keys: string[] }): void {
    const waits = this.store.waitsForAgent(agentId);
    if (waits.length === 0) return;
    const held = this.host.heldBy(agentId);
    for (const w of waits) {
      const keys = keysOf(w);
      if (keys.every((key) => held.some((l) => this.host.covers(l, key, w.mode)))) this.end(w, "granted");
      else if (w.id === used?.place.id) {
        const [key, ...more] = used.keys; // what it got, which is what a person is told
        this.end({ ...w, key, keys: more.length > 0 ? used.keys : undefined }, "granted", { note: `${used.keys.length} of ${keys.length} keys` });
      }
    }
  }

  /** False if the agent has no such wait, or no longer. Another agent's wait is no such wait. */
  withdraw(agentId: string, waitId: string): boolean {
    const wait = this.store.getWait(waitId);
    if (!wait || wait.agentId !== agentId) return false;
    return this.end(wait, "withdrawn") === "withdrawn";
  }

  /** The agent signed off (docs/issues/148): it waits for nothing. Returns how many waits that ended. */
  signedOff(agentId: string): number {
    const waits = this.store.waitsForAgent(agentId);
    for (const w of waits) this.end(w, "withdrawn", { note: "signed off" });
    return waits.length;
  }

  /** The agent, or its last token, was revoked. */
  revoked(agentId: string, actor?: Actor): void {
    for (const w of this.store.waitsForAgent(agentId)) this.end(w, "revoked", { actor });
  }

  /**
   * The workspace's storage was put back to an earlier moment. Its waits are from then, so they end. An address that was
   * changed or removed since is not brought back: `addressId` is the one that was in force just before.
   */
  restored(addressId: string | undefined, actor?: Actor): void {
    if (this.store.getNoticeAddress()?.id !== addressId) this.removeAddress(actor, "changed or removed since the moment restored to");
    const waits = this.store.listWaits().sort(byAge);
    const left = countByNotice(waits);
    for (const w of waits) this.end(w, "revoked", { actor, note: "workspace restored", left });
  }

  /**
   * The open waits, oldest first. One that has lapsed is not open, even before the sweep. `places`: says where they stand in
   * the queue. It must not throw.
   */
  list(places: WaitHost["places"] = this.host.places): WaitView[] {
    const now = this.host.now();
    const board = new Board(this.store, this.host);
    const told = { policy: this.host.policy(), address: this.store.getNoticeAddress() !== undefined, notices: new Map(board.notices.map((n) => [n.id, n])) };
    const open = board.waits.filter((w) => lapsesAt(w) > now);
    const line = open.length > 0 ? places(open, (w) => board.blockers(w)) : undefined;
    return open.map((w) => {
      const { id: _id, since: _since, ...times } = this.replyTo(w, told);
      return {
        id: w.id, agentId: w.agentId, key: w.key, ...(w.keys ? { keys: w.keys } : {}), mode: w.mode,
        ...(w.purpose !== undefined ? { purpose: w.purpose } : {}),
        since: w.since, askedAt: w.askedAt, freshUntil: freshUntil(w), ...times,
        blockedBy: board.blockers(w).map((l) => ({ leaseId: l.id, agentId: l.agentId, key: l.key, mode: l.mode })),
        ...line?.get(w.id),
      };
    });
  }

  /** `told`: what the store has about telling people, if it was read already. */
  private replyTo(w: WaitRecord, told?: { policy: WaitingPolicy; address: boolean; notices: ReadonlyMap<string, NoticeRecord> }): Omit<Exclude<WaitReply, { notRecorded: unknown }>, "place" | "estimate"> {
    const notice = w.noticeId === undefined ? undefined : told ? told.notices.get(w.noticeId) : this.store.getNotice(w.noticeId);
    const notifiedAt = notice?.ping.deliveredAt;
    return {
      id: w.id, since: w.since, lapsesAt: lapsesAt(w),
      ...((told ? told.address : this.store.getNoticeAddress()) ? { pingAt: this.pingAt(w, told?.policy) } : {}),
      ...(notifiedAt !== undefined ? { notifiedAt } : {}),
    };
  }

  private pingAt(w: WaitRecord, policy = this.host.policy()): number {
    return w.since + (w.pingAfterMs ?? policy.pingAfterMs);
  }

  /**
   * Ends a wait, once. One past its time has lapsed, whatever ends it now. Returns how it ended. `left`: for a caller that ends
   * many, how many open waits each notice has, kept up to date here.
   */
  private end(w: WaitRecord, how: WaitEnd, opts: { actor?: Actor; note?: string; left?: Map<string, number> } = {}): WaitEnd {
    const now = this.host.now();
    if (how !== "revoked" && lapsesAt(w) <= now) how = "lapsed";
    const at = how === "lapsed" ? Math.min(lapsesAt(w), now) : now;
    this.store.deleteWait(w.id);
    this.host.log({
      event: "wait_ended", agentId: w.agentId, key: w.key, mode: w.mode, waitId: w.id, ...(w.noticeId ? { noticeId: w.noticeId } : {}),
      detail: `${how} after ${wholeSeconds(at - w.since)}s${opts.note ? `; ${opts.note}` : ""}`,
      ...(opts.actor ? { actor: opts.actor } : {}),
    });
    const n = w.noticeId === undefined ? undefined : this.store.getNotice(w.noticeId);
    if (!n) return how;
    const full = n.ended.length >= WAIT_LIMITS.listed;
    const next: NoticeRecord = {
      ...n,
      ended: full ? n.ended : [...n.ended, { agentId: w.agentId, ...named(w), mode: w.mode, since: w.since, askedAt: w.askedAt, ended: { at, how } }],
      endedMore: n.endedMore + (full ? 1 : 0),
    };
    const left = opts.left ? opts.left.get(n.id)! - 1 : this.store.listWaits().filter((other) => other.noticeId === n.id).length;
    opts.left?.set(n.id, left);
    if (left > 0) this.store.putNotice(next);
    else this.close(next, now);
    return how;
  }

  // ----- Notices -----

  /** The notice's last wait has ended. */
  private close(n: NoticeRecord, now: number): void {
    this.host.log({ event: "notice_closed", key: n.key, noticeId: n.id, detail: `open for ${wholeSeconds(now - n.openedAt)}s; ping ${fate(n.ping)}` });
    this.afterClose({ ...n, closedAt: now }, now);
  }

  /** Once it is known whether anyone was told: the resolved message falls due, or there is nothing to take back. */
  private afterClose(n: NoticeRecord, now: number): void {
    if (n.ping.state === "sending" && now < n.ping.nextAt) return this.store.putNotice(n); // its outcome may still come
    if (n.ping.state === "delivered" || n.ping.state === "sending" || n.ping.maybe) return this.store.putNotice({ ...n, resolved: freshMessage(now) });
    if (n.ping.state === "waiting") this.host.log({ event: "notice_failed", key: n.key, noticeId: n.id, detail: "ping: not sent again, the wait is over" });
    this.finish(n, false);
  }

  /** Nothing more to send. What waited is forgotten. The leases are kept for the cooldown, if anyone was told. */
  private finish(n: NoticeRecord, told: boolean): void {
    this.store.putNotice({ ...n, leases: told ? n.leases : [], ended: [], endedMore: 0, done: true });
  }

  /**
   * Everything that time alone brings about, except sending: waits lapse, waits past their limit join an open notice,
   * messages get too old, and what is no longer needed is deleted. Run it after every change to a lease, too: a notice
   * learns here which leases its waits are now behind. Idempotent. `board`: what `look` just returned.
   */
  sweep(board = new Board(this.store, this.host)): void {
    const now = this.host.now();
    const lapsed = board.waits.filter((w) => lapsesAt(w) <= now);
    if (lapsed.length > 0) {
      const left = countByNotice(board.waits);
      for (const w of lapsed) this.end(w, "lapsed", { left });
      board = new Board(this.store, this.host);
    }
    if (board.notices.length > 0) {
      const live = new Set([...this.host.liveLeaseIds(), ...board.waits.map((w) => w.id)]);
      for (const n of board.notices) this.tend(n, board, live, now);
      board = new Board(this.store, this.host, board);
    }
    if (!this.store.getNoticeAddress()) return;
    for (;;) {
      const joins = this.agenda(board, now).filter((d) => d.act === "join" && d.at <= now);
      if (joins.length === 0) return;
      for (const d of joins) this.join(d.notice!.id, d.wait!, board); // which can bring others in, so look again
      board = new Board(this.store, this.host, board);
    }
  }

  private tend(n: NoticeRecord, board: Board, live: ReadonlySet<string>, now: number): void {
    const leases = [...board.subjectOf(n)].filter((id) => live.has(id)); // an ended lease or wait never comes back
    if (leases.length !== n.leases.length || leases.some((id) => !n.leases.includes(id))) this.store.putNotice((n = { ...n, leases }));
    if (n.done) {
      const cooling = leases.length > 0 && now < n.closedAt! + WAIT_LIMITS.cooldownMs;
      if (!cooling && now >= n.openedAt + HOUR) this.store.deleteNotice(n.id);
      return;
    }
    if (n.closedAt !== undefined && !n.resolved) return this.afterClose(n, now);
    const kind: NoticeKind = n.closedAt === undefined ? "ping" : "resolved";
    const m = n[kind]!;
    const unanswered = m.state === "sending" && now >= m.nextAt;
    if (!isPending(m) || (m.state === "sending" && !unanswered)) return;
    if (now - m.createdAt >= WAIT_LIMITS.maxAgeMs || (unanswered && m.attempts > WAIT_LIMITS.retryDelaysMs.length)) {
      this.giveUp(unanswered ? { ...n, [kind]: { ...m, maybe: true } } : n, kind, { error: "expired" }, now);
    }
  }

  private join(noticeId: string, w: WaitRecord, board: Board): void {
    const n = this.store.getNotice(noticeId)!;
    this.store.putWait({ ...w, noticeId: n.id });
    this.store.putNotice({ ...n, leases: [...new Set([...n.leases, ...board.blockers(w).map((l) => l.id)])] });
    this.host.log({ event: "notice_joined", agentId: w.agentId, key: w.key, mode: w.mode, waitId: w.id, noticeId: n.id });
  }

  /** Opens a notice for a wait past its limit. Everyone already waiting for the same reason is in it from the start. */
  private open(w: WaitRecord, board: Board, now: number): NoticeRecord {
    const [about, first] = [new Set(board.reasons(w)), board.behind(w)?.first];
    const others: WaitRecord[] = [];
    for (const other of board.waits) {
      if (other.id === w.id || other.noticeId !== undefined) continue;
      const reasons = board.reasons(other);
      if (!reasons.some((id) => about.has(id))) continue;
      others.push(other);
      for (const id of reasons) about.add(id);
    }
    const n: NoticeRecord = { id: this.host.newId(), key: w.key, openedAt: now, leases: [...about], ended: [], endedMore: 0, ping: freshMessage(now) };
    this.store.putNotice(n);
    this.store.putWait({ ...w, noticeId: n.id });
    const [behind, inTheWay] = [first ? `; behind the wait of ${first.agentId}` : "", board.leasesFor(w).length > 0 ? about.size : 0];
    this.host.log({ event: "notice_opened", agentId: w.agentId, key: w.key, mode: w.mode, waitId: w.id, noticeId: n.id, detail: `waited ${wholeSeconds(now - w.since)}s; leases in the way: ${inTheWay}${behind}` });
    for (const other of others) {
      this.store.putWait({ ...other, noticeId: n.id });
      this.host.log({ event: "notice_joined", agentId: other.agentId, key: other.key, mode: other.mode, waitId: other.id, noticeId: n.id });
    }
    return n;
  }

  /**
   * What is due, now or later, and when. The one rule for the alarm and for `take`, so they cannot disagree. A ping is due
   * only while something is in the way, a lease or an older wait: what was just released, and is kept for nobody else, is not
   * reported, though its waiter has not asked again. One for which no wait past its limit is still fresh is left out, so it
   * wakes nobody. The next ask puts it back.
   */
  private agenda(board: Board, now: number): Due[] {
    const address = this.store.getNoticeAddress();
    if (!address) return []; // nobody to tell
    const pause = address.notBefore ?? 0;
    const policy = this.host.policy();
    const out: Due[] = [];
    for (const n of board.notices) {
      if (n.done) continue;
      if (n.resolved) {
        if (isPending(n.resolved)) out.push({ at: Math.max(n.resolved.nextAt, pause), act: "send", notice: n });
      } else if (n.closedAt !== undefined) {
        out.push({ at: n.ping.nextAt, act: "settle", notice: n });
      } else if (isPending(n.ping)) {
        // Tried again only while it is still true of someone: the wait that opened it may be over, or its agent gone.
        for (const w of board.members(n)) {
          const at = Math.max(n.ping.nextAt, pause, this.pingAt(w, policy));
          if (Math.max(at, now) < freshUntil(w) && board.reasons(w).length > 0) out.push({ at, act: "send", notice: n });
        }
      }
    }

    let opened: { n: NoticeRecord; about: Set<string> }[] | undefined; // only once a wait needs it, because it can take reading the line
    const coolUntil = (id: string) =>
      board.notices.reduce((until, n) => (n.closedAt !== undefined && n.leases.includes(id) ? Math.max(until, n.closedAt + WAIT_LIMITS.cooldownMs) : until), 0);
    const lastHour = board.notices.map((n) => n.openedAt).filter((at) => at > now - HOUR);
    const roomAt = lastHour.length < WAIT_LIMITS.noticesPerHour ? 0 : lastHour[lastHour.length - WAIT_LIMITS.noticesPerHour] + HOUR;
    for (const w of board.waits) {
      if (w.noticeId !== undefined) continue;
      const at = this.pingAt(w, policy);
      const open = (due: number) => void (Math.max(due, now) < freshUntil(w) && out.push({ at: due, act: "open", wait: w }));
      if (at > now) {
        open(at); // what is in the way is looked at then
        continue;
      }
      const reasons = board.reasons(w);
      if (reasons.length === 0) continue;
      opened ??= board.notices.filter((n) => n.closedAt === undefined).map((n) => ({ n, about: board.subjectOf(n) }));
      const known = opened.find(({ about }) => reasons.some((id) => about.has(id)));
      if (known) out.push({ at, act: "join", wait: w, notice: known.n });
      else open(Math.max(at, pause, roomAt, Math.min(...reasons.map(coolUntil))));
    }
    return out;
  }

  /** When anything here next needs the alarm: a wait lapses, or something falls due. Undefined: nothing does. */
  nextAt(): number | undefined {
    const board = new Board(this.store, this.host);
    if (board.waits.length === 0 && board.notices.length === 0) return undefined;
    const times = [...board.waits.map(lapsesAt), ...this.agenda(board, this.host.now()).map((d) => d.at)];
    return times.length === 0 ? undefined : Math.min(...times);
  }

  /**
   * The next message to send now, or undefined. The attempt is counted and the next one planned here, before it is made,
   * so one that crashes the workspace is not repeated for ever. First attempts go before retries, pings before resolved
   * messages, then the one due longest.
   */
  take(): NoticeMessage | undefined {
    this.sweep();
    const now = this.host.now();
    const board = new Board(this.store, this.host);
    const rank = (d: Due) => (d.act === "open" ? 0 : (d.notice!.resolved ?? d.notice!.ping).attempts === 0 ? 1 : 2);
    const due = this.agenda(board, now).filter((d) => (d.act === "open" || d.act === "send") && d.at <= now).sort((a, b) => rank(a) - rank(b) || a.at - b.at)[0];
    if (!due) return undefined;
    const n = due.act === "open" ? this.open(due.wait!, board, now) : due.notice!;
    const kind: NoticeKind = n.resolved ? "resolved" : "ping";
    const m = n[kind]!;
    const attempts = m.attempts + 1;
    const next: MessageState = { ...m, state: "sending", attempts, nextAt: now + (WAIT_LIMITS.retryDelaysMs[m.attempts] ?? WAIT_LIMITS.retryDelaysMs[0]) };
    if (m.state === "sending") next.maybe = true; // the last attempt never reported back
    this.store.putNotice({ ...n, [kind]: next });
    const { kind: to, url, dashboardUrl } = this.store.getNoticeAddress()!;
    const notice: WaitNotice = { id: n.id, kind, at: now, key: n.key, openedAt: n.openedAt, ...this.people(n, kind, now, board), ...(dashboardUrl ? { dashboardUrl } : {}) };
    return { notice, address: { kind: to, url }, attempt: attempts };
  }

  /** Who a message names, as things are now. `before`: a board from the same step. */
  private people(n: NoticeRecord, kind: NoticeKind, now: number, before: Board): Pick<WaitNotice, "holders" | "moreHolders" | "waiters" | "moreWaiters" | "next" | "estimate"> {
    const called = (agentId: string) => {
      const name = this.host.agentName(agentId);
      return { agentId, ...(name !== undefined ? { name } : {}) };
    };
    if (kind === "resolved") {
      const waiters = n.ended.map(({ agentId, ...w }): NoticeWaiter => ({ ...called(agentId), ...w, waitedMs: Math.max(0, w.ended!.at - w.since) }));
      return { holders: [], moreHolders: 0, waiters, moreWaiters: n.endedMore };
    }
    const board = new Board(this.store, this.host, before);
    const waits = board.members(n);
    const leases = new Map(waits.flatMap((w) => board.leasesFor(w)).map((l) => [l.id, l]));
    const holders = [...leases.values()].map((l): NoticeHolder => {
      const { state, lastContactAt } = this.host.contact(l.agentId);
      return {
        ...called(l.agentId), key: l.key, mode: l.mode, ...(l.purpose !== undefined ? { purpose: l.purpose } : {}),
        leaseEndsAt: this.host.leaseEndsAt(l), ...(l.etaAt !== undefined ? { etaAt: l.etaAt } : {}), reachability: state, ...(lastContactAt !== undefined ? { lastContactAt } : {}), silent: state === "dark",
      };
    });
    const waiters = waits.map((w): NoticeWaiter => {
      const behind = board.behind(w);
      return {
        ...called(w.agentId), ...named(w), mode: w.mode, ...(w.purpose !== undefined ? { purpose: w.purpose } : {}),
        since: w.since, askedAt: w.askedAt, waitedMs: Math.max(0, now - w.since),
        ...(behind ? { keptFor: { ...called(behind.first.agentId), key: behind.key, waitedMs: Math.max(0, now - behind.first.since) } } : {}),
      };
    });
    const { listed } = WAIT_LIMITS;
    const { next, estimate } = this.lineOf(waits, board);
    return {
      holders: holders.slice(0, listed), moreHolders: Math.max(0, holders.length - listed),
      waiters: waiters.slice(0, listed), moreWaiters: Math.max(0, waiters.length - listed),
      ...(next !== undefined ? { next: called(next) } : {}), ...(estimate ? { estimate } : {}),
    };
  }

  /**
   * Which agent goes first of those in line for what the first of these waits is for, and when that one may be served. The message
   * is about that one, so nobody is named who only waits for something else that the same lease blocks. If it has no place, it
   * gets no estimate: that of another is not its own.
   */
  private lineOf(waits: WaitRecord[], board: Board): { next?: string; estimate?: WaitEstimate } {
    const places = this.host.places(board.waits, (w) => board.blockers(w));
    const inLine = board.waits.filter((w) => places.get(w.id)?.place !== undefined);
    const [about] = waits;
    if (!about || inLine.length === 0) return {};
    const same = this.host.clashing(about, inLine);
    let first = inLine.find((w) => w.id === about.id);
    if (!first) return { next: inLine.find((w) => same.has(w.id))?.agentId };
    // Each is older than the one before. One that is ahead of another on the way can wait for something else.
    for (let ahead = places.get(first.id)!.behind; ahead !== undefined; ahead = places.get(ahead)?.behind) {
      if (same.has(ahead)) first = inLine.find((w) => w.id === ahead)!;
    }
    return { next: first.agentId, estimate: places.get(about.id)!.estimate };
  }

  /** Records how an attempt went. `dropped`: the notice is gone or did not ask, for example because the address was changed meanwhile. */
  settle(noticeId: string, kind: NoticeKind, outcome: NoticeOutcome): "delivered" | "retry" | "gave_up" | "dropped" {
    const now = this.host.now();
    const n = this.store.getNotice(noticeId);
    const m = n?.[kind];
    const address = this.store.getNoticeAddress();
    if (!n || n.done || !m || !address || m.state !== "sending") return "dropped";
    if (outcome.ok) {
      this.store.putNoticeAddress({ ...address, lastDeliveredAt: now });
      this.host.log({ event: "notice_delivered", key: n.key, noticeId: n.id, detail: `${kind}: attempt ${m.attempts}` });
      this.settled({ ...n, [kind]: { ...m, state: "delivered", deliveredAt: now } }, kind, now);
      return "delivered";
    }
    const { error, status, retry, retryAfterMs } = outcome;
    const failure = { error, ...(status !== undefined ? { status } : {}) };
    const pause = typeof retryAfterMs === "number" && retryAfterMs > 0 ? now + Math.min(retryAfterMs, WAIT_LIMITS.maxRetryAfterMs) : undefined;
    this.store.putNoticeAddress({ ...address, lastFailure: { at: now, ...failure }, ...(pause !== undefined ? { notBefore: pause } : {}) });
    const missed: MessageState = { ...m, state: "waiting", ...(MAYBE_ARRIVED.has(error) ? { maybe: true } : {}) };
    if (!retry || m.attempts > WAIT_LIMITS.retryDelaysMs.length) {
      this.giveUp({ ...n, [kind]: missed }, kind, failure, now);
      return "gave_up";
    }
    if (kind === "ping" && n.resolved) {
      this.store.putNotice({ ...n, ping: { ...missed, state: "failed" } }); // so late that the resolved message is on its way
      return "gave_up";
    }
    if (kind === "ping" && n.closedAt !== undefined) {
      this.afterClose({ ...n, ping: missed }, now); // over meanwhile, so it is not tried again
      return "gave_up";
    }
    this.store.putNotice({ ...n, [kind]: missed });
    return "retry";
  }

  private giveUp(n: NoticeRecord, kind: NoticeKind, failure: { error: NoticeError; status?: number }, now: number): void {
    const m = n[kind]!;
    const address = this.store.getNoticeAddress();
    if (address) this.store.putNoticeAddress({ ...address, undelivered: address.undelivered + 1, lastFailure: { at: now, ...failure } });
    this.host.log({ event: "notice_failed", key: n.key, noticeId: n.id, detail: `${kind}: ${failure.error}${failure.status !== undefined ? ` ${failure.status}` : ""} after ${m.attempts} attempt(s)` });
    this.settled({ ...n, [kind]: { ...m, state: "failed" } }, kind, now);
  }

  /** One of its messages is delivered or given up. */
  private settled(n: NoticeRecord, kind: NoticeKind, now: number): void {
    if (kind === "resolved") this.finish(n, true);
    else if (n.closedAt !== undefined && !n.resolved) this.afterClose(n, now);
    else this.store.putNotice(n);
  }

  // ----- The address -----

  /** What an admin may see of it. */
  address(): NoticeAddressInfo | undefined {
    const a = this.store.getNoticeAddress();
    return a && {
      kind: a.kind, host: probeHost(a.url), ...(a.dashboardUrl ? { dashboardUrl: a.dashboardUrl } : {}), setAt: a.setAt, undelivered: a.undelivered,
      ...(a.lastDeliveredAt !== undefined ? { lastDeliveredAt: a.lastDeliveredAt } : {}),
      ...(a.lastFailure ? { lastFailure: a.lastFailure } : {}),
    };
  }

  /**
   * Sets or replaces it. Notices belong to the address they were opened for, so another kind or URL drops them all: the
   * old one gets nothing more, and the new one hears about waits that are still open, as if for the first time.
   */
  setAddress(input: { kind?: unknown; url?: unknown; dashboardUrl?: unknown }, actor?: Actor): NoticeAddressInfo {
    const { kind, url, dashboardUrl } = checkNoticeAddress(input, this.host.allowLocal);
    const old = this.store.getNoticeAddress();
    const same = old?.kind === kind && old.url === url;
    if (same && old.dashboardUrl === dashboardUrl) return this.address()!;
    if (old && !same) this.dropNotices("the address was changed");
    const { dashboardUrl: _link, ...kept } = old ?? {};
    const base = same ? (kept as NoticeAddressRecord) : { id: this.host.newId(), kind, url, setAt: this.host.now(), undelivered: 0 };
    this.store.putNoticeAddress({ ...base, ...(dashboardUrl ? { dashboardUrl } : {}) });
    this.host.log({ event: "notice_address_set", detail: `kind=${kind} host=${probeHost(url)}`, ...(actor ? { actor } : {}) });
    return this.address()!;
  }

  /** False: there was none. Nothing more is sent. The waits stay. */
  removeAddress(actor?: Actor, note?: string): boolean {
    const old = this.store.getNoticeAddress();
    if (!old) return false;
    this.dropNotices("the address was removed");
    this.store.deleteNoticeAddress();
    this.host.log({ event: "notice_address_removed", detail: `kind=${old.kind} host=${probeHost(old.url)}${note ? `; ${note}` : ""}`, ...(actor ? { actor } : {}) });
    return true;
  }

  private dropNotices(why: string): void {
    for (const { noticeId, ...w } of this.store.listWaits()) if (noticeId !== undefined) this.store.putWait(w);
    for (const n of this.store.listNotices()) {
      this.store.deleteNotice(n.id);
      if (n.closedAt === undefined) this.host.log({ event: "notice_closed", key: n.key, noticeId: n.id, detail: `dropped: ${why}` });
      else if (!n.done) this.host.log({ event: "notice_failed", key: n.key, noticeId: n.id, detail: `resolved: ${why}` });
    }
  }
}

/**
 * Finds which of `areas` overlap a wanted one, as indexes in ascending order. An area is a path pattern, or another key,
 * which overlaps only itself. Two paths can only overlap if the literal start of one, before any wildcard, is the start
 * of the other's, so only those are compared: hundreds of waits and leases must not slow a commit down. `overlap`: pathsOverlap,
 * or something that remembers its answers.
 */
export function overlapFinder(areas: (PathPattern | string)[], overlap = pathsOverlap): (wanted: PathPattern | string) => number[] {
  const DEPTH = 6; // segments of the start that are looked at
  const start = (p: PathPattern, length = DEPTH) => p.literalPrefix.slice(0, Math.min(DEPTH, length)).join("/");
  const depth = (p: PathPattern) => Math.min(DEPTH, p.literalPrefix.length);
  const add = (map: Map<string, number[]>, key: string, i: number) => void (map.get(key)?.push(i) ?? map.set(key, [i]));
  const [plain, at, below] = [new Map<string, number[]>(), new Map<string, number[]>(), new Map<string, number[]>()];
  areas.forEach((area, i) => {
    if (typeof area === "string") return add(plain, area, i);
    add(at, start(area), i);
    for (let d = 0; d < depth(area); d++) add(below, start(area, d), i);
  });
  return (wanted) => {
    if (typeof wanted === "string") return plain.get(wanted) ?? [];
    const near = [...(below.get(start(wanted)) ?? [])];
    for (let d = 0; d <= depth(wanted); d++) near.push(...(at.get(start(wanted, d)) ?? []));
    return near.filter((i) => sameStart(areas[i] as PathPattern, wanted) && overlap(areas[i] as PathPattern, wanted)).sort((a, b) => a - b);
  };
}

/** Whether the literal start of one path is the start of the other's. Cheap, and without it they cannot overlap. */
function sameStart(a: PathPattern, b: PathPattern): boolean {
  const [short, long] = a.literalPrefix.length < b.literalPrefix.length ? [a.literalPrefix, b.literalPrefix] : [b.literalPrefix, a.literalPrefix];
  for (let i = short.length - 1; i >= 0; i--) if (short[i] !== long[i]) return false; // names differ at the end more often
  return true;
}

// ----- When a wait may be served (docs/design.md "How long a wait may take"). Only to be shown: no rule reads it. -----

/**
 * What holders said about when they will be done: the last of them, and the first, from which on it is not known any more
 * unless that one is done. Undefined: there are none.
 */
export type Finish = { at: number; goodUntil: number } | { unknown: "no_finish_time" | "overdue" } | undefined;

/** Both must be over. What is not known of one is not known of both. */
export function later(a: Finish, b: Finish): Finish {
  if (!a || !b) return a ?? b;
  if ("unknown" in a) return "unknown" in b && b.unknown === "overdue" ? b : a;
  if ("unknown" in b) return b;
  return { at: Math.max(a.at, b.at), goodUntil: Math.min(a.goodUntil, b.goodUntil) };
}

/** The last moment that a date can have. Clients could once store any number as a finish time. */
const LAST_DATE = 8.64e15;

export function finishOf(leases: Lease[], now: number): Finish {
  let all: Finish;
  for (const { etaAt } of leases) {
    if (etaAt === undefined || !(etaAt <= LAST_DATE)) all = later(all, { unknown: "no_finish_time" });
    else all = later(all, etaAt < now ? { unknown: "overdue" } : { at: etaAt, goodUntil: etaAt });
  }
  return all;
}

/**
 * What waits ahead mean for one behind them. `finish`: when they may be served themselves. For one file or one named resource,
 * that is the earliest that the one behind can be. A large wait lets others pass before that: once it is `keepsAllUntilMs`
 * old, and while it is less than `keepsAllAfterMs` old at any moment. `oldest`, `youngest`: when the waits began.
 */
export function passing({ finish, oneThing, oldest, youngest }: { finish: Finish; oneThing: boolean; oldest: number; youngest: number }, now: number): Finish {
  if (!finish || "unknown" in finish || oneThing) return finish;
  if (now - youngest < WAIT_LIMITS.keepsAllAfterMs) return undefined;
  const at = Math.min(finish.at, oldest + WAIT_LIMITS.keepsAllUntilMs);
  return { at, goodUntil: Math.min(finish.goodUntil, at) };
}

/** As a reader gets it. `notBefore`: it can be later although every holder keeps its word. */
export function estimateOf(finish: Finish, notBefore: boolean): WaitEstimate {
  if (!finish) return { unknown: "others_first" };
  if ("unknown" in finish) return { unknown: finish.unknown };
  const { at, goodUntil } = finish;
  return { at, ...(notBefore ? { notBefore } : {}), ...(goodUntil < at ? { goodUntil } : {}) };
}

/** How many of these waits each notice has. */
function countByNotice(waits: WaitRecord[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const { noticeId } of waits) if (noticeId !== undefined) count.set(noticeId, (count.get(noticeId) ?? 0) + 1);
  return count;
}

/** What a notice says that a wait is for: one key, and how many more. A notice can have many waits, and a wait many keys. */
function named(w: WaitRecord): Pick<NoticeWaiter, "key" | "moreKeys"> {
  return { key: w.key, ...(w.keys ? { moreKeys: w.keys.length - 1 } : {}) };
}

/** The parts of a wait that follow the last ask. */
function asked(req: Asker, ask: WaitAsk): Pick<WaitRecord, "key" | "keys" | "purpose" | "pingAfterMs"> {
  return { key: req.refused ?? req.keys[0], ...(req.keys.length > 1 ? { keys: req.keys } : {}), ...(req.purpose !== undefined ? { purpose: req.purpose } : {}), ...(ask.pingAfterMs !== undefined ? { pingAfterMs: ask.pingAfterMs } : {}) };
}

/** What became of a ping, for the ledger. */
function fate(m: MessageState): string {
  if (m.state === "delivered") return "delivered";
  if (m.state === "sending") return "still being sent";
  return m.maybe ? "may have been delivered" : "not delivered";
}

/** For each kind, why a URL cannot be its address, or undefined. The sender applies the same rule again before each attempt. */
const URL_PROBLEMS: Record<NoticeAddressKind, (url: unknown, allowLocal: boolean) => string | undefined> = { slack: slackUrlProblem };

/**
 * An address as an admin gives it. Both URLs follow the rules for a probe's (src/core/probes.ts): https, a public host.
 * The address must also be on a host of its kind.
 */
export function checkNoticeAddress(input: { kind?: unknown; url?: unknown; dashboardUrl?: unknown }, allowLocal = false): { kind: NoticeAddressKind; url: string; dashboardUrl?: string } {
  if (!(NOTICE_ADDRESS_KINDS as readonly unknown[]).includes(input.kind)) throw new InputError("kind", `kind must be one of: ${NOTICE_ADDRESS_KINDS.join(", ")}.`);
  const kind = input.kind as NoticeAddressKind;
  const badUrl = URL_PROBLEMS[kind](input.url, allowLocal);
  if (badUrl) throw new InputError("url", `${badUrl}.`);
  const url = input.url as string;
  const link = input.dashboardUrl;
  if (link === undefined || link === null) return { kind, url };
  const badLink = probeUrlProblem(link as string, allowLocal);
  if (badLink) throw new InputError("dashboardUrl", `dashboardUrl: ${badLink}.`);
  return { kind, url, dashboardUrl: link as string };
}

/** In memory, for MemoryStore. Records are copied in and out, as a database would. */
export class MemoryWaits implements WaitStore {
  private waits = new Map<string, WaitRecord>();
  private notices = new Map<string, NoticeRecord>();
  private addressRecord?: NoticeAddressRecord;

  clone(): MemoryWaits {
    const copy = new MemoryWaits();
    copy.waits = new Map(this.waits);
    copy.notices = new Map(this.notices);
    copy.addressRecord = this.addressRecord;
    return copy;
  }
  getWait(id: string) { return structuredClone(this.waits.get(id)); }
  waitsForAgent(agentId: string) { return this.listWaits().filter((w) => w.agentId === agentId); }
  listWaits() { return [...this.waits.values()].map((w) => structuredClone(w)); }
  putWait(wait: WaitRecord) { this.waits.set(wait.id, structuredClone(wait)); }
  deleteWait(id: string) { this.waits.delete(id); }
  getNotice(id: string) { return structuredClone(this.notices.get(id)); }
  listNotices() { return [...this.notices.values()].map((n) => structuredClone(n)); }
  putNotice(notice: NoticeRecord) { this.notices.set(notice.id, structuredClone(notice)); }
  deleteNotice(id: string) { this.notices.delete(id); }
  getNoticeAddress() { return structuredClone(this.addressRecord); }
  putNoticeAddress(address: NoticeAddressRecord) { this.addressRecord = structuredClone(address); }
  deleteNoticeAddress() { this.addressRecord = undefined; }
}
