// Pure mapping from GitHub's view of a pull request to the merge check's inputs
// (docs/issues/007, docs/github-app.md). No I/O and no Cloudflare imports, so unit tests
// run it in Node.
//
// The pull request's text (branch name, description) is data. Only the exact lines and
// patterns below are read from it, and only as identifiers and numbers; nothing in it is
// ever followed as an instruction (design rule 9).

import { WORKSPACE_NAME } from "../core/names";
import type { PullFile, PullRequestData } from "./api";

/** The check run's name. Branch protection requires it by this name. */
export const CHECK_NAME = "Agent Lock Manager";

/** Branches named `alm/<agent id>` or `alm/<agent id>/<anything>` belong to that agent. */
const BRANCH = /^alm\/([A-Za-z0-9._-]{1,128})(?:\/.*)?$/s;
/** A description line `ALM-Agent: <agent id>` names the agent. */
const AGENT_TRAILER = /^[ \t]*ALM-Agent:[ \t]*(\S+)[ \t]*$/gim;
const FENCE_TRAILER = "alm-fence:";
/** Digits a token may have, so it stays an exact number. */
const MAX_TOKEN_DIGITS = 15;
const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_FENCES = 100;

/** Where the pull request's agent came from. */
export type AgentClaim =
  | { source: "none" }
  | { source: "branch" | "trailer"; agentId: string }
  /** The branch and the description (or two description lines) name different agents. Neither is used. */
  | { source: "ambiguous"; candidates: string[] };

/** A pull request, as the check needs it. */
export interface PullFacts {
  number: number;
  state: string;
  headSha: string;
  headRef: string;
  /** The author's login, as GitHub authenticated it. */
  author: string;
  /** GitHub's count of changed files, to tell whether the file list is complete. */
  changedFiles?: number;
  agent: AgentClaim;
  fences: { key: string; fencingToken: number }[];
}

/** Identifies a pull request for API calls. */
export interface PullRef {
  /** The workspace whose leases the pull request is checked against. */
  workspace: string;
  repoId: number;
  /** owner/name, for API paths. */
  repo: string;
  number: number;
  installationId: number;
}

export function agentClaim(headRef: string, body: string | null | undefined): AgentClaim {
  const named = new Map<string, "branch" | "trailer">();
  const branch = headRef.match(BRANCH)?.[1];
  if (branch) named.set(branch, "branch");
  for (const m of (body ?? "").matchAll(AGENT_TRAILER)) {
    if (AGENT_ID.test(m[1]) && !named.has(m[1])) named.set(m[1], "trailer");
  }
  if (named.size === 0) return { source: "none" };
  if (named.size > 1) return { source: "ambiguous", candidates: [...named.keys()] };
  const [[agentId, source]] = [...named];
  return { source, agentId };
}

/**
 * One description line `ALM-Fence: <lease key> <fencing token>`: the token is the last number on the line, and the key is
 * all that comes before it, so it may contain spaces. Anything else is not a fence. Reads each character a fixed number of times.
 */
function fenceLine(line: string): { key: string; fencingToken: number } | undefined {
  const text = line.trim();
  if (text.slice(0, FENCE_TRAILER.length).toLowerCase() !== FENCE_TRAILER) return undefined;
  let start = text.length;
  while (start > 0 && text[start - 1] >= "0" && text[start - 1] <= "9") start--;
  const digits = text.length - start;
  if (digits === 0 || digits > MAX_TOKEN_DIGITS || (text[start - 1] !== " " && text[start - 1] !== "\t")) return undefined;
  const key = text.slice(FENCE_TRAILER.length, start).trim();
  return key === "" ? undefined : { key, fencingToken: Number(text.slice(start)) };
}

export function fenceClaims(body: string | null | undefined): { key: string; fencingToken: number }[] {
  const out: { key: string; fencingToken: number }[] = [];
  const seen = new Set<string>();
  for (const line of (body ?? "").split(/[\r\n]/)) {
    const fence = fenceLine(line);
    if (!fence) continue;
    const id = `${fence.key}\u0000${fence.fencingToken}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(fence);
    if (out.length === MAX_FENCES) break;
  }
  return out;
}

export function pullFacts(pull: PullRequestData): PullFacts {
  return {
    number: pull.number,
    state: pull.state,
    headSha: pull.head.sha,
    headRef: pull.head.ref,
    author: pull.user?.login ?? "",
    changedFiles: typeof pull.changed_files === "number" ? pull.changed_files : undefined,
    agent: agentClaim(pull.head.ref, pull.body),
    fences: fenceClaims(pull.body),
  };
}

/** Every path a change touches: each file, and the old name of a renamed or copied file. */
export function changedPaths(files: PullFile[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    if (f.filename) out.add(f.filename);
    if (f.previous_filename) out.add(f.previous_filename);
  }
  return [...out];
}

/** The workspace name a repository gets when nothing maps it: "<owner>.<repo>", or undefined if that is not a valid name. */
export function derivedWorkspace(fullName: string): string | undefined {
  const derived = fullName.replace("/", ".");
  return WORKSPACE_NAME.test(derived) ? derived : undefined;
}

export type WorkspaceMapping = { ok: true; workspace?: string } | { ok: false; error: string };

/**
 * The workspace a repository's pull requests are checked against. GITHUB_WORKSPACES, when
 * set, is a JSON object from "owner/repo" to workspace, and only those repositories are
 * checked. Unset, every repository uses the workspace "<owner>.<repo>".
 */
export function workspaceFor(fullName: string, config: string | undefined): WorkspaceMapping {
  if (config === undefined || config.trim() === "") {
    const derived = derivedWorkspace(fullName);
    return derived !== undefined ? { ok: true, workspace: derived } : { ok: true };
  }
  let map: unknown;
  try {
    map = JSON.parse(config);
  } catch {
    return { ok: false, error: "GITHUB_WORKSPACES is not valid JSON." };
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    return { ok: false, error: 'GITHUB_WORKSPACES must be a JSON object like {"owner/repo": "workspace"}.' };
  }
  const wanted = fullName.toLowerCase();
  for (const [repo, ws] of Object.entries(map as Record<string, unknown>)) {
    if (repo.toLowerCase() !== wanted) continue;
    if (typeof ws !== "string" || !WORKSPACE_NAME.test(ws)) return { ok: false, error: `GITHUB_WORKSPACES has an invalid workspace for ${repo}.` };
    return { ok: true, workspace: ws };
  }
  return { ok: true };
}
