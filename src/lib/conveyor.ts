import { dropChildSeries } from "./childSafety";
import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { Episode, Platform, Prisma, Series, SocialAccount } from "@prisma/client";
import { db } from "./db";
import { notify } from "./notify";
import { audit } from "./audit";
import { fmtLen, notAShort, queueAt, startSeriesTest } from "./seriesTest";
import { adapterFor } from "./adapters";
import { checkCompetition } from "./competition";
import { env } from "./env";
import { toLocal } from "./time";
import { createVariants, remakeStaleVariants } from "./variants";
import { pickedFor, prioritizeThemes, themeRank } from "./themes";
import { quotaAllows, quotaPausedUntil } from "./ytQuota";

/**
 * YouTube conveyor: test channels check new series every day at spread-out local times; series that pass
 * line up on the main channels of their geo and go out one slot at a time, first N episodes only.
 */

export const GEOS = {
  US: { label: "США", tz: "America/New_York", countries: ["US"] },
  UK: { label: "Великобритания", tz: "Europe/London", countries: ["GB"] },
} as const;
export type Geo = keyof typeof GEOS;
export const isGeo = (g: string | null | undefined): g is Geo => Boolean(g && g in GEOS);
export const geoTz = (g: Geo) => GEOS[g].tz;
export const geoCountries = (g: string) => (isGeo(g) ? [...GEOS[g].countries] : []);

export type ConveyorSettings = {
  enabled: boolean;
  /** When nobody queued series for testing, take the next untested ones from the catalog */
  autoPick: boolean;
  /** Local times on each test channel; their number = series tested per channel per day */
  testSlots: string[];
  /** Random shift of each test upload, ± minutes */
  jitterMin: number;
  /** Local times on each main channel */
  mainSlots: string[];
  /** Episodes of a passed series that go to a main channel */
  mainEpisodes: number;
  /**
   * Episodes uploaded in a test (from episode 1). Fewer = more series tested on the same upload quota;
   * later episodes are still checked privately on the main channel before they open (guardMainUploads).
   */
  testEpisodes: number;
  /** Pause new tests in a geo when its main channels are booked further ahead than this */
  backlogDays: number;
  /** Uniqueization: main channels with an edit template publish their own rendered version */
  channelVersions: boolean;
  /** Films (whole series as one video): channels that publish them, one a day each; empty = off */
  filmAccountIds: string[];
  /** Test channel where films are checked privately first */
  filmTestAccountId: string | null;
  /** Local time of the daily film */
  filmSlot: string;
  /** Publish a film as soon as it has passed its check (one a day per channel) instead of at filmSlot */
  filmAsap: boolean;
  /** Skip catalog series whose name already has a YouTube video with this many views (0 = off) */
  competitionMaxViews: number;
  /**
   * Main channels take only stories YouTube doesn't already show: a series goes there only when the biggest
   * video carrying its name has fewer views than this (0 = off). Waiting series above it leave the line.
   */
  mainMaxViews: number;
  /** Local times on each TikTok / Instagram account (passed series go there too, one account per platform) */
  socialSlots: string[];
};

export const DEFAULT_CONVEYOR: ConveyorSettings = {
  enabled: false,
  autoPick: false,
  testSlots: ["11:00", "15:00", "19:00"],
  jitterMin: 10,
  mainSlots: ["10:00", "14:00", "19:00"],
  mainEpisodes: 3,
  testEpisodes: 3,
  backlogDays: 7,
  channelVersions: false,
  filmAccountIds: [],
  filmTestAccountId: null,
  filmSlot: "19:30",
  filmAsap: false,
  competitionMaxViews: 300_000,
  mainMaxViews: 0,
  socialSlots: ["10:00", "15:00", "20:00"],
};

/** Test channels of one geo are shifted against each other so two never upload within half an hour. */
const CHANNEL_SHIFT_MIN = 50;
/** A main-channel slot is taken if the channel already has a publication this close to it. */
const SLOT_CLEARANCE_MIN = 90;
const MAIN_DAYS_AHEAD = 2;
/** An uploaded main video is moved only if its publish time is further away than this. */
const MOVE_UPLOADED_MIN = 30;
/** Minimum distance between two uploads on one test channel. */
/** Minutes between two tests on one channel: a 3-episode test needs room, a 1-episode test less. */
const testGapMin = (s: ConveyorSettings) => (s.testEpisodes > 1 ? 120 : 60);
/** Days of tests planned ahead: today and tomorrow. */
const TEST_DAYS_AHEAD = 2;
/** Local hours a channel may publish in (slots and shifted test times stay inside). */
export const WINDOW = { from: "09:00", to: "23:00" } as const;

export async function getConveyorSettings(): Promise<ConveyorSettings> {
  const s = await db.setting.findUnique({ where: { key: "ytConveyor" } });
  return { ...DEFAULT_CONVEYOR, ...((s?.value as Partial<ConveyorSettings>) ?? {}) };
}

export async function saveConveyorSettings(v: ConveyorSettings) {
  await db.setting.upsert({ where: { key: "ytConveyor" }, update: { value: v }, create: { key: "ytConveyor", value: v } });
}

/** Geos that have at least one working main channel. */
export async function conveyorGeos(): Promise<Geo[]> {
  const rows = await db.socialAccount.findMany({ where: { platform: "YOUTUBE", role: "MAIN", status: "ACTIVE", geo: { not: null } }, select: { geo: true } });
  return [...new Set(rows.map((r) => r.geo).filter(isGeo))];
}

const channels = (role: "MAIN" | "TEST", geo?: Geo, platform: Platform = "YOUTUBE") =>
  db.socialAccount.findMany({
    where: { platform, role, status: "ACTIVE", geo: geo ?? { in: Object.keys(GEOS) } },
    orderBy: { createdAt: "asc" },
  });

/** Local wall-clock time on a given local date, as UTC. */
function at(date: DateTime, time: string, tz: string) {
  const [h, m] = time.split(":").map(Number);
  return DateTime.fromObject({ year: date.year, month: date.month, day: date.day, hour: h, minute: m }, { zone: tz }).toJSDate();
}

/** Same shift for the same channel, day and slot, so every worker tick computes the same time. */
function jitter(key: string, maxMin: number) {
  if (maxMin <= 0) return 0;
  const n = parseInt(createHash("sha1").update(key).digest("hex").slice(0, 8), 16);
  return (n % (2 * maxMin + 1)) - maxMin;
}

