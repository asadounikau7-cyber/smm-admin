/** Disk cleanup: renders whose videos are out go, renders still waiting to upload stay. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(tmpdir(), "disk-"));
process.env.RENDERS_DIR = path.join(dir, "renders");
const { db } = await import("./db");
const { freeRenders, healMissingRenders } = await import("./diskCleanup");

const EXT = "disk_cleanup_test";
const OLD = new Date(Date.now() - 5 * 86400_000);
const exists = (f: string) => stat(path.join(dir, "renders", f)).then(() => true, () => false);

async function cleanup() {
  const acc = await db.socialAccount.findUnique({ where: { platform_externalId: { platform: "YOUTUBE", externalId: EXT } } });
  if (acc) {
    await db.publicationJob.deleteMany({ where: { accountId: acc.id } });
    await db.socialAccount.delete({ where: { id: acc.id } });
  }
  await db.asset.deleteMany({ where: { objectKey: { startsWith: "local:renders/disktest-" } } });
  await db.weeklyPlan.deleteMany({ where: { timezone: "Disk/Test" } });
  await db.asset.deleteMany({ where: { objectKey: "disktest-src/1.mp4" } });
  await db.series.deleteMany({ where: { slug: "disktest-series" } });
}

let ctx: { accountId: string; planId: string; sourceVersionId: string; episodeId: string; seriesId: string; sourceAssetId: string };

/** A channel version of one episode: the variant, its render file and its version on disk. */
let epNo = 1;
async function channelRender(name: string, at: Date) {
  const ep = await db.episode.create({ data: { seriesId: ctx.seriesId, season: 1, number: ++epNo } });
  const v = await db.videoVariant.create({
    data: {
      code: `disktest-${name}`, number: 1, language: "en", seriesId: ctx.seriesId, episodeId: ep.id, sourceAssetId: ctx.sourceAssetId,
      sourceVersionId: ctx.sourceVersionId, recipe: {}, signature: `disktest-${name}`, accountId: ctx.accountId, status: "READY",
    },
  });
  const file = `disktest-${name}.mp4`;
  await writeFile(path.join(dir, "renders", file), "x".repeat(1000));
  const asset = await db.asset.create({ data: { objectKey: `local:renders/disktest-${name}`, variant: `disktest-${name}`, renderOfId: v.id } });
  const version = await db.assetVersion.create({ data: { assetId: asset.id, versionKey: file, size: BigInt(1000), lastModified: at, createdAt: at, isCurrent: true } });
  return { variant: v, version, file, episodeId: ep.id };
}

const job = (name: string, assetVersionId: string, status: "QUEUED" | "CANCELLED" | "FAILED", at: Date, errorMessage: string | null = null) =>
  db.publicationJob.create({
    data: {
      planId: ctx.planId, accountId: ctx.accountId, assetVersionId, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", instanceKey: `disk-${name}`,
      idempotencyKey: `disk-${name}`, status, scheduledAt: at, localTime: "x", timezone: "UTC", deadlineAt: at, caption: "x", errorMessage,
    },
  });

