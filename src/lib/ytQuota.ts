import { DateTime } from "luxon";
import { db } from "./db";

/**
 * YouTube Data API units: 10,000 a day for the whole Google project (all channels together), reset at
 * midnight Pacific. On 2026-11-28 they ran out by 13:47 Winnipeg and every later call failed.
 * The admin keeps its own estimate of what it spent today and spends by priority:
 * main channel uploads and their checks first, then tests, then extras (comments, playlists, search, stats).
 * Once YouTube answers «quotaExceeded», no call goes out until the reset.
 */
export const YT_DAILY_UNITS = 10_000;
const PT = "America/Los_Angeles";

/** Above this estimate extras (comments, playlists, searches, stats refresh) wait for the next day. */
export const EXTRA_LIMIT = 6_000;
/** Above this, new test uploads wait: what is left is kept for the main channels. */
export const TEST_LIMIT = 8_000;

export const quotaDay = (now = new Date()) => DateTime.fromJSDate(now, { zone: PT }).toISODate()!;
export const quotaReset = (now = new Date()) => DateTime.fromJSDate(now, { zone: PT }).startOf("day").plus({ days: 1 }).toJSDate();

const usedKey = (day: string) => `ytUnits:${day}`;
const EXHAUSTED = "ytQuotaExhausted";

/** Approximate cost of a Data API call (YouTube's published prices; uploads are counted as 100). */
export function unitCost(method: string, url: string) {
  const m = method.toUpperCase();
  if (/\/upload\/youtube\/v3\/videos/.test(url)) return 100;
  if (/\/upload\/youtube\/v3\/thumbnails/.test(url)) return 50;
  if (m === "GET") return /\/youtube\/v3\/search\?/.test(url) ? 100 : 1;
  return 50;
}

export async function spendUnits(units: number, now = new Date()) {
  const key = usedKey(quotaDay(now));
  await db.$executeRaw`INSERT INTO "Setting" ("key", "value") VALUES (${key}, to_jsonb(${units}::int))
    ON CONFLICT ("key") DO UPDATE SET "value" = to_jsonb(COALESCE(("Setting"."value" #>> '{}')::int, 0) + ${units}::int)`;
}

export async function unitsUsed(now = new Date()) {
  const row = await db.setting.findUnique({ where: { key: usedKey(quotaDay(now)) } });
  return Number(row?.value ?? 0) || 0;
}

export async function markQuotaExhausted(now = new Date()) {
  const day = quotaDay(now);
  await db.setting.upsert({ where: { key: EXHAUSTED }, update: { value: { day } }, create: { key: EXHAUSTED, value: { day } } });
}

/** The reset time while YouTube has refused calls for the rest of today, otherwise null. */
export async function quotaPausedUntil(now = new Date()) {
  const row = await db.setting.findUnique({ where: { key: EXHAUSTED } });
  return (row?.value as { day?: string } | null)?.day === quotaDay(now) ? quotaReset(now) : null;
}

/** Whether work of this priority may still spend units today. */
export async function quotaAllows(kind: "extra" | "test", now = new Date()) {
  if (await quotaPausedUntil(now)) return false;
  return (await unitsUsed(now)) < (kind === "extra" ? EXTRA_LIMIT : TEST_LIMIT);
}

export const isQuotaError = (msg: string) => /quotaExceeded|exceeded your <a[^>]*>quota|Квота YouTube/i.test(msg);
