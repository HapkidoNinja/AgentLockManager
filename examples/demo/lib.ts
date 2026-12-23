// Logic for the issue 008 demo harness: three agents on two machines (docs/demo.md).
//
// Pure and runtime-agnostic: no Node or Cloudflare imports, so the unit tests run it in Node and
// the runtime-operator tests run it against the real Worker in workerd. The Node entry point is
// alm-demo.ts. Like the CLI, this is a thin client: it calls the HTTP routes and holds no
// coordination rules. The service decides every outcome; the verifiers below only read the
// ledger the service wrote and say whether a beat happened.
//
// Secrets: the operator secret is passed in by the caller and only ever sent as a bearer header.
// Nothing here prints or returns it.

import { AlmClient, type LedgerEvent, type ResourceSpec } from "../../src/client/client.ts";
import { WORKSPACE_NAME } from "../../src/core/names.ts";

/** The repository's workspace: the merge check maps owner/repo to `<owner>.<repo>`. */
export const DEFAULT_WORKSPACE = "HapkidoNinja.AgentLockManager";
/** The CLI runs its TypeScript sources directly, which needs Node 22.18 or newer. */
export const MIN_NODE = { major: 22, minor: 18 } as const;

/** A committed file the merge check beat edits. Everything the demo locks by path lies under it. */
export const SANDBOX_DIR = "examples/demo/sandbox/";
export const SANDBOX_FILE = `${SANDBOX_DIR}notes.md`;

export type Machine = "machine-1" | "machine-2";
export interface DemoAgentSpec {
  name: string;
  machine: Machine;
}

/** Two agents on the laptop (machine 1), one on a second machine. */
export const AGENTS: readonly DemoAgentSpec[] = [
  { name: "laptop-alpha", machine: "machine-1" },
  { name: "laptop-bravo", machine: "machine-1" },
  { name: "cloud-charlie", machine: "machine-2" },
];

/**
 * Resources setup defines. Ranked ones first. Path keys need no definition and all have rank 0
 * (before the ranked ones); the demo's are defined only so the dashboard gives them a row.
 */
export const RESOURCES: readonly ResourceSpec[] = [
  { key: `path:${SANDBOX_DIR}`, rank: 0, description: "demo: the sandbox folder" },
  { key: `path:${SANDBOX_DIR}**/*.md`, rank: 0, description: "demo: Markdown files in the sandbox" },
  { key: `path:${SANDBOX_FILE}`, rank: 0, description: "demo: the file the merge check beat edits" },
  { key: "migrations", rank: 10, description: "demo: database migrations" },
  { key: "db:schema", rank: 20, description: "demo: schema changes" },
  { key: "deploy:staging", rank: 30, description: "demo: staging deploy slot" },
];

// ----- Node version -----

/** True for `v22.18.0` and newer. Older or unparsable versions are refused. */
export function meetsNodeRequirement(version: string): boolean {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > MIN_NODE.major || (major === MIN_NODE.major && minor >= MIN_NODE.minor);
}

// ----- Arguments -----

const VALUE_FLAGS = new Set(["url", "workspace", "github", "agent", "ids", "ttl", "purpose", "wait", "probe-url", "prefix", "port"]);
const BOOLEAN_FLAGS = new Set(["force"]);

export interface DemoArgs {
  positional: string[];
  flags: { [name: string]: string | undefined; force?: string };
}

/** `--name value`, `--name=value` and `--force`. Unknown flags are refused, not ignored. */
export function parseArgs(argv: string[]): DemoArgs {
  const out: DemoArgs = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      out.positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    if (BOOLEAN_FLAGS.has(name)) out.flags[name] = "true";
    else if (VALUE_FLAGS.has(name)) {
      const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) throw new Error(`--${name} needs a value.`);
      out.flags[name] = value;
    } else throw new Error(`Unknown option --${name}.`);
  }
  return out;
}

// ----- Local demo state (ids only; tokens live in separate files) -----

export interface DemoAgent extends DemoAgentSpec {
  id: string;
}

/** What setup records on the operator's machine, outside the repository. Contains no secrets. */
export interface DemoState {
  url: string;
  workspace: string;
  github: string;
  agents: DemoAgent[];
  /** The id (not the secret) of the admin token setup minted, so retire can revoke it. Absent on machine 2. */
  adminTokenId?: string;
}

