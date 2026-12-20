import type { Coordinator } from "../../src/do/coordinator";

// Types the bindings that `env` from "cloudflare:test" exposes (see wrangler.jsonc).
declare global {
  namespace Cloudflare {
    interface Env {
      COORDINATOR: DurableObjectNamespace<Coordinator>;
      API_TOKEN?: string;
    }
  }
}
