// A fake GitHub REST API for merge check tests (docs/issues/007). It runs in Node and in
// workerd: WebCrypto and Response only.
//
// It checks what the real API would: the App JWT's RS256 signature, issuer and lifetime on
// the token exchange, and the installation token on every other call. It serves pull
// requests and their files from memory, and records every check run posted.

import type { PullFile } from "../src/github/api";

export const FAKE_API_URL = "https://github-api.test";

export interface RecordedCheckRun {
  repo: string;
  id: number;
  body: {
    name: string;
    head_sha: string;
    status: string;
    conclusion: "success" | "failure";
    details_url?: string;
    external_id?: string;
    output: { title: string; summary: string; text?: string };
  };
}

export interface TokenRequest {
  installationId: number;
  body: { repository_ids?: number[]; permissions?: Record<string, string> };
  claims: { iat: number; exp: number; iss: string | number };
}

function pemToDer(pem: string, label: string): Uint8Array {
  const m = pem.match(new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`));
  if (!m) throw new Error(`not a ${label} PEM`);
  return Uint8Array.from(atob(m[1].replace(/\s+/g, "")), (c) => c.charCodeAt(0));
}

function derToPem(der: Uint8Array, label: string): string {
  let s = "";
  for (const b of der) s += String.fromCharCode(b);
  const b64 = btoa(s).replace(/.{64}/g, "$&\n");
  return `-----BEGIN ${label}-----\n${b64}${b64.endsWith("\n") ? "" : "\n"}-----END ${label}-----\n`;
}

/** Reads a DER length at `i`; returns [length, index of the content]. */
function derLen(d: Uint8Array, i: number): [number, number] {
  const first = d[i];
  if (first < 0x80) return [first, i + 1];
  const n = first & 0x7f;
  let len = 0;
  for (let k = 0; k < n; k++) len = len * 256 + d[i + 1 + k];
  return [len, i + 1 + n];
}

/** The RSAPrivateKey (PKCS#1) inside a PrivateKeyInfo (PKCS#8). The inverse of what app-auth.ts does. */
export function pkcs8ToPkcs1(pkcs8: Uint8Array): Uint8Array {
  let [, i] = derLen(pkcs8, 1); // outer SEQUENCE
  i += 3; // INTEGER 0
  const [algLen, algStart] = derLen(pkcs8, i + 1); // AlgorithmIdentifier
  i = algStart + algLen;
  if (pkcs8[i] !== 0x04) throw new Error("expected OCTET STRING");
  const [keyLen, keyStart] = derLen(pkcs8, i + 1);
  return pkcs8.slice(keyStart, keyStart + keyLen);
}

/** A fresh RSA key pair as PEM: the private key as PKCS#1 (as GitHub issues it) and PKCS#8, the public key as SPKI. */
export async function generateAppKeys(): Promise<{ pkcs1: string; pkcs8: string; spki: string }> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  return { pkcs1: derToPem(pkcs8ToPkcs1(pkcs8), "RSA PRIVATE KEY"), pkcs8: derToPem(pkcs8, "PRIVATE KEY"), spki: derToPem(spki, "PUBLIC KEY") };
}

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

export class FakeGitHub {
  readonly checkRuns: RecordedCheckRun[] = [];
  readonly tokenRequests: TokenRequest[] = [];
  readonly calls: { method: string; path: string }[] = [];
  /** What GET /app/installations lists. */
  readonly installations: { id: number; account: { login: string }; suspended_at: string | null }[] = [];
  private readonly repos = new Map<number, { id: number; full_name: string }[]>();
  private readonly pulls = new Map<string, { pull: unknown; files: PullFile[] }>();
  private readonly failures: { method: string; pattern: RegExp; status: number; times: number }[] = [];
  private nextId = 1000;
  private publicKey?: Promise<CryptoKey>;

  constructor(private readonly opts: { appId: string; publicKeyPem: string; now?: () => number; apiUrl?: string }) {}

  /** Serves GET pulls/:n and pulls/:n/files for a repository. */
  setPull(repo: string, number: number, pull: unknown, files: PullFile[]): void {
    this.pulls.set(`${repo}#${number}`, { pull, files });
  }

  /** An installation and the repositories it can access, for the listing endpoints a resync reads. */
  setInstallation(id: number, repos: { id: number; full_name: string }[], suspended = false): void {
    const at = this.installations.findIndex((i) => i.id === id);
    if (at >= 0) this.installations.splice(at, 1);
    this.installations.push({ id, account: { login: "example-org" }, suspended_at: suspended ? "2026-12-19T09:00:00Z" : null });
    this.repos.set(id, repos);
  }

  /** Makes the next `times` matching calls fail with `status`. */
  failNext(method: string, pattern: RegExp, status: number, times = 1): void {
    this.failures.push({ method, pattern, status, times });
  }

  /** Check runs posted for one head SHA, oldest first. */
  runsFor(sha: string): RecordedCheckRun[] {
    return this.checkRuns.filter((r) => r.body.head_sha === sha);
  }

  latest(): RecordedCheckRun | undefined {
    return this.checkRuns[this.checkRuns.length - 1];
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const base = new URL(this.opts.apiUrl ?? FAKE_API_URL);
    if (url.origin !== base.origin) throw new Error(`fake GitHub: unexpected request to ${url.origin}`);
    const path = url.pathname;
    this.calls.push({ method: request.method, path: `${path}${url.search}` });

    const failure = this.failures.find((f) => f.method === request.method && f.pattern.test(path) && f.times > 0);
    if (failure) {
      failure.times--;
      return json({ message: "Injected failure" }, failure.status);
    }
    for (const h of ["user-agent", "x-github-api-version"]) {
      if (!request.headers.get(h)) return json({ message: `missing ${h}` }, 400);
    }
    const auth = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";

    let m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (m && request.method === "POST") {
      const claims = await this.verifyJwt(auth);
      if (!claims) return json({ message: "A JSON web token could not be decoded" }, 401);
      const body = (await request.json()) as TokenRequest["body"];
      this.tokenRequests.push({ installationId: Number(m[1]), body, claims });
      return json({ token: `ghs_fake_${m[1]}`, expires_at: "2099-01-01T00:00:00Z" }, 201);
    }

    const page = <T>(items: T[]): T[] => {
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      const n = Number(url.searchParams.get("page") ?? 1);
      return items.slice((n - 1) * perPage, n * perPage);
    };
    if (path === "/app/installations" && request.method === "GET") {
      if (!(await this.verifyJwt(auth))) return json({ message: "A JSON web token could not be decoded" }, 401);
      return json(page(this.installations));
    }

    if (!/^ghs_fake_\d+$/.test(auth)) return json({ message: "Bad credentials" }, 401);

    if (path === "/installation/repositories" && request.method === "GET") {
      const repos = this.repos.get(Number(auth.slice("ghs_fake_".length))) ?? [];
      return json({ total_count: repos.length, repositories: page(repos) });
    }

    m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!m) return json({ message: "Not Found" }, 404);
    const repo = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    const rest = m[3];

    if (rest === "check-runs" && request.method === "POST") {
      const body = (await request.json()) as RecordedCheckRun["body"];
      if (!body.name || !/^[0-9a-f]{40}$/.test(body.head_sha)) return json({ message: "Validation Failed" }, 422);
      const id = this.nextId++;
      this.checkRuns.push({ repo, id, body });
      return json({ id, name: body.name, head_sha: body.head_sha, conclusion: body.conclusion }, 201);
    }

    if (rest === "pulls" && request.method === "GET") {
      // The list endpoint leaves out changed_files, as GitHub's does.
      const open = [...this.pulls]
        .filter(([key, e]) => key.startsWith(`${repo}#`) && (e.pull as { state?: string }).state === "open")
        .map(([, e]) => ({ ...(e.pull as object), changed_files: undefined }));
      return json(page(open));
    }

    m = rest.match(/^pulls\/(\d+)(\/files)?$/);
    if (m && request.method === "GET") {
      const entry = this.pulls.get(`${repo}#${m[1]}`);
      if (!entry) return json({ message: "Not Found" }, 404);
      if (!m[2]) return json(entry.pull);
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      const page = Number(url.searchParams.get("page") ?? 1);
      // GitHub stops at 3,000 files whatever the pull request holds.
      const listed = entry.files.slice(0, 3000);
      return json(listed.slice((page - 1) * perPage, page * perPage));
    }
    return json({ message: "Not Found" }, 404);
  };

  private async verifyJwt(jwt: string): Promise<TokenRequest["claims"] | undefined> {
    const parts = jwt.split(".");
    if (parts.length !== 3) return undefined;
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    if (header.alg !== "RS256") return undefined;
    this.publicKey ??= crypto.subtle.importKey("spki", pemToDer(this.opts.publicKeyPem, "PUBLIC KEY"), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", await this.publicKey, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return undefined;
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]))) as TokenRequest["claims"];
    const now = Math.floor((this.opts.now ?? Date.now)() / 1000);
    if (String(claims.iss) !== this.opts.appId) return undefined;
    if (!(claims.iat <= now && claims.exp > now && claims.exp - claims.iat <= 600)) return undefined;
    return claims;
  }
}
