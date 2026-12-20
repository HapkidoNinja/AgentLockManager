import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** Test-only operator secret for the runtime-operator project. Not a real credential. */
const OPERATOR_TOKEN = "test-operator-secret";

// Three projects: pure-logic tests run in Node; runtime tests run inside workerd with a
// real Durable Object and SQLite storage, once in open mode (no API_TOKEN) and once with
// an operator secret bound.
export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "unit", include: ["tests/*.test.ts"] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { compatibilityFlags: ["nodejs_compat"] }, // test runner needs node:* modules
          }),
        ],
        test: { name: "runtime", include: ["tests/runtime/**/*.test.ts"] },
      },
      {
        // Same runtime with the operator secret bound, as in a deployment. The Worker and the
        // Durable Object both read API_TOKEN from this binding, so it cannot be set per request.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { compatibilityFlags: ["nodejs_compat"], bindings: { API_TOKEN: OPERATOR_TOKEN } },
          }),
        ],
        test: { name: "runtime-operator", include: ["tests/runtime-operator/**/*.test.ts"] },
      },
    ],
  },
});