const ID = /^[A-Za-z0-9._-]{1,128}$/;
/** GitHub logins: letters, digits and single hyphens; bot accounts end in `[bot]`. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

export function checkWorkspace(workspace: string): string {
  if (!WORKSPACE_NAME.test(workspace)) throw new Error(`Not a workspace name: ${JSON.stringify(workspace)}.`);
  return workspace;
}

export function checkGithubLogin(login: string): string {
  if (!GITHUB_LOGIN.test(login)) throw new Error(`Not a GitHub login: ${JSON.stringify(login)}.`);
  return login;
}

export function checkUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Not a URL: ${JSON.stringify(url)}.`);
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) {
    throw new Error("The service URL must be https (http only for localhost), so tokens never travel in clear text.");
  }
  return parsed.origin;
}

/** Parses and validates a state file. Throws on anything unexpected rather than guessing. */
export function parseState(text: string): DemoState {
  const data = JSON.parse(text) as Partial<DemoState>;
  if (!data || typeof data !== "object") throw new Error("Demo state is not an object.");
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const state: DemoState = {
    url: checkUrl(String(data.url)),
    workspace: checkWorkspace(String(data.workspace)),
    github: checkGithubLogin(String(data.github)),
    agents: agents.map((a) => {
      const spec = AGENTS.find((s) => s.name === a?.name);
      if (!spec || typeof a.id !== "string" || !ID.test(a.id)) throw new Error(`Bad agent entry in demo state: ${JSON.stringify(a)}.`);
      return { name: spec.name, machine: spec.machine, id: a.id };
    }),
  };
  if (state.agents.length === 0) throw new Error("Demo state lists no agents.");
  if (data.adminTokenId !== undefined) {
    if (typeof data.adminTokenId !== "string" || !ID.test(data.adminTokenId)) throw new Error("Bad adminTokenId in demo state.");
    state.adminTokenId = data.adminTokenId;
  }
  return state;
}

export function findAgent(state: DemoState, name: string): DemoAgent {
  const agent = state.agents.find((a) => a.name === name);
  if (!agent) throw new Error(`Unknown demo agent ${JSON.stringify(name)}. Known: ${state.agents.map((a) => a.name).join(", ")}.`);
  return agent;
}

/** Where the state and token files live: ALM_DEMO_HOME, else %LOCALAPPDATA%, else ~/.alm-demo. One folder per workspace. */
export function stateDir(env: Record<string, string | undefined>, workspace: string, sep = "/"): string {
  const base = env.ALM_DEMO_HOME || (env.LOCALAPPDATA ? `${env.LOCALAPPDATA}${sep}agent-lock-manager-demo` : `${env.HOME || env.USERPROFILE || "."}${sep}.alm-demo`);
  return `${base}${sep}${checkWorkspace(workspace)}`;
}

// ----- Setup -----

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface SetupInput {
  url: string;
  workspace: string;
  github: string;
  /** The deployment's API_TOKEN. Sent only as a bearer header. */
  operatorToken: string;
  fetch?: FetchFn;
  log?: (line: string) => void;
}

export interface SetupResult {
  state: DemoState;
  /** Secrets to store, each shown once by the service. Never print these. */
  adminToken: string;
  agentTokens: Record<string, string>;
}

/**
 * Mints a workspace admin token with the operator secret, defines the ranked resources and
 * registers the three agents, each bound to the GitHub login that opens the demo's pull requests
 * (meta.github), so the merge check recognises the agent a pull request names.
 */
export async function runSetup(input: SetupInput): Promise<SetupResult> {
  const url = checkUrl(input.url);
  const workspace = checkWorkspace(input.workspace);
  const github = checkGithubLogin(input.github);
  if (!input.operatorToken) throw new Error("The operator token is empty.");
  const log = input.log ?? (() => {});

  const admin = await mintToken({ url, workspace, token: input.operatorToken, fetch: input.fetch, body: { role: "admin", label: "demo admin" } });
  log(`minted a workspace admin token (id ${admin.id})`);
  const client = new AlmClient({ baseUrl: url, workspace, token: admin.token, fetch: input.fetch });
  for (const spec of RESOURCES) {
    await client.defineResource(spec);
    log(`defined ${spec.key} (rank ${spec.rank})`);
  }
  const agents: DemoAgent[] = [];
  const agentTokens: Record<string, string> = {};
  for (const spec of AGENTS) {
    const reg = await client.registerAgent({ name: spec.name, meta: { github, machine: spec.machine }, label: `demo ${spec.machine}` });
    agents.push({ ...spec, id: reg.id });
    agentTokens[spec.name] = reg.token;
    log(`registered ${spec.name} (${spec.machine}) as ${reg.id}, bound to GitHub login ${github}`);
  }
  return { state: { url, workspace, github, agents, adminTokenId: admin.id }, adminToken: admin.token, agentTokens };
}

