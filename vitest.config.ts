import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** Test-only operator secret for the runtime-operator project. Not a real credential. */
const OPERATOR_TOKEN = "test-operator-secret";

/**
 * Test-only GitHub App settings for the runtime-operator project (docs/issues/007). The key
 * pair is generated afresh on every run and never written anywhere. GITHUB_API_URL points at
 * a host that does not exist, so nothing can reach the real GitHub API even if a test forgot
 * to stub fetch; tests/github-fake.ts answers in its place and verifies JWTs with the public key.
 */
const appKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" }, // the format GitHub issues
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const GITHUB_TEST_BINDINGS = {
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: appKeys.privateKey,
  GITHUB_API_URL: "https://github-api.test",
  TEST_GITHUB_APP_PUBLIC_KEY: appKeys.publicKey,
};

/**
 * The rate limiting bindings (docs/issues/072) with room to spare: every test request comes without a client address,
 * so all of them share one bucket. Tests of the limits hand the Worker their own bindings, or a tenant a low limit.
 */
const RATE_LIMITS = {
  CLIENT_RATE_LIMIT: { namespace_id: "7201", simple: { limit: 1_000_000, period: 10 as const } },
  TENANT_RATE_LIMIT: { namespace_id: "7202", simple: { limit: 600_000, period: 60 as const } },
};

// Four projects: pure-logic tests run in Node; runtime tests run inside workerd with a
// real Durable Object and SQLite storage: in open mode (no API_TOKEN), and twice with an
// operator secret bound (the feature tests, and the authorization red-team suite).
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
            // ALLOW_OPEN_MODE: without a secret the service fails closed, so this project opts in to open mode (docs/issues/069).
            miniflare: { compatibilityFlags: ["nodejs_compat"], ratelimits: RATE_LIMITS, bindings: { ALLOW_OPEN_MODE: "true" } }, // test runner needs node:* modules
          }),
        ],
        test: { name: "runtime", globalSetup: ["./tests/slack-fake.ts"], setupFiles: ["./tests/log-guard.ts"], include: ["tests/runtime/**/*.test.ts"] },
      },
      {
        // Same runtime with the operator secret bound, as in a deployment. The Worker and the
        // Durable Object both read API_TOKEN from this binding, so it cannot be set per request.
        // The GitHub App's secrets are bound here too, for the merge check tests.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { compatibilityFlags: ["nodejs_compat"], ratelimits: RATE_LIMITS, bindings: { API_TOKEN: OPERATOR_TOKEN, ...GITHUB_TEST_BINDINGS } },
          }),
        ],
        test: { name: "runtime-operator", globalSetup: ["./tests/slack-fake.ts"], setupFiles: ["./tests/log-guard.ts"], include: ["tests/runtime-operator/**/*.test.ts"] },
      },
      {
        // The authorization red-team suite (docs/issues/085), set up as a deployment like runtime-operator. A project of
        // its own, so `npx vitest run --project redteam` runs every credential against every route and nothing else.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { compatibilityFlags: ["nodejs_compat"], ratelimits: RATE_LIMITS, bindings: { API_TOKEN: OPERATOR_TOKEN, ...GITHUB_TEST_BINDINGS } },
          }),
        ],
        test: { name: "redteam", setupFiles: ["./tests/log-guard.ts"], include: ["tests/redteam/**/*.test.ts"] },
      },
    ],
  },
});
