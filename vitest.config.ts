import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two projects: pure-logic tests run in Node; runtime tests run inside workerd with a
// real Durable Object and SQLite storage.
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
    ],
  },
});
