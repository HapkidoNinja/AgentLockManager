// Webhook signature verification (docs/issues/007, docs/github-app.md).
//
// GitHub signs each delivery with the App's webhook secret: X-Hub-Signature-256 is
// "sha256=" followed by the hex HMAC-SHA256 of the raw request body. The comparison is
// crypto.subtle.verify, which compares in constant time. Nothing in a delivery is read
// before its signature checks out.

const PREFIX = "sha256=";

/** True if `header` is a valid X-Hub-Signature-256 for `body` under `secret`. An empty secret never verifies. */
export async function verifyWebhookSignature(secret: string, body: Uint8Array, header: string | null | undefined): Promise<boolean> {
  if (!secret || !header || !header.startsWith(PREFIX)) return false;
  const hex = header.slice(PREFIX.length);
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;
  const signature = new Uint8Array(32);
  for (let i = 0; i < 32; i++) signature[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, body);
}

/** The X-Hub-Signature-256 value for `body`. For tests and local tooling. */
export async function signWebhookBody(secret: string, body: Uint8Array | string): Promise<string> {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  return PREFIX + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}
