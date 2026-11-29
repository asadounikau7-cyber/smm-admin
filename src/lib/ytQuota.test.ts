import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db";
import { classifyHttp } from "./adapters/types";
import { isQuotaError, markQuotaExhausted, quotaAllows, quotaDay, quotaPausedUntil, quotaReset, spendUnits, unitCost, unitsUsed } from "./ytQuota";

// A day far from the real one so the worker's own counter isn't touched.
const T = new Date("2031-03-10T20:00:00Z");
afterAll(async () => {
  await db.setting.deleteMany({ where: { key: { in: [`ytUnits:${quotaDay(T)}`, `ytUnits2:${quotaDay(T)}`, "ytQuotaExhausted", "ytQuotaExhausted2"] } } });
  await db.$disconnect();
});

describe("YouTube API units", () => {
  it("the day and its reset follow Pacific time", () => {
    expect(quotaDay(new Date("2031-03-11T07:30:00Z"))).toBe("2031-03-11"); // 00:30 PDT
    expect(quotaDay(new Date("2031-03-11T06:30:00Z"))).toBe("2031-03-10"); // 23:30 PDT
    expect(quotaReset(T).toISOString()).toBe("2031-03-11T07:00:00.000Z");
  });

  it("calls are priced like YouTube does", () => {
    expect(unitCost("GET", "https://www.googleapis.com/youtube/v3/videos?part=status&id=x")).toBe(1);
    expect(unitCost("GET", "https://www.googleapis.com/youtube/v3/search?part=snippet&q=x")).toBe(100);
    expect(unitCost("PUT", "https://www.googleapis.com/youtube/v3/videos?part=status")).toBe(50);
    expect(unitCost("POST", "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable")).toBe(100);
  });

  it("spending is counted per day and extras stop first, then tests", async () => {
    expect(await unitsUsed(T)).toBe(0);
    await spendUnits(5_990, T);
    await spendUnits(20, T);
    expect(await unitsUsed(T)).toBe(6_010);
    expect(await quotaAllows("extra", T)).toBe(false);
    expect(await quotaAllows("test", T)).toBe(true);
    await spendUnits(2_000, T);
    expect(await quotaAllows("test", T)).toBe(false);
  });

  it("the test channels' project counts on its own and keeps nothing back", async () => {
    expect(await unitsUsed(T, 2)).toBe(0);
    await spendUnits(9_000, T, 2);
    expect(await quotaAllows("test", T, 2)).toBe(true);
    await markQuotaExhausted(T, 2);
    expect(await quotaPausedUntil(T, 2)).not.toBeNull();
    expect(await quotaPausedUntil(T, 1)).toBeNull();
  });

  it("a quotaExceeded refusal stops calls until the reset", async () => {
    const e = classifyHttp(new Response(null, { status: 403 }), {
      error: { code: 403, message: 'The request cannot be completed because you have exceeded your <a href="/youtube/data/getting-started#quota">quota</a>.', errors: [{ reason: "quotaExceeded" }] },
    });
    expect(e.kind).toBe("RATE_LIMIT");
    expect(isQuotaError(e.message)).toBe(true);
    expect(isQuotaError("Дневной лимит загрузок канала: uploadLimitExceeded")).toBe(false);
    expect(await quotaPausedUntil(T)).toBeNull();
    await markQuotaExhausted(T);
    expect((await quotaPausedUntil(T))?.toISOString()).toBe("2031-03-11T07:00:00.000Z");
    expect(await quotaPausedUntil(new Date("2031-03-11T08:00:00Z"))).toBeNull();
  });
});
