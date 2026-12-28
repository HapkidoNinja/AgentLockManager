import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/client/cli";
import { relativePath, runPreToolUseHook, runSessionEndHook, sendSignOff, SESSION_END_LIMIT_MS } from "../src/client/hook";

// docs/issues/082: the Claude Code PreToolUse hook. It exits 0 only when this agent holds a live
// exclusive lease covering the file, and 2 (block, reason on stderr) on everything else, including
// every service error, timeout and missing setting. The service here is a fake behind `fetch`.

const ROOT = "/work/repo";
const ENV = { ALM_URL: "https://alm.example.test", ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_agent", CLAUDE_PROJECT_DIR: ROOT };

type Lease = { id: string; key: string; mode: "exclusive" | "shared"; agentId: string; fencingToken: number; escalation?: { state: string } };
const lease = (key: string, mode: "exclusive" | "shared" = "exclusive", extra: Partial<Lease> = {}): Lease => ({ id: `l-${key}`, key, mode, agentId: "a1", fencingToken: 7, ...extra });

interface Fake {
  leases?: Lease[];
  /** Replaces the heartbeat reply. */
  reply?: () => Response | Promise<Response>;
  pathCase?: "sensitive" | "insensitive";
}

function fakeService(fake: Fake) {
  const calls: { method: string; url: string; auth: string | null }[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url, auth: new Headers(init?.headers).get("authorization") });
    if (url.endsWith("/heartbeat")) return fake.reply ? fake.reply() : Response.json(fake.leases ?? []);
    if (url.endsWith("/settings")) return Response.json({ pathCase: fake.pathCase ?? "sensitive", mergeGate: "off" });
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  return { fetch, calls };
}

describe("a file whose path has characters that people cannot see (issue 156)", () => {
  const edit = (file: string) => ({ tool_name: "Edit", tool_input: { file_path: `${ROOT}/${file}` }, cwd: ROOT });

  it("is let through under a folder lease, and never sends the agent to a key that the service refuses", async () => {
    expect((await hook(edit("src/a\u00ADb.ts"), { leases: [lease("path:src/")] })).code).toBe(0);
    for (const leases of [[], [lease("path:src/", "shared")]]) {
      const r = await hook(edit("src/x\u3164/a\u00ADb.ts"), { leases });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('no key can name it: its path has characters that people cannot see. Claim the folder instead (claim with key "path:src/"), mode exclusive');
    }
    expect((await hook(edit("a\u00ADb.ts"), {})).stderr).toContain("Rename the file, or claim a pattern that covers it.");
    expect((await hook(edit("src/❤️.ts"), {})).stderr).toContain('claim with key "path:src/❤️.ts"');
  });
});

async function hook(input: unknown, fake: Fake, env: Record<string, string | undefined> = ENV) {
  const service = fakeService(fake);
  const err: string[] = [];
  const code = await runPreToolUseHook({
    env,
    stdin: async () => (typeof input === "string" ? input : JSON.stringify(input)),
    stderr: (t) => void err.push(t),
    fetch: service.fetch,
  });
  return { code, stderr: err.join(""), calls: service.calls };
}

const edit = (file: string, tool = "Edit") => ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: file, old_string: "a", new_string: "b" }, cwd: ROOT });

