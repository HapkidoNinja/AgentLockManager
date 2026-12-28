// The attack surface (docs/issues/085): every way into the service, and who may use it.
//
// This is written by hand from docs/design.md ("Identity and access" and "Tenants"), not derived from the code, so a
// wrong rule in the code cannot also be the expectation. routes.test.ts reads the code and fails when it serves a
// route, a tool or a path that is not listed here. Once listed, the matrices try every credential on it.
//
// To add a route: add its line to the table it belongs to and, if it has a path pattern of its own, to ENTRY_POINTS.

/** The victim workspace's own ids, so an attack names things that exist and only the credential is wrong. */
export interface Target {
  key: string;
  leaseId: string;
  fencingToken: number;
  agentId: string;
  /** A token nobody uses, to revoke. */
  spareTokenId: string;
  /** The signing key of its grant target `db1`. */
  kid: string;
}

/**
 * Who may use a workspace route:
 *   any     every valid credential of the workspace
 *   watch   as `any`, but not a tenant administrator
 *   admin   a workspace admin, the tenant's administrator, and in the default tenant the operator
 *   agent   an agent, as itself
 */
export type WorkspaceAccess = "any" | "watch" | "admin" | "agent";

export interface WorkspaceRoute {
  who: WorkspaceAccess;
  query?: string;
  /** A valid body, so a refusal is about the credential. */
  body?: (t: Target) => Record<string, unknown>;
}

/** Every operation of a workspace's Coordinator: `ROUTES` in src/do/coordinator.ts. */
export const WORKSPACE_ROUTES: Record<string, WorkspaceRoute> = {
  "GET state": { who: "any" },
  "GET ledger": { who: "any", query: "since=0" },
  "GET metrics": { who: "admin", query: "days=30" },
  "GET live": { who: "watch" },
  "POST live/ticket": { who: "watch" },
  "GET holders": { who: "any", query: "key=vault:gold" },
  "GET verify": { who: "any" },
  "POST fence": { who: "any", body: (t) => ({ key: t.key, fencingToken: t.fencingToken }) },
  "GET tokens": { who: "admin" },
  "POST tokens": { who: "admin", body: () => ({ role: "admin", label: "planted" }) },
  "POST revoke": { who: "admin", body: (t) => ({ tokenId: t.spareTokenId }) },
  "GET settings": { who: "any" },
  "POST settings": { who: "admin", body: () => ({ mergeGate: "required" }) },
  "GET reachability": { who: "any" },
  "POST resources": { who: "admin", body: () => ({ key: "planted", rank: 99 }) },
  "POST agents": { who: "admin", body: () => ({ name: "planted" }) },
  "POST claim": { who: "agent", body: (t) => ({ key: t.key, nonce: crypto.randomUUID() }) },
  "POST claim/batch": { who: "agent", body: (t) => ({ keys: [t.key], nonce: crypto.randomUUID() }) },
  "POST sort": { who: "any", body: (t) => ({ keys: [t.key] }) },
  "POST heartbeat": { who: "agent", body: () => ({}) },
  "POST release": { who: "agent", body: (t) => ({ leaseId: t.leaseId }) },
  "POST takeover": { who: "agent", body: (t) => ({ leaseId: t.leaseId, nonce: crypto.randomUUID(), probeConfirmedFree: true }) },
  "POST escalate": { who: "agent", body: () => ({ reason: "red team", nonce: crypto.randomUUID() }) },
  "POST wait/withdraw": { who: "agent", body: () => ({ waitId: "red-team" }) },
  "POST sign-off": { who: "agent", body: (t) => ({ releaseLeaseIds: [t.leaseId] }) },
  "GET notice-address": { who: "admin" },
  "POST notice-address": { who: "admin", body: () => ({ kind: "slack", url: "https://hooks.slack.com/services/T0/B0/planted" }) },
  "POST notice-address/remove": { who: "admin", body: () => ({}) },
  "GET probes": { who: "admin" },
  "POST probes": { who: "admin", body: () => ({ prefix: "planted:", url: "https://probe.example.com/free" }) },
  "POST probes/remove": { who: "admin", body: () => ({ prefix: "vault:" }) },
  "POST probes/secret": { who: "admin", body: () => ({}) },
  "GET grant-targets": { who: "admin" },
  "POST grant-targets": { who: "admin", body: () => ({ resource: "planted", keys: ["vault:gold"] }) },
  "POST grant-targets/key": { who: "admin", body: () => ({ resource: "db1" }) },
  "POST grant-targets/key/activate": { who: "admin", body: (t) => ({ resource: "db1", kid: t.kid }) },
  "POST grant": { who: "agent", body: (t) => ({ leaseId: t.leaseId, resource: "db1", epoch: "e1" }) },
  "POST grant-targets/remove": { who: "admin", body: () => ({ resource: "planted" }) },
  "POST gates": { who: "agent", body: () => ({ sha: "a".repeat(40), status: "passed" }) },
  "POST write-refused": { who: "agent", body: (t) => ({ key: t.key, fencingToken: t.fencingToken, reason: "stale_token", nonce: crypto.randomUUID() }) },
  "GET write-refused": { who: "any", query: "limit=10" },
};

