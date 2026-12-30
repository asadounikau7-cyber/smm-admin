import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db";
import { channelRank, pickedFor, prioritizeThemes, themeRank } from "./themes";

describe("themes", () => {
  it("puts CEO, revenge, mafia and marriage stories first and fantasy last", () => {
    expect(themeRank({ title: "Sorry CEO, Your Ex-Wife Is Untouchable" })).toBe(0);
    expect(themeRank({ title: "The Mafia Don's Maid" })).toBe(0);
    expect(themeRank({ title: "Racing Hearts" })).toBe(1);
    expect(themeRank({ title: "Don't Look Back" })).toBe(1);
    expect(themeRank({ title: "The Alpha's Rejected Luna" })).toBe(2);
    expect(themeRank({ title: "Accidental Consort for the Dragon King" })).toBe(2);
    expect(themeRank({ title: "Drowned Bride, Billionaire Queen" })).toBe(1); // both: neutral
    expect(themeRank({ title: "Racing Hearts", hookTitle: "He married her for revenge" })).toBe(0);
  });

  it("puts fantasy first on the channel whose viewers want it", () => {
    const fantasy = { title: "The Beast King's Bride" };
    const mafia = { title: "The Mafia Don's Maid" };
    expect(channelRank("gradyplay-o4e", fantasy)).toBeLessThan(channelRank("gradyplay-o4e", mafia));
    expect(channelRank("other", mafia)).toBeLessThan(channelRank("other", fantasy));
  });
});

it("knows the hand-picked series with either kind of apostrophe", () => {
  expect(pickedFor("The Queen’s Marked Possession")).toBe("gradyplay-o4e");
  expect(pickedFor("SALT & CROWN")).toBe("gradyplay-o4e");
  expect(pickedFor("The Wolf Throne")).toBeNull();
});

describe("a channel's hit", () => {
  const clean = async () => {
    await db.publicationJob.deleteMany({ where: { account: { externalId: "th_main" } } });
    await db.socialAccount.deleteMany({ where: { externalId: "th_main" } });
    await db.weeklyPlan.deleteMany({ where: { weekStart: new Date("2020-01-06T00:00:00Z") } });
    await db.series.deleteMany({ where: { slug: { startsWith: "th-" } } });
  };
  afterAll(async () => {
    await clean();
    await db.$disconnect();
  });
  it("sends its next parts out before the other waiting series, in episode order", async () => {
    await clean();
    const acc = await db.socialAccount.create({ data: { platform: "YOUTUBE", externalId: "th_main", handle: "th_main", language: "en", geo: "US", role: "MAIN" } });
    const line: Record<string, string> = {};
    let position = 1;
    const add = async (slug: string, title: string, from: number, to: number) => {
      const s = await db.series.upsert({ where: { slug }, update: {}, create: { slug, title } });
      for (let number = from; number <= to; number++) {
        const e = await db.episode.create({ data: { seriesId: s.id, season: 1, number } });
        const q = await db.channelQueueItem.create({ data: { accountId: acc.id, seriesId: s.id, episodeId: e.id, position: position++ } });
        line[q.id] = `${slug}${number}`;
      }
      return s.id;
    };
    const hit = await add("th-hit", "Plain Story", 1, 1);
    await add("th-ceo", "The CEO's Revenge", 1, 2);
    await add("th-hit", "Plain Story", 2, 3);
    const plan = await db.weeklyPlan.create({ data: { weekStart: new Date("2020-01-06T00:00:00Z"), timezone: "UTC" } });
    const job = await db.publicationJob.create({
      data: { planId: plan.id, accountId: acc.id, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", status: "PUBLISHED", externalId: "thvid", instanceKey: "th", idempotencyKey: "th-1", scheduledAt: new Date(), localTime: "x", timezone: "UTC", deadlineAt: new Date(), caption: "", meta: { seriesId: hit } } as never,
    });
    await db.channelQueueItem.updateMany({ where: { accountId: acc.id, position: 1 }, data: { jobId: job.id } });
    const order = async () => (await db.channelQueueItem.findMany({ where: { accountId: acc.id }, orderBy: { position: "asc" } })).map((q) => line[q.id]);
    const stat = (views: number) => ({ subscribers: 0, views, videos: 1, likes: 0, comments: 0, publicVideos: 1, top: { id: "thvid", title: "t", views }, takenAt: new Date() });
    await db.channelStat.create({ data: { accountId: acc.id, day: "2026-12-28", ...stat(40) } as never });
    await prioritizeThemes(acc.id);
    expect(await order()).toEqual(["th-hit1", "th-ceo1", "th-ceo2", "th-hit2", "th-hit3"]);
    await db.channelStat.create({ data: { accountId: acc.id, day: "2026-12-29", ...stat(204) } as never });
    await prioritizeThemes(acc.id);
    expect(await order()).toEqual(["th-hit1", "th-hit2", "th-hit3", "th-ceo1", "th-ceo2"]);
    expect(await prioritizeThemes(acc.id)).toBe(0);
  });
});