/**
 * Issues another token for an existing agent (POST tokens, role agent). Used on machine 2, so that
 * no secret has to be copied between machines: the operator secret is typed in again there.
 */
export async function mintAgentToken(input: { url: string; workspace: string; operatorToken: string; agentId: string; label: string; fetch?: FetchFn }): Promise<string> {
  if (!ID.test(input.agentId)) throw new Error(`Not an agent id: ${JSON.stringify(input.agentId)}.`);
  const minted = await mintToken({
    url: checkUrl(input.url),
    workspace: checkWorkspace(input.workspace),
    token: input.operatorToken,
    fetch: input.fetch,
    body: { role: "agent", agentId: input.agentId, label: input.label },
  });
  return minted.token;
}

/**
 * Ends the demo's credentials: revokes each demo agent (all its tokens and leases), then the admin
 * token setup minted. Run with that admin token. Returns what was done, one line each.
 */
export async function runRetire(input: { state: DemoState; adminToken: string; fetch?: FetchFn }): Promise<string[]> {
  const client = new AlmClient({ baseUrl: input.state.url, workspace: input.state.workspace, token: input.adminToken, fetch: input.fetch });
  const done: string[] = [];
  for (const a of input.state.agents) {
    await client.revoke({ agentId: a.id });
    done.push(`revoked agent ${a.name} (${a.id}): its tokens and leases`);
  }
  if (input.state.adminTokenId) {
    await client.revoke({ tokenId: input.state.adminTokenId });
    done.push(`revoked the demo admin token (${input.state.adminTokenId})`);
  }
  return done;
}

