import { DateTime } from "luxon";
import { db } from "@/lib/db";
import { apiUser, json } from "@/lib/apiAuth";
import { env } from "@/lib/env";
import { backlogDays, GEOS, getConveyorSettings, isGeo } from "@/lib/conveyor";
import { loadChannelStats } from "@/components/channelStats";
import { filmCandidates } from "@/lib/films";
import { hitSeries } from "@/lib/themes";

export const dynamic = "force-dynamic";

const OPEN = ["QUEUED", "SENT", "PROCESSING", "PUBLISHED", "MANUALLY_SCHEDULED", "ACTION_REQUIRED"] as const;

/**
 * GET /api/v1/report — everything the daily report needs, as JSON (times in UTC ISO, plus the base zone).
 * Read-only. Works with the cloud token, so the report needs no browser.
 */
export async function GET() {
  const { error } = await apiUser();
  if (error) return error;
  const now = new Date();
  const since = new Date(now.getTime() - 24 * 3600_000);
  const tz = env().BASE_TIMEZONE;
  const s = await getConveyorSettings();

  // ---- channel stats (latest snapshot vs previous day) ----
  const st = await loadChannelStats();
  const stats = st.rows.map(({ a, last, prev, fresh }) => ({
    handle: a.handle,
    role: a.role,
    geo: a.geo,
    day: last.day,
    takenAt: last.takenAt,
    subscribers: last.subscribers,
    views: last.views,
    likes: last.likes,
    comments: last.comments,
    publicVideos: last.publicVideos,
    delta: prev ? { subscribers: last.subscribers - prev.subscribers, views: last.views - prev.views, likes: last.likes - prev.likes, publicVideos: last.publicVideos - prev.publicVideos, vsDay: prev.day } : null,
    top: last.top,
    publishedLast24h: fresh,
  }));

  const channels = await db.socialAccount.findMany({
    where: { platform: "YOUTUBE" },
    select: { id: true, handle: true, role: true, geo: true, status: true, lastError: true, editTemplateId: true, editTemplate: { select: { name: true } } },
    orderBy: [{ role: "asc" }, { handle: "asc" }],
  });
  const handle = new Map(channels.map((c) => [c.id, c.handle]));
  const mains = channels.filter((c) => c.role === "MAIN" && c.status === "ACTIVE" && isGeo(c.geo));
  const tests = channels.filter((c) => c.role === "TEST");

  // ---- tests in the last 24 h ----
  const testJobs = await db.publicationJob.findMany({
    where: { accountId: { in: tests.map((t) => t.id) }, meta: { path: ["purpose"], equals: "test" }, scheduledAt: { gte: since, lte: now } },
    select: { accountId: true, status: true, scheduledAt: true, externalUrl: true, errorCode: true, errorMessage: true, meta: true, title: true },
    orderBy: { scheduledAt: "asc" },
  });
  const decided = await db.series.findMany({
    where: { testCheckedAt: { gte: since } },
    select: { id: true, title: true, stage: true, testNote: true, testCheckedAt: true, allowedGeos: true },
    orderBy: { testCheckedAt: "asc" },
  });
  const [catalog, testing, testQueued] = await Promise.all([
    db.series.groupBy({ by: ["stage"], _count: { _all: true }, where: { bannedAt: null } }),
    db.series.findMany({ where: { stage: "TESTING" }, select: { title: true, testJobId: true } }),
    db.series.count({ where: { testQueuedAt: { not: null }, stage: { not: "TESTING" } } }),
  ]);

  // ---- main channels: last 24 h, today, tomorrow, empty slots, queue ----
  const mainJobs = await db.publicationJob.findMany({
    where: { accountId: { in: mains.map((m) => m.id) }, scheduledAt: { gte: since, lte: new Date(now.getTime() + 3 * 86400_000) }, status: { not: "CANCELLED" } },
    select: { id: true, accountId: true, status: true, scheduledAt: true, title: true, caption: true, format: true, visibility: true, externalUrl: true, errorCode: true, errorMessage: true, meta: true },
    orderBy: { scheduledAt: "asc" },
  });
  const backlog = await backlogDays(null, s);
  // Passed series that never went on a main channel, by how many views their story already has on YouTube.
  const spare = await db.series.findMany({
    where: {
      stage: "IN_WORK", bannedAt: null, mainSkip: null, OR: [{ contentLang: null }, { contentLang: "en" }],
      queueItems: { none: { account: { role: "MAIN", platform: "YOUTUBE" } } },
    },
    select: { title: true, ytCompetition: true, ytCompetitionAt: true },
  });
  const inRange = (from: number, to: number) => spare.filter((x) => x.ytCompetitionAt && (x.ytCompetition ?? 0) >= from && (x.ytCompetition ?? 0) < to).length;
  const spareSeries = {
    unchecked: spare.filter((x) => !x.ytCompetitionAt).length,
    under10k: inRange(0, 1e4), to50k: inRange(1e4, 5e4), to200k: inRange(5e4, 2e5), to1m: inRange(2e5, 1e6), over1m: inRange(1e6, Infinity),
  };
  const spareTitles = spare.filter((x) => x.ytCompetitionAt && (x.ytCompetition ?? 0) < 1e6).sort((a, b) => (a.ytCompetition ?? 0) - (b.ytCompetition ?? 0)).map((x) => ({ title: x.title, views: x.ytCompetition }));
  // ---- hits: the series of a channel's 100+ video and whether it still has episodes to send ----
  const hits = [];
  for (const m of mains) {
    const id = await hitSeries(m.id);
    const se = id ? await db.series.findUnique({ where: { id }, include: { episodes: { select: { id: true, season: true, number: true } } } }) : null;
    if (!se) continue;
    const line = await db.channelQueueItem.findMany({ where: { accountId: m.id, seriesId: se.id }, select: { episodeId: true } });
    hits.push({ channel: m.handle, series: se.title, stage: se.stage, mainSkip: se.mainSkip, ytCompetition: se.ytCompetition, episodesInCatalog: se.episodes.length, inLine: line.length });
  }
  const mainOut = await Promise.all(
    mains.map(async (m) => {
      const zone = GEOS[m.geo as keyof typeof GEOS].tz;
      const mine = mainJobs.filter((j) => j.accountId === m.id);
      const local = DateTime.fromJSDate(now, { zone });
      const day = (d: DateTime) => {
        const jobs = mine.filter((j) => DateTime.fromJSDate(j.scheduledAt, { zone }).hasSame(d, "day") && j.visibility === "PUBLIC" && (OPEN as readonly string[]).includes(j.status));
        const shorts = jobs.filter((j) => j.format !== "YT_VIDEO");
        return {
          date: d.toISODate(),
          slots: s.mainSlots.length,
          shorts: shorts.length,
          emptySlots: Math.max(0, s.mainSlots.length - shorts.length),
          items: jobs.map((j) => ({ at: j.scheduledAt, local: DateTime.fromJSDate(j.scheduledAt, { zone }).toFormat("HH:mm"), title: j.title ?? j.caption.slice(0, 80), status: j.status, film: j.format === "YT_VIDEO", url: j.externalUrl })),
        };
      };
      const waiting = await db.channelQueueItem.count({ where: { accountId: m.id, jobId: null } });
      return {
        handle: m.handle,
        geo: m.geo,
        tz: zone,
        template: m.editTemplate?.name ?? null,
        published24h: mine
          .filter((j) => j.status === "PUBLISHED" && j.scheduledAt >= since && j.scheduledAt <= now)
          .map((j) => ({ at: j.scheduledAt, title: j.title ?? j.caption.slice(0, 80), url: j.externalUrl, film: j.format === "YT_VIDEO", visibility: j.visibility })),
        today: day(local),
        tomorrow: day(local.plus({ days: 1 })),
        waitingEpisodes: waiting,
        studioNeeded: mine.filter((j) => (j.meta as { adapter?: { manualOpen?: boolean } } | null)?.adapter?.manualOpen && j.status !== "PUBLISHED").map((j) => ({ title: j.title, at: j.scheduledAt, url: j.externalUrl })),
        lastError: m.lastError,
      };
    }),
  );

  // ---- jobs that need attention (any channel, last 7 days and ahead) ----
  const problems = await db.publicationJob.findMany({
    where: {
      OR: [
        { status: { in: ["ACTION_REQUIRED", "FAILED", "UNKNOWN", "CANCEL_PENDING"] }, updatedAt: { gte: new Date(now.getTime() - 7 * 86400_000) }, NOT: { errorCode: { in: ["MANUAL", "DISMISSED"] } } },
        { status: "QUEUED", scheduledAt: { lt: new Date(now.getTime() - 30 * 60_000) } },
      ],
      account: { status: "ACTIVE" },
    },
    select: { id: true, accountId: true, platform: true, status: true, scheduledAt: true, title: true, errorCode: true, errorMessage: true },
    orderBy: { scheduledAt: "desc" },
    take: 50,
  });

  // ---- main queues: non-English and the same series on two main channels ----
  const queue = await db.channelQueueItem.findMany({
    where: { accountId: { in: mains.map((m) => m.id) } },
    select: { accountId: true, seriesId: true, series: { select: { title: true, contentLang: true } } },
  });
  const bySeries = new Map<string, Set<string>>();
  for (const q of queue) bySeries.set(q.seriesId, (bySeries.get(q.seriesId) ?? new Set()).add(q.accountId));
  const seriesTitle = new Map(queue.map((q) => [q.seriesId, q.series.title]));
  const duplicates = [...bySeries].filter(([, a]) => a.size > 1).map(([id, a]) => ({ series: seriesTitle.get(id), channels: [...a].map((x) => handle.get(x)) }));
  const foreign = [...new Map(queue.filter((q) => q.series.contentLang && q.series.contentLang !== "en").map((q) => [q.seriesId, { series: q.series.title, lang: q.series.contentLang, channel: handle.get(q.accountId) }])).values()];

  // ---- versions (uniqueization renders) ----
  const variants = await db.videoVariant.groupBy({ by: ["status"], _count: { _all: true } });
  const variantErrors = await db.videoVariant.findMany({
    where: { status: "FAILED", updatedAt: { gte: since } },
    select: { code: true, error: true, account: { select: { handle: true } } },
    take: 10,
  });

  // ---- films ----
  const films = await db.compilation.findMany({
    where: { OR: [{ status: { notIn: ["PUBLISHED"] } }, { updatedAt: { gte: new Date(now.getTime() - 3 * 86400_000) } }] },
    select: { status: true, note: true, episodes: true, durationSec: true, updatedAt: true, accountId: true, mainJobId: true, series: { select: { title: true } } },
    orderBy: { updatedAt: "desc" },
    take: 40,
  });
  const filmJobs = new Map(
    (await db.publicationJob.findMany({ where: { id: { in: films.map((f) => f.mainJobId).filter(Boolean) as string[] } }, select: { id: true, externalUrl: true, scheduledAt: true, status: true } })).map((j) => [j.id, j]),
  );

  // ---- notifications, hooks ----
  const notifications = await db.notification.findMany({ where: { resolved: false }, orderBy: { updatedAt: "desc" }, take: 20, select: { kind: true, message: true, count: true, updatedAt: true } });
  const hooksMissing = await db.series.findMany({
    where: { stage: "IN_WORK", bannedAt: null, hookTitle: null },
    select: { id: true, title: true, contentLang: true, synopsis: true },
    orderBy: { inWorkAt: "desc" },
    take: 300,
  });

  return json({
    generatedAt: now,
    baseTimezone: tz,
    settings: { conveyor: s.enabled, mainSlots: s.mainSlots, mainEpisodes: s.mainEpisodes, testSlots: s.testSlots, channelVersions: s.channelVersions, mainMaxViews: s.mainMaxViews, filmAccounts: s.filmAccountIds.map((id) => handle.get(id) ?? id), filmAsap: s.filmAsap },
    stats,
    statsTakenAt: st.takenAt,
    goneChannels: st.gone,
    catalog: Object.fromEntries(catalog.map((c) => [c.stage, c._count._all])),
    tests: {
      jobs: testJobs.map((j) => ({ channel: handle.get(j.accountId), at: j.scheduledAt, status: j.status, title: j.title, url: j.externalUrl, error: j.errorMessage ?? j.errorCode, series: (j.meta as { seriesId?: string } | null)?.seriesId ?? null })),
      decided: decided.map((d) => ({ title: d.title, result: d.stage === "IN_WORK" ? "passed" : d.stage === "TEST_FAILED" ? "failed" : d.stage, note: d.testNote, at: d.testCheckedAt, geos: d.allowedGeos })),
      testingNow: testing.map((t) => t.title),
      queuedForTest: testQueued,
    },
    mains: mainOut,
    spareSeries,
    spareTitles,
    hits,
    backlogDays: Number.isFinite(backlog) ? Math.round(backlog * 10) / 10 : null,
    problems: problems.map((p) => ({ ...p, channel: handle.get(p.accountId) })),
    duplicates,
    foreignOnMains: foreign,
    variants: Object.fromEntries(variants.map((v) => [v.status, v._count._all])),
    variantErrors: variantErrors.map((v) => ({ code: v.code, channel: v.account?.handle, error: v.error })),
    templates: channels.filter((c) => c.editTemplateId).map((c) => ({ channel: c.handle, template: c.editTemplate?.name })),
    films: films.map((f) => {
      const j = f.mainJobId ? filmJobs.get(f.mainJobId) : null;
      return { series: f.series.title, status: f.status, note: f.note, episodes: f.episodes, minutes: f.durationSec ? Math.round(f.durationSec / 60) : null, channel: f.accountId ? handle.get(f.accountId) : null, at: j?.scheduledAt ?? null, url: j?.externalUrl ?? null, updatedAt: f.updatedAt };
    }),
    filmsWaiting: await db.series.count({ where: filmCandidates }),
    notifications,
    hooksMissing,
  });
}
