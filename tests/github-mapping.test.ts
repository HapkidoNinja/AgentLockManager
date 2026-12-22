import { describe, expect, it } from "vitest";
import { agentClaim, changedPaths, derivedWorkspace, fenceClaims, pullFacts, workspaceFor } from "../src/github/mapping";
import { fixture, HEAD_SHA } from "./github-fixtures";

// How a pull request names its agent and fences, and which workspace it is checked against
// (docs/issues/007, docs/github-app.md).

describe("agentClaim", () => {
  it("reads the agent from a branch named alm/<agent id>[/...]", () => {
    expect(agentClaim("alm/0f6c-uuid/api-client", null)).toEqual({ source: "branch", agentId: "0f6c-uuid" });
    expect(agentClaim("alm/agent.7/deep/topic", "")).toEqual({ source: "branch", agentId: "agent.7" });
    expect(agentClaim("alm/agent_7", undefined)).toEqual({ source: "branch", agentId: "agent_7" });
  });

  it("reads the agent from an ALM-Agent line in the description", () => {
    expect(agentClaim("feature/x", "Does things.\n\nALM-Agent: agent-9\n")).toEqual({ source: "trailer", agentId: "agent-9" });
    expect(agentClaim("feature/x", "alm-agent:agent-9")).toEqual({ source: "trailer", agentId: "agent-9" });
    expect(agentClaim("feature/x", "  ALM-Agent:   agent-9   ")).toEqual({ source: "trailer", agentId: "agent-9" });
  });

  it("uses no agent when none is named or the names disagree", () => {
    expect(agentClaim("feature/x", "no trailer here")).toEqual({ source: "none" });
    expect(agentClaim("almost/x", null)).toEqual({ source: "none" });
    expect(agentClaim("alm/", null)).toEqual({ source: "none" });
    expect(agentClaim("feature/x", "ALM-Agent: has spaces in it")).toEqual({ source: "none" });
    expect(agentClaim("feature/x", "text ALM-Agent: agent-9 inline")).toEqual({ source: "none" });
    expect(agentClaim("alm/a/x", "ALM-Agent: a")).toEqual({ source: "branch", agentId: "a" });
    expect(agentClaim("alm/a/x", "ALM-Agent: b")).toEqual({ source: "ambiguous", candidates: ["a", "b"] });
    expect(agentClaim("feature/x", "ALM-Agent: a\nALM-Agent: b")).toEqual({ source: "ambiguous", candidates: ["a", "b"] });
  });
});

describe("fenceClaims", () => {
  it("reads ALM-Fence lines as a key and an integer token", () => {
    const body = "Summary\n\nALM-Fence: path:src/api/ 42\nalm-fence: migrations 7\nALM-Fence: path:src/api/ 42\n";
    expect(fenceClaims(body)).toEqual([
      { key: "path:src/api/", fencingToken: 42 },
      { key: "migrations", fencingToken: 7 },
    ]);
  });

  it("ignores malformed lines and caps the count", () => {
    expect(fenceClaims("ALM-Fence: path:src/\nALM-Fence: path:src/ -1\nALM-Fence: path:src/ 1.5\nALM-Fence: a b 3")).toEqual([]);
    expect(fenceClaims(null)).toEqual([]);
    const many = Array.from({ length: 150 }, (_, i) => `ALM-Fence: k${i} ${i}`).join("\n");
    expect(fenceClaims(many)).toHaveLength(100);
  });
});

describe("pullFacts", () => {
  it("takes what the check needs from a webhook's pull request", () => {
    const pull = fixture("pull_request.opened", "agent-a").pull_request;
    expect(pullFacts(pull)).toEqual({
      number: 7,
      state: "open",
      headSha: HEAD_SHA,
      headRef: "alm/agent-a/api-client",
      author: "agent-a-bot[bot]",
      changedFiles: 3,
      agent: { source: "branch", agentId: "agent-a" },
      fences: [],
    });
  });

  it("does the same from the REST API's pull request", () => {
    expect(pullFacts(fixture("pulls.get", "agent-a"))).toMatchObject({ number: 7, headSha: HEAD_SHA, agent: { agentId: "agent-a" } });
  });
});

describe("changedPaths", () => {
  it("includes the old name of a renamed file, once", () => {
    expect(changedPaths(fixture("pulls.files"))).toEqual(["src/api/client.ts", "src/api/retry.ts", "docs/api.md", "docs/client.md"]);
    expect(changedPaths([{ filename: "a" }, { filename: "b", previous_filename: "a" }])).toEqual(["a", "b"]);
  });
});

describe("workspaceFor", () => {
  it("defaults to <owner>.<repo>", () => {
    expect(workspaceFor("example-org/example-repo", undefined)).toEqual({ ok: true, workspace: "example-org.example-repo" });
    expect(workspaceFor("Org/Repo.js", "  ")).toEqual({ ok: true, workspace: "Org.Repo.js" });
  });

  it("uses GITHUB_WORKSPACES when set, and then checks only the repositories listed", () => {
    const config = JSON.stringify({ "Example-Org/Example-Repo": "team-ws", "other/repo": "other-ws" });
    expect(workspaceFor("example-org/example-repo", config)).toEqual({ ok: true, workspace: "team-ws" });
    expect(workspaceFor("unlisted/repo", config)).toEqual({ ok: true });
  });

  it("reports a broken GITHUB_WORKSPACES instead of guessing", () => {
    expect(workspaceFor("a/b", "{not json").ok).toBe(false);
    expect(workspaceFor("a/b", '["a/b"]').ok).toBe(false);
    expect(workspaceFor("a/b", '{"a/b": "bad name!"}').ok).toBe(false);
    expect(workspaceFor("a/b", '{"a/b": 3}').ok).toBe(false);
  });

  it("never yields '.' or '..', from a repository's name or from GITHUB_WORKSPACES", () => {
    for (const fullName of ["/", "./", "/.", "..", "."]) {
      expect(derivedWorkspace(fullName), fullName).toBeUndefined();
      expect(workspaceFor(fullName, undefined), fullName).toEqual({ ok: true });
    }
    for (const ws of [".", "..", "%2e%2e"]) expect(workspaceFor("a/b", JSON.stringify({ "a/b": ws })).ok, ws).toBe(false);
    expect(derivedWorkspace("owner/.github")).toBe("owner..github");
  });
});
