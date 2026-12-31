import { compareOrder, type CoordinationEngine, type Credential, type Principal } from "../core/engine";
import type { LedgerEvent, ReachabilityView, RefusedWrite } from "../core/types";
import { quoteUntrusted } from "../core/untrusted";
import { errorFields } from "../ops/events";

// Live dashboard stream (docs/issues/006), run inside the Coordinator Durable Object.
//
// Uses the WebSocket Hibernation API: sockets are accepted with ctx.acceptWebSocket, so
// the object can be evicted from memory while they stay open. Nothing here lives only
// in memory. Each socket's ledger cursor is kept in its serialized attachment, so after
// a wake-up the next broadcast resumes exactly where that socket left off.
//
// The stream is read-only. Clients can ask for a fresh snapshot and nothing else, and no
// message from a client reaches the engine's mutating methods. The page revokes agents through
// POST revoke, like any other client (docs/issues/149), never over the socket. Like every dashboard, it
// is a hint: correctness never depends on a frame being delivered (design invariant 1).
//
// Access: the Coordinator authorizes the upgrade as the "read" operation, like GET state.
// The socket keeps the credential it connected with (a token hash, never the secret) in
// its attachment, and the engine re-checks it before every frame. A socket whose token
// is revoked, or whose agent is revoked, is closed with 1008 instead of being sent more.
// An operator or open-mode socket is re-checked against the API_TOKEN configured now, so
// rotating the secret (or setting one) closes sockets authorized under the old one.
//
// Agent-written text in frames (purposes, names, descriptions, ledger details) is wrapped
// as { "untrusted_text": ... }, the same marking MCP uses (src/core/untrusted.ts).

/** Subprotocol the dashboard speaks. Echoed back when the client offers it. */
export const LIVE_PROTOCOL = "alm.v1";

/** Ledger events sent with the first snapshot. */
const SNAPSHOT_TAIL = 200;
/** Reports of refused writes sent with a snapshot (docs/issues/130). */
const SNAPSHOT_REFUSALS = 50;
const READ_BATCH = 500;
/** Largest client frame we bother to look at. The only valid one is "resync". */
const MAX_CLIENT_FRAME = 64;

interface Attachment {
  /** Highest ledger seq this socket has been sent. */
  cursor: number;
  /** What the socket authenticated with, re-checked before every frame. */
  credential: Credential;
}

/** Close code for a socket whose credential no longer grants read access. */
export const CLOSE_REVOKED = 1008;

/** A frame as built, before agent text is wrapped for sending (see `send`). */
export type LiveFrame =
  /**
   * `refusals`: the newest reports of refused writes, newest first (docs/issues/130). `mayRevoke`: whether the service would
   * let this credential revoke an agent (docs/issues/149). It only tells the page what to offer; POST revoke decides.
   */
  | ({ type: "snapshot"; events: LedgerEvent[]; refusals: RefusedWrite[]; mayRevoke: boolean } & View)
  | ({ type: "events"; events: LedgerEvent[] } & View)
  /** One new report. It writes no ledger row, so it has a frame of its own. */
  | { type: "refusal"; serverTime: number; refusal: RefusedWrite };

interface View {
  /** The service clock at send time, so the page can show ages without trusting its own clock. */
  serverTime: number;
  /**
   * In acquisition order: (rank, key). The defined resources, and each key without a definition that is leased, that is kept
   * for a waiting agent, or that an agent waits for with no lease in its way. `waited`: it is here only for the last two.
   */
  resources: (ReturnType<CoordinationEngine["state"]>["resources"][number] & { waited?: true })[];
  leases: ReturnType<CoordinationEngine["state"]>["leases"];
  /** Which agents are active, quiet, dark or unseen, with the thresholds (docs/issues/019). Information only. */
  reachability: ReachabilityView;
  /** Open waits, oldest first, each with the leases in its way, its place in line and an estimate (docs/design.md "Waiting agents"). Information only. */
  waits: ReturnType<CoordinationEngine["state"]>["waits"];
  /** What nobody holds but is kept for a waiting agent (docs/design.md "The queue"). Absent: nothing is. */
  kept?: ReturnType<CoordinationEngine["state"]>["kept"];
}

/**
 * Accepts a dashboard WebSocket and sends it the current state plus the ledger tail.
 * The caller has already authorized `credential` for the "read" operation.
 */
