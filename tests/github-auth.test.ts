import { beforeAll, describe, expect, it } from "vitest";
import { GitHubApiError, GitHubClient } from "../src/github/api";
import { createAppJwt, importAppPrivateKey, pkcs1ToPkcs8 } from "../src/github/app-auth";
import { signWebhookBody, verifyWebhookSignature } from "../src/github/signature";
import { FAKE_API_URL, FakeGitHub, generateAppKeys, pkcs8ToPkcs1 } from "./github-fake";

// Webhook signatures, App JWTs, installation tokens and the REST client (docs/issues/007).

const bytes = (s: string) => new TextEncoder().encode(s);

describe("webhook signatures", () => {
  // The example from GitHub's documentation on validating webhook deliveries.
  const SECRET = "It's a Secret to Everybody";
  const BODY = "Hello, World!";
  const SIGNATURE = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

  it("accepts GitHub's documented example", async () => {
    expect(await verifyWebhookSignature(SECRET, bytes(BODY), SIGNATURE)).toBe(true);
    expect(await verifyWebhookSignature(SECRET, bytes(BODY), SIGNATURE.toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
    expect(await signWebhookBody(SECRET, BODY)).toBe(SIGNATURE);
  });

  it("rejects a changed body, another secret, and malformed or missing headers", async () => {
    expect(await verifyWebhookSignature(SECRET, bytes(`${BODY} `), SIGNATURE)).toBe(false);
    expect(await verifyWebhookSignature("another secret", bytes(BODY), SIGNATURE)).toBe(false);
    for (const header of [null, undefined, "", SIGNATURE.slice(7), `sha1=${SIGNATURE.slice(7)}`, `${SIGNATURE}00`, "sha256=zz" + SIGNATURE.slice(9)]) {
      expect(await verifyWebhookSignature(SECRET, bytes(BODY), header)).toBe(false);
    }
  });

  it("never verifies with an empty secret", async () => {
    expect(await verifyWebhookSignature("", bytes(BODY), SIGNATURE)).toBe(false);
  });
});

describe("App authentication", () => {
  let keys: Awaited<ReturnType<typeof generateAppKeys>>;
  beforeAll(async () => {
    keys = await generateAppKeys();
  });

  async function claimsOf(jwt: string) {
    const [h, p, s] = jwt.split(".");
    const dec = (x: string) => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(x.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    const spki = Uint8Array.from(atob(keys.spki.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
    const pub = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, dec(s), bytes(`${h}.${p}`));
    return { valid, header: JSON.parse(new TextDecoder().decode(dec(h))), claims: JSON.parse(new TextDecoder().decode(dec(p))) };
  }

  it("wraps a PKCS#1 key as PKCS#8 byte for byte", async () => {
    const der = (pem: string) => Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
    expect([...pkcs1ToPkcs8(der(keys.pkcs1))]).toEqual([...der(keys.pkcs8)]);
    expect([...pkcs8ToPkcs1(pkcs1ToPkcs8(der(keys.pkcs1)))]).toEqual([...der(keys.pkcs1)]);
  });

  it("signs an RS256 JWT for nine minutes, backdated one, with either key format", async () => {
    const now = 1_800_000_000_000;
    for (const pem of [keys.pkcs1, keys.pkcs8, keys.pkcs1.replace(/\n/g, "\\n")]) {
      const { valid, header, claims } = await claimsOf(await createAppJwt("12345", await importAppPrivateKey(pem), now));
      expect(valid).toBe(true);
      expect(header).toEqual({ alg: "RS256", typ: "JWT" });
      expect(claims).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: 12345 });
    }
  });

  it("uses a Client ID as the issuer verbatim", async () => {
    const { claims } = await claimsOf(await createAppJwt("Iv23liExample", await importAppPrivateKey(keys.pkcs8), 1_800_000_000_000));
    expect(claims.iss).toBe("Iv23liExample");
  });

  it("refuses anything but a PEM private key", async () => {
    await expect(importAppPrivateKey("not a key")).rejects.toThrow(/PEM private key/);
    await expect(importAppPrivateKey(keys.spki)).rejects.toThrow(/PEM private key/);
    const mixed = keys.pkcs1.replace("-----END RSA PRIVATE KEY-----", "-----END PRIVATE KEY-----");
    await expect(importAppPrivateKey(mixed)).rejects.toThrow(/PEM private key/);
  });

  describe("GitHubClient against the fake API", () => {
    function setup(appId = "12345") {
      const fake = new FakeGitHub({ appId, publicKeyPem: keys.spki });
      const client = new GitHubClient({ appId, privateKey: keys.pkcs1, apiUrl: FAKE_API_URL, fetch: fake.fetch });
      return { fake, client };
    }

    it("gets an installation token scoped to one repository and the check's permissions", async () => {
      const { fake, client } = setup();
      expect(await client.installationToken(4242, 1001)).toBe("ghs_fake_4242");
      expect(fake.tokenRequests).toHaveLength(1);
      expect(fake.tokenRequests[0]).toMatchObject({
        installationId: 4242,
        body: { repository_ids: [1001], permissions: { checks: "write", pull_requests: "read" } },
      });
    });

    it("fails the token exchange when the App ID is wrong", async () => {
      const fake = new FakeGitHub({ appId: "999", publicKeyPem: keys.spki });
      const client = new GitHubClient({ appId: "12345", privateKey: keys.pkcs1, apiUrl: FAKE_API_URL, fetch: fake.fetch });
      const err = await client.installationToken(4242, 1001).catch((e) => e);
      expect(err).toBeInstanceOf(GitHubApiError);
      expect(err.status).toBe(401);
    });

    it("pages through a pull request's files and stops at GitHub's 3,000", async () => {
      const { fake, client } = setup();
      const many = Array.from({ length: 3150 }, (_, i) => ({ filename: `f/${i}.ts` }));
      fake.setPull("o/r", 1, {}, many.slice(0, 250));
      fake.setPull("o/r", 2, {}, many);
      expect(await client.listPullFiles("ghs_fake_1", "o/r", 1)).toHaveLength(250);
      expect(fake.calls.filter((c) => c.path.startsWith("/repos/o/r/pulls/1/files")).map((c) => c.path)).toEqual([
        "/repos/o/r/pulls/1/files?per_page=100&page=1",
        "/repos/o/r/pulls/1/files?per_page=100&page=2",
        "/repos/o/r/pulls/1/files?per_page=100&page=3",
      ]);
      expect(await client.listPullFiles("ghs_fake_1", "o/r", 2)).toHaveLength(3000);
    });

    it("posts check runs and surfaces API errors with their status", async () => {
      const { fake, client } = setup();
      const run = await client.createCheckRun("ghs_fake_1", "o/r", {
        name: "Agent Lock Manager", head_sha: "a".repeat(40), status: "completed", conclusion: "success", output: { title: "t", summary: "s" },
      });
      expect(run.id).toBe(fake.checkRuns[0].id);
      expect(fake.checkRuns[0]).toMatchObject({ repo: "o/r", body: { conclusion: "success" } });
      fake.failNext("GET", /pulls\/9$/, 502);
      await expect(client.getPull("ghs_fake_1", "o/r", 9)).rejects.toMatchObject({ status: 502, message: expect.stringContaining("Injected failure") });
      await expect(client.getPull("bad-token", "o/r", 9)).rejects.toMatchObject({ status: 401 });
      await expect(client.getPull("ghs_fake_1", "not-a-repo", 9)).rejects.toThrow(/Bad repository name/);
    });
  });
});
