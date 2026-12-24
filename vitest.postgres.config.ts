import { defineConfig } from "vitest/config";

// The PostgreSQL enforcement prototype (docs/guarantees.md). Apart from vitest.config.ts, because it needs PostgreSQL 16's
// server programs: `npm run test:postgres`. Each test file runs its own servers in a temporary folder.
export default defineConfig({
  test: { name: "postgres", include: ["tests/postgres/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000, globalSetup: ["tests/postgres/report.ts"] },
});