async function mintToken(input: { url: string; workspace: string; token: string; fetch?: FetchFn; body: Record<string, string> }): Promise<{ token: string; id: string }> {
  const fetchFn = input.fetch ?? ((i: string, init?: RequestInit) => fetch(i, init));
  const res = await fetchFn(`${input.url}/v1/workspaces/${encodeURIComponent(input.workspace)}/tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input.body),
  });
  const text = await res.text();
  let data: { token?: unknown; id?: unknown; error?: unknown; message?: unknown } = {};
  try {
    data = JSON.parse(text);
  } catch {
    // reported below
  }
  if (!res.ok || typeof data.token !== "string" || typeof data.id !== "string") {
    // The reply never echoes the bearer secret, so it is safe to show its error code.
    const code = typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
    const hint = res.status === 401 ? " Is the operator token (API_TOKEN) right?" : "";
    throw new Error(`Could not mint ${input.body.role === "admin" ? "the admin" : "an agent"} token: ${code}.${hint}`);
  }
  return { token: data.token, id: data.id };
}

// ----- Ledger reading and beat verification -----

/** Reads the whole ledger, 500 events at a time. */
export async function readLedger(client: Pick<AlmClient, "ledger">, maxPages = 200): Promise<LedgerEvent[]> {
  const all: LedgerEvent[] = [];
  let since = 0;
  for (let page = 0; page < maxPages; page++) {
    const batch = await client.ledger(since);
    all.push(...batch);
    if (batch.length < 500) break;
    since = batch[batch.length - 1].seq ?? since;
  }
  return all;
}

export interface BeatReport {
  ok: boolean;
  /** One line per finding, in plain words. */
  summary: string;
  /** The ledger rows that show the beat, oldest first. */
  excerpt: LedgerEvent[];
}

const fail = (summary: string, excerpt: LedgerEvent[] = []): BeatReport => ({ ok: false, summary, excerpt });

const latest = (events: LedgerEvent[], pred: (e: LedgerEvent) => boolean): LedgerEvent | undefined => {
  for (let i = events.length - 1; i >= 0; i--) if (pred(events[i])) return events[i];
  return undefined;
};
const before = (events: LedgerEvent[], e: LedgerEvent) => events.slice(0, events.indexOf(e));
const after = (events: LedgerEvent[], e: LedgerEvent) => events.slice(events.indexOf(e) + 1);
const isPath = (key: string | undefined) => !!key && key.startsWith("path:");

/** Beat 1: the most recent rank refusal, with the claims the refused agent held at the time. */
export function verifyRankRefusal(events: LedgerEvent[]): BeatReport {
  const denied = latest(events, (e) => e.event === "claim_denied" && (e.detail ?? "").startsWith("rank_violation"));
  if (!denied) return fail("No rank refusal (claim_denied rank_violation) in the ledger yet.");
  const grants = before(events, denied).filter((e) => e.event === "claim_granted" && e.agentId === denied.agentId).slice(-3);
  return { ok: true, summary: `${denied.agentId} was refused ${denied.key}: ${denied.detail}.`, excerpt: [...grants, denied] };
}

/** Beat 2: the most recent conflict on a path key, with the other agent's grant that caused it. */
export function verifyPathConflict(events: LedgerEvent[]): BeatReport {
  const denied = latest(events, (e) => e.event === "claim_denied" && e.detail === "conflict" && isPath(e.key));
  if (!denied) return fail("No conflict on a path key (claim_denied conflict) in the ledger yet.");
  const holder = latest(before(events, denied), (e) => e.event === "claim_granted" && isPath(e.key) && e.agentId !== denied.agentId);
  const excerpt = holder ? [holder, denied] : [denied];
  const by = holder ? ` while ${holder.agentId} held ${holder.key}` : "";
  return { ok: true, summary: `${denied.agentId} was refused ${denied.key}${by}.`, excerpt };
}

/**
 * Beats 3 and 4: a lease on a key lapsed (an `expire` row, written by the alarm or by the next
 * claim's sweep) and a later grant on the key, or on an overlapping path key, has a higher token.
 * For path keys, `key` may be any key under the prefix given.
 */
export function verifyExpiryRegrant(events: LedgerEvent[], key: string): BeatReport {
  const matches = (k: string | undefined) => !!k && (k === key || (key.endsWith("/") && k.startsWith(key)));
  for (let i = events.length - 1; i >= 0; i--) {
    const expire = events[i];
    if (expire.event !== "expire" || !matches(expire.key)) continue;
    const regrant = after(events, expire).find((e) => e.event === "claim_granted" && matches(e.key));
    if (!regrant) continue;
    const grant = latest(before(events, expire), (e) => e.event === "claim_granted" && e.leaseId === expire.leaseId);
    const oldToken = expire.fencingToken ?? grant?.fencingToken ?? 0;
    const newToken = regrant.fencingToken ?? 0;
    const excerpt = [grant, expire, regrant].filter((e): e is LedgerEvent => !!e);
    if (newToken <= oldToken) return fail(`The new token ${newToken} is not higher than ${oldToken}.`, excerpt);
    return {
      ok: true,
      summary: `${expire.agentId}'s lease on ${expire.key} (token ${oldToken}) expired; ${regrant.agentId} was granted ${regrant.key} with token ${newToken}.`,
      excerpt,
    };
  }
  return fail(`No expired lease on ${key} followed by a new grant in the ledger yet.`);
}

/** Beat 5: a takeover on the key, with the refused attempts before it and the stale grant it replaced. */
export function verifyTakeover(events: LedgerEvent[], key: string): BeatReport {
  const taken = latest(events, (e) => e.event === "takeover" && e.key === key);
  if (!taken) {
    const denied = latest(events, (e) => e.event === "takeover_denied" && e.key === key);
    return fail(denied ? `Takeover of ${key} was refused (${denied.detail}). Wait until the heartbeat is stale, then retry with the probe.` : `No takeover of ${key} in the ledger yet.`, denied ? [denied] : []);
  }
  const earlier = before(events, taken);
  const grant = latest(earlier, (e) => e.event === "claim_granted" && e.key === key);
  const denials = earlier.filter((e) => e.event === "takeover_denied" && e.key === key && (!grant || (e.seq ?? 0) > (grant.seq ?? 0))).slice(-3);
  const excerpt = [grant, ...denials, taken].filter((e): e is LedgerEvent => !!e);
  if (grant && (taken.fencingToken ?? 0) <= (grant.fencingToken ?? 0)) return fail("The takeover's token is not higher than the stale grant's.", excerpt);
  return { ok: true, summary: `${taken.agentId} took over ${key} (${taken.detail}) with token ${taken.fencingToken}.`, excerpt };
}

