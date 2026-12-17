import { describe, expect, it } from "vitest";
import { cloudToken, isCloudAuth } from "./cloudToken";

describe("cloud token", () => {
  it("is stable per secret and checked as a Bearer header", async () => {
    const old = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = "a".repeat(32);
    const t = await cloudToken();
    expect(t).toMatch(/^smmc_[0-9a-f]{48}$/);
    expect(await cloudToken()).toBe(t);
    expect(await isCloudAuth(`Bearer ${t}`)).toBe(true);
    expect(await isCloudAuth(`Bearer ${t}x`)).toBe(false);
    expect(await isCloudAuth(`Bearer ${t!.slice(0, -1)}0`)).toBe(t!.endsWith("0"));
    expect(await isCloudAuth(null)).toBe(false);
    process.env.SESSION_SECRET = "b".repeat(32);
    expect(await cloudToken()).not.toBe(t);
    process.env.SESSION_SECRET = "short";
    expect(await cloudToken()).toBeNull();
    expect(await isCloudAuth("Bearer anything")).toBe(false);
    process.env.SESSION_SECRET = old;
  });
});

describe("GitHub Actions OIDC", () => {
  it("accepts only this repository's cloud-req branch with the right audience", async () => {
    const { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } = await import("jose");
    const { isGithubCloud } = await import("./cloudToken");
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const keys = createLocalJWKSet({ keys: [jwk] });
    const sign = (claims: Record<string, unknown>, aud = "smm-admin", iss = "https://token.actions.githubusercontent.com") =>
      new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(privateKey);
    const ok = { repository: "asadounikau7-cyber/smm-admin", ref: "refs/heads/cloud-req" };
    expect(await isGithubCloud(await sign(ok), keys)).toBe(true);
    expect(await isGithubCloud(await sign({ ...ok, repository: "evil/smm-admin" }), keys)).toBe(false);
    expect(await isGithubCloud(await sign({ ...ok, ref: "refs/heads/main" }), keys)).toBe(false);
    expect(await isGithubCloud(await sign(ok, "other"), keys)).toBe(false);
    expect(await isGithubCloud(await sign(ok, "smm-admin", "https://evil.example"), keys)).toBe(false);
    expect(await isGithubCloud("not.a.jwt", keys)).toBe(false);
  });
});