/**
 * How busy a main channel is: episodes waiting in its line plus episodes already given a slot that
 * hasn't come yet. Counting only the waiting ones made every channel look empty once the line was
 * placed, and new series all went to the oldest channels (2026-11-30: UK and Velvet stood empty).
 */
export async function mainLoad(accountId: string, now = new Date()) {
  const [waiting, booked] = await Promise.all([
    db.channelQueueItem.count({ where: { accountId, jobId: null } }),
    db.publicationJob.count({ where: { accountId, status: { in: ["QUEUED", "SENT", "PROCESSING"] }, scheduledAt: { gt: now } } }),
  ]);
  return waiting + booked;
}

/** Main-channel slots booked ahead, in days: for one geo, or (no geo) for all main channels together. */
export async function backlogDays(geo: Geo | null, s: ConveyorSettings) {
  const mains = await channels("MAIN", geo ?? undefined);
  if (!mains.length || !s.mainSlots.length) return Infinity;
  const pending = await db.channelQueueItem.count({ where: { accountId: { in: mains.map((m) => m.id) }, jobId: null } });
  return pending / (mains.length * s.mainSlots.length);
}

/**
 * Backlog that throttles tests. A Content ID verdict holds for every geo and each passed series goes
 * to one main channel of the whole pool, so tests follow the backlog of all main channels together.
 */
async function testBacklog(_geo: Geo, s: ConveyorSettings) {
  return backlogDays(null, s);
}

// ---------- tests ----------

/** Planned test times for one channel on one local day. */
export function testTimes(account: Pick<SocialAccount, "id">, index: number, day: DateTime, s: ConveyorSettings, tz: string) {
  return s.testSlots.map((slot) => {
    const shift = index * CHANNEL_SHIFT_MIN + jitter(`${account.id}|${day.toISODate()}|${slot}`, s.jitterMin);
    // Jitter never pulls a time before the window opens.
    const t = Math.max(at(day, slot, tz).getTime() + shift * 60_000, at(day, WINDOW.from, tz).getTime());
    return { slot, at: new Date(t) };
  });
}

/** Next series to test: queued by a person first, then (if allowed) untested ones from the catalog. */
async function nextSeries(s: ConveyorSettings) {
  const queued = await db.series.findFirst({ where: { testQueuedAt: { not: null }, stage: { in: ["NEW", "TEST_FAILED"] }, bannedAt: null }, orderBy: { testQueuedAt: "asc" } });
  if (queued || !s.autoPick) return queued;
  // Only English content for now: series marked as another language (e.g. Spanish) wait.
  const base = { stage: "NEW" as const, bannedAt: null, episodes: { some: {} } };
  const lang = [{ contentLang: null }, { contentLang: "en" }];
  const where = { ...base, OR: lang };
  // Hot themes (CEO, revenge, mafia, marriage) are tested first, fantasy last; oldest first within a theme.
  const byTheme = async (w: Prisma.SeriesWhereInput) =>
    (await db.series.findMany({ where: w, orderBy: [{ createdAt: "asc" }, { title: "asc" }] }))
      .map((x, k) => ({ x, k, r: themeRank(x) }))
      .sort((a, b) => a.r - b.r || a.k - b.k)
      .map((y) => y.x);
  if (!s.competitionMaxViews) return (await byTheme(where))[0] ?? null;
  // A story that big channels already show on YouTube gets almost no reach on ours: those wait at the back.
  const candidates = (await byTheme({ ...base, AND: [{ OR: lang }, { OR: [{ ytCompetition: null }, { ytCompetition: { lt: s.competitionMaxViews } }] }] })).slice(0, COMPETITION_CHECKS + 1);
  // Searches cost 100 units each: only while the day's units aren't needed for uploads.
  let checks = (await quotaAllows("extra")) ? 0 : COMPETITION_CHECKS;
  for (const c of candidates) {
    if (c.ytCompetitionAt) return c;
    if (checks++ >= COMPETITION_CHECKS) return c; // quota: the rest are looked at next time
    const found = await checkCompetition(c).catch((e) => {
      console.warn(`[competition] ${c.slug}: ${(e as Error).message}`);
      return null;
    });
    if (found === null || found < s.competitionMaxViews) return c;
  }
  return (await byTheme(where))[0] ?? null; // everything is crowded: test anyway
}

/** YouTube searches per pick (100 quota units each, of 10,000 a day). */
const COMPETITION_CHECKS = 4;

/**
 * Test slots changed in settings: planned tests on a slot that no longer exists (nothing of the run
 * uploaded yet) are called off, and their series go back to the front of the test queue, so the new
 * slots take them. Without this, the days already planned keep the old number of tests.
 */
export async function releaseStaleTestSlots(s: ConveyorSettings, now = new Date()) {
  const slots = new Set(s.testSlots);
  const jobs = await db.publicationJob.findMany({
    where: { status: "QUEUED", externalId: null, scheduledAt: { gt: new Date(now.getTime() + 10 * 60_000) }, account: { platform: "YOUTUBE", role: "TEST" } },
    select: { id: true, meta: true, createdAt: true },
  });
  let released = 0;
  for (const j of jobs) {
    const meta = (j.meta ?? {}) as { conveyorSlot?: unknown; testRun?: string; seriesId?: string };
    if (typeof meta.conveyorSlot !== "string" || slots.has(meta.conveyorSlot.split("|")[1])) continue;
    const run = meta.testRun ? await db.publicationJob.findMany({ where: { meta: { path: ["testRun"], equals: meta.testRun } }, select: { id: true, status: true, externalId: true } }) : [];
    if (run.some((r) => r.externalId || !["QUEUED", "CANCELLED"].includes(r.status))) continue;
    await db.publicationJob.updateMany({ where: { id: { in: [j.id, ...run.map((r) => r.id)] }, status: "QUEUED" }, data: { status: "CANCELLED" } });
    if (meta.seriesId)
      await db.series.updateMany({
        where: { id: meta.seriesId, stage: "TESTING", testJobId: j.id },
        data: { stage: "NEW", testJobId: null, testNote: null, testQueuedAt: j.createdAt },
      });
    released++;
  }
  return released;
}