beforeAll(async () => {
  await cleanup();
  await mkdir(path.join(dir, "renders"), { recursive: true });
  const acc = await db.socialAccount.create({ data: { platform: "YOUTUBE", externalId: EXT, handle: "disktest" } });
  const plan = await db.weeklyPlan.create({ data: { weekStart: new Date("2031-01-06T00:00:00Z"), timezone: "Disk/Test" } });
  const series = await db.series.create({ data: { slug: "disktest-series", title: "Disk test", stage: "IN_WORK" } });
  const episode = await db.episode.create({ data: { seriesId: series.id, season: 1, number: 1 } });
  const src = await db.asset.create({ data: { objectKey: "disktest-src/1.mp4", seriesId: series.id, episodeId: episode.id, variant: "disktest-src" } });
  const srcVersion = await db.assetVersion.create({ data: { assetId: src.id, versionKey: "v1", size: BigInt(1), lastModified: OLD } });
  ctx = { accountId: acc.id, planId: plan.id, sourceVersionId: srcVersion.id, episodeId: episode.id, seriesId: series.id, sourceAssetId: src.id };
  // name → [job status, video id on the platform, age]
  const cases: Record<string, [("PUBLISHED" | "QUEUED" | "PROCESSING" | "CANCELLED") | null, string | null, Date]> = {
    published: ["PUBLISHED", "vid1", OLD],
    waiting: ["QUEUED", null, OLD],
    uploaded: ["PROCESSING", "vid2", OLD],
    cancelled: ["CANCELLED", null, OLD],
    fresh: ["PUBLISHED", "vid3", new Date()],
    unused: [null, null, OLD],
  };
  for (const [name, [status, externalId, at]] of Object.entries(cases)) {
    const file = `disktest-${name}.mp4`;
    await writeFile(path.join(dir, "renders", file), "x".repeat(1000));
    const asset = await db.asset.create({ data: { objectKey: `local:renders/disktest-${name}`, variant: `disktest-${name}` } });
    const v = await db.assetVersion.create({ data: { assetId: asset.id, versionKey: file, size: BigInt(1000), lastModified: at, createdAt: at } });
    if (status)
      await db.publicationJob.create({
        data: {
          planId: plan.id, accountId: acc.id, assetVersionId: v.id, platform: "YOUTUBE", format: "YT_SHORT", visibility: "PUBLIC", instanceKey: `disk-${name}`,
          idempotencyKey: `disk-${name}`, status, scheduledAt: at, localTime: "x", timezone: "UTC", deadlineAt: at, caption: "x", externalId,
        },
      });
  }
  // A leftover no version points to.
  await writeFile(path.join(dir, "renders", "orphan.mp4"), "x".repeat(500));
  await utimes(path.join(dir, "renders", "orphan.mp4"), OLD, OLD);
});

afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("disk cleanup", () => {
  it("removes renders that are already on the platform or dropped, keeps the ones still to upload", async () => {
    const r = await freeRenders();
    expect(await exists("disktest-published.mp4")).toBe(false);
    expect(await exists("disktest-uploaded.mp4")).toBe(false);
    expect(await exists("disktest-cancelled.mp4")).toBe(false);
    expect(await exists("orphan.mp4")).toBe(false);
    expect(await exists("disktest-waiting.mp4")).toBe(true);
    expect(await exists("disktest-fresh.mp4")).toBe(true);
    expect(await exists("disktest-unused.mp4")).toBe(true);
    expect(r.files).toBeGreaterThanOrEqual(4);
  });

  it("keeps a channel version whose job was cancelled while the episode is still in the channel's line", async () => {
    const kept = await channelRender("inline", OLD);
    await job("inline", kept.version.id, "CANCELLED", OLD);
    await db.channelQueueItem.create({ data: { accountId: ctx.accountId, seriesId: ctx.seriesId, episodeId: kept.episodeId, position: 1 } });
    await freeRenders();
    expect(await exists(kept.file)).toBe(true);
    await db.channelQueueItem.deleteMany({ where: { accountId: ctx.accountId } });
    await freeRenders();
    expect(await exists(kept.file)).toBe(false);
  });

  it("puts jobs whose render file is gone back on the original and renders it again", async () => {
    const lost = await channelRender("lost", OLD);
    await rm(path.join(dir, "renders", lost.file));
    const soon = new Date(Date.now() + 3600_000);
    const failed = await job("lost-failed", lost.version.id, "FAILED", soon, "ENOENT: no such file or directory, stat '/app/data/renders/x.mp4'");
    const past = await job("lost-past", lost.version.id, "FAILED", new Date(Date.now() - 3600_000), "ENOENT: no such file");
    const other = await job("lost-other", lost.version.id, "FAILED", soon, "quota");
    expect(await healMissingRenders()).toBe(2);
    const [f, p, o] = await Promise.all([failed, past, other].map((j) => db.publicationJob.findUniqueOrThrow({ where: { id: j.id } })));
    expect(f.status).toBe("QUEUED");
    expect(f.assetVersionId).toBe(ctx.sourceVersionId);
    expect(p.status).toBe("FAILED");
    expect(p.assetVersionId).toBe(ctx.sourceVersionId);
    expect(o.assetVersionId).toBe(lost.version.id);
    expect((await db.videoVariant.findUniqueOrThrow({ where: { id: lost.variant.id } })).status).toBe("PENDING");
  });
});
