// Deployment mode, read from the Worker's environment (docs/issues/069, docs/design.md "Identity and access").
//
// Three settings decide how the deployment is exposed:
//   API_TOKEN        the operator secret. Set: the API is secured.
//   ALLOW_OPEN_MODE  "true" lets the API run open (no secret) for local development.
//   HOSTED_MODE      "true" is a multi-tenant deployment: the default tenant is not offered.
// Everything here is a pure function of the environment, so the rules are tested without a Worker.

export interface ConfigEnv {
  API_TOKEN?: string;
  ALLOW_OPEN_MODE?: string;
  HOSTED_MODE?: string;
  GITHUB_REQUIRE_TENANT?: string;
}

/** A flag is on only for the exact strings "true" and "1". Anything else, including unset, is off. */
export function flag(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

/** Is the operator secret set? */
export function isSecured(env: ConfigEnv): boolean {
  return Boolean(env.API_TOKEN);
}

/**
 * Fail closed: with no secret and no explicit opt-in to open mode, the deployment is not configured and
 * every route except /health refuses with 503. A secret always wins over ALLOW_OPEN_MODE.
 */
export function isNotConfigured(env: ConfigEnv): boolean {
  return !isSecured(env) && !flag(env.ALLOW_OPEN_MODE);
}

/** A hosted deployment does not offer the default tenant (its /v1/workspaces, /mcp/<ws> and /dashboard/<ws> routes). */
export function isHosted(env: ConfigEnv): boolean {
  return flag(env.HOSTED_MODE);
}

/** Must a GitHub delivery come from an installation a tenant owns? Hosted mode forces it. */
export function requiresTenant(env: ConfigEnv): boolean {
  return isHosted(env) || flag(env.GITHUB_REQUIRE_TENANT);
}
