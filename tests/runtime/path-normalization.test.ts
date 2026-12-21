import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { SqlStore } from "../../src/do/sql-store";
import { GitHubWatcher } from "../../src/github/watcher";
import worker from "../../src/index";

// Runs in the "runtime" project: open mode, through the Worker and a real Durable Object.
// Path keys are compared in NFC, and case-folded when the workspace is set to insensitive
// (docs/issues/037).

const ORIGIN = "https://example.test";
const NFC = "caf\u00e9";
const NFD = "cafe\u0301";
let counter = 0;

async function call(ws: string, method: string, path: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/v1/workspaces/${ws}/${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, body: (await res.json()) as any };
}

async function setup() {
  const ws = `paths-037-${++counter}`;
  const a = (await call(ws, "POST", "agents", { name: "a" })).body;
  const b = (await call(ws, "POST", "agents", { name: "b" })).body;
  return { ws, a, b };
}

describe("path normalization through the Worker", () => {
  it("NFC and NFD spellings are one path; the lease keeps the spelling it was claimed with", async () => {
    const { ws, a, b } = await setup();
    const held = await call(ws, "POST", "claim", { agentId: a.id, key: `path:docs/${NFD}/`, nonce: "1" });
    expect(held.body.status).toBe("granted");
    expect(held.body.lease.key).toBe(`path:docs/${NFD}/`);
    const denied = await call(ws, "POST", "claim", { agentId: b.id, key: `path:docs/${NFC}/menu.md`, nonce: "2" });
    expect(denied.body.status).toBe("conflict");
    expect(denied.body.holders[0].key).toBe(`path:docs/${NFD}/`);
    const holders = await call(ws, "GET", `holders?key=${encodeURIComponent(`path:docs/${NFC}/x`)}`);
    expect(holders.body.map((l: any) => l.id)).toEqual([held.body.lease.id]);
    const fence = await call(ws, "POST", "fence", { key: `path:docs/${NFC}/menu.md`, fencingToken: held.body.lease.fencingToken });
    expect(fence.body.valid).toBe(true);
    expect((await call(ws, "POST", "release", { agentId: a.id, leaseId: held.body.lease.id })).body).toEqual({ released: true });
    expect((await call(ws, "POST", "claim", { agentId: b.id, key: `path:docs/${NFC}/menu.md`, nonce: "3" })).body.status).toBe("granted");
  });

  it("case is sensitive by default and folded once the workspace is set to insensitive", async () => {
    const { ws, a, b } = await setup();
    expect((await call(ws, "GET", "settings")).body).toMatchObject({ pathCase: "sensitive", mergeGate: "off" });
    const upper = await call(ws, "POST", "claim", { agentId: a.id, key: "path:src/Api.ts", nonce: "1" });
    expect(upper.body.status).toBe("granted");
    const lower = await call(ws, "POST", "claim", { agentId: b.id, key: "path:src/api.ts", nonce: "2" });
    expect(lower.body.status).toBe("granted");

    // Both leases would name one file, so the change is refused and nothing changes.
    const refused = await call(ws, "POST", "settings", { pathCase: "insensitive" });
    expect(refused.status).toBe(200);
    expect(refused.body).toEqual({ status: "refused", reason: "lease_conflict", pathCase: "sensitive", keys: ["path:src/Api.ts", "path:src/api.ts"] });
    expect((await call(ws, "POST", "settings", { pathCase: "loud" })).body).toMatchObject({ error: "invalid_input", field: "pathCase" });

    await call(ws, "POST", "release", { agentId: b.id, leaseId: lower.body.lease.id });
    expect((await call(ws, "POST", "settings", { pathCase: "insensitive" })).body).toEqual({ status: "updated", pathCase: "insensitive" });
    expect((await call(ws, "GET", "settings")).body).toMatchObject({ pathCase: "insensitive", mergeGate: "off" });
    expect((await call(ws, "POST", "claim", { agentId: b.id, key: "path:SRC/api.TS", nonce: "3" })).body.status).toBe("conflict");
    expect((await call(ws, "POST", "claim", { agentId: b.id, key: "path:src/*.ts", nonce: "4" })).body.status).toBe("conflict");
    const fence = await call(ws, "POST", "fence", { key: "path:SRC/API.TS", fencingToken: upper.body.lease.fencingToken });
    expect(fence.body.valid).toBe(true);
    const ledger = (await call(ws, "GET", "ledger")).body as any[];
    expect(ledger.filter((e) => e.event === "settings_changed").map((e) => e.detail)).toEqual(["pathCase: sensitive -> insensitive"]);
  });
});

describe("merge check file names stored before normalization", () => {
  it("are rewritten in NFC once, when the watcher starts", async () => {
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`paths-037-watch-${++counter}`));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      // As an earlier version left it: rows in NFD, and no 'paths_nfc' flag.
      sql.exec("DELETE FROM github_meta WHERE name = 'paths_nfc'");
      sql.exec("INSERT INTO github_pull_files (repo_id, number, path) VALUES (1, 7, ?), (1, 7, 'src/a.ts')", `docs/${NFD}.md`);
      const engine = new CoordinationEngine(new SqlStore(state.storage));
      new GitHubWatcher(state.storage, engine, {});
      const paths = () => (sql.exec("SELECT path FROM github_pull_files WHERE repo_id = 1 AND number = 7 ORDER BY path").toArray() as { path: string }[]).map((r) => r.path);
      expect(paths()).toEqual([`docs/${NFC}.md`, "src/a.ts"]);
      // The flag is set, so a later start leaves rows alone.
      sql.exec("INSERT INTO github_pull_files (repo_id, number, path) VALUES (1, 8, ?)", `x/${NFD}`);
      new GitHubWatcher(state.storage, engine, {});
      expect(sql.exec("SELECT path FROM github_pull_files WHERE number = 8").toArray()).toEqual([{ path: `x/${NFD}` }]);
    });
  });
});