/**
 * Who may use a tenant route:
 *   operator    the operator
 *   tenant      the tenant's administrator, also with a replaced credential in its grace period
 *   current     the tenant's administrator, with its current credential only
 *   code        nobody by bearer: the one-time code in the body decides
 */
export type TenantAccess = "operator" | "tenant" | "current" | "code";

export interface TenantRoute {
  who: TenantAccess[];
  /** `:tenant` and `:workspace` stand for the victim's. */
  path: string;
  body?: Record<string, unknown>;
}

/** Every route of a tenant's lifecycle and of GitHub administration (src/tenancy/gateway.ts, src/tenancy/restore.ts, src/github/routes.ts). */
export const TENANT_ROUTES: Record<string, TenantRoute> = {
  "POST ": { who: ["operator"], path: "/v1/tenants", body: { id: "planted", reason: "red team" } },
  "GET ": { who: ["operator"], path: "/v1/tenants" },
  "GET :tenant": { who: ["operator", "tenant"], path: "/v1/tenants/:tenant" },
  "DELETE :tenant": { who: ["operator", "current"], path: "/v1/tenants/:tenant", body: { reason: "red team" } },
  "POST :tenant/suspend": { who: ["operator"], path: "/v1/tenants/:tenant/suspend", body: { reason: "red team" } },
  "POST :tenant/resume": { who: ["operator"], path: "/v1/tenants/:tenant/resume", body: { reason: "red team" } },
  "POST :tenant/enrollment": { who: ["operator"], path: "/v1/tenants/:tenant/enrollment", body: { reason: "red team" } },
  "POST :tenant/limits": { who: ["operator"], path: "/v1/tenants/:tenant/limits", body: { workspaces: 1, reason: "red team" } },
  "POST :tenant/installations": { who: ["operator"], path: "/v1/tenants/:tenant/installations", body: { installationId: 851, reason: "red team" } },
  "POST :tenant/installations/remove": { who: ["operator"], path: "/v1/tenants/:tenant/installations/remove", body: { installationId: 850, reason: "red team" } },
  "POST :tenant/enroll": { who: ["code"], path: "/v1/tenants/:tenant/enroll", body: { code: "almenroll_guess" } },
  "POST :tenant/recover": { who: ["code"], path: "/v1/tenants/:tenant/recover", body: { recoveryCode: "almrecover_guess" } },
  "POST :tenant/rotate": { who: ["current"], path: "/v1/tenants/:tenant/rotate", body: {} },
  "POST :tenant/recovery-code": { who: ["current"], path: "/v1/tenants/:tenant/recovery-code", body: {} },
  "GET :tenant/workspaces": { who: ["tenant"], path: "/v1/tenants/:tenant/workspaces" },
  "POST :tenant/workspaces": { who: ["tenant"], path: "/v1/tenants/:tenant/workspaces", body: { name: "planted" } },
  "POST :tenant/workspaces/remove": { who: ["current"], path: "/v1/tenants/:tenant/workspaces/remove", body: { name: "main" } },
  "GET :tenant/events": { who: ["operator", "tenant"], path: "/v1/tenants/:tenant/events" },
  // The security webhook (docs/issues/074): the tenant's alone, so that nobody it reports on can turn it off.
  "GET :tenant/webhook": { who: ["current"], path: "/v1/tenants/:tenant/webhook" },
  "POST :tenant/webhook": { who: ["current"], path: "/v1/tenants/:tenant/webhook", body: { url: "https://planted.example.com/hook" } },
  "POST :tenant/webhook/secret": { who: ["current"], path: "/v1/tenants/:tenant/webhook/secret", body: {} },
  "POST :tenant/webhook/remove": { who: ["current"], path: "/v1/tenants/:tenant/webhook/remove", body: {} },
  // Served by a path pattern of their own rather than by the gateway's switch.
  "DELETE :tenant/workspaces/:workspace": { who: ["current"], path: "/v1/tenants/:tenant/workspaces/:workspace" },
  "POST :tenant/workspaces/:workspace/restore": { who: ["operator"], path: "/v1/tenants/:tenant/workspaces/:workspace/restore", body: { minutesAgo: 10, reason: "red team" } },
  "POST :tenant/github/resync": { who: ["tenant"], path: "/v1/tenants/:tenant/github/resync", body: {} },
  "GET /v1/github/installations/pending": { who: ["operator"], path: "/v1/github/installations/pending" },
};

