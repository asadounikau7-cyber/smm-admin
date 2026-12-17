import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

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

/**
 * GitHub Actions of this repository: the cloud (Claude) pushes a request to the `cloud-req` branch, the
 * workflow there calls the API with its OIDC token, so no key has to be copied anywhere. Only that branch
 * of this repository is accepted; anyone able to push there can already deploy code to the server.
 */
const GH_ISSUER = "https://token.actions.githubusercontent.com";
export const CLOUD_AUDIENCE = "smm-admin";
export const CLOUD_BRANCH = "refs/heads/cloud-req";
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

export async function isGithubCloud(token: string, keys?: JWTVerifyGetKey): Promise<boolean> {
  const repo = process.env.CLOUD_GITHUB_REPO ?? "asadounikau7-cyber/smm-admin";
  if (token.split(".").length !== 3) return false;
  try {
    jwks ??= createRemoteJWKSet(new URL(`${GH_ISSUER}/.well-known/jwks`));
    const { payload } = await jwtVerify(token, keys ?? jwks, { issuer: GH_ISSUER, audience: CLOUD_AUDIENCE });
    return String(payload.repository).toLowerCase() === repo.toLowerCase() && payload.ref === CLOUD_BRANCH;
  } catch {
    return false;
  }
}

/** True when the request carries `Authorization: Bearer <cloud token | GitHub Actions OIDC token>`. */
export async function isCloudAuth(authorization: string | null | undefined): Promise<boolean> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (m && m[1].includes(".")) return isGithubCloud(m[1]);
  const want = await cloudToken();
  if (!m || !want || m[1].length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ m[1].charCodeAt(i);
  return diff === 0;
}