describe("PreToolUse hook (fail closed)", () => {
  it("blocks an edit outside any lease, naming the key to claim", async () => {
    const r = await hook(edit(`${ROOT}/src/api/user.ts`), { leases: [lease("path:docs/")] });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Agent Lock Manager blocked Edit of src/api/user.ts: you hold no live lease covering "path:src/api/user.ts"');
    expect(r.stderr).toContain("path:docs/");
    expect(r.stderr).toContain('"path:src/api/"');
    // A file at the root gets no directory suggestion ("path:" alone is not a key).
    const top = await hook(edit(`${ROOT}/README.md`), { leases: [] });
    expect(top.stderr).toContain('Claim it first (claim with key "path:README.md"), mode exclusive');
  });

  it("lets an edit through under a held exclusive lease on the exact file, with one request and no output", async () => {
    const r = await hook(edit(`${ROOT}/src/api/user.ts`), { leases: [lease("path:src/api/user.ts")] });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.calls).toEqual([{ method: "POST", url: "https://alm.example.test/v1/workspaces/ws/heartbeat", auth: "Bearer alm_agent" }]);
  });

  it("lets an edit through under a held directory or glob lease (the service's path rules)", async () => {
    expect((await hook(edit(`${ROOT}/src/api/deep/user.ts`, "Write"), { leases: [lease("path:src/api/")] })).code).toBe(0);
    expect((await hook(edit(`${ROOT}/src/api/user.ts`), { leases: [lease("path:src/**/*.ts")] })).code).toBe(0);
    // `path:src/api` (no slash) is the entry only, not its contents.
    expect((await hook(edit(`${ROOT}/src/api/user.ts`), { leases: [lease("path:src/api")] })).code).toBe(2);
    // A sibling directory with a common prefix is not covered.
    expect((await hook(edit(`${ROOT}/src/apiv2/user.ts`), { leases: [lease("path:src/api/")] })).code).toBe(2);
  });

  it("compares in NFC, as the service does", async () => {
    const nfd = "path:docs/cafe\u0301.md";
    expect((await hook(edit(`${ROOT}/docs/caf\u00e9.md`), { leases: [lease(nfd)] })).code).toBe(0);
  });

  it("blocks under a shared lease: an edit is a write", async () => {
    const r = await hook(edit(`${ROOT}/src/a.ts`), { leases: [lease("path:src/", "shared")] });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("only a shared lease");
  });

  it("blocks an edit when the service is unreachable", async () => {
    const r = await hook(edit(`${ROOT}/src/a.ts`), {
      reply: () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }) });
      },
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("did not answer (ECONNREFUSED)");
    expect(r.stderr).toContain("fail closed");
  });

  it("blocks when the service does not answer before the hook's deadline", async () => {
    const started = Date.now();
    const r = await hook(edit(`${ROOT}/src/a.ts`), { reply: () => new Promise<Response>(() => {}) }, { ...ENV, ALM_HOOK_TIMEOUT: "200" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no answer within 200 ms");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("blocks on every refusal or error the service gives", async () => {
    const answer = (status: number, error: string) => () => Response.json({ error }, { status });
    const cases: [number, string, string][] = [
      [401, "unauthorized", "refused ALM_TOKEN"],
      [403, "forbidden", "not an agent token"],
      [403, "tenant_suspended", "suspended"],
      [404, "not_found", "ALM_TENANT"],
      [429, "rate_limited", "rate limiting"],
      [500, "internal", "HTTP 500"],
      [503, "unavailable", "HTTP 503"],
    ];
    for (const [status, error, text] of cases) {
      const r = await hook(edit(`${ROOT}/src/a.ts`), { reply: answer(status, error) });
      expect(r.code, `${status} ${error}`).toBe(2);
      expect(r.stderr).toContain(text);
    }
    const garbage = await hook(edit(`${ROOT}/src/a.ts`), { reply: () => new Response("<html>", { status: 200 }) });
    expect(garbage.code).toBe(2);
    const notList = await hook(edit(`${ROOT}/src/a.ts`), { reply: () => Response.json({ leases: [] }) });
    expect(notList.code).toBe(2);
  });

  it("blocks when a setting is missing, without calling the service", async () => {
    for (const name of ["ALM_URL", "ALM_WORKSPACE", "ALM_TOKEN"] as const) {
      const r = await hook(edit(`${ROOT}/src/a.ts`), { leases: [lease("path:src/")] }, { ...ENV, [name]: undefined });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`${name} is not set`);
      expect(r.calls).toHaveLength(0);
    }
    expect((await hook(edit(`${ROOT}/src/a.ts`), {}, { ...ENV, ALM_URL: "not a url" })).code).toBe(2);
  });

  it("blocks input it cannot read, and tools that name no file", async () => {
    expect((await hook("not json", {})).stderr).toContain("could not read the tool call");
    const bash = await hook({ tool_name: "Bash", tool_input: { command: "rm -rf src" }, cwd: ROOT }, { leases: [lease("path:src/")] });
    expect(bash.code).toBe(2);
    expect(bash.stderr).toContain("names no file");
  });

  it("checks NotebookEdit's notebook_path", async () => {
    const nb = { tool_name: "NotebookEdit", tool_input: { notebook_path: `${ROOT}/nb/a.ipynb`, new_source: "x" }, cwd: ROOT };
    expect((await hook(nb, { leases: [lease("path:nb/")] })).code).toBe(0);
    expect((await hook(nb, { leases: [] })).code).toBe(2);
  });

  it("blocks a file outside the project root unless ALM_HOOK_OUTSIDE=allow", async () => {
    const r = await hook(edit("/tmp/scratch.txt"), { leases: [lease("path:src/")] });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("outside the project root");
    expect((await hook(edit(`${ROOT}/../other/a.ts`), { leases: [] })).code).toBe(2);
    expect((await hook(edit("/tmp/scratch.txt"), {}, { ...ENV, ALM_HOOK_OUTSIDE: "allow" })).code).toBe(0);
  });

  it("prefers ALM_PROJECT_ROOT, then CLAUDE_PROJECT_DIR, then the input's cwd", async () => {
    const leases = [lease("path:a.ts")];
    expect((await hook(edit("/elsewhere/a.ts"), { leases }, { ...ENV, ALM_PROJECT_ROOT: "/elsewhere" })).code).toBe(0);
    const noDir = { ...ENV, CLAUDE_PROJECT_DIR: undefined };
    expect((await hook({ ...edit("/w/a.ts"), cwd: "/w" }, { leases }, noDir)).code).toBe(0);
  });

  it("uses the tenant's workspace path when ALM_TENANT is set", async () => {
    const r = await hook(edit(`${ROOT}/a.ts`), { leases: [lease("path:a.ts")] }, { ...ENV, ALM_TENANT: "acme" });
    expect(r.code).toBe(0);
    expect(r.calls[0].url).toBe("https://alm.example.test/v1/tenants/acme/workspaces/ws/heartbeat");
  });

  it("ignores case only in a case-insensitive workspace, asking the service which it is", async () => {
    const leases = [lease("path:SRC/")];
    const insensitive = await hook(edit(`${ROOT}/src/a.ts`), { leases, pathCase: "insensitive" });
    expect(insensitive.code).toBe(0);
    expect(insensitive.calls.map((c) => c.url.split("/").pop())).toEqual(["heartbeat", "settings"]);
    expect((await hook(edit(`${ROOT}/src/a.ts`), { leases, pathCase: "sensitive" })).code).toBe(2);
  });

  it("lets an edit through during this agent's active escalation, not a pending one", async () => {
    expect((await hook(edit(`${ROOT}/a.ts`), { leases: [lease("alm:escalation", "exclusive", { escalation: { state: "active" } })] })).code).toBe(0);
    expect((await hook(edit(`${ROOT}/a.ts`), { leases: [lease("alm:escalation", "exclusive", { escalation: { state: "pending" } })] })).code).toBe(2);
  });

  it("handles Windows paths with backslashes and any drive-letter case", async () => {
    const env = { ...ENV, CLAUDE_PROJECT_DIR: "C:\\Dev\\Repo" };
    const win = { tool_name: "Edit", tool_input: { file_path: "c:\\dev\\repo\\src\\a.ts" }, cwd: "C:\\Dev\\Repo" };
    expect((await hook(win, { leases: [lease("path:src/a.ts")] }, env)).code).toBe(0);
    expect((await hook(win, { leases: [lease("path:src/b.ts")] }, env)).code).toBe(2);
  });

  it("blocks on a workspace or tenant called '.' or '..', without calling the service", async () => {
    for (const env of [{ ...ENV, ALM_WORKSPACE: ".." }, { ...ENV, ALM_WORKSPACE: "." }, { ...ENV, ALM_TENANT: ".." }]) {
      const r = await hook(edit(`${ROOT}/a.ts`), { leases: [lease("path:a.ts")] }, env);
      expect(r.code).toBe(2);
      expect(r.calls).toEqual([]);
    }
  });

  it("runs through runCli, where a wrong subcommand also blocks", async () => {
    const err: string[] = [];
    const io = { env: ENV, stdout: () => undefined, stderr: (t: string) => void err.push(t), runCommand: async () => 0, stdin: async () => JSON.stringify(edit(`${ROOT}/a.ts`)), fetch: fakeService({ leases: [lease("path:a.ts")] }).fetch };
    expect(await runCli(["hook", "pretooluse"], io)).toBe(0);
    expect(await runCli(["hook", "posttooluse"], io)).toBe(2);
    expect(await runCli(["hook"], io)).toBe(2);
  });
});