export function acceptLiveSocket(ctx: DurableObjectState, request: Request, engine: CoordinationEngine, credential: Credential): Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response(JSON.stringify({ error: "upgrade_required" }), {
      status: 426,
      headers: { "content-type": "application/json", upgrade: "websocket" },
    });
  }
  const { 0: client, 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server);
  sendSnapshot(server, engine, credential);

  const headers = new Headers();
  if (offeredProtocols(request).includes(LIVE_PROTOCOL)) headers.set("sec-websocket-protocol", LIVE_PROTOCOL);
  return new Response(null, { status: 101, webSocket: client, headers });
}

/**
 * Sends every ledger event committed since each socket's cursor, with the current state.
 * Call after each committed transaction. Cheap when nobody is watching.
 */
export function broadcastLedger(ctx: DurableObjectState, engine: CoordinationEngine, operatorHash: string | undefined): void {
  const sockets = readers(ctx, engine, operatorHash);
  if (sockets.length === 0) return;

  const events = readSince(engine, Math.min(...sockets.map((s) => s.a.cursor)));
  if (events.length === 0) return;
  const last = events[events.length - 1].seq ?? 0;
  const view = currentView(engine);

  for (const { ws, a } of sockets) {
    const fresh = events.filter((e) => (e.seq ?? 0) > a.cursor);
    if (fresh.length === 0) continue;
    try {
      send(ws, { type: "events", events: fresh, ...view });
      ws.serializeAttachment({ ...a, cursor: last } satisfies Attachment);
    } catch {
      // The socket is closing. webSocketClose will run for it.
    }
  }
}

/** Sends one new report of a refused write (docs/issues/130) to every socket that may read the workspace. The cursor is the ledger's, so it stays. */
export function broadcastRefusal(ctx: DurableObjectState, engine: CoordinationEngine, operatorHash: string | undefined, refusal: RefusedWrite): void {
  for (const { ws } of readers(ctx, engine, operatorHash)) {
    try {
      send(ws, { type: "refusal", serverTime: Date.now(), refusal });
    } catch {
      // The socket is closing. webSocketClose will run for it.
    }
  }
}

/** The open sockets whose credential still grants read access. The others are closed. */
function readers(ctx: DurableObjectState, engine: CoordinationEngine, operatorHash: string | undefined): { ws: WebSocket; a: Attachment }[] {
  const sockets: { ws: WebSocket; a: Attachment }[] = [];
  for (const ws of ctx.getWebSockets()) {
    const a = attachmentOf(ws);
    if (a && mayRead(engine, a.credential, operatorHash)) sockets.push({ ws, a });
    else closeRevoked(ws);
  }
  return sockets;
}

/**
 * Handles a client frame. The only request is "resync"; anything else is ignored. `allow`
 * charges the request to the socket's rate limits; a resync over the limit is ignored.
 */
export function onLiveMessage(
  ws: WebSocket,
  message: string | ArrayBuffer,
  engine: CoordinationEngine,
  operatorHash: string | undefined,
  allow: (principal: Principal) => boolean = () => true,
): void {
  if (typeof message !== "string" || message.length > MAX_CLIENT_FRAME) return;
  if (message.trim() !== "resync") return;
  const a = attachmentOf(ws);
  const principal = a && readPrincipal(engine, a.credential, operatorHash);
  if (!a || !principal) return closeRevoked(ws);
  if (allow(principal)) sendSnapshot(ws, engine, a.credential);
}

/** Completes the close handshake. Throws nothing: the peer may already be gone. */
export function onLiveClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed, or a reserved code (1005/1006) that cannot be echoed.
  }
}

function sendSnapshot(ws: WebSocket, engine: CoordinationEngine, credential: Credential): void {
  const { events, maxSeq } = ledgerTail(engine, SNAPSHOT_TAIL);
  ws.serializeAttachment({ cursor: maxSeq, credential } satisfies Attachment);
  send(ws, { type: "snapshot", events, refusals: engine.refusedWrites({ limit: SNAPSHOT_REFUSALS }).reports, mayRevoke: mayRevoke(engine, credential), ...currentView(engine) });
}

/** The engine's own rule for POST revoke. The caller has just checked the credential. */
function mayRevoke(engine: CoordinationEngine, credential: Credential): boolean {
  try {
    engine.authorize(engine.authenticate(credential), "manage_tokens");
    return true;
  } catch {
    return false;
  }
}

