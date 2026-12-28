// `alm hook pretooluse`: a Claude Code PreToolUse hook that fails closed (docs/issues/082, docs/client.md).
//
// Claude Code runs it before Edit, Write, MultiEdit and NotebookEdit with the tool call as JSON on
// stdin. It lets the edit through (exit 0, no output, so Claude Code's normal permission flow still
// applies) only when this agent holds a live exclusive lease whose path key covers the file. Every
// other outcome blocks with exit 2, and the reason goes to stderr, which Claude Code shows to the
// agent (https://code.claude.com/docs/en/hooks#exit-code-2): no lease, a shared lease, a file outside
// the project, missing settings, a refused token, a service error, a timeout, unreadable input.
//
// One request: POST heartbeat. It is the only call that returns the live leases of the token's own
// agent, and it refreshes them, which is right for an agent that is editing. Coverage is decided with
// the service's own path rules (src/core/paths.ts): NFC, literal file names, directory keys, globs.
// Only when a lease covers the file under case folding but not exactly does the hook read the
// workspace's pathCase setting, a second request on the same deadline.
//
// The hook holds no coordination rules beyond "is this path covered by a lease I hold"; the service
// decides who holds what. It is a local guard for one editor, and the lock stays the safety property.
//
// `alm hook sessionend` is a second, very different hook (docs/issues/148): it signs the agent off when its session
// ends, and must never hold that up or fail it. See runSessionEndHook.

import { isDotName } from "../core/names.ts";
import { coversPath, parseFilePath, parsePathKey, type PathOptions } from "../core/paths.ts";
import type { Lease } from "../core/types";
import { textProblem } from "../core/visible.ts";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface HookIo {
  env: Record<string, string | undefined>;
  /** The hook's stdin, read whole. */
  stdin: () => Promise<string>;
  stderr(text: string): void;
  fetch?: FetchFn;
}

/** Exit code that makes Claude Code block the tool call and show stderr to the agent. */
export const HOOK_BLOCK = 2;
const DEFAULT_TIMEOUT_MS = 3000;
const ESCALATION_KEY = "alm:escalation";

/** Tool names whose `tool_input` names a file to change. Other tools are blocked: the hook cannot tell what they touch. */
const FILE_FIELDS = ["file_path", "notebook_path"] as const;

