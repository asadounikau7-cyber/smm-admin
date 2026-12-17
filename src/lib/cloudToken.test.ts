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