/** Worker: fills today's free test slots on every test channel. Idempotent per slot. */
/**
 * A test channel switched to main: its planned tests that haven't started uploading are called off,
 * and their series go back to the pool to be tested on another test channel.
 */
export async function releaseTestsOnMainChannels() {
  const jobs = await db.publicationJob.findMany({
    where: {
      status: "QUEUED",
      externalId: null,
      account: { platform: "YOUTUBE", role: "MAIN" },
    },
    select: { id: true, meta: true },
  });
  const tests = jobs.filter((j) => typeof (j.meta as { conveyorSlot?: unknown } | null)?.conveyorSlot === "string");
  for (const j of tests) {
    await db.publicationJob.update({ where: { id: j.id }, data: { status: "CANCELLED" } });
    await db.series.updateMany({ where: { testJobId: j.id, stage: "TESTING" }, data: { stage: "NEW", testJobId: null, testNote: null } });
  }
  return tests.length;
}

export async function scheduleTests(now = new Date()) {
  const s = await getConveyorSettings();
  if (!s.enabled) return [];
  await releaseTestsOnMainChannels();
  await releaseStaleTestSlots(s, now);
  const created: { account: string; series: string; at: Date }[] = [];
  for (const geo of Object.keys(GEOS) as Geo[]) {
    const tests = await channels("TEST", geo);
    if (!tests.length) continue;
    if ((await testBacklog(geo, s)) > s.backlogDays) continue;
    const tz = geoTz(geo);
    const today = DateTime.fromJSDate(now, { zone: tz }).startOf("day");
    // Today and tomorrow are planned ahead, so the whole flow shows in Publications.
    for (let d = 0; d < TEST_DAYS_AHEAD; d++) {
      const day = today.plus({ days: d });
      for (const [index, account] of tests.entries()) {
        const taken = await db.publicationJob.findMany({
          where: { accountId: account.id, status: { not: "CANCELLED" }, meta: { path: ["conveyorSlot"], string_starts_with: `${day.toISODate()}|` } },
          select: { meta: true },
        });
        const used = new Set(taken.map((j) => (j.meta as { conveyorSlot?: string }).conveyorSlot));
        // Anything else on this channel today (older slot times, manual tests) keeps its distance too.
        const near = await db.publicationJob.findMany({
          where: { accountId: account.id, status: { not: "CANCELLED" }, scheduledAt: { gte: day.toJSDate(), lt: day.plus({ days: 1 }).toJSDate() } },
          select: { scheduledAt: true },
        });
        for (const t of testTimes(account, index, day, s, tz)) {
          const key = `${day.toISODate()}|${t.slot}`;
          if (used.has(key) || t.at.getTime() < now.getTime() + 5 * 60_000) continue;
          // A channel shifted far enough to land past the window skips that slot.
          if (t.at.getTime() > at(day, WINDOW.to, tz).getTime()) continue;
          if (near.some((j) => Math.abs(j.scheduledAt.getTime() - t.at.getTime()) < testGapMin(s) * 60_000)) continue;
          // A series that can't be tested (no file) is set aside and the next one is tried.
          for (let tries = 0; tries < 5; tries++) {
            const series = await nextSeries(s);
            if (!series) break;
            try {
              const job = await startSeriesTest({ seriesId: series.id, testAccountId: account.id, launchAccountId: null, at: t.at, tz });
              await db.publicationJob.update({ where: { id: job.id }, data: { meta: { ...((job.meta ?? {}) as object), conveyorSlot: key } } });
              created.push({ account: account.handle, series: series.title, at: t.at });
              near.push({ scheduledAt: t.at });
              break;
            } catch (e) {
              await db.series.update({ where: { id: series.id }, data: { stage: "TEST_FAILED", testQueuedAt: null, testNote: `Не удалось поставить в тест: ${(e as Error).message}` } });
            }
          }
        }
      }
    }
  }
  return created;
}

// ---------- main channels ----------

/** YouTube searches for main-channel uniqueness: 100 units each, so few a day and only while units are spare. */
const UNIQUE_CHECKS_PER_DAY = 30;
async function uniqueCheckAllowed() {
  if (!(await quotaAllows("extra"))) return false;
  const done = await db.series.count({ where: { ytCompetitionAt: { gt: new Date(Date.now() - 24 * 3600_000) } } });
  return done < UNIQUE_CHECKS_PER_DAY;
}

/**
 * True when the series may go on a main channel under «only unique stories»; null when it isn't known yet
 * (not searched, and no search allowed right now).
 */
export async function uniqueEnough(series: Pick<Series, "id" | "title" | "ytCompetition" | "ytCompetitionAt">, max: number): Promise<boolean | null> {
  if (!max || pickedFor(series.title)) return true;
  let views = series.ytCompetitionAt ? series.ytCompetition : null;
  if (views === null) {
    if (!(await uniqueCheckAllowed())) return null;
    views = await checkCompetition(series).catch((e) => {
      console.warn(`[unique] ${series.title}: ${(e as Error).message}`);
      return null;
    });
    if (views === null) return null;
  }
  return views < max;
}

/**
 * Puts the first N episodes of a passed series in line on ONE main channel: the least busy of all
 * main channels whose geo the series may play in. A series never goes to two main channels.
 */
export async function enqueueMain(seriesId: string) {
  const s = await getConveyorSettings();
  const series = await db.series.findUniqueOrThrow({ where: { id: seriesId }, include: { episodes: { orderBy: [{ season: "asc" }, { number: "asc" }] } } });
  const eps = series.episodes.slice(0, s.mainEpisodes);
  // English only for now (main channels are English-speaking).
  if (series.contentLang && series.contentLang !== "en") return [];
  const only = pickedFor(series.title);
  const mains = (await channels("MAIN")).filter((m) => series.allowedGeos.includes(m.geo as string) && (!only || m.handle === only));
  if (!mains.length) return [];
  // Already lined up on a main channel, or already out on one (e.g. launched before the conveyor): leave it.
  if (await db.channelQueueItem.findFirst({ where: { seriesId, account: { role: "MAIN", platform: "YOUTUBE" } } })) return [];
  if (await alreadyOnMain(seriesId)) return [];
  // Only stories YouTube doesn't already show; an unknown one waits for its search (backfill retries).
  if ((await uniqueEnough(series, s.mainMaxViews)) !== true) return [];
  const load = await Promise.all(mains.map(async (m) => ({ m, n: await mainLoad(m.id) })));
  const target = load.sort((x, y) => x.n - y.n)[0].m;
  // Mains are Shorts channels: a series with an episode YouTube would make a regular video stays off them.
  const long = await longEpisode(eps, target);
  if (long) {
    await db.series.update({ where: { id: seriesId }, data: { mainSkip: long } });
    return [];
  }
  const last = await db.channelQueueItem.findFirst({ where: { accountId: target.id }, orderBy: { position: "desc" } });
  let pos = (last?.position ?? 0) + 1;
  for (const ep of eps)
    await db.channelQueueItem.upsert({
      where: { accountId_episodeId: { accountId: target.id, episodeId: ep.id } },
      update: {},
      create: { accountId: target.id, seriesId, episodeId: ep.id, position: pos++ },
    });
  return [target];
}