export async function runPreToolUseHook(io: HookIo): Promise<number> {
  const timeoutMs = hookTimeout(io.env.ALM_HOOK_TIMEOUT);
  const deadline = AbortSignal.timeout(timeoutMs);
  let tool = "the tool call";
  let target: string | undefined;
  let answered = false;
  // Only the first verdict is written: after the deadline, a request that fails late stays silent.
  const block = (why: string) => {
    if (!answered) io.stderr(`Agent Lock Manager blocked ${tool}${target ? ` of ${target}` : ""}: ${why}\n`);
    answered = true;
    return HOOK_BLOCK;
  };
  try {
    // Everything, stdin included, runs against one deadline. Claude Code lets a timed-out hook's call
    // through unless the hook entry sets "onFailure": "block", so the hook must answer first.
    return await Promise.race([
      decide().then((code) => {
        answered = true;
        return code;
      }),
      new Promise<number>((resolve) => deadline.addEventListener("abort", () => resolve(block(`no answer within ${timeoutMs} ms, so the edit is blocked (fail closed). Check the service with \`alm doctor\`.`)), { once: true })),
    ]);
  } catch (error) {
    return block(`the hook failed (${error instanceof Error ? error.message : String(error)}), so the edit is blocked (fail closed). Run \`alm doctor\`.`);
  }

  async function decide(): Promise<number> {
    let input: any;
    try {
      input = JSON.parse(await io.stdin());
    } catch {
      return block("the hook could not read the tool call from stdin (expected Claude Code's PreToolUse JSON).");
    }
    if (typeof input?.tool_name === "string") tool = input.tool_name;
    const raw = FILE_FIELDS.map((f) => input?.tool_input?.[f]).find((v) => typeof v === "string" && v !== "");
    if (raw === undefined) return block("the call names no file (tool_input.file_path), so no lease can cover it. Match this hook only to Edit, Write, MultiEdit and NotebookEdit.");
    target = raw;

    const root = io.env.ALM_PROJECT_ROOT || io.env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === "string" ? input.cwd : undefined);
    if (!root) return block("the project root is unknown. Set ALM_PROJECT_ROOT, or run the hook from Claude Code, which sets CLAUDE_PROJECT_DIR.");
    const rel = relativePath(root, raw, typeof input?.cwd === "string" ? input.cwd : root);
    if (rel === undefined) {
      if (io.env.ALM_HOOK_OUTSIDE === "allow") return 0;
      return block(`the file is outside the project root ${root}, so no path lease can cover it. Edit files inside the project, or set ALM_HOOK_OUTSIDE=allow to let such files through.`);
    }
    target = rel;
    const file = parseFilePath(rel);
    if (!file.ok) return block(`the path cannot be checked (${file.reason}).`);
    const key = `path:${rel}`;

    const baseUrl = io.env.ALM_URL;
    const workspace = io.env.ALM_WORKSPACE;
    const token = io.env.ALM_TOKEN;
    const missing = [!baseUrl && "ALM_URL", !workspace && "ALM_WORKSPACE", !token && "ALM_TOKEN"].filter(Boolean);
    if (missing.length) return block(`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not set in the environment Claude Code runs the hook in. Set ALM_URL, ALM_WORKSPACE, ALM_TOKEN (and ALM_TENANT for a tenant's workspace), then run \`alm doctor\`.`);
    const base = workspaceBase(baseUrl!, workspace!, io.env.ALM_TENANT || undefined);
    if (!base.ok) return block(base.reason);

    const fetchFn = io.fetch ?? ((i: string, init?: RequestInit) => fetch(i, init));
    const call = async (method: "GET" | "POST", path: string): Promise<{ ok: true; data: any } | { ok: false; why: string }> => {
      let res: Response;
      try {
        res = await fetchFn(`${base.url}/${path}`, {
          method,
          headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
          body: method === "POST" ? "{}" : undefined,
          signal: deadline,
        });
      } catch (error) {
        const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
        return { ok: false, why: `the lock service at ${baseUrl} did not answer (${cause?.code ?? cause?.message ?? (error as Error)?.message ?? "network error"}), so edits are blocked until it does (fail closed). Run \`alm doctor\`.` };
      }
      const text = await res.text().catch(() => "");
      if (res.ok) {
        try {
          return { ok: true, data: JSON.parse(text) };
        } catch {
          return { ok: false, why: `the lock service answered ${path} with something other than JSON, so the edit is blocked. Check ALM_URL with \`alm doctor\`.` };
        }
      }
      let code = "";
      try {
        code = String(JSON.parse(text)?.error ?? "");
      } catch {
        // not JSON
      }
      return { ok: false, why: describeRefusal(res.status, code, workspace!, io.env.ALM_TENANT) };
    };

    const beat = await call("POST", "heartbeat");
    if (!beat.ok) return block(beat.why);
    if (!Array.isArray(beat.data)) return block("the lock service's heartbeat reply was not a list of leases, so the edit is blocked. Check ALM_URL with `alm doctor`.");
    const leases = beat.data as Lease[];

    // An active workspace escalation held by this agent covers every key (docs/design.md, "Escalation").
    if (leases.some((l) => l.key === ESCALATION_KEY && l.escalation?.state === "active")) return 0;

    const covering = (opts: PathOptions) => leases.filter((l) => l.key.startsWith("path:") && covers(l.key, rel, opts));
    let found = covering({});
    if (found.length === 0 && covering({ case: "insensitive" }).length > 0) {
      // A lease matches only when case is ignored: that counts only in a case-insensitive workspace.
      const settings = await call("GET", "settings");
      if (!settings.ok) return block(settings.why);
      if (settings.data?.pathCase === "insensitive") found = covering({ case: "insensitive" });
    }
    if (found.some((l) => l.mode === "exclusive")) return 0;
    // The service refuses a key with characters that people cannot see, so such a file is claimed by a folder above it.
    const claimable = (k: string) => textProblem(k) === undefined;
    if (!claimable(key)) {
      const parts = rel.split("/").slice(0, -1);
      while (parts.length && !claimable(parts.join("/"))) parts.pop();
      const how = parts.length ? `Claim the folder instead (claim with key "path:${parts.join("/")}/"), mode exclusive, then retry the edit.` : "Rename the file, or claim a pattern that covers it.";
      return block(`you hold no live exclusive lease covering it, and no key can name it: its path has characters that people cannot see. ${how}`);
    }
    if (found.length > 0) {
      return block(`you hold only a shared lease covering it (${found.map((l) => l.key).join(", ")}). Editing is a write and needs an exclusive lease: release the shared lease, then claim "${key}" (or a directory key above it) with mode exclusive.`);
    }
    const held = leases.filter((l) => l.key.startsWith("path:")).map((l) => l.key);
    const dir = rel.includes("/") ? ` or a directory key such as "path:${rel.slice(0, rel.lastIndexOf("/") + 1)}"` : "";
    return block(`you hold no live lease covering "${key}"${held.length ? ` (your path leases: ${held.slice(0, 5).join(", ")}${held.length > 5 ? ", ..." : ""})` : ""}. Claim it first (claim with key "${key}"${dir}), mode exclusive, then retry the edit.`);
  }
}

