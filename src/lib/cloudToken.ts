/**
 * Cloud API token: lets the daily report (and Claude working from the cloud) call /api/v1/* without a
 * browser session. Derived from SESSION_SECRET, so it needs no storage and changes when that secret does.
 * Works in the edge middleware and in Node (Web Crypto only).
 */
let cached: { secret: string; token: string } | null = null;

export async function cloudToken(secret = process.env.SESSION_SECRET ?? ""): Promise<string | null> {
  if (secret.length < 16) return null;
  if (cached?.secret === secret) return cached.token;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("smm-cloud-api-v1")));
  const token = "smmc_" + Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
  cached = { secret, token };
  return token;
}

/** True when the request carries `Authorization: Bearer <cloud token>`. Constant-time compare. */
export async function isCloudAuth(authorization: string | null | undefined): Promise<boolean> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  const want = await cloudToken();
  if (!m || !want || m[1].length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ m[1].charCodeAt(i);
  return diff === 0;
}