/**
 * All main channels share one line: when one has far more waiting than another (e.g. a channel was
 * just added), whole series that haven't been given a time yet move from the end of the busiest line
 * to the end of the least busy channel they may play on. Episodes of a series stay together, in order.
 */
export async function rebalanceMain() {
  const mains = await channels("MAIN");
  if (mains.length < 2) return 0;
  let moved = 0;
  for (let guard = 0; guard < 300; guard++) {
    const load = await Promise.all(mains.map(async (m) => ({ m, n: await mainLoad(m.id) })));
    let didMove = false;
    for (const src of [...load].sort((a, b) => b.n - a.n)) {
      const last = await db.channelQueueItem.findFirst({ where: { accountId: src.m.id }, orderBy: { position: "desc" }, include: { series: { select: { title: true, allowedGeos: true } } } });
      if (!last || pickedFor(last.series.title)) continue; // hand-picked for this channel: stays
      const group = await db.channelQueueItem.findMany({ where: { accountId: src.m.id, seriesId: last.seriesId }, orderBy: { position: "asc" } });
      if (group.some((i) => i.jobId)) continue;
      const dest = load.filter((l) => l.m.id !== src.m.id && last.series.allowedGeos.includes(l.m.geo as string)).sort((a, b) => a.n - b.n)[0];
      if (!dest || src.n - dest.n <= group.length) continue;
      const tail = await db.channelQueueItem.findFirst({ where: { accountId: dest.m.id }, orderBy: { position: "desc" } });
      let pos = (tail?.position ?? 0) + 1;
      for (const i of group) await db.channelQueueItem.update({ where: { id: i.id }, data: { accountId: dest.m.id, position: pos++ } });
      moved += group.length;
      didMove = true;
      break;
    }
    if (!didMove) break;
  }
  return moved;
}

async function longEpisode(eps: Episode[], account: SocialAccount) {
  for (const ep of eps) {
    const sec = await notAShort(ep, account);
    if (sec !== null) return `Серия ${ep.number} длиннее Shorts (${fmtLen(sec)}): на боевые не идёт`;
  }
  return null;
}

/**
 * Waiting series on main channels with an episode that would go out as a regular video instead of a
 * Short (over 3 min): taken off the line while none of their episodes has been uploaded yet.
 */
export async function dropLongMain() {
  const items = await db.channelQueueItem.findMany({ where: { account: { role: "MAIN", platform: "YOUTUBE" } }, include: { account: true, series: { select: { title: true } } }, orderBy: { position: "asc" } });
  const eps = new Map((await db.episode.findMany({ where: { id: { in: items.map((i) => i.episodeId) } } })).map((e) => [e.id, e]));
  const groups = new Map<string, typeof items>();
  for (const i of items) groups.set(`${i.accountId}|${i.seriesId}`, [...(groups.get(`${i.accountId}|${i.seriesId}`) ?? []), i]);
  const dropped: string[] = [];
  for (const group of groups.values()) {
    const jobs = (await Promise.all(group.map((i) => (i.jobId ? db.publicationJob.findUnique({ where: { id: i.jobId } }) : null)))).filter(Boolean);
    if (jobs.some((j) => j!.externalId || !["QUEUED", "CANCELLED"].includes(j!.status))) continue; // already started going out
    const long = await longEpisode(group.flatMap((i) => (eps.has(i.episodeId) ? [eps.get(i.episodeId)!] : [])), group[0].account);
    if (!long) continue;
    for (const j of jobs) if (j && j.status === "QUEUED") await db.publicationJob.update({ where: { id: j.id }, data: { status: "CANCELLED" } });
    await db.channelQueueItem.deleteMany({ where: { id: { in: group.map((i) => i.id) } } });
    await db.series.update({ where: { id: group[0].seriesId }, data: { mainSkip: long } });
    dropped.push(`${group[0].series.title}: ${long}`);
  }
  return dropped;
}

/**
 * Series in another language (e.g. Spanish, marked by hand or by the title guess) come off the
 * English main channels: what isn't public yet is called off, what already went out stays.
 */
export async function dropForeignMain(now = new Date()) {
  const items = await db.channelQueueItem.findMany({
    where: { account: { role: "MAIN" }, series: { contentLang: { not: null }, NOT: { contentLang: "en" } } },
    include: { series: { select: { title: true, contentLang: true } } },
  });
  const dropped = new Set<string>();
  for (const i of items) {
    const j = i.jobId ? await db.publicationJob.findUnique({ where: { id: i.jobId } }) : null;
    if (j && ["PUBLISHED", "MANUALLY_SCHEDULED"].includes(j.status)) continue;
    if (j && j.externalId && j.scheduledAt.getTime() <= now.getTime() + 5 * 60_000) continue; // opening right now
    if (j && !["CANCELLED", "CANCEL_PENDING"].includes(j.status))
      await db.publicationJob.update({ where: { id: j.id }, data: { status: j.externalId ? "CANCEL_PENDING" : "CANCELLED", nextAttemptAt: null } });
    await db.channelQueueItem.delete({ where: { id: i.id } });
    dropped.add(`${i.series.title} (${i.series.contentLang})`);
  }
  return [...dropped];
}

/**
 * «Only unique stories» on main channels: waiting series whose name YouTube already shows with too many
 * views leave the line (their not-uploaded jobs are cancelled). Unknown ones are searched a few a day,
 * nearest first. Uploads already made stay: the upload is spent and the check comes after.
 */