/** The session-end hook answers within this, stdin included. Claude Code gives such hooks 1.5 seconds unless told otherwise. */
export const SESSION_END_LIMIT_MS = 1000;
/** The process that sends the sign-off is gone after this, whatever the network does. */
export const SENDER_LIMIT_MS = 5000;
/** The hidden argument after `alm hook` that makes a process the sender. */
export const SENDER = "sessionend-send";
/** Reasons for a SessionEnd after which the same window works on, so the agent has not finished. */
const CARRIES_ON: ReadonlySet<unknown> = new Set(["clear", "resume"]);

export interface SessionEndIo extends Omit<HookIo, "fetch"> {
  /** Starts a process of its own that calls sendSignOff. Resolves once it runs. */
  startSender(): Promise<void>;
}

/**
 * `alm hook sessionend`: a Claude Code SessionEnd hook that signs the agent off (docs/issues/148, docs/client.md).
 *
 * It does not touch the network. A name lookup that never ends cannot be cancelled, and Node waits for it before it exits,
 * so the request is made by a second, detached process, which the end of the session does not wait for (sendSignOff).
 *
 * It always resolves to 0, within SESSION_END_LIMIT_MS, with at most one line on stderr. If the agent is not signed off, it
 * goes quiet and then dark, as it would without the hook.
 */
export async function runSessionEndHook(io: SessionEndIo): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const why = await Promise.race([
      start(),
      new Promise<string>((resolve) => (timer = setTimeout(() => resolve(`Claude Code's input did not arrive within ${SESSION_END_LIMIT_MS} ms`), SESSION_END_LIMIT_MS))),
    ]);
    if (why) io.stderr(`Agent Lock Manager did not sign this agent off: ${why}.\n`);
  } catch (error) {
    io.stderr(`Agent Lock Manager did not sign this agent off: ${error instanceof Error ? error.message : String(error)}.\n`);
  } finally {
    clearTimeout(timer);
  }
  return 0;

  /** Why no sign-off is sent, or undefined if one is, or none is meant to be. */
  async function start(): Promise<string | undefined> {
    let input: any;
    try {
      input = JSON.parse(await io.stdin());
    } catch {
      return "the hook could not read Claude Code's input from stdin";
    }
    // On another event, such as Stop, it would sign off an agent that is still at work.
    if (input?.hook_event_name !== "SessionEnd") return "this hook is only for the SessionEnd event";
    if (CARRIES_ON.has(input.reason)) return undefined;
    const target = signOffTarget(io.env);
    if (!target.ok) return target.why;
    await io.startSender();
    return undefined;
  }
}

/**
 * What the sender does: one request, POST sign-off, without a retry. It names no lease to release, so the service refuses it
 * while the agent holds any: a closed window may be opened again to carry on, and its leases are left to the normal expiry
 * rules. It says nothing, because nobody reads it. Its process must be ended after SENDER_LIMIT_MS (bin.ts).
 */
