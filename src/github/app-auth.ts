// GitHub App authentication (docs/github-app.md).
//
// The App signs a short-lived JWT (RS256) with its private key, then exchanges it for an
// installation access token scoped to one repository. Both live only in memory for the
// duration of a sync; neither is ever stored.
//
// GitHub hands out private keys as PKCS#1 PEM ("BEGIN RSA PRIVATE KEY"). WebCrypto imports
// only PKCS#8, so a PKCS#1 key is wrapped into a PKCS#8 structure here. PKCS#8 PEM
// ("BEGIN PRIVATE KEY") is accepted as is. A secret pasted with literal "\n" escapes works too.

const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** DER of the AlgorithmIdentifier for rsaEncryption (OID 1.2.840.113549.1.1.1, NULL parameters). */
const RSA_ALGORITHM_ID = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

/** Wraps an RSAPrivateKey (PKCS#1) in a PrivateKeyInfo (PKCS#8). */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const octets = [0x04, ...derLength(pkcs1.length)];
  const inner = [0x02, 0x01, 0x00, ...RSA_ALGORITHM_ID, ...octets];
  const total = inner.length + pkcs1.length;
  const head = [0x30, ...derLength(total), ...inner];
  const out = new Uint8Array(head.length + pkcs1.length);
  out.set(head, 0);
  out.set(pkcs1, head.length);
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** Imports a PEM private key (PKCS#1 or PKCS#8) for RS256 signing. */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey> {
  const text = pem.replace(/\\n/g, "\n").trim();
  const match = text.match(/-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]*?)-----END (RSA )?PRIVATE KEY-----/);
  if (!match || Boolean(match[1]) !== Boolean(match[3])) {
    throw new Error("GITHUB_APP_PRIVATE_KEY must be a PEM private key (BEGIN RSA PRIVATE KEY or BEGIN PRIVATE KEY).");
  }
  const der = base64ToBytes(match[2].replace(/\s+/g, ""));
  const pkcs8 = match[1] ? pkcs1ToPkcs8(der) : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, ALGORITHM, false, ["sign"]);
}

function base64Url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A JWT that authenticates as the App, valid for nine minutes (GitHub allows ten). It is
 * backdated a minute to allow for clock drift. `appId` is the App ID or the Client ID.
 */
export async function createAppJwt(appId: string, key: CryptoKey, nowMs: number): Promise<string> {
  const iat = Math.floor(nowMs / 1000) - 60;
  const iss = /^\d+$/.test(appId) ? Number(appId) : appId;
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(JSON.stringify({ iat, exp: iat + 600, iss }));
  const signature = new Uint8Array(await crypto.subtle.sign(ALGORITHM, key, new TextEncoder().encode(`${header}.${payload}`)));
  return `${header}.${payload}.${base64Url(signature)}`;
}