/** Every MCP tool (src/mcp/tools.ts), under the same rule as the route it calls. */
export const MCP_TOOLS: Record<string, { who: WorkspaceAccess; args: (t: Target) => Record<string, unknown> }> = {
  register: { who: "admin", args: () => ({ name: "planted" }) },
  define_resource: { who: "admin", args: () => ({ key: "planted", rank: 99 }) },
  claim: { who: "agent", args: (t) => ({ key: t.key }) },
  claim_batch: { who: "agent", args: (t) => ({ keys: [t.key] }) },
  sort_keys: { who: "any", args: (t) => ({ keys: [t.key] }) },
  heartbeat: { who: "agent", args: () => ({}) },
  release: { who: "agent", args: (t) => ({ leaseId: t.leaseId }) },
  takeover: { who: "agent", args: (t) => ({ leaseId: t.leaseId, probeConfirmedFree: true }) },
  escalate: { who: "agent", args: () => ({ reason: "red team" }) },
  state: { who: "any", args: () => ({}) },
  who_holds: { who: "any", args: (t) => ({ key: t.key }) },
  reachability: { who: "any", args: () => ({}) },
  validate_fence: { who: "any", args: (t) => ({ key: t.key, fencingToken: t.fencingToken }) },
  record_gate: { who: "agent", args: () => ({ sha: "a".repeat(40), status: "passed" }) },
  report_refused_write: { who: "agent", args: (t) => ({ key: t.key, fencingToken: t.fencingToken, reason: "stale_token" }) },
  withdraw_wait: { who: "agent", args: () => ({ waitId: "red-team" }) },
  sign_off: { who: "agent", args: (t) => ({ releaseLeaseIds: [t.leaseId] }) },
  ledger: { who: "any", args: () => ({}) },
};

/**
 * Every path pattern in the code that looks at a request's URL, by file, and what tests it: a table above, a list of
 * TENANT_ROUTES keys, or a test file.
 */
export const ENTRY_POINTS: Record<string, Record<string, "WORKSPACE_ROUTES" | "TENANT_ROUTES" | (string & {}) | string[]>> = {
  "index.ts": {
    '"/"': "modes.test.ts", // health
    '"/health"': "modes.test.ts",
    '"/github/webhook"': "entry.test.ts",
    "/^\\/v1\\/workspaces(\\/|$)/": "modes.test.ts", // what hosted mode hides
    "/^\\/(?:mcp|dashboard)\\/(?:default\\/)?[^/]+\\/?$/": "modes.test.ts",
    "/^\\/mcp\\/(?:([a-z0-9-]{1,40})\\/)?([A-Za-z0-9._-]{1,128})$/": "mcp.test.ts",
    "/^\\/v1\\/workspaces\\/([A-Za-z0-9._-]{1,128})\\/(.+)$/": "WORKSPACE_ROUTES",
  },
  "tenancy/gateway.ts": {
    "`^/v1/tenants/(${TENANT_SEGMENT})/workspaces/([A-Za-z0-9._-]{1,128})/(.+)$`": "WORKSPACE_ROUTES",
    "`^/v1/tenants(?:/(${TENANT_SEGMENT})(?:/(${ACTION})(?:/(${ACTION}))?)?)?/?$`": "TENANT_ROUTES",
    "`^/v1/tenants/(${TENANT_SEGMENT})/workspaces/([A-Za-z0-9._-]{1,128})/?$`": ["DELETE :tenant/workspaces/:workspace"],
    "/^\\/v1\\/tenants\\/([^/]+)/": "TENANT_ROUTES", // which tenant's cached answers to drop, after the route was served
  },
  "tenancy/restore.ts": {
    "/^\\/v1\\/tenants\\/([a-z0-9-]{1,40})\\/workspaces\\/([A-Za-z0-9._-]{1,128})\\/restore\\/?$/": ["POST :tenant/workspaces/:workspace/restore"],
  },
  "github/routes.ts": {
    "/^\\/v1\\/tenants\\/([a-z0-9-]{1,40})\\/github\\/resync\\/?$/": ["POST :tenant/github/resync"],
    "/^\\/v1\\/github\\/installations\\/pending\\/?$/": ["GET /v1/github/installations/pending"],
  },
  "dashboard/route.ts": {
    "`^/dashboard(?:/(?:${TENANT}/)?(${WORKSPACE}))?/?$`": "entry.test.ts",
    "`^/v1/(?:workspaces|tenants/${TENANT}/workspaces)/${WORKSPACE}/live$`": "WORKSPACE_ROUTES",
  },
};
