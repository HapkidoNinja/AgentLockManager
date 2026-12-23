/// <reference types="node" />
// The demo's shared resource: a small "staging environment" that enforces fencing tokens itself
// (docs/partner-demo.md). It never asks the lock service whether a write may go ahead. It remembers the newest token
// that has written, and compares each write's token in the same transaction as the write.
//
// Unlike examples/fenced-migration, a deployment is several writes, so the current holder may use
// its token more than once: an older token is refused, an equal one is not.

import { createServer, type IncomingMessage, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { stagingPage } from "./page.ts";

export const COMPONENTS = ["database", "api", "web"] as const;
export type Component = (typeof COMPONENTS)[number];

export interface StagingWrite {
  agent: string;
  release: string;
  component: Component;
  /** The lease's fencing token. Absent when the caller never asked for the lock. */
  token?: number;
}

/** One line of staging's own log. Refusals are recorded here, because staging is what refuses. */
export interface StagingEvent extends StagingWrite {
  ts: number;
  accepted: boolean;
  /** The newest token staging had accepted when it decided. */
  newest: number;
}

export class Staging {
  private readonly db: DatabaseSync;
  /** False only for the demo's "without ALM" part: every write is let in. */
  private fenced = true;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE components (name TEXT PRIMARY KEY, release TEXT NOT NULL);
      CREATE TABLE fence (id INTEGER PRIMARY KEY CHECK (id = 1), token INTEGER NOT NULL);
      CREATE TABLE log (id INTEGER PRIMARY KEY, event TEXT NOT NULL)`);
    this.reset(true);
  }

  reset(fenced: boolean): void {
    this.fenced = fenced;
    this.db.exec("DELETE FROM components; DELETE FROM log; DELETE FROM fence; INSERT INTO fence VALUES (1, 0)");
    for (const name of COMPONENTS) this.db.prepare("INSERT INTO components VALUES ($n, 'none')").run({ $n: name });
  }

  /** The check and the write are one transaction, so nothing can change between them. */
  apply(write: StagingWrite): StagingEvent {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let accepted = true;
      if (this.fenced) {
        const raised = this.db.prepare("UPDATE fence SET token = $t WHERE token <= $t").run({ $t: write.token ?? 0 });
        accepted = write.token !== undefined && Number(raised.changes) === 1;
      }
      if (accepted) this.db.prepare("UPDATE components SET release = $r WHERE name = $n").run({ $r: write.release, $n: write.component });
      const newest = (this.db.prepare("SELECT token FROM fence").get() as { token: number }).token;
      const event: StagingEvent = { ...write, ts: Date.now(), accepted, newest };
      this.db.prepare("INSERT INTO log (event) VALUES ($e)").run({ $e: JSON.stringify(event) });
      this.db.exec("COMMIT");
      return event;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  components(): Record<Component, string> {
    const rows = this.db.prepare("SELECT name, release FROM components").all() as { name: Component; release: string }[];
    return Object.fromEntries(rows.map((r) => [r.name, r.release])) as Record<Component, string>;
  }

  log(): StagingEvent[] {
    return (this.db.prepare("SELECT event FROM log ORDER BY id").all() as { event: string }[]).map((r) => JSON.parse(r.event) as StagingEvent);
  }

  close(): void {
    this.db.close();
  }
}

/** Checks a request body. Returns undefined for anything that is not a well-formed write. */
export function parseWrite(body: unknown): StagingWrite | undefined {
  if (!body || typeof body !== "object") return undefined;
  const { agent, release, component, token } = body as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 80;
  if (!text(agent) || !text(release) || !COMPONENTS.includes(component as Component)) return undefined;
  if (token !== undefined && (!Number.isSafeInteger(token) || (token as number) < 1)) return undefined;
  return { agent, release, component: component as Component, ...(token === undefined ? {} : { token: token as number }) };
}

/**
 * Serves staging on 127.0.0.1: POST /apply, GET / (the audit page) and GET /audit (its data).
 * `onRefused` hears of each refused write after the refusal is final, so it cannot change the answer.
 */
export async function serveStaging(staging: Staging, port: number, audit: () => Promise<unknown>, onRefused: (event: StagingEvent) => void): Promise<Server> {
  const read = async (req: IncomingMessage) => {
    let body = "";
    for await (const chunk of req) if ((body += chunk).length > 10_000) return undefined;
    try {
      return parseWrite(JSON.parse(body));
    } catch {
      return undefined;
    }
  };
  const server = createServer(async (req, res) => {
    const json = (status: number, data: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(data));
    try {
      if (req.method === "POST" && req.url === "/apply") {
        const write = await read(req);
        if (!write) return json(400, { error: "invalid_write" });
        const event = staging.apply(write);
        res.setHeader("connection", "close"); // an agent that freezes must not wake up to a dead pooled connection
        json(event.accepted ? 200 : 409, event);
        if (!event.accepted) onRefused(event);
        return;
      }
      if (req.method === "GET" && req.url === "/audit") return json(200, await audit());
      if (req.method === "GET" && req.url === "/") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(stagingPage());
      json(404, { error: "not_found" });
    } catch (e) {
      json(500, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}
