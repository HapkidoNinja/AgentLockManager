import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signGrant as prototypeGrant } from "../examples/postgres-enforcement/grant";
import { GRANT_LIMITS, newGrantKey, signDecision, signGrant } from "../src/core/grants";
import { MemoryStore } from "../src/core/store";
import { grantsSuite } from "./grants.suite";

describe("signed grants over MemoryStore", () => grantsSuite(() => new MemoryStore()));

describe("the signed text", () => {
  const payload = { workspace: "acme:main", resource: "db1", key: 'schlüssel "1" \\ 鍵', agent: "id1", generation: 7, issued: Date.UTC(2030, 0, 1), expires: Date.UTC(2030, 0, 1, 0, 5), epoch: randomBytes(32).toString("hex") };

  it("is exactly what the PostgreSQL tests sign, which they check against a real database", async () => {
    const { kid, secret } = newGrantKey(0);
    expect(await signGrant(payload, kid, secret)).toBe(prototypeGrant(payload, kid, Buffer.from(secret)));
  });

  it("fits in the 4096 characters a resource reads, at every limit at once", async () => {
    const quotes = '"'.repeat(GRANT_LIMITS.keyBytes); // doubled in JSON
    const largest = { ...payload, workspace: `${"t".repeat(40)}:${"w".repeat(128)}`, resource: "r".repeat(64), key: quotes, agent: "a".repeat(36), generation: Number.MAX_SAFE_INTEGER, epoch: "e".repeat(GRANT_LIMITS.epoch) };
    expect((await signGrant(largest, newGrantKey(0).kid, "s")).length).toBeLessThanOrEqual(4096);
  });

  it("leaves the secret behind when the decision becomes a reply", async () => {
    const key = newGrantKey(0);
    const reply = await signDecision({ status: "sign", payload, key });
    expect(Object.keys(reply).sort()).toEqual(["expiresAt", "fencingToken", "grant", "issuedAt", "status"]);
    expect(JSON.stringify(reply)).not.toContain(key.secret);
  });
});