/** Sends a frame with agent-written text wrapped as untrusted data. */
function send(ws: WebSocket, frame: LiveFrame): void {
  ws.send(JSON.stringify(quoteUntrusted(frame)));
}

function currentView(engine: CoordinationEngine): View {
  const { resources, leases, waits, kept } = engine.state();
  // A path key can be leased or waited for without ever being defined. The page draws holders, and who waits, by row.
  const defined = new Set(resources.map((r) => r.key));
  const undefinedKeys = new Map<string, View["resources"][number]>(leases.filter((l) => !l.escalation && !defined.has(l.key)).map((l) => [l.key, { key: l.key, rank: l.rank }]));
  try {
    const waited = [...(kept ?? []).map((k) => k.key), ...waits.filter((w) => w.blockedBy.length === 0).map((w) => w.key)].filter((key) => !defined.has(key) && !undefinedKeys.has(key));
    const rank = waited.length > 0 ? engine.sortKeys([waited[0]]).order[0]?.rank ?? 0 : 0; // they are all paths, which have one rank
    for (const key of waited) undefinedKeys.set(key, { key, rank, waited: true });
  } catch (err) {
    // What this frame is about is committed, and the agent that asked for it still gets its reply.
    console.error("rows for waiting agents failed", errorFields(err));
  }
  return {
    serverTime: Date.now(),
    resources: [...resources, ...undefinedKeys.values()].sort((a, b) => compareOrder(a, b, engine.pathOptions())),
    leases: [...leases].sort((a, b) => compareOrder(a, b, engine.pathOptions()) || a.fencingToken - b.fencingToken),
    reachability: engine.reachability(),
    waits,
    ...(kept ? { kept } : {}),
  };
}

function attachmentOf(ws: WebSocket): Attachment | undefined {
  const a = ws.deserializeAttachment() as Partial<Attachment> | null;
  if (!a || typeof a.cursor !== "number" || !a.credential) return undefined;
  return { cursor: a.cursor, credential: a.credential };
}

/** The engine decides, with the same rules as GET state, against the operator secret configured now. */
function readPrincipal(engine: CoordinationEngine, credential: Credential, operatorHash: string | undefined): Principal | undefined {
  try {
    const principal = engine.reauthenticate(credential, operatorHash);
    engine.authorize(principal, "read");
    return principal;
  } catch {
    return undefined;
  }
}

function mayRead(engine: CoordinationEngine, credential: Credential, operatorHash: string | undefined): boolean {
  return readPrincipal(engine, credential, operatorHash) !== undefined;
}

function closeRevoked(ws: WebSocket): void {
  try {
    ws.close(CLOSE_REVOKED, "credential no longer valid");
  } catch {
    // Already closing.
  }
}

function readSince(engine: CoordinationEngine, since: number): LedgerEvent[] {
  const out: LedgerEvent[] = [];
  for (let cursor = since; ; ) {
    const batch = engine.ledger(cursor, READ_BATCH);
    out.push(...batch);
    if (batch.length < READ_BATCH) return out;
    cursor = batch[batch.length - 1].seq ?? cursor;
  }
}

/**
 * The last `n` ledger events and the highest seq, using only engine.ledger(since, limit).
 * The ledger reads in ascending order, so the highest seq is found by galloping then
 * bisecting on "is there anything after s?". Each probe is one indexed lookup, so this
 * costs O(log n) reads however long the ledger grows (retention is docs/issues/020).
 */
export function ledgerTail(engine: CoordinationEngine, n: number): { events: LedgerEvent[]; maxSeq: number } {
  const after = (s: number) => engine.ledger(s, 1).length > 0;
  if (!after(0)) return { events: [], maxSeq: 0 };
  let lo = 0; // something exists after lo
  let hi = 1;
  while (after(hi)) {
    lo = hi;
    hi *= 2;
  }
  // Invariant: something after lo, nothing after hi. The highest seq is the smallest such hi.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (after(mid)) lo = mid;
    else hi = mid;
  }
  const maxSeq = hi;
  return { events: engine.ledger(Math.max(0, maxSeq - n), n), maxSeq };
}

/** Subprotocols offered in Sec-WebSocket-Protocol. */
export function offeredProtocols(request: Request): string[] {
  return (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}