/** Beat 6 leaves its verdict on GitHub. The ledger shows the lease that blocked and its release. */
export function verifyMergeCheckLease(events: LedgerEvent[], key: string): BeatReport {
  const grant = latest(events, (e) => e.event === "claim_granted" && e.key === key);
  if (!grant) return fail(`No lease on ${key} in the ledger yet.`);
  const end = after(events, grant).find((e) => e.leaseId === grant.leaseId && (e.event === "release" || e.event === "expire" || e.event === "takeover"));
  const excerpt = end ? [grant, end] : [grant];
  return {
    ok: true,
    summary: end
      ? `${grant.agentId}'s lease on ${key} ended (${end.event}); the check should pass once the pull request's agent claims the file again and declares its new token.`
      : `${grant.agentId} holds ${key}; the check on a pull request changing it should fail.`,
    excerpt,
  };
}

/**
 * Beat 5's last step (#34): after the takeover of `takenKey`, the same agent asks to take over a
 * lease on `lowerKey`, ranked before it, and is refused with rank_violation. Added to the takeover
 * report when present; its absence is noted, not failed, since the takeover is the beat.
 */
export function withTakeoverRanking(report: BeatReport, events: LedgerEvent[], takenKey: string, lowerKey: string): BeatReport {
  if (!report.ok) return report;
  const taken = latest(events, (e) => e.event === "takeover" && e.key === takenKey);
  if (!taken) return report;
  const refused = after(events, taken).find(
    (e) => e.event === "takeover_denied" && e.key === lowerKey && e.agentId === taken.agentId && (e.detail ?? "").startsWith("rank_violation"),
  );
  if (!refused) return { ...report, summary: `${report.summary} (no rank_violation refusal of a takeover of ${lowerKey} yet.)` };
  return { ok: true, summary: `${report.summary} Holding it, ${taken.agentId} was refused ${lowerKey}: ${refused.detail}.`, excerpt: [...report.excerpt, refused] };
}

/**
 * Beat 5's optional part 3 (#16): with the demo probe configured for `key`, a takeover the probe
 * called busy is refused whatever the client asserted, then granted once the probe says free.
 * Added to the report when present; it is optional, so its absence changes nothing.
 */
export function withServerProbe(report: BeatReport, events: LedgerEvent[], key: string): BeatReport {
  if (!report.ok) return report;
  const taken = latest(events, (e) => e.event === "takeover" && e.key === key && e.probe?.source === "server");
  const busy = latest(taken ? before(events, taken) : events, (e) => e.event === "takeover_denied" && e.key === key && e.probe?.source === "server" && e.probe.verdict === "busy");
  if (!busy && !taken) return report;
  const parts = [busy ? `The service's probe said ${key} was busy, so ${busy.agentId} was refused.` : "", taken ? `Once it said free, ${taken.agentId} took over ${key} with token ${taken.fencingToken}.` : ""];
  return { ok: true, summary: `${report.summary} ${parts.filter(Boolean).join(" ")}`, excerpt: [...report.excerpt, ...[busy, taken].filter((e): e is LedgerEvent => !!e)] };
}

export const BEATS = ["1", "2", "3", "4", "5", "6"] as const;
export type Beat = (typeof BEATS)[number];

export function verifyBeat(beat: Beat, events: LedgerEvent[]): BeatReport {
  switch (beat) {
    case "1":
      return verifyRankRefusal(events);
    case "2":
      return verifyPathConflict(events);
    case "3":
      return verifyExpiryRegrant(events, `path:${SANDBOX_DIR}`);
    case "4":
      return verifyExpiryRegrant(events, "migrations");
    case "5":
      return withServerProbe(withTakeoverRanking(verifyTakeover(events, "deploy:staging"), events, "deploy:staging", "db:schema"), events, "db:schema");
    case "6":
      return verifyMergeCheckLease(events, `path:${SANDBOX_FILE}`);
  }
}

/**
 * One ledger row as a line of text. Agent ids become names from the demo state. Details can hold
 * agent-written text (a purpose), so they are printed as a JSON string: quoted, controls escaped,
 * data rather than anything to act on.
 */
export function formatEvent(e: LedgerEvent, names: Record<string, string> = {}): string {
  const time = new Date(e.ts).toISOString().slice(11, 19);
  const who = e.agentId ? (names[e.agentId] ?? e.agentId) : "-";
  const parts = [`#${e.seq ?? "?"}`, `${time}Z`, e.event.padEnd(15), who.padEnd(13), e.key ?? "-"];
  if (e.fencingToken !== undefined) parts.push(`token=${e.fencingToken}`);
  if (e.detail) parts.push(`detail=${JSON.stringify(e.detail)}`);
  if (e.probe) parts.push(`probe=${describeProbe(e.probe)}`);
  return parts.join("  ");
}