export async function dropCrowdedMain(now = new Date()) {
  const { mainMaxViews: max } = await getConveyorSettings();
  if (!max) return [];
  const items = await db.channelQueueItem.findMany({
    where: { account: { role: "MAIN", platform: "YOUTUBE", status: "ACTIVE" } },
    include: { series: { select: { id: true, title: true, ytCompetition: true, ytCompetitionAt: true } } },
    orderBy: { position: "asc" },
  });
  const jobs = new Map((await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId).filter(Boolean) as string[] } } })).map((j) => [j.id, j]));
  const verdict = new Map<string, boolean | null>();
  const dropped = new Set<string>();
  for (const i of items) {
    const j = i.jobId ? jobs.get(i.jobId) : null;
    if (j && (j.externalId || !["QUEUED", "DRAFT", "BLOCKED", "FAILED", "ACTION_REQUIRED"].includes(j.status))) continue;
    if (!verdict.has(i.seriesId)) verdict.set(i.seriesId, await uniqueEnough(i.series, max));
    if (verdict.get(i.seriesId) !== false) continue;
    if (j) await db.publicationJob.update({ where: { id: j.id }, data: { status: "CANCELLED", nextAttemptAt: null } });
    await db.channelQueueItem.delete({ where: { id: i.id } });
    dropped.add(`${i.series.title} (${i.series.ytCompetition} просм. на YouTube)`);
  }
  return [...dropped];
}

/** A public upload of this series exists on some main channel outside the conveyor's queue. */
async function alreadyOnMain(seriesId: string, exceptAccountId?: string) {
  const ep = await db.episode.findFirst({ where: { seriesId, mainUrl: { not: null } } });
  if (ep) return true;
  const job = await db.publicationJob.findFirst({
    where: {
      platform: "YOUTUBE",
      visibility: "PUBLIC",
      status: { notIn: ["CANCELLED", "DRAFT", "BLOCKED", "FAILED"] },
      // Out means on YouTube already: uploaded (scheduled or public) or published.
      AND: [{ OR: [{ externalId: { not: null } }, { status: { in: ["PUBLISHED", "MANUALLY_SCHEDULED"] } }] }],
      account: { role: "MAIN" },
      ...(exceptAccountId ? { accountId: { not: exceptAccountId } } : {}),
      OR: [{ meta: { path: ["seriesId"], equals: seriesId } }, { rule: { seriesId } }],
    },
    select: { id: true },
  });
  return Boolean(job);
}

/**
 * A series lined up on a main channel that is already out on another main channel is a duplicate:
 * its waiting episodes (and jobs not uploaded yet) are dropped from this channel.
 */
export async function dropMainDuplicates() {
  const items = await db.channelQueueItem.findMany({ where: { account: { role: "MAIN", platform: "YOUTUBE" } }, include: { series: { select: { title: true } } } });
  const groups = new Map<string, typeof items>();
  for (const i of items) groups.set(`${i.accountId}|${i.seriesId}`, [...(groups.get(`${i.accountId}|${i.seriesId}`) ?? []), i]);
  const dropped: string[] = [];
  for (const group of groups.values()) {
    const { accountId, seriesId } = group[0];
    const jobs = (await Promise.all(group.map((i) => (i.jobId ? db.publicationJob.findUnique({ where: { id: i.jobId } }) : null)))).filter(Boolean);
    if (jobs.some((j) => j!.externalId || !["QUEUED", "CANCELLED"].includes(j!.status))) continue; // this channel already has it out
    const ours = new Set(group.map((i) => i.jobId).filter(Boolean));
    const other = await db.publicationJob.findFirst({
      where: {
        platform: "YOUTUBE", visibility: "PUBLIC", status: { notIn: ["CANCELLED", "DRAFT", "BLOCKED", "FAILED"] },
        AND: [{ OR: [{ externalId: { not: null } }, { status: { in: ["PUBLISHED", "MANUALLY_SCHEDULED"] } }] }],
        account: { role: "MAIN" }, accountId: { not: accountId }, OR: [{ meta: { path: ["seriesId"], equals: seriesId } }, { rule: { seriesId } }],
      },
      select: { id: true },
    });
    const viaUrl = await db.episode.findFirst({ where: { seriesId, mainUrl: { not: null } } });
    if (!other && !viaUrl) continue;
    for (const j of jobs) if (j && ours.has(j.id) && j.status === "QUEUED") await db.publicationJob.update({ where: { id: j.id }, data: { status: "CANCELLED" } });
    await db.channelQueueItem.deleteMany({ where: { id: { in: group.map((i) => i.id) } } });
    dropped.push(group[0].series.title);
  }
  return dropped;
}

/** How many waiting episodes per channel get their version made ahead (8 days at 4 a day). */
const VERSIONS_AHEAD = 32;

/**
 * Uniqueization: a main channel with its own edit template publishes its own version of each episode.
 * A version is made (and rendered by the agent or the server) as soon as the episode is in the
 * channel's line; once it is ready, a planned job that hasn't started uploading switches to it.
 * Until then the job keeps the original, so a slow render never holds up a slot.
 */
