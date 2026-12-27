// The no-secrets-in-logs guard (docs/issues/079). A Vitest setup file for the runtime and runtime-operator projects,
// so it watches every test in them, the auth, tenancy, enrollment, deletion and dashboard suites included.
//
// It captures what would reach Workers Logs: every console.* call (the Worker and its Durable Objects share the test's
// console), and a model of the invocation log Cloudflare writes for each request. After each test it fails on any
// alm_, almt_ or almhook_ substring, or any secret sent or issued so far in the file, as it is or in base64.

import { env } from "cloudflare:test";
import { afterAll, afterEach, vi } from "vitest";
import worker from "../src/index";

const METHODS = ["log", "info", "warn", "error", "debug"] as const;

interface GuardState {
  lines: string[];
  secrets: Set<string>;
}
// On globalThis, so a test that imports this module sees the setup file's state whichever way modules are cached.
const state: GuardState = ((globalThis as any).__almLogGuard ??= { lines: [], secrets: new Set<string>() });

/** What was captured in this test file so far. */
export const captured = (): readonly string[] => state.lines;
export const knownSecrets = (): ReadonlySet<string> => state.secrets;

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/=+$/, "");
const b64url = (s: string) => b64(s).replace(/\+/g, "-").replace(/\//g, "_");

/** Shortest secret looked for: anything shorter would match ordinary text. */
const MIN_SECRET = 12;

/** Every form of every secret, by its first MIN_SECRET characters, so a line is read once however many secrets there are. */
function indexForms(secrets: Iterable<string>): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const s of secrets) {
    for (const form of [s, b64(s), b64url(s)]) {
      const start = form.slice(0, MIN_SECRET);
      const forms = index.get(start);
      if (forms) forms.add(form);
      else index.set(start, new Set([form]));
    }
  }
  return index;
}

/** Why a log line may not be written, or undefined if it is clean. */
export function leakIn(line: string, secrets: Iterable<string> = state.secrets, index = indexForms(secrets)): string | undefined {
  const prefix = line.match(/alm(?:t|hook)?_/)?.[0];
  if (prefix) return `the token prefix ${prefix}`;
  for (let i = 0; i + MIN_SECRET <= line.length; i++) {
    for (const form of index.get(line.slice(i, i + MIN_SECRET)) ?? []) if (line.startsWith(form, i)) return "a secret used or issued in this file";
  }
  return undefined;
}

const MASKED_HEADER = /^(?:set-)?cookie$|auth|jwt|key|secret|token/i;
const MASKED_QUERY = /auth|jwt|key|pass|pwd|secret|token/i;

/**
 * The invocation log of a request: URL, method and headers, masked by name as Cloudflare documents
 * (developers.cloudflare.com/workers/observability/logs/workers-logs, "Fetch request data", read 2026-12-21).
 * Its other rule, masking parts of a URL that look like ids, is a heuristic, so it is not relied on or modelled.
 */
export function invocationLog(request: Request): string {
  const url = new URL(request.url);
  for (const name of new Set(url.searchParams.keys())) if (MASKED_QUERY.test(name)) url.searchParams.set(name, "REDACTED");
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => (headers[name] = MASKED_HEADER.test(name) ? "REDACTED" : value));
  return JSON.stringify({ method: request.method, url: url.href, headers });
}

const SECRET_FIELD = /^(?:token|secret|code|credential|recoveryCode|ticket)$/;
function noteSecret(value: unknown): void {
  if (typeof value === "string" && value.length >= MIN_SECRET) state.secrets.add(value);
}
function noteIssued(value: unknown): void {
  if (Array.isArray(value)) return value.forEach(noteIssued);
  if (value === null || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_FIELD.test(k)) noteSecret(v);
    noteIssued(v);
  }
}

function record(args: unknown[]): void {
  state.lines.push(args.map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.stack}` : JSON.stringify(a))).join(" "));
}

if (!(globalThis as any).__almLogGuardInstalled) {
  (globalThis as any).__almLogGuardInstalled = true;

  for (const name of ["API_TOKEN", "GITHUB_WEBHOOK_SECRET", "GITHUB_APP_PRIVATE_KEY"]) noteSecret((env as any)[name]);

  for (const m of METHODS) {
    const real = console[m].bind(console);
    console[m] = (...args: unknown[]) => {
      record(args);
      real(...args);
    };
  }
  // A test that silences the console with a spy must not hide its lines from the guard.
  const spyOn = vi.spyOn.bind(vi) as (...a: any[]) => any;
  (vi as any).spyOn = (target: unknown, ...rest: any[]) => {
    const spy = spyOn(target, ...rest);
    if (target !== console) return spy;
    const mock = spy.mockImplementation.bind(spy);
    spy.mockImplementation = (fn: (...a: unknown[]) => unknown) =>
      mock((...args: unknown[]) => {
        record(args);
        return fn?.(...args);
      });
    return spy;
  };

  // No test may reach the real Slack (docs/issues/144). One that uses its host stubs fetch, which goes before this.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { host } = new URL(input instanceof Request ? input.url : String(input));
    if (host === "slack.com" || host.endsWith(".slack.com")) throw new Error("A test tried to reach the real Slack.");
    return realFetch(input, init);
  }) as typeof fetch;

  const real = worker.fetch;
  worker.fetch = async (request, e) => {
    state.lines.push(invocationLog(request));
    noteSecret(request.headers.get("authorization")?.match(/^Bearer\s+(\S+)/i)?.[1]);
    const res = await real(request, e);
    if (!res.webSocket && res.headers.get("content-type")?.includes("application/json")) {
      noteIssued(await res.clone().json().catch(() => undefined));
    }
    return res;
  };

  let checked = 0;
  const check = () => {
    const fresh = state.lines.slice(checked);
    checked = state.lines.length;
    const index = indexForms(state.secrets);
    for (const line of fresh) {
      const leak = leakIn(line, state.secrets, index);
      // The line itself is not printed: it would put the secret in the test log.
      if (leak) throw new Error(`A log line holds ${leak}. It starts: ${line.slice(0, 60).replace(/almt?_\S*/g, "<token>")}`);
    }
  };
  afterEach(check);
  afterAll(check);
}
