// A minimal GitHub REST client for the merge check: installation tokens, pull requests,
// their files, and check runs. Only REST, never GraphQL. `fetch` is injectable so tests
// can stand in a fake GitHub API.

import { createAppJwt, importAppPrivateKey } from "./app-auth";

export const DEFAULT_API_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "agent-lock-manager";
/** GitHub's pull request files endpoint lists at most 3,000 files, 100 per page. */
export const MAX_LISTED_FILES = 3000;
const PAGE = 100;
const TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface GitHubAppConfig {
  /** App ID or Client ID (GITHUB_APP_ID). */
  appId: string;
  /** PEM private key (GITHUB_APP_PRIVATE_KEY). */
  privateKey: string;
  /** API base URL (GITHUB_API_URL). Defaults to https://api.github.com. */
  apiUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
}

export class GitHubApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "GitHubApiError";
  }
}

/** The parts of a pull request the merge check reads (REST and webhook payloads share this shape). */
export interface PullRequestData {
  number: number;
  state: string;
  body?: string | null;
  changed_files?: number;
  user?: { login?: string } | null;
  head: { ref: string; sha: string };
}

export interface PullFile {
  filename: string;
  previous_filename?: string;
  status?: string;
}

export interface CheckRunOutput {
  title: string;
  summary: string;
  text?: string;
}

export interface CheckRunRequest {
  name: string;
  head_sha: string;
  status: "completed";
  conclusion: "success" | "failure";
  details_url?: string;
  external_id?: string;
  output: CheckRunOutput;
}

function repoPath(fullName: string): string {
  const [owner, name, ...rest] = fullName.split("/");
  if (!owner || !name || rest.length) throw new Error(`Bad repository name '${fullName}'.`);
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export class GitHubClient {
  private readonly apiUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private key?: Promise<CryptoKey>;

  constructor(private readonly config: GitHubAppConfig) {
    this.apiUrl = (config.apiUrl || DEFAULT_API_URL).replace(/\/+$/, "");
    // Late-bound, so a fetch stubbed after construction (tests) is still used.
    this.fetchFn = config.fetch ?? ((input, init) => fetch(input, init));
    this.now = config.now ?? Date.now;
  }

  private async request<T>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${auth}`,
      "user-agent": USER_AGENT,
      "x-github-api-version": API_VERSION,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(`${this.apiUrl}/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = String((JSON.parse(text) as { message?: unknown }).message ?? message);
      } catch {
        // Not JSON: keep the text.
      }
      throw new GitHubApiError(res.status, `GitHub ${method} ${path.split("?")[0]}: ${res.status} ${message}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /**
   * An installation access token limited to one repository and to the two permissions the
   * check uses. It expires after an hour; callers use it for one sync and drop it.
   */
  async installationToken(installationId: number, repositoryId: number): Promise<string> {
    this.key ??= importAppPrivateKey(this.config.privateKey);
    const jwt = await createAppJwt(this.config.appId, await this.key, this.now());
    const res = await this.request<{ token?: string }>("POST", `app/installations/${installationId}/access_tokens`, jwt, {
      repository_ids: [repositoryId],
      permissions: { checks: "write", pull_requests: "read" },
    });
    if (!res.token) throw new GitHubApiError(502, "GitHub returned no installation token.");
    return res.token;
  }

  async getPull(token: string, repo: string, number: number): Promise<PullRequestData> {
    return this.request<PullRequestData>("GET", `${repoPath(repo)}/pulls/${number}`, token);
  }

  /** Every file the pull request changes, as GitHub lists them (at most 3,000). */
  async listPullFiles(token: string, repo: string, number: number): Promise<PullFile[]> {
    const files: PullFile[] = [];
    for (let page = 1; page <= MAX_LISTED_FILES / PAGE; page++) {
      const batch = await this.request<PullFile[]>("GET", `${repoPath(repo)}/pulls/${number}/files?per_page=${PAGE}&page=${page}`, token);
      if (!Array.isArray(batch)) throw new GitHubApiError(502, "GitHub returned a malformed file list.");
      files.push(...batch);
      if (batch.length < PAGE) break;
    }
    return files;
  }

  async createCheckRun(token: string, repo: string, run: CheckRunRequest): Promise<{ id: number }> {
    return this.request<{ id: number }>("POST", `${repoPath(repo)}/check-runs`, token, run);
  }
}