export async function prepareChannelVersions() {
  const mains = (await Promise.all(SOCIAL.concat("YOUTUBE").map((p) => channels("MAIN", undefined, p)))).flat().filter((m) => m.editTemplateId);
  let made = 0;
  let attached = 0;
  let remade = 0;
  for (const m of mains) {
    const items = await db.channelQueueItem.findMany({ where: { accountId: m.id }, include: { series: { select: { id: true } } } });
    const jobs = new Map(
      (await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId).filter(Boolean) as string[] } } })).map((j) => [j.id, j]),
    );
    const open = items.filter((i) => {
      const j = i.jobId ? jobs.get(i.jobId) : null;
      return !j || (j.status === "QUEUED" && !j.externalId);
    });
    const existing = await db.videoVariant.findMany({ where: { accountId: m.id, episodeId: { in: open.map((i) => i.episodeId) } }, select: { id: true, episodeId: true } });
    const have = new Set(existing.map((v) => v.episodeId));
    // The channel's template changed: episodes that haven't gone out yet are remade with it, soonest slot first.
    const when = (i: (typeof open)[number]) => (i.jobId ? jobs.get(i.jobId)?.scheduledAt?.getTime() : undefined) ?? Number.MAX_SAFE_INTEGER;
    const byEpisode = new Map(existing.map((v) => [v.episodeId, v.id]));
    remade += await remakeStaleVariants(
      m.editTemplateId!,
      [...open].sort((a, b) => when(a) - when(b)).map((i) => byEpisode.get(i.episodeId)).filter(Boolean) as string[],
    );
    // Only the next ~8 days per channel: renders wait on the small server disk until their slot.
    const next = new Set([...open].sort((a, b) => when(a) - when(b) || a.position - b.position).slice(0, VERSIONS_AHEAD).map((i) => i.id));
    const missing = open.filter((i) => next.has(i.id) && !have.has(i.episodeId));
    const bySeries = new Map<string, string[]>();
    for (const i of missing) {
      const ep = await db.episode.findUnique({ where: { id: i.episodeId }, select: { season: true, number: true } });
      if (ep) bySeries.set(i.seriesId, [...(bySeries.get(i.seriesId) ?? []), `${ep.season}:${ep.number}`]);
    }
    for (const [seriesId, episodes] of bySeries) {
      try {
        made += (await createVariants({ templateId: m.editTemplateId, seriesId, episodes, accountIds: [m.id], pool: 0 })).created;
      } catch (e) {
        console.warn(`[conveyor] versions for @${m.handle}: ${(e as Error).message}`);
      }
    }
    // Ready versions replace the original on jobs that haven't started uploading.
    for (const i of open) {
      const j = i.jobId ? jobs.get(i.jobId) : null;
      if (!j) continue;
      const v = await db.videoVariant.findUnique({
        where: { episodeId_accountId: { episodeId: i.episodeId, accountId: m.id } },
        include: { output: { include: { versions: { where: { isCurrent: true } } } } },
      });
      const out = v?.status === "READY" ? v.output?.versions[0] : null;
      if (!v || !out || j.assetVersionId === out.id) continue;
      await db.publicationJob.update({
        where: { id: j.id },
        data: { assetVersionId: out.id, meta: { ...((j.meta ?? {}) as object), variantId: v.id, variantCode: v.code, assetId: v.output!.id } },
      });
      attached++;
    }
  }
  return { made, attached, remade };
}

/** Passed series that aren't lined up on any main channel yet (e.g. no channel fit when they passed). */
async function backfillMain() {
  const mains = await channels("MAIN");
  if (!mains.length) return;
  const geos = [...new Set(mains.map((m) => m.geo as string))];
  const passed = await db.series.findMany({
    where: { stage: "IN_WORK", bannedAt: null, mainSkip: null, allowedGeos: { hasSome: geos }, queueItems: { none: { account: { role: "MAIN", platform: "YOUTUBE" } } } },
    select: { id: true },
    // Oldest passes first.
    orderBy: { inWorkAt: "asc" },
  });
  for (const p of passed) await enqueueMain(p.id);
}

/**
 * More episodes per series (mainEpisodes raised, e.g. 3 → 5 on 2026-12-17): a series already lined up or
 * out on ONE main channel gets its next episodes on that same channel, at the end of its line. Only
 * episodes after the last one it already has (a dropped earlier one is never brought back), only Shorts,
 * only series still in work, English, without a skip reason and still unique enough.
 */
export async function extendMain() {
  const s = await getConveyorSettings();
  const mains = await channels("MAIN");
  if (!mains.length) return [];
  const mainIds = new Set(mains.map((m) => m.id));
  const items = await db.channelQueueItem.findMany({
    where: { account: { role: "MAIN", platform: "YOUTUBE" } },
    select: { accountId: true, seriesId: true, episodeId: true },
  });
  const bySeries = new Map<string, { accounts: Set<string>; eps: Set<string> }>();
  for (const i of items) {
    const g = bySeries.get(i.seriesId) ?? { accounts: new Set(), eps: new Set() };
    g.accounts.add(i.accountId);
    g.eps.add(i.episodeId);
    bySeries.set(i.seriesId, g);
  }
  const out: string[] = [];
  const candidates = [...bySeries].filter(([, g]) => g.accounts.size === 1 && g.eps.size < s.mainEpisodes && mainIds.has([...g.accounts][0]));
  if (!candidates.length) return out;
  const series = await db.series.findMany({
    where: { id: { in: candidates.map(([id]) => id) }, stage: "IN_WORK", bannedAt: null, mainSkip: null, OR: [{ contentLang: null }, { contentLang: "en" }] },
    include: { episodes: { orderBy: [{ season: "asc" }, { number: "asc" }] } },
  });
  for (const se of series) {
    const g = bySeries.get(se.id)!;
    const account = mains.find((m) => m.id === [...g.accounts][0])!;
    const first = se.episodes.slice(0, s.mainEpisodes);
    const lastHad = first.reduce((k, e, idx) => (g.eps.has(e.id) ? idx : k), -1);
    if (lastHad < 0) continue;
    const add: Episode[] = [];
    for (const ep of first.slice(lastHad + 1)) {
      if ((await longEpisode([ep], account)) !== null) break; // a regular video, not a Short: stop before it
      add.push(ep);
    }
    if (!add.length) continue;
    if ((await uniqueEnough(se, s.mainMaxViews)) !== true) continue;
    const tail = await db.channelQueueItem.findFirst({ where: { accountId: account.id }, orderBy: { position: "desc" } });
    let pos = (tail?.position ?? 0) + 1;
    for (const ep of add)
      await db.channelQueueItem.upsert({
        where: { accountId_episodeId: { accountId: account.id, episodeId: ep.id } },
        update: {},
        create: { accountId: account.id, seriesId: se.id, episodeId: ep.id, position: pos++ },
      });
    out.push(`${se.title} +${add.length} → @${account.handle}`);
  }
  return out;
}

/** Free slots on a main channel for the next days, skipping times it already has a publication near. */
async function freeMainSlots(account: SocialAccount, times: string[], now: Date, ignore = new Set<string>()) {
  const tz = geoTz(account.geo as Geo);
  const today = DateTime.fromJSDate(now, { zone: tz }).startOf("day");
  const until = today.plus({ days: MAIN_DAYS_AHEAD + 1 }).toJSDate();
  const taken = await db.publicationJob.findMany({
    where: { accountId: account.id, status: { notIn: ["CANCELLED", "DRAFT", "BLOCKED"] }, scheduledAt: { gte: new Date(now.getTime() - SLOT_CLEARANCE_MIN * 60_000), lte: until } },
    select: { id: true, scheduledAt: true },
  });
  const busy = taken.filter((b) => !ignore.has(b.id));
  const slots: Date[] = [];
  for (let d = 0; d <= MAIN_DAYS_AHEAD; d++)
    for (const time of [...times].sort()) {
      const t = at(today.plus({ days: d }), time, tz);
      if (t.getTime() < now.getTime() + 20 * 60_000) continue;
      if (busy.some((b) => Math.abs(b.scheduledAt.getTime() - t.getTime()) < SLOT_CLEARANCE_MIN * 60_000)) continue;
      slots.push(t);
    }
  return slots;
}

