import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake Slack on loopback (docs/issues/144): a real HTTP server, for the unit tests and, as a Vitest global setup, for the
 * runtime tests. Nothing in the tests may reach the real one (tests/log-guard.ts).
 *
 * The address itself says how it answers: /services/<channel>/<answers>, one answer for each request in order, and the
 * last one repeats. An answer is an HTTP status, `429-30` (with Retry-After: 30), `redirect` (to /services/<channel>/stolen)
 * or `hang` (none until POST /release/<channel>, then 200). GET /seen/<channel> lists what arrived.
 */
export interface SlackRequest {
  path: string;
  method: string;
  contentType: string | undefined;
  body: any;
}

export async function startFakeSlack(): Promise<{ origin: string; close: () => Promise<void> }> {
  const seen = new Map<string, SlackRequest[]>();
  const held = new Map<string, ServerResponse[]>();
  const server = createServer(async (req, res) => {
    const [, what, channel, answers = "200"] = new URL(req.url!, "http://fake").pathname.split("/");
    if (what === "seen") return void res.end(JSON.stringify(seen.get(channel) ?? []));
    if (what === "release") {
      for (const r of held.get(channel) ?? []) r.end("ok");
      held.delete(channel);
      return void res.end();
    }
    const text = await read(req);
    const list = seen.get(channel) ?? [];
    seen.set(channel, [...list, { path: req.url!, method: req.method!, contentType: req.headers["content-type"], body: JSON.parse(text) }]);
    const all = answers.split(",");
    const answer = all[Math.min(list.length, all.length - 1)];
    if (answer === "hang") return void held.set(channel, [...(held.get(channel) ?? []), res]);
    if (answer === "redirect") return void res.writeHead(302, { location: `/services/${channel}/stolen` }).end();
    const [status, after] = answer.split("-");
    res.writeHead(Number(status) || 200, after ? { "retry-after": after } : {}).end(status === "200" ? "ok" : "no_service");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

async function read(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

declare module "vitest" {
  interface ProvidedContext {
    slackOrigin: string;
  }
}

export default async function setup({ provide }: { provide: (key: "slackOrigin", value: string) => void }): Promise<() => Promise<void>> {
  const { origin, close } = await startFakeSlack();
  provide("slackOrigin", origin);
  return close;
}
