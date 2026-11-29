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

/**
 * Google projects: 1 is the main one (main channels, films), 2 the one for test channels (since 2026-11-29,
 * so tests no longer eat the main channels' units and uploads). Each has its own 10,000 units and 100 uploads.
 */
export type YtProject = 1 | 2;
const usedKey = (day: string, project: YtProject) => `${project === 2 ? "ytUnits2" : "ytUnits"}:${day}`;
const exhaustedKey = (project: YtProject) => (project === 2 ? "ytQuotaExhausted2" : "ytQuotaExhausted");

/** Approximate cost of a Data API call (YouTube's published prices; uploads are counted as 100). */
export function unitCost(method: string, url: string) {
  const m = method.toUpperCase();
  if (/\/upload\/youtube\/v3\/videos/.test(url)) return 100;
  if (/\/upload\/youtube\/v3\/thumbnails/.test(url)) return 50;
  if (m === "GET") return /\/youtube\/v3\/search\?/.test(url) ? 100 : 1;
  return 50;
}

export async function spendUnits(units: number, now = new Date(), project: YtProject = 1) {
  const key = usedKey(quotaDay(now), project);
  await db.$executeRaw`INSERT INTO "Setting" ("key", "value") VALUES (${key}, to_jsonb(${units}::int))
    ON CONFLICT ("key") DO UPDATE SET "value" = to_jsonb(COALESCE(("Setting"."value" #>> '{}')::int, 0) + ${units}::int)`;
}

export async function unitsUsed(now = new Date(), project: YtProject = 1) {
  const row = await db.setting.findUnique({ where: { key: usedKey(quotaDay(now), project) } });
  return Number(row?.value ?? 0) || 0;
}

export async function markQuotaExhausted(now = new Date(), project: YtProject = 1) {
  const day = quotaDay(now);
  const key = exhaustedKey(project);
  await db.setting.upsert({ where: { key }, update: { value: { day } }, create: { key, value: { day } } });
}

/** The reset time while YouTube has refused calls for the rest of today, otherwise null. */
export async function quotaPausedUntil(now = new Date(), project: YtProject = 1) {
  const row = await db.setting.findUnique({ where: { key: exhaustedKey(project) } });
  return (row?.value as { day?: string } | null)?.day === quotaDay(now) ? quotaReset(now) : null;
}

/** Whether work of this priority may still spend units today. */
export async function quotaAllows(kind: "extra" | "test", now = new Date(), project: YtProject = 1) {
  if (await quotaPausedUntil(now, project)) return false;
  // The tests' own project keeps nothing back for main channels.
  const limit = kind === "extra" ? EXTRA_LIMIT : project === 2 ? YT_DAILY_UNITS - 300 : TEST_LIMIT;
  return (await unitsUsed(now, project)) < limit;
}

export const isQuotaError = (msg: string) => /quotaExceeded|exceeded your <a[^>]*>quota|Квота YouTube/i.test(msg);