/** Worker: gives free main-channel slots to the episodes waiting in line, in order. */
/**
 * Main channels: the queue goes out in order, each episode on the earliest free slot after the last
 * fixed one, so a series' episodes follow each other. Episodes already given a time move when the
 * order or the slots change: a job not yet uploaded just gets the new time; a video already uploaded
 * with a scheduled publish time is moved on YouTube too. Published or about-to-publish ones stay.
 */
export async function scheduleMain(now = new Date()) {
  const s = await getConveyorSettings();
  if (!s.enabled) return [];
  await backfillMain();
  for (const t of await extendMain()) console.log(`[conveyor] more episodes: ${t}`);
  for (const t of await dropMainDuplicates()) console.log(`[conveyor] duplicate dropped: ${t}`);
  for (const t of await dropLongMain()) console.log(`[conveyor] not a Short, dropped: ${t}`);
  for (const t of await dropForeignMain(now)) console.log(`[conveyor] not English, dropped: ${t}`);
  for (const t of await dropChildSeries(now)) console.log(`[conveyor] children in the story, off YouTube: ${t}`);
  for (const t of await dropCrowdedMain(now)) console.log(`[conveyor] already on YouTube, dropped: ${t}`);
  await rebalanceMain();
  // Hot themes (CEO, revenge, mafia, marriage) first, fantasy last, among series that haven't started.
  for (const m of await channels("MAIN")) {
    const moved = await prioritizeThemes(m.id);
    if (moved) console.log(`[conveyor] @${m.handle}: ${moved} series moved by theme`);
  }
  const pv = s.channelVersions ? await prepareChannelVersions() : { made: 0, attached: 0, remade: 0 };
  if (pv.made || pv.attached || pv.remade) console.log(`[conveyor] channel versions: ${pv.made} new, ${pv.remade} remade, ${pv.attached} attached`);
  const created: Placed[] = [];
  for (const account of await channels("MAIN")) await placeQueue(account, s.mainSlots, now, created);
  return created;
}

type Placed = { account: string; episode: string; at: Date };

/**
 * One account's line goes out in order, each episode on the earliest free slot after the last fixed one.
 * Jobs not sent yet move with the line; an uploaded YouTube video with its own publish time is moved on
 * YouTube; anything else already sent (TikTok, Instagram, manual packages) stays where it is.
 */
async function placeQueue(account: SocialAccount, times: string[], now: Date, created: Placed[]) {
  const tz = geoTz(account.geo as Geo);
  const items = await db.channelQueueItem.findMany({ where: { accountId: account.id }, orderBy: { position: "asc" }, include: { series: true } });
  if (!items.length) return;
  const jobs = await db.publicationJob.findMany({
    where: { id: { in: items.flatMap((i) => (i.jobId ? [i.jobId] : [])) } },
    include: { account: true, assetVersion: { include: { asset: true } } },
  });
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const stuck = new Set<string>(); // uploaded videos YouTube wouldn't move: they stay where they are
  // Moving an uploaded video costs 50 API units: not while the day's units are gone or nearly gone.
  const canMove = !(await quotaPausedUntil(now)) && (await quotaAllows("test", now));
  const kind = (id: string | null) => {
    const j = id ? byId.get(id) : undefined;
    if (!j) return "none" as const;
    if (stuck.has(j.id)) return "fixed" as const;
    const st = ((j.meta ?? {}) as { adapter?: { scheduledNatively?: boolean; manualOpen?: boolean } }).adapter ?? {};
    // A job the worker may already be sending (inside its adapter's lead time) stays put.
    const lead = Math.max(20, (adapterFor(account)?.leadMinutes(j) ?? 0) + 10);
    if (j.status === "QUEUED" && !j.externalId && j.scheduledAt.getTime() > now.getTime() + lead * 60_000) return "queued" as const;
    if (canMove && j.status === "PROCESSING" && j.externalId && st.scheduledNatively && !st.manualOpen && j.scheduledAt.getTime() > now.getTime() + MOVE_UPLOADED_MIN * 60_000)
      return "uploaded" as const;
    return "fixed" as const;
  };
  const plan = async () => {
    const seq = items.filter((i) => ["none", "queued", "uploaded"].includes(kind(i.jobId)));
    const moving = new Set(seq.flatMap((i) => (i.jobId ? [i.jobId] : [])));
    const fixedMax = Math.max(0, ...jobs.filter((j) => j.status !== "CANCELLED" && !moving.has(j.id)).map((j) => j.scheduledAt.getTime()));
    const slots = (await freeMainSlots(account, times, now, moving)).filter((t) => t.getTime() > fixedMax);
    return { seq, slots };
  };
  // Uploaded videos move on YouTube first; one that can't be moved stays put and the plan is redone around it.
  let { seq, slots } = await plan();
  for (let pass = 0; pass < 3; pass++) {
    let failed = false;
    for (const [k, item] of seq.entries()) {
      const job = item.jobId ? byId.get(item.jobId) : undefined;
      const slot = slots[k];
      if (!job || kind(job.id) !== "uploaded" || !slot || job.scheduledAt.getTime() === slot.getTime()) continue;
      try {
        await adapterFor(job.account)!.reschedule!(job, ((job.meta as any)?.adapter ?? {}) as Record<string, unknown>, slot);
        await db.publicationJob.update({
          where: { id: job.id },
          data: { scheduledAt: slot, localTime: toLocal(slot, job.timezone), deadlineAt: new Date(slot.getTime() + env().CATCHUP_WINDOW_MIN * 60_000) },
        });
        await audit("youtube.reschedule", "PublicationJob", job.id, null, { from: job.scheduledAt.toISOString(), to: slot.toISOString() });
        job.scheduledAt = slot;
      } catch (e) {
        await notify(`conveyor:${item.id}`, "conveyor", `@${account.handle}: YouTube не дал перенести «${item.series.title}»: ${(e as Error).message.slice(0, 150)}`, "/youtube");
        stuck.add(job.id);
        failed = true;
      }
    }
    if (!failed) break;
    ({ seq, slots } = await plan());
  }
  if (!seq.length) return;
  for (const [k, item] of seq.entries()) {
    const slot = slots[k];
    const job = item.jobId ? byId.get(item.jobId) : undefined;
    if (job) {
      if (!slot) {
        if (kind(job.id) === "queued") {
          await db.publicationJob.update({ where: { id: job.id }, data: { status: "CANCELLED" } });
          await db.channelQueueItem.update({ where: { id: item.id }, data: { jobId: null } });
        }
        continue;
      }
      if (job.scheduledAt.getTime() === slot.getTime() || kind(job.id) !== "queued") continue;
      await db.publicationJob.update({
        where: { id: job.id },
        data: { scheduledAt: slot, localTime: toLocal(slot, job.timezone), deadlineAt: new Date(slot.getTime() + env().CATCHUP_WINDOW_MIN * 60_000) },
      });
      continue;
    }
    if (!slot) continue; // jobs further down the line may still have to give their slots up
    const ep = await db.episode.findUnique({ where: { id: item.episodeId } });
    if (!ep) {
      await db.channelQueueItem.delete({ where: { id: item.id } });
      break; // positions shift; the next tick places the rest
    }
    try {
      // ":ep:<id>" + purpose "launch" let the weekly planner count it as already out on this channel.
      const j = await queueAt(
        { series: item.series, ep, account, visibility: "PUBLIC", instanceKey: `conveyor:ep:${ep.id}`, meta: { purpose: "launch", conveyor: true } },
        slot,
        tz,
      );
      await db.channelQueueItem.update({ where: { id: item.id }, data: { jobId: j.id } });
      created.push({ account: account.handle, episode: `${item.series.title} S${ep.season}E${ep.number}`, at: slot });
    } catch (e) {
      await notify(`conveyor:${item.id}`, "conveyor", `@${account.handle}: не удалось поставить «${item.series.title}» S${ep.season}E${ep.number}: ${(e as Error).message.slice(0, 150)}`, "/youtube");
      break; // keep the order: don't jump ahead to the next episode
    }
  }
}


