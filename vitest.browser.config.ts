import { defineConfig } from "vitest/config";

// The dashboard in a real browser, against the real service run locally (docs/issues/149): `npm run test:browser`. Apart from
// vitest.config.ts, because it needs Google Chrome installed. Without it these tests fail: they are never skipped.
export default defineConfig({
  test: { name: "browser", include: ["tests/browser/**/*.test.ts"], maxConcurrency: 8, testTimeout: 60_000, hookTimeout: 120_000 },
});
