import { PROBE_HEADERS, probeAnswer, verifyProbeRequest, type ProbeRequestBody } from "../src/core/probe-protocol";

/**
 * A fake probe endpoint (docs/issues/016), as a fetch function. It checks each request's signature
 * the way a real probe should, refuses a bad one with 401, and otherwise answers as `mode` says.
 * Used by tests/prober.test.ts (Node) and tests/runtime/probes.test.ts (workerd, via a stubbed
 * global fetch, so the Coordinator's own fetch reaches it).
 */
export type FakeProbeMode =
  | "free"
  | "busy"
  /** Never answers until the request is aborted. */
  | "hang"
  /** Sends headers, then never finishes the body. */
  | "stall-body"
  /** Answers with this HTTP status and no signed body. */
  | { status: number }
  /** Signs the answer with another secret. */
  | "bad-signature"
  /** Answers for another probeId. */
  | "wrong-id"
  | "redirect"
  /** An answer over 4 KiB. */
  | "huge"
  /** The connection fails. */
  | "network";

export interface SeenRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: ProbeRequestBody;
  signatureValid: boolean;
  redirect: RequestInit["redirect"];
}

export class FakeProbe {
  /** One mode per attempt, in order; the last one repeats. */
  modes: FakeProbeMode[] = ["free"];
  note: string | undefined;
  /** Runs before each answer, after the request is recorded: lets a test act while the service waits. */
  beforeAnswer: (() => Promise<void>) | undefined;
  readonly seen: SeenRequest[] = [];

  constructor(
    public secret: string,
    /** Only requests to URLs starting with this are answered; anything else is a test bug. */
    readonly origin = "https://probe.example.com",
    private readonly now: () => number = Date.now,
  ) {}

  set mode(mode: FakeProbeMode) {
    this.modes = [mode];
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input as RequestInfo, init);
    if (!request.url.startsWith(this.origin)) throw new Error(`fake probe: unexpected fetch to ${request.url}`);
    const text = await request.text();
    const headers = Object.fromEntries([...request.headers].map(([k, v]) => [k.toLowerCase(), v]));
    const signatureValid = await verifyProbeRequest(
      this.secret,
      { timestamp: headers[PROBE_HEADERS.timestamp], signature: headers[PROBE_HEADERS.signature], body: text },
      this.now(),
    );
    const body = JSON.parse(text) as ProbeRequestBody;
    this.seen.push({ url: request.url, method: request.method, headers, body, signatureValid, redirect: init?.redirect });
    const mode = this.modes[Math.min(this.seen.length - 1, this.modes.length - 1)];

    await this.beforeAnswer?.();
    if (!signatureValid) return new Response("bad signature", { status: 401 });
    const signal = init?.signal ?? undefined;
    if (mode === "network") throw new TypeError("fake probe: connection refused");
    if (mode === "hang") {
      return new Promise<Response>((_, reject) => {
        const abort = () => reject(signal?.reason ?? new Error("aborted"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (mode === "stall-body") {
      const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"probeId":')); } });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    }
    if (typeof mode === "object") return new Response("nope", { status: mode.status });
    if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } });
    if (mode === "huge") {
      const answer = await probeAnswer(this.secret, body.probeId, true, "x".repeat(5000));
      return new Response(answer.body, { status: 200, headers: answer.headers });
    }
    const free = mode === "free" || mode === "bad-signature" || mode === "wrong-id";
    const answer = await probeAnswer(mode === "bad-signature" ? "not-the-secret" : this.secret, mode === "wrong-id" ? "someone-else" : body.probeId, free, this.note);
    return new Response(answer.body, { status: 200, headers: answer.headers });
  };
}