/** Platforms that take passed series besides YouTube. Each series goes to ONE account per platform. */
export const SOCIAL: Platform[] = ["TIKTOK", "INSTAGRAM"];
/** Episodes waiting per TikTok / Instagram account before the next passed series is lined up. */
const SOCIAL_LINE_DAYS = 3;

/**
 * Lines up a passed series on the least busy account of one platform whose geo the series may play in.
 * Same rules as the YouTube main channels: English only, Shorts length, first N episodes, never twice.
 */
export async function enqueueSocial(seriesId: string, platform: Platform, s: ConveyorSettings) {
  const series = await db.series.findUniqueOrThrow({ where: { id: seriesId }, include: { episodes: { orderBy: [{ season: "asc" }, { number: "asc" }] } } });
  if (series.contentLang && series.contentLang !== "en") return null;
  if (await db.channelQueueItem.findFirst({ where: { seriesId, account: { platform } } })) return null;
  const out = await db.publicationJob.findFirst({
    where: { platform, status: { notIn: ["CANCELLED", "DRAFT", "BLOCKED", "FAILED"] }, meta: { path: ["seriesId"], equals: seriesId } },
    select: { id: true },
  });
  if (out) return null;
  const accounts = (await channels("MAIN", undefined, platform)).filter((a) => series.allowedGeos.includes(a.geo as string));
  if (!accounts.length) return null;
  const load = await Promise.all(accounts.map(async (a) => ({ a, n: await db.channelQueueItem.count({ where: { accountId: a.id, jobId: null } }) })));
  const target = load.sort((x, y) => x.n - y.n)[0].a;
  const eps = series.episodes.slice(0, s.mainEpisodes);
  const long = await longEpisode(eps, target);
  if (long) {
    await db.series.update({ where: { id: seriesId }, data: { mainSkip: long } });
    return null;
  }
  const last = await db.channelQueueItem.findFirst({ where: { accountId: target.id }, orderBy: { position: "desc" } });
  let pos = (last?.position ?? 0) + 1;
  for (const ep of eps)
    await db.channelQueueItem.upsert({
      where: { accountId_episodeId: { accountId: target.id, episodeId: ep.id } },
      update: {},
      create: { accountId: target.id, seriesId, episodeId: ep.id, position: pos++ },
    });
  return target;
}

/**
 * Worker: TikTok and Instagram accounts (role «Боевой», geo set) get the series that passed the
 * YouTube test, oldest pass first, a few days' worth at a time, and publish them at their own slots.
 * Manual TikTok accounts get packages to post by hand; Upload-Post / API accounts post by themselves.
 */
export async function scheduleSocial(now = new Date()) {
  const s = await getConveyorSettings();
  if (!s.enabled || !s.socialSlots.length) return [];
  const created: Placed[] = [];
  for (const platform of SOCIAL) {
    const accounts = await channels("MAIN", undefined, platform);
    if (!accounts.length) continue;
    const want = accounts.length * s.socialSlots.length * SOCIAL_LINE_DAYS;
    const waiting = () => db.channelQueueItem.count({ where: { accountId: { in: accounts.map((a) => a.id) }, jobId: null } });
    if ((await waiting()) < want) {
      const geos = [...new Set(accounts.map((a) => a.geo as string))];
      const passed = await db.series.findMany({
        where: {
          stage: "IN_WORK", bannedAt: null, mainSkip: null, allowedGeos: { hasSome: geos },
          OR: [{ contentLang: null }, { contentLang: "en" }],
          queueItems: { none: { account: { platform } } },
        },
        select: { id: true },
        orderBy: { inWorkAt: "asc" },
        take: 40,
      });
      for (const p of passed) {
        const t = await enqueueSocial(p.id, platform, s);
        if (t) console.log(`[conveyor] ${platform}: series ${p.id} lined up on @${t.handle}`);
        if ((await waiting()) >= want) break;
      }
    }
    for (const account of accounts) await placeQueue(account, s.socialSlots, now, created);
  }
  return created;
}
