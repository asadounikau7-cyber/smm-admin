/**
 * YouTube conveyor against the dev database: tests spread over the test channels' local day,
 * a pass lines the series up on the main channels of its geos, and main slots are filled in order.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { db } from "./db";
import { encryptJson } from "./crypto";
import { importRegistry, type Registry } from "./registry";
import { DEFAULT_CONVEYOR, dropLongMain, extendMain, dropMainDuplicates, enqueueMain, mainLoad, prepareChannelVersions, rebalanceMain, releaseStaleTestSlots, releaseTestsOnMainChannels, saveConveyorSettings, scheduleMain, scheduleSocial, scheduleTests, testTimes } from "./conveyor";
import { recoverFailedJobs } from "./recover";
import { uploadPauseUntil } from "./runner";
import { checkSeriesTests, guardMainUploads, markTestPassed, saveYtTestSettings, startSeriesTest, stopSeriesAfterRemoval } from "./seriesTest";

const SLUGS = ["conv-a", "conv-b", "conv-c", "conv-d", "conv-e"];
const EXT = ["cv_t_us1", "cv_t_us2", "cv_m_us", "cv_m_uk", "cv_m_us2", "cv_tt_us", "cv_tt_us2", "cv_ig_us"];
const reg: Registry = {
  verified_at_utc: "2026-11-06T18:00:00Z",
  series: SLUGS.map((id) => ({
    id,
    title: `Conv ${id}`,
    expected: 3,
    episodes: [1, 2, 3, 4].map((n) => ({ n, bytes: 1000 + n, key: `originals/t/en/${id}/episodes/ep-000${n}.mp4`, url: `http://example.invalid/${id}/${n}.mp4`, sha1: `${id}sha${n}` })),
  })),
};
const NY = "America/New_York";
// A morning a month ahead in New York, so nothing collides with real data.
const now = DateTime.now().setZone(NY).plus({ days: 35 }).set({ hour: 8, minute: 0, second: 0, millisecond: 0 }).toJSDate();
const creds = () => encryptJson({ access_token: "tok", refresh_token: "ref", expires_at: Date.now() + 3600_000 });
const ids: Record<string, string> = {};

async function cleanup() {
  const series = await db.series.findMany({ where: { slug: { in: SLUGS } } });
  const accounts = await db.socialAccount.findMany({ where: { externalId: { in: EXT } } });
  await db.publicationJob.deleteMany({ where: { OR: [{ accountId: { in: accounts.map((a) => a.id) } }, ...series.map((s) => ({ meta: { path: ["seriesId"], equals: s.id } }))] } });
  for (const s of series) {
    await db.asset.deleteMany({ where: { seriesId: s.id } });
    await db.series.delete({ where: { id: s.id } });
  }
  await db.socialAccount.deleteMany({ where: { externalId: { in: EXT } } });
  await db.setting.deleteMany({ where: { key: { in: ["ytConveyor", "ytTest"] } } });
}

beforeAll(async () => {
  await cleanup();
  await importRegistry(reg);
  for (const slug of SLUGS) {
    const s = await db.series.findUniqueOrThrow({ where: { slug } });
    ids[slug] = s.id;
    await db.assetVersion.updateMany({ where: { asset: { seriesId: s.id } }, data: { probedAt: new Date(), durationSec: 60, width: 540, height: 960, videoCodec: "h264", audioCodec: "aac" } });
  }
  const mk = (externalId: string, geo: string, role: "TEST" | "MAIN") =>
    db.socialAccount.create({ data: { platform: "YOUTUBE", externalId, handle: externalId, language: "en", credentials: creds(), geo, role } });
  for (const [ext, geo, role] of [["cv_t_us1", "US", "TEST"], ["cv_t_us2", "US", "TEST"], ["cv_m_us", "US", "MAIN"], ["cv_m_uk", "UK", "MAIN"]] as const) ids[ext] = (await mk(ext, geo, role)).id;
  await saveYtTestSettings({ testAccountId: null, launchAccountId: null, visibility: "PRIVATE", waitMin: 0 });
  await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true });
  // Queue four series for testing, a-d in this order; e stays untested.
  for (const [i, slug] of SLUGS.slice(0, 4).entries()) await db.series.update({ where: { id: ids[slug] }, data: { testQueuedAt: new Date(Date.now() + i * 1000) } });
}, 60_000);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

const local = (d: Date, tz = NY) => DateTime.fromJSDate(d, { zone: tz });

describe("YouTube conveyor", () => {
  it("spreads queued series over the test channels in the local window, once per slot", async () => {
    const created = await scheduleTests(now);
    expect(created).toHaveLength(4); // 4 queued series, 6 free slots; autoPick is off
    expect(new Set(created.map((c) => c.series)).size).toBe(4);
    for (const c of created) {
      const h = local(c.at).hour + local(c.at).minute / 60;
      expect(h).toBeGreaterThanOrEqual(10);
      expect(h).toBeLessThan(21);
    }
    const times = created.map((c) => c.at.getTime()).sort();
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(30 * 60_000);
    const one = created.filter((c) => c.account === "cv_t_us1").map((c) => c.at.getTime()).sort();
    for (let i = 1; i < one.length; i++) expect(one[i] - one[i - 1]).toBeGreaterThanOrEqual(3 * 3600_000);
    // In order: the first queued series takes the first slot.
    expect(created.sort((a, b) => a.at.getTime() - b.at.getTime())[0].series).toBe("Conv conv-a");
    expect(await scheduleTests(now)).toHaveLength(0);
    const a = await db.series.findUniqueOrThrow({ where: { id: ids["conv-a"] } });
    expect(a.stage).toBe("TESTING");
    expect(a.testQueuedAt).toBeNull();
  });

  it("blocked in the UK only → passes for the US, lines up on the US main channel", async () => {
    const s = await db.series.findUniqueOrThrow({ where: { id: ids["conv-a"] } });
    // The conveyor tests episodes 1–3 together; all three are up.
    const first = await db.publicationJob.findUniqueOrThrow({ where: { id: s.testJobId! } });
    const run = (first.meta as { testRun: string }).testRun;
    const runJobs = await db.publicationJob.findMany({ where: { meta: { path: ["testRun"], equals: run } } });
    expect(runJobs).toHaveLength(3);
    for (const [n, j] of runJobs.entries()) await db.publicationJob.update({ where: { id: j.id }, data: { status: "PUBLISHED", externalId: `vid_conv_a${n}` } });
    vi.stubGlobal("fetch", async () =>
      Response.json({ items: [{ id: "vid_conv_a", status: { uploadStatus: "processed", privacyStatus: "private" }, contentDetails: { regionRestriction: { blocked: ["GB", "DE"] } } }] }),
    );
    await checkSeriesTests();
    const after = await db.series.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.stage).toBe("IN_WORK");
    expect(after.allowedGeos).toEqual(["US"]);
    const items = await db.channelQueueItem.findMany({ where: { seriesId: s.id } });
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.accountId))).toEqual(new Set([ids.cv_m_us]));
  });

  it("fills free main slots in order and skips a slot the channel already uses", async () => {
    await markTestPassed(ids["conv-b"], "ok", null, ["US", "UK"]);
    // Something already planned at 10:05 on the US main channel: the 10:00 slot is taken.
    const day = local(now).startOf("day");
    const plan = await db.weeklyPlan.findFirstOrThrow();
    await db.publicationJob.create({
      data: {
        planId: plan.id, accountId: ids.cv_m_us, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", instanceKey: "conv-busy", idempotencyKey: "conv-busy",
        status: "QUEUED", scheduledAt: day.set({ hour: 10, minute: 5 }).toJSDate(), localTime: "x", timezone: NY, deadlineAt: now, caption: "x",
      },
    });
    const created = await scheduleMain(now);
    const us = created.filter((c) => c.account === "cv_m_us");
    const uk = created.filter((c) => c.account === "cv_m_uk");
    // US: conv-a's three episodes; first free slot is 14:00 New York.
    expect(us[0].episode).toBe("Conv conv-a S1E1");
    expect(local(us[0].at).toFormat("HH:mm")).toBe("14:00");
    expect(us.map((c) => c.episode)).toEqual(["Conv conv-a S1E1", "Conv conv-a S1E2", "Conv conv-a S1E3"]);
    // conv-b goes to ONE main channel, the less busy UK one, at London times; no copy on the US channel.
    expect(uk.map((c) => c.episode)).toEqual(["Conv conv-b S1E1", "Conv conv-b S1E2", "Conv conv-b S1E3"]);
    expect(local(uk[0].at, "Europe/London").toFormat("HH:mm")).toBe("14:00");
    expect(await scheduleMain(now)).toHaveLength(0); // remaining slots already given out
  });

  it("a test channel in a geo with no main channel still tests (for the other geos)", async () => {
    // UK has only a test channel now; the US test channels are switched off for this check.
    await db.socialAccount.update({ where: { id: ids.cv_m_uk }, data: { role: "TEST" } });
    await db.socialAccount.updateMany({ where: { id: { in: [ids.cv_t_us1, ids.cv_t_us2] } }, data: { status: "DISABLED" } });
    await db.series.update({ where: { id: ids["conv-e"] }, data: { testQueuedAt: new Date() } });
    const created = await scheduleTests(DateTime.fromJSDate(now).plus({ days: 1 }).toJSDate());
    expect(created.map((c) => [c.account, c.series])).toEqual([["cv_m_uk", "Conv conv-e"]]);
  });

  it("a passed series that no main channel could take goes to one once a fitting channel appears", async () => {
    await db.socialAccount.update({ where: { id: ids.cv_m_uk }, data: { role: "TEST" } });
    await markTestPassed(ids["conv-e"], "ok", null, ["UK"]); // only the UK, which has no main channel right now
    const items = () => db.channelQueueItem.findMany({ where: { seriesId: ids["conv-e"] } });
    expect(await items()).toHaveLength(0);
    await db.socialAccount.update({ where: { id: ids.cv_m_uk }, data: { role: "MAIN" } });
    await scheduleMain(now);
    const after = await items();
    expect(after).toHaveLength(3);
    expect(new Set(after.map((i) => i.accountId))).toEqual(new Set([ids.cv_m_uk]));
  });

  it("after the main slots change, episodes not yet picked up move to the new slots in the same order", async () => {
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, mainSlots: ["09:00", "12:00"] });
    await scheduleMain(now);
    const items = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us, jobId: { not: null } }, orderBy: { position: "asc" } });
    const jobs = await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId!) } } });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const later = items.map((i) => byId.get(i.jobId!)!).filter((j) => j.scheduledAt.getTime() > now.getTime() + 7 * 3600_000);
    expect(later.length).toBeGreaterThan(0);
    for (const j of later) {
      expect(j.status).toBe("QUEUED");
      expect(["09:00", "12:00"]).toContain(local(j.scheduledAt).toFormat("HH:mm"));
    }
    const times = items.map((i) => byId.get(i.jobId!)!.scheduledAt.getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times); // queue order kept
    // Out of order (a later episode moved ahead of an earlier one): put back in order.
    const [first, second] = later;
    await db.publicationJob.update({ where: { id: first.id }, data: { scheduledAt: new Date(second.scheduledAt.getTime() + 86_400_000) } });
    await scheduleMain(now);
    const again = await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId!) } } });
    const t2 = items.map((i) => again.find((j) => j.id === (i.jobId as string))!.scheduledAt.getTime());
    expect([...t2].sort((a, b) => a - b)).toEqual(t2);
    // Stable once in order.
    await scheduleMain(now);
    const t3 = (await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId!) } } }));
    expect(items.map((i) => t3.find((j) => j.id === i.jobId)!.scheduledAt.getTime())).toEqual(t2);
  });

  it("an uploaded video that slipped ahead of its turn is moved on YouTube to its place in the order", async () => {
    const items = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us, jobId: { not: null } }, orderBy: { position: "asc" } });
    const lastItem = items[items.length - 1];
    const early = new Date(now.getTime() + 3 * 3600_000);
    await db.publicationJob.update({
      where: { id: lastItem.jobId! },
      data: { status: "PROCESSING", externalId: "vid_slip", scheduledAt: early, meta: { purpose: "launch", conveyor: true, adapter: { videoId: "vid_slip", scheduledNatively: true } } },
    });
    const calls: { url: string; body?: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body as string | undefined });
      return Response.json({ items: [] });
    });
    await scheduleMain(now);
    const moved = await db.publicationJob.findUniqueOrThrow({ where: { id: lastItem.jobId! } });
    expect(moved.scheduledAt.getTime()).toBeGreaterThan(early.getTime());
    const put = calls.find((c) => c.body?.includes("vid_slip"));
    expect(JSON.parse(put!.body!).status.publishAt).toBe(moved.scheduledAt.toISOString());
    const all = await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId!) } } });
    const t = items.map((i) => all.find((j) => j.id === i.jobId)!.scheduledAt.getTime());
    expect([...t].sort((a, b) => a - b)).toEqual(t);
  });

  it("a new main channel takes whole waiting series off the busy one", async () => {
    await db.channelQueueItem.deleteMany({ where: { accountId: ids.cv_m_us } });
    let pos = 1;
    for (const slug of SLUGS) {
      const eps = await db.episode.findMany({ where: { seriesId: ids[slug] }, orderBy: { number: "asc" }, take: 3 });
      for (const ep of eps) await db.channelQueueItem.create({ data: { accountId: ids.cv_m_us, seriesId: ids[slug], episodeId: ep.id, position: pos++ } });
    }
    // Only the two US main channels take part here.
    await db.channelQueueItem.deleteMany({ where: { accountId: ids.cv_m_uk } });
    await db.socialAccount.update({ where: { id: ids.cv_m_uk }, data: { role: "TEST" } });
    ids.cv_m_us2 = (await db.socialAccount.create({ data: { platform: "YOUTUBE", externalId: "cv_m_us2", handle: "cv_m_us2", language: "en", credentials: creds(), geo: "US", role: "MAIN" } })).id;
    await db.series.updateMany({ where: { id: { in: SLUGS.map((x) => ids[x]) } }, data: { allowedGeos: ["US", "UK"] } });
    const moved = await rebalanceMain();
    const a = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us }, orderBy: { position: "asc" } });
    const b = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us2 }, orderBy: { position: "asc" } });
    expect(a.length + b.length).toBe(15);
    expect(moved).toBe(b.length);
    // The busy channel's load includes the slots it has already given out, so the new one takes more.
    expect(Math.abs((await mainLoad(ids.cv_m_us)) - (await mainLoad(ids.cv_m_us2)))).toBeLessThanOrEqual(3);
    // Series stay whole and in episode order on each channel.
    for (const line of [a, b]) {
      const seen: string[] = [];
      for (const i of line) if (seen[seen.length - 1] !== i.seriesId) seen.push(i.seriesId);
      expect(new Set(seen).size).toBe(seen.length);
    }
    expect(await rebalanceMain()).toBe(0);
  });

  it("a test channel switched to main drops its planned tests and frees the series", async () => {
    const job = await db.publicationJob.findFirstOrThrow({ where: { accountId: ids.cv_t_us1, status: "QUEUED", externalId: null, meta: { path: ["conveyorSlot"], string_starts_with: "2" } } });
    await db.series.update({ where: { id: ids["conv-e"] }, data: { stage: "TESTING", testJobId: job.id } });
    await db.socialAccount.update({ where: { id: ids.cv_t_us1 }, data: { role: "MAIN" } });
    expect(await releaseTestsOnMainChannels()).toBeGreaterThan(0);
    expect((await db.publicationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("CANCELLED");
    expect((await db.series.findUniqueOrThrow({ where: { id: ids["conv-e"] } })).stage).toBe("NEW");
    await db.socialAccount.update({ where: { id: ids.cv_t_us1 }, data: { role: "TEST" } });
  });

  it("a series already out on one main channel is dropped from another one's line", async () => {
    await db.socialAccount.update({ where: { id: ids.cv_m_uk }, data: { role: "MAIN" } });
    const plan = await db.weeklyPlan.findFirstOrThrow();
    await db.publicationJob.create({
      data: {
        planId: plan.id, accountId: ids.cv_m_us2, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", instanceKey: "conv-dup", idempotencyKey: "conv-dup",
        status: "PUBLISHED", scheduledAt: now, localTime: "x", timezone: NY, deadlineAt: now, caption: "x", externalId: "vid_dup", meta: { seriesId: ids["conv-c"] },
      },
    });
    await db.channelQueueItem.deleteMany({ where: { seriesId: ids["conv-c"] } });
    const eps = await db.episode.findMany({ where: { seriesId: ids["conv-c"] }, orderBy: { number: "asc" }, take: 3 });
    for (const [n, ep] of eps.entries()) await db.channelQueueItem.create({ data: { accountId: ids.cv_m_uk, seriesId: ids["conv-c"], episodeId: ep.id, position: 900 + n } });
    expect(await dropMainDuplicates()).toEqual(["Conv conv-c"]);
    expect(await db.channelQueueItem.count({ where: { seriesId: ids["conv-c"] } })).toBe(0);
    await db.socialAccount.update({ where: { id: ids.cv_m_uk }, data: { role: "TEST" } });
  });

  it("a main channel with a template gets its own version of every episode in its line", async () => {
    const tpl = await db.editTemplate.create({ data: { name: "conv-tpl", recipe: { preset: "warm", zoom: 1.05 }, variation: { zoom: [1.04, 1.06] } } });
    await db.socialAccount.update({ where: { id: ids.cv_m_us }, data: { editTemplateId: tpl.id } });
    const line = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us } });
    expect(line.length).toBeGreaterThan(0);
    const r = await prepareChannelVersions();
    expect(r.made).toBeGreaterThan(0);
    const vs = await db.videoVariant.findMany({ where: { accountId: ids.cv_m_us } });
    expect(vs.every((v) => v.templateId === tpl.id && v.status === "PENDING")).toBe(true);
    expect((await prepareChannelVersions()).made).toBe(0); // one version per episode and channel
    // The template changes (e.g. clips instead of whole episodes): versions not out yet are remade with it.
    await db.videoVariant.updateMany({ where: { accountId: ids.cv_m_us }, data: { status: "READY" } });
    await db.editTemplate.update({ where: { id: tpl.id }, data: { variation: { zoom: [1.04, 1.06], tail: [38, 48] } } });
    const again = await prepareChannelVersions();
    expect(again.remade).toBe(vs.length);
    const vs2 = await db.videoVariant.findMany({ where: { accountId: ids.cv_m_us } });
    expect(vs2.every((v) => v.status === "PENDING" && (v.recipe as { tail: number }).tail >= 38)).toBe(true);
    expect((await prepareChannelVersions()).remade).toBe(0); // only once per template change
    await db.videoVariant.deleteMany({ where: { accountId: ids.cv_m_us } });
    await db.socialAccount.update({ where: { id: ids.cv_m_us }, data: { editTemplateId: null } });
    await db.editTemplate.delete({ where: { id: tpl.id } });
  });

  it("a series with an episode over 3 min (not a Short) stays off main channels", async () => {
    const e = ids["conv-e"];
    await db.series.update({ where: { id: e }, data: { allowedGeos: ["US"], mainSkip: null } });
    const ep2 = await db.episode.findFirstOrThrow({ where: { seriesId: e, number: 2 } });
    await db.assetVersion.updateMany({ where: { asset: { episodeId: ep2.id } }, data: { durationSec: 222 } });
    await db.channelQueueItem.deleteMany({ where: { seriesId: e } });
    expect(await enqueueMain(e)).toEqual([]);
    expect((await db.series.findUniqueOrThrow({ where: { id: e } })).mainSkip).toContain("3:42");
    // Already lined up before the check existed: taken off while nothing has been uploaded.
    await db.series.update({ where: { id: e }, data: { mainSkip: null } });
    const eps = await db.episode.findMany({ where: { seriesId: e }, orderBy: { number: "asc" }, take: 3 });
    for (const [n, ep] of eps.entries()) await db.channelQueueItem.create({ data: { accountId: ids.cv_m_us, seriesId: e, episodeId: ep.id, position: 950 + n } });
    expect((await dropLongMain()).some((t) => t.startsWith("Conv conv-e"))).toBe(true);
    expect(await db.channelQueueItem.count({ where: { seriesId: e } })).toBe(0);
    expect((await db.series.findUniqueOrThrow({ where: { id: e } })).mainSkip).toContain("Серия 2");
    await db.assetVersion.updateMany({ where: { asset: { episodeId: ep2.id } }, data: { durationSec: 60 } });
  });

  it("a block on episode 2 fails the test even though episode 1 is clean, and unsent episodes are dropped", async () => {
    const e = ids["conv-e"];
    await db.series.update({ where: { id: e }, data: { stage: "NEW", testJobId: null, testLiveAt: null, testCheckedAt: null } });
    await db.socialAccount.update({ where: { id: ids.cv_t_us1 }, data: { status: "ACTIVE", role: "TEST" } });
    const first = await startSeriesTest({ seriesId: e, testAccountId: ids.cv_t_us1, launchAccountId: null, at: new Date(now.getTime() + 3600_000), tz: NY });
    const run = (first.meta as { testRun: string }).testRun;
    const jobs = await db.publicationJob.findMany({ where: { meta: { path: ["testRun"], equals: run } }, orderBy: { scheduledAt: "asc" } });
    expect(jobs).toHaveLength(3);
    await db.publicationJob.update({ where: { id: jobs[0].id }, data: { status: "PUBLISHED", externalId: "e_ok" } });
    await db.publicationJob.update({ where: { id: jobs[1].id }, data: { status: "PUBLISHED", externalId: "e_bad" } });
    vi.stubGlobal("fetch", async (url: string) => {
      const bad = String(url).includes("e_bad");
      return Response.json({ items: [{ id: bad ? "e_bad" : "e_ok", status: { uploadStatus: "processed", privacyStatus: "private" }, contentDetails: bad ? { regionRestriction: { blocked: ["US", "GB", "FR"] } } : {} }] });
    });
    await checkSeriesTests();
    const after = await db.series.findUniqueOrThrow({ where: { id: e } });
    expect(after.stage).toBe("TEST_FAILED");
    expect(after.testNote).toContain("серия 2");
    expect((await db.publicationJob.findUniqueOrThrow({ where: { id: jobs[2].id } })).status).toBe("CANCELLED");
  });

  it("a main upload blocked before its slot is not opened, and the series' later episodes on that channel are dropped", async () => {
    const d = ids["conv-d"];
    await db.series.update({ where: { id: d }, data: { stage: "IN_WORK" } });
    await db.channelQueueItem.deleteMany({ where: { seriesId: d } });
    const plan = await db.weeklyPlan.findFirstOrThrow();
    const eps = await db.episode.findMany({ where: { seriesId: d }, orderBy: { number: "asc" }, take: 3 });
    const mk = (n: number, status: "PUBLISHED" | "PROCESSING" | "QUEUED", externalId: string | null) =>
      db.publicationJob.create({
        data: {
          planId: plan.id, accountId: ids.cv_m_us, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", instanceKey: `guard-${n}`, idempotencyKey: `guard-${n}`,
          status, scheduledAt: new Date(Date.now() + n * 3600_000), localTime: "x", timezone: NY, deadlineAt: now, caption: "x", externalId,
          meta: { seriesId: d, episodeId: eps[n].id },
        },
      });
    // Part 1 is at its slot (still "processing" here while it opens): it must be left alone.
    const j = [await mk(0, "PROCESSING", "g_ok"), await mk(1, "PROCESSING", "g_bad"), await mk(2, "QUEUED", null)];
    for (const [n, job] of j.entries()) await db.channelQueueItem.create({ data: { accountId: ids.cv_m_us, seriesId: d, episodeId: eps[n].id, position: 970 + n, jobId: job.id } });
    vi.stubGlobal("fetch", async (url: string) => {
      const bad = String(url).includes("g_bad");
      return Response.json({ items: [{ id: "x", status: { uploadStatus: "processed", privacyStatus: bad ? "private" : "public" }, contentDetails: bad ? { regionRestriction: { blocked: ["US"] } } : {} }] });
    });
    const stopped = await guardMainUploads();
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toContain("серия 2");
    const st = await db.publicationJob.findMany({ where: { id: { in: j.map((x) => x.id) } }, orderBy: { scheduledAt: "asc" } });
    expect(st.map((x) => x.status)).toEqual(["PROCESSING", "CANCEL_PENDING", "CANCELLED"]);
    expect(await db.channelQueueItem.count({ where: { seriesId: d } })).toBe(1); // Part 1 stays in the line
    expect((await db.series.findUniqueOrThrow({ where: { id: d } })).stage).toBe("TEST_FAILED");
    await db.publicationJob.deleteMany({ where: { id: { in: j.map((x) => x.id) } } });
  });

  it("a main episode YouTube removed stops the whole series on every channel", async () => {
    const d = ids["conv-d"];
    await db.series.update({ where: { id: d }, data: { stage: "IN_WORK", testNote: null } });
    const plan = await db.weeklyPlan.findFirstOrThrow();
    const eps = await db.episode.findMany({ where: { seriesId: d }, orderBy: { number: "asc" }, take: 3 });
    const mk = (n: number, acc: string, status: "PUBLISHED" | "PROCESSING" | "QUEUED", externalId: string | null, inH: number) =>
      db.publicationJob.create({
        data: {
          planId: plan.id, accountId: acc, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", instanceKey: `rm-${n}-${acc}`, idempotencyKey: `rm-${n}-${acc}`,
          status, scheduledAt: new Date(Date.now() + inH * 3600_000), localTime: "x", timezone: NY, deadlineAt: now, caption: "x", externalId,
          meta: { seriesId: d, episodeId: eps[n].id },
        },
      });
    const removed = await mk(0, ids.cv_m_us, "PROCESSING", "r_gone", 0);
    const later = [await mk(1, ids.cv_m_us, "PROCESSING", "r_up", 3), await mk(2, ids.cv_m_us, "QUEUED", null, 6), await mk(1, ids.cv_m_uk, "QUEUED", null, 4)];
    await db.channelQueueItem.create({ data: { accountId: ids.cv_m_uk, seriesId: d, episodeId: eps[2].id, position: 990 } });
    const r = await stopSeriesAfterRemoval(removed.id, "Ролик не найден на YouTube");
    expect(r?.cancelled).toBe(3);
    const st = await db.publicationJob.findMany({ where: { id: { in: later.map((x) => x.id) } }, orderBy: { scheduledAt: "asc" } });
    expect(st.map((x) => x.status)).toEqual(["CANCEL_PENDING", "CANCELLED", "CANCELLED"]);
    expect(await db.channelQueueItem.count({ where: { seriesId: d } })).toBe(0);
    const s = await db.series.findUniqueOrThrow({ where: { id: d } });
    expect(s.stage).toBe("TEST_FAILED");
    expect(s.testNote).toContain("почту канала");
    expect((await db.publicationJob.findUniqueOrThrow({ where: { id: removed.id } })).errorMessage).toContain("Удалён YouTube");
    await db.publicationJob.deleteMany({ where: { id: { in: [removed.id, ...later.map((x) => x.id)] } } });
  });

  it("TikTok and Instagram get passed series, one account per platform, with their own captions", async () => {
    const e = ids["conv-e"];
    await db.series.update({ where: { id: e }, data: { stage: "IN_WORK", inWorkAt: new Date(0), allowedGeos: ["US"], mainSkip: null, contentLang: null, hookTitle: "She married the wrong brother" } });
    const tt = (ext: string) => db.socialAccount.create({ data: { platform: "TIKTOK", externalId: ext, handle: ext, language: "en", geo: "US", role: "MAIN", tiktokMode: "MANUAL" } });
    ids.cv_tt_us = (await tt("cv_tt_us")).id;
    ids.cv_tt_us2 = (await tt("cv_tt_us2")).id;
    ids.cv_ig_us = (await db.socialAccount.create({ data: { platform: "INSTAGRAM", externalId: "cv_ig_us", handle: "cv_ig_us", language: "en", geo: "US", role: "MAIN", tiktokMode: "PARTNER" } })).id;

    const placed = await scheduleSocial(now);
    expect(placed.length).toBeGreaterThan(0);
    // The oldest pass (conv-e) goes to exactly one TikTok account and one Instagram account.
    const onTikTok = await db.channelQueueItem.findMany({ where: { seriesId: e, account: { platform: "TIKTOK" } } });
    expect(new Set(onTikTok.map((i) => i.accountId)).size).toBe(1);
    expect(onTikTok).toHaveLength(DEFAULT_CONVEYOR.mainEpisodes);
    expect(await db.channelQueueItem.count({ where: { seriesId: e, accountId: ids.cv_ig_us } })).toBe(DEFAULT_CONVEYOR.mainEpisodes);
    // No series sits on both TikTok accounts.
    const all = await db.channelQueueItem.findMany({ where: { accountId: { in: [ids.cv_tt_us, ids.cv_tt_us2] } } });
    const owner = new Map<string, string>();
    for (const i of all) {
      expect(owner.get(i.seriesId) ?? i.accountId).toBe(i.accountId);
      owner.set(i.seriesId, i.accountId);
    }
    // Manual TikTok gets a package; Instagram through Upload-Post is queued to post by itself.
    const first = await db.publicationJob.findFirstOrThrow({ where: { accountId: onTikTok[0].accountId, meta: { path: ["seriesId"], equals: e } }, orderBy: { scheduledAt: "asc" } });
    expect(first.status).toBe("ACTION_REQUIRED");
    expect(first.format).toBe("TT_VIDEO");
    expect(first.caption).toContain("She married the wrong brother | Part 1");
    expect(first.caption).toContain("#fyp");
    expect(local(first.scheduledAt).toFormat("HH:mm")).toBe("10:00");
    const ig = await db.publicationJob.findFirstOrThrow({ where: { accountId: ids.cv_ig_us, meta: { path: ["seriesId"], equals: e } }, orderBy: { scheduledAt: "asc" } });
    expect(ig.status).toBe("QUEUED");
    expect(ig.format).toBe("IG_REEL");
    // The YouTube side neither drops these lines nor is blocked by them.
    const before = await db.channelQueueItem.count({ where: { account: { platform: { in: ["TIKTOK", "INSTAGRAM"] } } } });
    await scheduleMain(now);
    expect(await db.channelQueueItem.count({ where: { account: { platform: { in: ["TIKTOK", "INSTAGRAM"] } } } })).toBe(before);
    expect(await db.channelQueueItem.count({ where: { seriesId: e, account: { platform: "YOUTUBE", role: "MAIN" } } })).toBeGreaterThan(0);
    // A second run changes nothing.
    expect(await scheduleSocial(now)).toHaveLength(0);
  });

  it("after an outage failed jobs come back: main episodes to their place in the line, uploads only rechecked, tests queued again", async () => {
    const line = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us, jobId: { not: null } }, orderBy: { position: "asc" } });
    const lineJobs = await db.publicationJob.findMany({ where: { id: { in: line.map((i) => i.jobId!) }, status: "QUEUED", externalId: null }, orderBy: { scheduledAt: "asc" } });
    expect(lineJobs.length).toBeGreaterThan(1);
    const [uploaded, main] = lineJobs;
    const firstSlot = main.scheduledAt.getTime();
    const err = { status: "FAILED" as const, errorCode: "TRANSIENT", errorMessage: "Google token: invalid_client" };
    await db.publicationJob.update({ where: { id: main.id }, data: err });
    await db.publicationJob.update({ where: { id: uploaded.id }, data: { ...err, externalId: "vid123" } });
    await db.series.deleteMany({ where: { slug: "conv-outage" } });
    const series = await db.series.create({ data: { slug: "conv-outage", title: "Conv outage", stage: "TESTING" } });
    const test = await db.publicationJob.update({
      where: { id: (await db.publicationJob.findFirstOrThrow({ where: { accountId: ids.cv_t_us1, status: { not: "CANCELLED" } } })).id },
      data: { ...err, externalId: null, meta: { purpose: "test", seriesId: series.id } },
    });
    await db.series.update({ where: { id: series.id }, data: { testJobId: test.id } });
    await db.notification.create({ data: { dedupKey: `job:${main.id}`, kind: "transient", message: "Ошибка публикации: invalid_client" } });

    const r = await recoverFailedJobs(now);
    expect(r).toMatchObject({ reconcile: 1, mainLine: 1, retests: 1 });
    expect(r.notes).toBeGreaterThanOrEqual(1);
    expect(await db.publicationJob.findUniqueOrThrow({ where: { id: uploaded.id } })).toMatchObject({ status: "PROCESSING", externalId: "vid123", errorCode: null });
    expect((await db.publicationJob.findUniqueOrThrow({ where: { id: test.id } })).status).toBe("CANCELLED");
    expect(await db.series.findUniqueOrThrow({ where: { id: series.id } })).toMatchObject({ stage: "NEW", testJobId: null, testQueuedAt: test.scheduledAt });
    // The conveyor gives the main episode its first free slot again, not a far-off date.
    await scheduleMain(now);
    const back = await db.publicationJob.findUniqueOrThrow({ where: { id: main.id } });
    expect(back.status).toBe("QUEUED");
    expect(back.scheduledAt.getTime()).toBeLessThanOrEqual(firstSlot);
    expect(await recoverFailedJobs(now)).toMatchObject({ reconcile: 0, mainLine: 0, retests: 0, retried: 0 });
    await db.series.delete({ where: { id: series.id } });
  });

  it("after the test slots change, planned tests on a dropped slot go back to the queue; uploaded or kept ones stay", async () => {
    await db.socialAccount.update({ where: { id: ids.cv_t_us1 }, data: { role: "TEST" } });
    const tpl = await db.publicationJob.findFirstOrThrow({ where: { accountId: ids.cv_t_us1 } });
    const { id: _id, createdAt: _c, updatedAt: _u, meta: _m, blockReasons: _b, ...base } = tpl;
    const day = local(now).plus({ days: 1 }).toISODate();
    const mk = async (slug: string, slot: string, uploaded = false) => {
      await db.series.deleteMany({ where: { slug } });
      const series = await db.series.create({ data: { slug, title: slug, stage: "TESTING" } });
      const run = `${series.id}:run`;
      const jobs = [];
      for (const n of [0, 1, 2])
        jobs.push(
          await db.publicationJob.create({
            data: {
              ...base,
              status: "QUEUED",
              externalId: uploaded && n === 0 ? "vid_up" : null,
              instanceKey: `test:${run}:${n}`,
              idempotencyKey: `${run}:${n}`,
              scheduledAt: new Date(now.getTime() + 86400_000 + n * 120_000),
              meta: { purpose: "test", testRun: run, seriesId: series.id, ...(n ? {} : { conveyorSlot: `${day}|${slot}` }) },
            },
          }),
        );
      await db.series.update({ where: { id: series.id }, data: { testJobId: jobs[0].id } });
      return { series, jobs };
    };
    const stale = await mk("conv-stale", "10:15");
    const kept = await mk("conv-kept", "11:00");
    const half = await mk("conv-half", "13:45", true);
    const released = await releaseStaleTestSlots({ ...DEFAULT_CONVEYOR, testSlots: ["11:00", "15:00"] }, now);
    expect(released).toBe(1);
    const status = async (x: { jobs: { id: string }[] }) => (await db.publicationJob.findMany({ where: { id: { in: x.jobs.map((j) => j.id) } } })).map((j) => j.status);
    expect(await status(stale)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
    expect(await db.series.findUniqueOrThrow({ where: { id: stale.series.id } })).toMatchObject({ stage: "NEW", testJobId: null, testQueuedAt: stale.jobs[0].createdAt });
    expect(await status(kept)).toEqual(["QUEUED", "QUEUED", "QUEUED"]);
    expect(await status(half)).toEqual(["QUEUED", "QUEUED", "QUEUED"]);
    for (const x of [stale, kept, half]) {
      await db.publicationJob.deleteMany({ where: { id: { in: x.jobs.map((j) => j.id) } } });
      await db.series.delete({ where: { id: x.series.id } });
    }
  });

  it("after a channel hits its daily upload cap, its other jobs wait instead of spending the project's uploads", async () => {
    const [a, b] = await db.publicationJob.findMany({ where: { accountId: ids.cv_t_us1 }, take: 2 });
    const other = await db.publicationJob.findFirstOrThrow({ where: { accountId: ids.cv_t_us2 } });
    const t = new Date();
    expect(await uploadPauseUntil(b, t)).toBeNull();
    const att = await db.publicationAttempt.create({ data: { jobId: a.id, step: "publish", ok: false, startedAt: new Date(t.getTime() - 60_000), message: "Дневной лимит загрузок канала: The user has exceeded the number of videos they may upload." } });
    const until = await uploadPauseUntil(b, t);
    expect(until!.getTime()).toBe(att.startedAt.getTime() + 6 * 3600_000);
    expect(await uploadPauseUntil(other, t)).toBeNull(); // another channel is not held up
    expect(await uploadPauseUntil(b, new Date(t.getTime() + 7 * 3600_000))).toBeNull();
    await db.publicationAttempt.update({ where: { id: att.id }, data: { message: "429: Quota exceeded for quota metric 'Video Uploads' and limit 'Video Uploads per day'" } });
    expect(await uploadPauseUntil(other, t)).not.toBeNull(); // the project ran out: every channel waits
    await db.publicationAttempt.delete({ where: { id: att.id } });
  });

  it("a conveyor test uploads only the first testEpisodes episodes", async () => {
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, testEpisodes: 1 });
    await db.socialAccount.update({ where: { id: ids.cv_t_us2 }, data: { status: "ACTIVE" } });
    const job = await startSeriesTest({ seriesId: ids["conv-d"], testAccountId: ids.cv_t_us2, launchAccountId: null, at: new Date(now.getTime() + 3 * 86400_000), tz: NY });
    const run = (job.meta as { testRun: string }).testRun;
    const jobs = await db.publicationJob.findMany({ where: { meta: { path: ["testRun"], equals: run } } });
    expect(jobs).toHaveLength(1);
    await db.publicationJob.deleteMany({ where: { id: { in: jobs.map((j) => j.id) } } });
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true });
  });

  it("a planned series moved behind episodes that have no slot yet gives its slots up: no slot gets two episodes", async () => {
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, mainSlots: ["09:00"] });
    const tailEps = await db.episode.findMany({ where: { seriesId: ids["conv-e"] } });
    const top = (await db.channelQueueItem.findFirst({ where: { accountId: ids.cv_m_us }, orderBy: { position: "desc" } }))!.position;
    await db.series.update({ where: { id: ids["conv-e"] }, data: { mainSkip: null, allowedGeos: ["US"] } });
    for (const [k, ep] of tailEps.entries()) await db.channelQueueItem.create({ data: { accountId: ids.cv_m_us, seriesId: ids["conv-e"], episodeId: ep.id, position: top + 1 + k } });
    await scheduleMain(now);
    const all = await db.channelQueueItem.findMany({ where: { accountId: ids.cv_m_us }, orderBy: { position: "asc" } });
    expect(all.some((i) => !i.jobId)).toBe(true);
    const moved = all.find((i) => i.jobId)!.seriesId;
    for (const i of all.filter((x) => x.seriesId === moved)) await db.channelQueueItem.update({ where: { id: i.id }, data: { position: i.position + 100_000 } });
    await scheduleMain(now);
    const live = await db.publicationJob.findMany({ where: { accountId: ids.cv_m_us, status: { in: ["QUEUED", "SENT", "PROCESSING"] } } });
    expect(new Set(live.map((j) => j.scheduledAt.getTime())).size).toBe(live.length);
    await db.publicationJob.updateMany({ where: { accountId: ids.cv_m_us, meta: { path: ["seriesId"], equals: ids["conv-e"] } }, data: { status: "CANCELLED" } });
    await db.channelQueueItem.deleteMany({ where: { seriesId: ids["conv-e"] } });
    for (const i of all.filter((x) => x.seriesId === moved)) await db.channelQueueItem.update({ where: { id: i.id }, data: { position: i.position } });
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, mainSlots: ["09:00", "12:00"] });
    await scheduleMain(now);
  });

  it("more episodes per series: a series on a main channel gets its next episodes on that same channel only", async () => {
    const e = ids["conv-e"];
    const eps = await db.episode.findMany({ where: { seriesId: e }, orderBy: { number: "asc" } });
    await db.series.update({ where: { id: e }, data: { stage: "IN_WORK", mainSkip: null, allowedGeos: ["US"], bannedAt: null, contentLang: null } });
    await db.channelQueueItem.deleteMany({ where: { seriesId: e } });
    // Parts 1 and 3 on the US main (part 2 was dropped there earlier): only part 4 may come.
    await db.channelQueueItem.create({ data: { accountId: ids.cv_m_us, seriesId: e, episodeId: eps[0].id, position: 5000 } });
    await db.channelQueueItem.create({ data: { accountId: ids.cv_m_us, seriesId: e, episodeId: eps[2].id, position: 5001 } });
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, mainEpisodes: 3 });
    expect(await extendMain()).toEqual([]);
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, mainEpisodes: 4 });
    const done = await extendMain();
    expect(done.some((t) => t.includes("+1"))).toBe(true);
    const mine = await db.channelQueueItem.findMany({ where: { seriesId: e }, orderBy: { position: "asc" } });
    expect(mine.map((i) => i.episodeId)).toEqual([eps[0].id, eps[2].id, eps[3].id]);
    expect(new Set(mine.map((i) => i.accountId))).toEqual(new Set([ids.cv_m_us]));
    expect(await extendMain()).toEqual([]); // nothing twice
    // A series stopped after a test failure gets nothing more.
    await db.channelQueueItem.deleteMany({ where: { seriesId: e, episodeId: eps[3].id } });
    await db.series.update({ where: { id: e }, data: { stage: "TEST_FAILED" } });
    expect(await extendMain()).toEqual([]);
    await db.channelQueueItem.deleteMany({ where: { seriesId: e } });
    await saveConveyorSettings({ ...DEFAULT_CONVEYOR, enabled: true, mainSlots: ["09:00", "12:00"] });
  });

  it("jitter never puts a test before 09:00", () => {
    const day = local(now).startOf("day");
    for (let i = 0; i < 50; i++) {
      const [first] = testTimes({ id: `acc${i}` }, 0, day, { ...DEFAULT_CONVEYOR, testSlots: ["09:00"], jitterMin: 10 }, NY);
      expect(local(first.at).toFormat("HH:mm") >= "09:00").toBe(true);
    }
  });
});
