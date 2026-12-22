import { describe, expect, it } from "vitest";
import type { Credential } from "../src/core/engine";
import { routeDashboard } from "../src/dashboard/route";
import { LiveTickets, MAX_TICKETS, TICKET_TTL_MS } from "../src/dashboard/tickets";

const cred = (hash: string): Credential => ({ kind: "token", hash });

describe("dashboard tickets (docs/issues/079)", () => {
  it("opens one socket, once", () => {
    const t = new LiveTickets();
    expect(t.issue("h1", cred("a"), 1_000)).toEqual({ expiresAt: 1_000 + TICKET_TTL_MS });
    expect(t.redeem("other", 1_001)).toBeUndefined();
    expect(t.redeem("h1", 1_001)).toEqual(cred("a"));
    expect(t.redeem("h1", 1_002)).toBeUndefined();
  });

  it("expires, and an expired ticket is spent by the attempt", () => {
    const t = new LiveTickets();
    t.issue("h1", cred("a"), 0);
    expect(t.redeem("h1", TICKET_TTL_MS)).toBeUndefined();
    expect(t.redeem("h1", 1)).toBeUndefined();
    t.issue("h2", cred("a"), 0);
    expect(t.redeem("h2", TICKET_TTL_MS - 1)).toEqual(cred("a"));
  });

  it("holds a bounded number, dropping expired ones and then the oldest", () => {
    const t = new LiveTickets();
    for (let i = 0; i <= MAX_TICKETS; i++) t.issue(`h${i}`, cred("a"), 0);
    expect(t.redeem("h0", 1)).toBeUndefined();
    expect(t.redeem("h1", 1)).toBeDefined();
    expect((t as any).tickets.size).toBe(MAX_TICKETS - 1);
    t.issue("late", cred("a"), TICKET_TTL_MS);
    expect((t as any).tickets.size).toBe(1);
  });
});

describe("a ticket on the socket's URL", () => {
  const live = (query: string, headers: Record<string, string> = {}) =>
    routeDashboard(new Request(`https://alm.example.com/v1/workspaces/main/live${query}`, { headers })) as Request;

  it("moves into the Authorization header and leaves the URL", () => {
    const r = live("?ticket_token=almlive_abc&untrusted=wrap");
    expect(r.headers.get("authorization")).toBe("Bearer almlive_abc");
    expect(r.url).toBe("https://alm.example.com/v1/workspaces/main/live?untrusted=wrap");
  });

  it("carries tickets only: a bearer token there is dropped, not accepted", () => {
    for (const bad of ["alm_abc", "almt_abc", "almlive_", "almlive_a%0Ab", ""]) {
      const r = live(`?ticket_token=${bad}`);
      expect(r.headers.has("authorization"), bad).toBe(false);
      expect(r.url).not.toContain("ticket_token");
    }
  });

  it("does not replace an Authorization header, and no longer reads a token from the subprotocol", () => {
    expect(live("?ticket_token=almlive_abc", { authorization: "Bearer x" }).headers.get("authorization")).toBe("Bearer x");
    expect(live("", { "sec-websocket-protocol": "alm.v1, bearer.YWJj" }).headers.has("authorization")).toBe(false);
  });
});
