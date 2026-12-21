import type { Coordinator } from "../../src/do/coordinator";
import type { TenantRegistry } from "../../src/do/registry";

// Types the bindings that `env` from "cloudflare:test" exposes (see wrangler.jsonc).
declare global {
  namespace Cloudflare {
    interface Env {
      COORDINATOR: DurableObjectNamespace<Coordinator>;
      TENANTS: DurableObjectNamespace<TenantRegistry>;
      API_TOKEN?: string;
      ALLOW_OPEN_MODE?: string;
      HOSTED_MODE?: string;
      // GitHub App merge check (runtime-operator project only; see vitest.config.ts).
      GITHUB_WEBHOOK_SECRET?: string;
      GITHUB_APP_ID?: string;
      GITHUB_APP_PRIVATE_KEY?: string;
      GITHUB_API_URL?: string;
      GITHUB_WORKSPACES?: string;
      GITHUB_REQUIRE_TENANT?: string;
      /** Test-only: the public half of GITHUB_APP_PRIVATE_KEY, for the fake GitHub API. */
      TEST_GITHUB_APP_PUBLIC_KEY?: string;
    }
  }
}