/** How a takeover's "resource is free" was established (#16), from fields the service controls. */
function describeProbe(p: NonNullable<LedgerEvent["probe"]>): string {
  if (p.source === "client") return p.confirmed ? "client-asserted" : "client:not-confirmed";
  return `server:${p.verdict}(${p.latencyMs}ms)`;
}

export function namesOf(state: DemoState): Record<string, string> {
  return Object.fromEntries(state.agents.map((a) => [a.id, a.name]));
}

/** Replaces agent ids in a summary with names, for reading aloud. */
export function withNames(text: string, names: Record<string, string>): string {
  let out = text;
  for (const [id, name] of Object.entries(names)) out = out.split(id).join(name);
  return out;
}

// ----- Beat 6: the pull request -----

export interface MergeCheckPlan {
  branch: string;
  title: string;
  body: string;
  /** PowerShell lines for the owner to run from a clone of the repository. */
  commands: string[];
  /** Once the blocking lease has ended, in the agent's window: claim the file again and declare the new token. */
  revalidate: string[];
  cleanup: string[];
}

/**
 * The pull request for the merge check beat, opened as `agent`. It names the agent twice (branch
 * `alm/<id>/...` and an `ALM-Agent:` line, which agree) and edits SANDBOX_FILE. Opening it is
 * the owner's step: this only produces the commands.
 *
 * The agent has leased the file before (beat 3), and another agent since, so its pull request passes
 * only with a new token (docs/issues/129).
 */
export function mergeCheckPlan(state: DemoState, agentName: string, stamp: string): MergeCheckPlan {
  const agent = findAgent(state, agentName);
  if (!/^[0-9A-Za-z-]{1,40}$/.test(stamp)) throw new Error("The stamp must be letters, digits and hyphens.");
  const branch = `alm/${agent.id}/demo-merge-check-${stamp}`;
  const title = `Demo: merge check (${stamp}), do not merge`;
  const body = [
    "Demo of the Agent Lock Manager merge check (docs/demo.md, beat 6). Close without merging.",
    "",
    `ALM-Agent: ${agent.id}`,
  ].join("\n");
  const file = SANDBOX_FILE.replace(/\//g, "\\");
  return {
    branch,
    title,
    body,
    commands: [
      "git fetch origin",
      `git switch -c ${branch} origin/main`,
      `Add-Content -Path ${file} -Value "- ${stamp}: edited by ${agent.name} for the merge check demo."`,
      `git commit -am "Demo: edit sandbox notes (${stamp})"`,
      `git push -u origin ${branch}`,
      `gh pr create --base main --head ${branch} --title "${title}" --body "${body.split("\n").join("`n")}"`,
      "git switch main",
    ],
    revalidate: [
      `$t = ((alm claim path:${SANDBOX_FILE} --ttl 10m --purpose "demo: revalidate the pull request" | Out-String) | ConvertFrom-Json).lease.fencingToken`,
      `gh pr edit ${branch} --body "${[...body.split("\n"), `ALM-Fence: path:${SANDBOX_FILE} $t`].join("`n")}"`,
      "alm-demo release-mine",
    ],
    cleanup: [`gh pr close ${branch} --delete-branch`],
  };
}

// ----- Beat 5, part 3: the service's own probe (#16) -----

/**
 * Points a probe for `prefix` at the demo probe's public URL (admin token). The workspace's probe
 * secret is returned only when it is issued, so if this machine does not hold it yet
 * (`haveSecret` false) and the workspace already had one, a new secret is issued. The caller
 * stores it outside the repository; nothing here prints it.
 */
export async function setupProbe(opts: {
  url: string;
  workspace: string;
  adminToken: string;
  probeUrl: string;
  prefix: string;
  haveSecret: boolean;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ host: string; secret?: string; rotated: boolean }> {
  const admin = new AlmClient({ baseUrl: opts.url, workspace: opts.workspace, token: opts.adminToken, fetch: opts.fetch });
  const defined = await admin.defineProbe({ prefix: opts.prefix, url: opts.probeUrl, timeoutMs: 5000, retries: 1 });
  if (defined.secret) return { host: defined.probe.host, secret: defined.secret, rotated: false };
  if (opts.haveSecret) return { host: defined.probe.host, rotated: false };
  return { host: defined.probe.host, secret: (await admin.rotateProbeSecret()).secret, rotated: true };
}
