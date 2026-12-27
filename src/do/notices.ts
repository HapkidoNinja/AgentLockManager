// Delivers the messages about waiting agents (docs/issues/144, docs/design.md "Delivery"). What is sent, when, and how
// often is the engine's (src/core/waiting.ts). How it is sent is a sender's: one for each kind of address.
//
// The workspace's alarm starts a run and does not wait for it, so an address that hangs holds up nothing else.
//
// No Cloudflare imports: the unit tests run this file in Node.

import type { CoordinationEngine } from "../core/engine";
import { WEBHOOK_LIMITS } from "../core/tenant-webhook";
import type { NoticeAddressKind, NoticeMessage, NoticeOutcome } from "../core/types";
import { errorFields } from "../ops/events";
import type { FetchLike } from "./outbound";
import { sendSlack } from "./slack";

/** What a sender needs besides the message. */
export interface SendContext {
  /** ALLOW_LOCAL_PROBES: loopback addresses are allowed (local development and tests only). */
  allowLocal: boolean;
  /** The workspace's name, when it is known. */
  workspace?: string;
  /** A hard deadline for the attempt: the engine hands one without an outcome out again after 10 seconds. */
  timeoutMs: number;
  fetch: FetchLike;
}

/** Makes one attempt. It must start its request before it awaits anything (see deliverNotices), and never log the address. */
export type NoticeSender = (message: NoticeMessage, context: SendContext) => Promise<NoticeOutcome>;

/** Another kind of address is a sender here, a rule for its URL in waiting.ts and an entry in NOTICE_ADDRESS_KINDS. */
const SENDERS: Record<NoticeAddressKind, NoticeSender> = { slack: sendSlack };

export interface DeliveryHost {
  allowLocal: boolean;
  workspace?: string;
  /** Whether this run may still use the engine. Not once the workspace was deleted or is stopped for a restore. */
  current(): boolean;
  /** The workspace's tenant is suspended: nothing leaves the service. */
  suspended(): boolean;
  /** After a take or a settlement has committed: plans the alarm, and shows the new ledger rows. Never throws. */
  committed(): Promise<void>;
  timeoutMs?: number;
  /** Defaults to the global fetch, looked up at call time. */
  fetch?: FetchLike;
}

/**
 * Sends what is due, one message at a time, until nothing is. Never throws.
 *
 * Nothing is awaited between taking a message and starting its request, so the address cannot be changed or removed, nor
 * the tenant suspended, in between. The alarm was planned for this message before it was taken, so a restart at any point
 * finds one set.
 */
export async function deliverNotices(engine: Pick<CoordinationEngine, "takeNotice" | "settleNotice">, host: DeliveryHost): Promise<void> {
  while (host.current()) {
    const message = engine.takeNotice();
    if (!message) return;
    const attempt = send(message, host);
    await host.committed();
    const outcome = await attempt;
    if (!host.current()) return;
    engine.settleNotice(message.notice.id, message.notice.kind, outcome);
    await host.committed();
  }
}

/** One attempt. Never throws. */
async function send(message: NoticeMessage, host: DeliveryHost): Promise<NoticeOutcome> {
  if (host.suspended()) return { ok: false, error: "suspended", retry: true }; // it may be resumed while this is still true
  try {
    return await SENDERS[message.address.kind](message, {
      allowLocal: host.allowLocal,
      ...(host.workspace !== undefined ? { workspace: host.workspace } : {}),
      timeoutMs: host.timeoutMs ?? WEBHOOK_LIMITS.timeoutMs,
      fetch: host.fetch ?? ((input, init) => fetch(input, init)),
    });
  } catch (err) {
    console.error("waiting agents: an attempt to send failed", errorFields(err));
    return { ok: false, error: "network", retry: true };
  }
}