export async function sendSignOff(env: HookIo["env"], fetchFn: FetchFn = fetch): Promise<void> {
  const target = signOffTarget(env);
  if (!target.ok) return;
  const res = await fetchFn(target.url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${target.token}` },
    body: "{}",
  }).catch(() => undefined);
  await res?.arrayBuffer().catch(() => undefined);
}

function signOffTarget(env: HookIo["env"]): { ok: true; url: string; token: string } | { ok: false; why: string } {
  const { ALM_URL: baseUrl, ALM_WORKSPACE: workspace, ALM_TOKEN: token, ALM_TENANT: tenant } = env;
  if (!baseUrl || !workspace || !token) return { ok: false, why: "ALM_URL, ALM_WORKSPACE and ALM_TOKEN are not all set" };
  const base = workspaceBase(baseUrl, workspace, tenant || undefined);
  return base.ok ? { ok: true, url: `${base.url}/sign-off`, token } : { ok: false, why: base.reason.replace(/\.$/, "") };
}

function covers(leaseKey: string, rel: string, opts: PathOptions): boolean {
  const pattern = parsePathKey(leaseKey, opts);
  const file = parseFilePath(rel, opts);
  return pattern.ok && file.ok && coversPath(pattern.pattern, file.segments);
}

function hookTimeout(text: string | undefined): number {
  const n = Number(text);
  return text && Number.isFinite(n) && n >= 100 && n <= 30_000 ? Math.round(n) : DEFAULT_TIMEOUT_MS;
}

/** One line per refusal the service can give the heartbeat, with the fix. */
function describeRefusal(status: number, code: string, workspace: string, tenant: string | undefined): string {
  const where = tenant ? `workspace ${workspace} of tenant ${tenant}` : `workspace ${workspace}`;
  if (status === 401) return `the lock service refused ALM_TOKEN for ${where} (unknown, revoked or expired, or issued for another workspace). Edits are blocked until an agent token works; run \`alm doctor\`.`;
  if (status === 403 && code === "tenant_suspended") return `tenant ${tenant} is suspended, so edits are blocked. Contact the service operator.`;
  if (status === 403) return "ALM_TOKEN is not an agent token (an admin token or the operator secret cannot hold leases). Use this agent's own token; run `alm doctor`.";
  if (status === 404) return `the lock service has no ${where} at that URL${tenant ? "" : " (a hosted deployment needs ALM_TENANT)"}. Run \`alm doctor\`.`;
  if (status === 429) return "the lock service is rate limiting this agent, so the edit is blocked. Retry shortly.";
  return `the lock service answered HTTP ${status}${code ? ` (${code})` : ""}, so the edit is blocked (fail closed). Run \`alm doctor\`.`;
}

/** The REST base for a workspace, as AlmClient builds it, or why the settings cannot form one. */
export function workspaceBase(baseUrl: string, workspace: string, tenant: string | undefined): { ok: true; url: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { ok: false, reason: `ALM_URL is not a URL (${baseUrl}). Set it to the service's origin, such as https://alm.example.workers.dev.` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: `ALM_URL must start with https:// (got ${url.protocol}).` };
  if (isDotName(workspace)) return { ok: false, reason: `ALM_WORKSPACE is not a workspace name (${workspace}).` };
  if (tenant && isDotName(tenant)) return { ok: false, reason: `ALM_TENANT is not a tenant id (${tenant}).` };
  const root = baseUrl.replace(/\/+$/, "");
  return {
    ok: true,
    url: tenant
      ? `${root}/v1/tenants/${encodeURIComponent(tenant)}/workspaces/${encodeURIComponent(workspace)}`
      : `${root}/v1/workspaces/${encodeURIComponent(workspace)}`,
  };
}

/**
 * The path of `file` relative to `root`, `/`-separated, or undefined when it is not inside root.
 * Accepts POSIX and Windows paths (Claude Code sends Windows paths with backslashes). A relative
 * `file` is taken from `cwd`. On Windows the drive and the root are compared without case, as the
 * file system does; the part below the root keeps its case, which the lease check compares.
 */
export function relativePath(root: string, file: string, cwd: string): string | undefined {
  const r = splitPath(root);
  const f = splitPath(file, splitPath(cwd));
  if (!r || !f) return undefined;
  if (r.windows !== f.windows) return undefined;
  const fold = (s: string) => (r.windows ? s.toLowerCase() : s);
  if (fold(r.anchor) !== fold(f.anchor) || f.parts.length <= r.parts.length) return undefined;
  for (let i = 0; i < r.parts.length; i++) if (fold(r.parts[i]) !== fold(f.parts[i])) return undefined;
  return f.parts.slice(r.parts.length).join("/");
}

interface SplitPath {
  windows: boolean;
  /** `/`, `c:` or `//server/share`. */
  anchor: string;
  parts: string[];
}

function splitPath(path: string, base?: SplitPath): SplitPath | undefined {
  const p = path.replace(/\\/g, "/");
  let windows: boolean;
  let anchor: string;
  let rest: string;
  const drive = /^([A-Za-z]:)(\/|$)/.exec(p);
  const unc = /^\/\/([^/]+\/[^/]+)(\/|$)/.exec(p);
  if (drive) {
    windows = true;
    anchor = drive[1];
    rest = p.slice(drive[0].length);
  } else if (unc) {
    windows = true;
    anchor = `//${unc[1]}`;
    rest = p.slice(unc[0].length);
  } else if (p.startsWith("/")) {
    windows = false;
    anchor = "/";
    rest = p.slice(1);
  } else {
    if (!base) return undefined;
    windows = base.windows;
    anchor = base.anchor;
    rest = [...base.parts, p].join("/");
  }
  const parts: string[] = [];
  for (const s of rest.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(s);
  }
  return { windows, anchor, parts };
}