// docs/issues/148. The opposite of the hook above: whatever happens, it lets the session end, at once and with exit 0.
describe("SessionEnd hook (always lets go)", () => {
  async function end(input: unknown, env: Record<string, string | undefined> = ENV, over: Partial<Parameters<typeof runSessionEndHook>[0]> = {}) {
    let started = 0;
    const err: string[] = [];
    const code = await runSessionEndHook({
      env,
      stdin: async () => (typeof input === "string" ? input : JSON.stringify(input)),
      stderr: (t) => void err.push(t),
      startSender: async () => void started++,
      ...over,
    });
    return { code, stderr: err.join(""), started };
  }
  const ending = (reason?: string) => ({ hook_event_name: "SessionEnd", reason, cwd: ROOT });
  const oneLine = (text: string) => expect(text).toMatch(/^Agent Lock Manager did not sign this agent off: [^\n]+\.\n$/);

  it("starts one sender, and says nothing", async () => {
    for (const reason of ["other", "logout", "prompt_input_exit", "something_new", undefined]) expect(await end(ending(reason))).toEqual({ code: 0, stderr: "", started: 1 });
  });

  it("does nothing when the same window works on: after /clear, and when another session is opened", async () => {
    for (const reason of ["clear", "resume"]) expect(await end(ending(reason))).toEqual({ code: 0, stderr: "", started: 0 });
  });

  it("does nothing on another event, on input it cannot read, or without settings, and says so in one line", async () => {
    const cases: [unknown, Record<string, string | undefined>][] = [
      [{ hook_event_name: "Stop" }, ENV], [{}, ENV], ["null", ENV], ["not json", ENV], ["", ENV],
      [ending("other"), {}], [ending("other"), { ...ENV, ALM_TOKEN: undefined }], [ending("other"), { ...ENV, ALM_WORKSPACE: ".." }], [ending("other"), { ...ENV, ALM_URL: "nonsense" }],
    ];
    for (const [input, env] of cases) {
      const r = await end(input, env);
      expect([r.code, r.started]).toEqual([0, 0]);
      oneLine(r.stderr);
      expect(r.stderr).not.toContain("alm_agent");
    }
  });

  it("exits 0 when the sender cannot be started, and when stdin never comes", async () => {
    const failed = await end(ending("other"), ENV, { startSender: () => Promise.reject(new Error("spawn EAGAIN")) });
    expect(failed).toEqual({ code: 0, stderr: "Agent Lock Manager did not sign this agent off: spawn EAGAIN.\n", started: 0 });

    vi.useFakeTimers();
    try {
      let done = false;
      const run = end(undefined, ENV, { stdin: () => new Promise<never>(() => {}) }).finally(() => (done = true));
      await vi.advanceTimersByTimeAsync(SESSION_END_LIMIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await run).toEqual({ code: 0, stderr: "Agent Lock Manager did not sign this agent off: Claude Code's input did not arrive within 1000 ms.\n", started: 0 });
      expect(SESSION_END_LIMIT_MS).toBeLessThan(1_500); // Claude Code's own limit when the hook sets none
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends one request that names no lease, whatever the answer", async () => {
    const answers: (() => Response | Promise<Response>)[] = [
      () => Response.json({ status: "signed_off", signedOffAt: 1, released: [] }),
      () => Response.json({ status: "holding", leases: [lease("path:a.ts")] }),
      () => Response.json({ error: "unauthorized" }, { status: 401 }),
      () => new Response("busy", { status: 503 }),
      () => Promise.reject(new Error("connect ECONNREFUSED")),
    ];
    for (const answer of answers) {
      const calls: { url: string; init?: RequestInit }[] = [];
      await sendSignOff(ENV, async (url, init) => (calls.push({ url, init }), answer()));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url: "https://alm.example.test/v1/workspaces/ws/sign-off", init: { method: "POST", body: "{}", headers: { authorization: "Bearer alm_agent" } } });
    }
    const urls: string[] = [];
    const note = async (url: string) => (urls.push(url), answers[0]());
    await sendSignOff({ ...ENV, ALM_TENANT: "acme" }, note);
    await sendSignOff({ ...ENV, ALM_TOKEN: undefined }, note);
    expect(urls).toEqual([expect.stringContaining("/acme/")]);
  });

  it("runs through runCli, exiting 0 even when called wrongly", async () => {
    const err: string[] = [];
    let started = 0;
    const io = { env: ENV, stdout: () => undefined, stderr: (t: string) => void err.push(t), runCommand: async () => 0, stdin: async () => JSON.stringify(ending("other")), startSender: async () => void started++ };
    expect(await runCli(["hook", "sessionend"], io)).toBe(0);
    expect([err, started]).toEqual([[], 1]);
    expect(await runCli(["hook", "sessionend", "--now"], { ...io, stdin: undefined })).toBe(0);
    expect(await runCli(["hook", "sessionend"], { ...io, startSender: undefined })).toBe(0);
    expect([err.length, started]).toEqual([2, 1]);
  });
});

