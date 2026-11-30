/** Disk cleanup: renders whose videos are out go, renders still waiting to upload stay. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(tmpdir(), "disk-"));
process.env.RENDERS_DIR = path.join(dir, "renders");
const { db } = await import("./db");
const { freeRenders } = await import("./diskCleanup");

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
}

beforeAll(async () => {
  await cleanup();
  await mkdir(path.join(dir, "renders"), { recursive: true });
  const acc = await db.socialAccount.create({ data: { platform: "YOUTUBE", externalId: EXT, handle: "disktest" } });
  const plan = await db.weeklyPlan.create({ data: { weekStart: new Date("2031-01-06T00:00:00Z"), timezone: "Disk/Test" } });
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
});
