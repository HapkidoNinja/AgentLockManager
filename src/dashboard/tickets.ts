import type { Credential } from "../core/engine";

// Tickets for the dashboard socket (docs/issues/079, docs/design.md "Live dashboard").
//
// A browser cannot set Authorization on a WebSocket, and Cloudflare's invocation logs mask a header or a query value
// by its name only: the token once travelled in Sec-WebSocket-Protocol, which they record as sent. So the page asks
// for a ticket with its bearer token (POST .../live/ticket, whose Authorization header is masked) and opens the socket
// with the ticket instead. A ticket opens one socket, once, within TICKET_TTL_MS, and is good for nothing else.
// It is sent as TICKET_PARAM, a name the logs mask; if a log kept it anyway, it is spent or expired.
//
// Tickets are held in the Coordinator's memory, by hash. If the object restarts first, the page asks for another.

export const TICKET_PREFIX = "almlive_";
/** Query parameter that carries a ticket. The name holds "token" so that Cloudflare's logs mask the value. */
export const TICKET_PARAM = "ticket_token";
export const TICKET_TTL_MS = 30_000;
/** Outstanding tickets per workspace. Past it the oldest goes first; the page asks again. */
export const MAX_TICKETS = 1_000;

export class LiveTickets {
  private readonly tickets = new Map<string, { credential: Credential; expiresAt: number }>();

  /** Remembers a ticket (by hash) for the credential that asked for it, which the caller has authorized to read. */
  issue(hash: string, credential: Credential, now: number): { expiresAt: number } {
    for (const [h, t] of this.tickets) {
      // In order of issue, so of expiry: stop at the first one to keep.
      if (t.expiresAt > now && this.tickets.size < MAX_TICKETS) break;
      this.tickets.delete(h);
    }
    const expiresAt = now + TICKET_TTL_MS;
    this.tickets.set(hash, { credential, expiresAt });
    return { expiresAt };
  }

  /** Spends a ticket: the credential behind it, which the caller must still authenticate, or undefined if it is unknown, used or expired. */
  redeem(hash: string, now: number): Credential | undefined {
    const ticket = this.tickets.get(hash);
    this.tickets.delete(hash);
    return ticket && ticket.expiresAt > now ? ticket.credential : undefined;
  }
}