describe("relativePath", () => {
  it("relativizes POSIX, Windows and UNC paths, and refuses what lies outside", () => {
    expect(relativePath("/r", "/r/a/b.ts", "/r")).toBe("a/b.ts");
    expect(relativePath("/r/", "/r/./a/../b.ts", "/r")).toBe("b.ts");
    expect(relativePath("/r", "a/b.ts", "/r/sub")).toBe("sub/a/b.ts");
    expect(relativePath("/r", "/r", "/r")).toBeUndefined();
    expect(relativePath("/r", "/rx/a.ts", "/r")).toBeUndefined();
    expect(relativePath("/r", "/r/../x/a.ts", "/r")).toBeUndefined();
    expect(relativePath("C:\\R", "c:\\r\\Src\\A.ts", "C:\\R")).toBe("Src/A.ts");
    expect(relativePath("C:\\R", "D:\\R\\a.ts", "C:\\R")).toBeUndefined();
    expect(relativePath("\\\\srv\\share\\r", "\\\\srv\\share\\r\\a.ts", "\\\\srv\\share\\r")).toBe("a.ts");
    expect(relativePath("/r", "C:\\r\\a.ts", "/r")).toBeUndefined();
    // POSIX compares case exactly.
    expect(relativePath("/R", "/r/a.ts", "/R")).toBeUndefined();
  });
});
