import path from "node:path";
import { readdir, rm, stat, statfs } from "node:fs/promises";
import type { JobStatus } from "@prisma/client";
import { db } from "./db";
import { RENDERS_DIR, renderPath } from "./renderStore";
import { prune as pruneB2Cache } from "./b2cache";
import { notify, resolveNotification } from "./notify";

/**
 * The server disk (2026-11-30 a film could not be built: under 2 GB free). Rendered channel versions
 * (60 a day since 2026-11-29) stayed on disk forever. A render is only needed until its video is on the
 * platform, so files nobody can still upload are removed; the B2 cache shrinks when space is low.
 */
const GB = 1024 ** 3;
export const LOW_DISK = 5 * GB;
// A short grace period: a render can be uploaded again only while its job has no video id.
const KEEP_MS = 12 * 3600_000;
/** A job in one of these states without a video on the platform may still upload its file. */
const OPEN: JobStatus[] = ["DRAFT", "BLOCKED", "QUEUED", "SENT", "PROCESSING", "ACTION_REQUIRED", "MANUALLY_SCHEDULED", "FAILED", "UNKNOWN"];

export async function diskSpace(dir = RENDERS_DIR) {
  const s = await statfs(dir);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

/** Bytes in the files of one folder (not recursive). */
async function folderBytes(dir: string) {
  let total = 0;
  for (const f of await readdir(dir).catch(() => [] as string[])) total += await stat(path.join(dir, f)).then((s) => (s.isFile() ? s.size : 0)).catch(() => 0);
  return total;
}

/** What the app itself keeps on disk: rendered versions and films, and the B2 download cache. */
export async function diskUsage() {
  const [renders, cache] = await Promise.all([folderBytes(RENDERS_DIR), folderBytes(path.join(RENDERS_DIR, "_b2cache"))]);
  return { renders, cache };
}

export const fmtGb = (bytes: number) => `${(bytes / GB).toFixed(1)} ГБ`;

/** Renders whose videos are already out (or whose jobs were dropped), older than 12 hours. */
export async function freeRenders(now = new Date()) {
  const old = new Date(now.getTime() - KEEP_MS);
  const versions = await db.assetVersion.findMany({
    where: { createdAt: { lt: old }, asset: { objectKey: { startsWith: "local:renders/" }, variant: { not: "film" } } },
    select: {
      id: true, versionKey: true, isCurrent: true,
      jobs: { select: { status: true, externalId: true } },
      asset: { select: { renderOf: { select: { episodeId: true, accountId: true } } } },
    },
  });
  // A channel's queue still holds the episode: the conveyor will hand this render to its next job
  // (a cancelled or moved job leaves the item in line), so the file must stay.
  const queued = new Set(
    (await db.channelQueueItem.findMany({ where: { account: { status: "ACTIVE" } }, select: { episodeId: true, accountId: true } })).map((q) => `${q.episodeId}|${q.accountId}`),
  );
  // Films are freed by films.ts once published; never touch one that is still in the works.
  const films = new Set(
    (await db.compilation.findMany({ where: { assetVersionId: { not: null } }, select: { assetVersionId: true } })).map((c) => c.assetVersionId!),
  );
  let files = 0;
  let bytes = 0;
  for (const v of versions) {
    if (films.has(v.id)) continue;
    const open = v.jobs.some((j) => !j.externalId && OPEN.includes(j.status));
    // Not used by any job yet and still current: it waits for its slot.
    if (open || (!v.jobs.length && v.isCurrent)) continue;
    const r = v.asset.renderOf;
    if (v.isCurrent && r?.accountId && !v.jobs.some((j) => j.externalId) && queued.has(`${r.episodeId}|${r.accountId}`)) continue;
    const p = renderPath(v.versionKey);
    const size = await stat(p).then((s) => s.size).catch(() => 0);
    if (!size) continue;
    await rm(p, { force: true });
    files++;
    bytes += size;
  }
  // Leftovers no version points to (an interrupted render or film build).
  const known = new Set((await db.assetVersion.findMany({ where: { asset: { objectKey: { startsWith: "local:renders/" } } }, select: { versionKey: true } })).map((v) => path.basename(v.versionKey)));
  for (const f of await readdir(RENDERS_DIR).catch(() => [] as string[])) {
    if (!f.endsWith(".mp4") || known.has(f)) continue;
    const s = await stat(path.join(RENDERS_DIR, f)).catch(() => null);
    if (!s?.isFile() || s.mtimeMs > old.getTime()) continue;
    await rm(path.join(RENDERS_DIR, f), { force: true });
    files++;
    bytes += s.size;
  }
  return { files, bytes };
}

/**
 * Jobs that still have to upload a render whose file is gone (removed by an earlier cleanup) go back to the
 * untouched episode, and the render is made again; the conveyor puts the new one back on a waiting job.
 */
export async function healMissingRenders(now = new Date()) {
  const jobs = await db.publicationJob.findMany({
    where: {
      externalId: null,
      status: { in: ["QUEUED", "FAILED"] },
      scheduledAt: { gt: new Date(now.getTime() - 2 * 86400_000) },
      assetVersion: { asset: { objectKey: { startsWith: "local:renders/" }, variant: { not: "film" } } },
    },
    select: { id: true, status: true, errorMessage: true, scheduledAt: true, assetVersion: { select: { versionKey: true, asset: { select: { renderOf: { select: { id: true, sourceVersionId: true } } } } } } },
  });
  let healed = 0;
  for (const j of jobs) {
    const variant = j.assetVersion?.asset.renderOf;
    if (!variant || (await stat(renderPath(j.assetVersion!.versionKey)).then(() => true, () => false))) continue;
    const failedOnFile = j.status === "FAILED" && /ENOENT/.test(j.errorMessage ?? "");
    if (j.status === "FAILED" && !failedOnFile) continue;
    // A failed job whose slot is still ahead goes back in line; a past one waits for «Повторить».
    const requeue = failedOnFile && j.scheduledAt > now;
    await db.publicationJob.update({
      where: { id: j.id },
      data: { assetVersionId: variant.sourceVersionId, rowVersion: { increment: 1 },
        ...(requeue ? { status: "QUEUED", errorCode: null, errorMessage: null, attemptCount: 0, nextAttemptAt: null } : {}),
      },
    });
    await db.videoVariant.update({ where: { id: variant.id }, data: { status: "PENDING", attempts: 0, error: null, leaseUntil: null } });
    healed++;
  }
  return healed;
}

/** Hourly: frees renders, shrinks the B2 cache when space is low, warns on the dashboard. */
export async function cleanDisk(now = new Date()) {
  const healed = await healMissingRenders(now);
  if (healed) console.log(`[disk] ${healed} jobs had lost their render: back to the original, render queued again`);
  const freed = await freeRenders(now);
  let space = await diskSpace();
  if (space.free < LOW_DISK) {
    await pruneB2Cache(GB);
    space = await diskSpace();
  }
  await db.setting.upsert({
    where: { key: "disk" },
    update: { value: { at: now.toISOString(), free: space.free, total: space.total, freedFiles: freed.files, freedBytes: freed.bytes } },
    create: { key: "disk", value: { at: now.toISOString(), free: space.free, total: space.total, freedFiles: freed.files, freedBytes: freed.bytes } },
  });
  if (space.free < 3 * GB)
    await notify("disk", "disk", `На сервере мало места: свободно ${fmtGb(space.free)} из ${fmtGb(space.total)}. Сборки и загрузки могут падать.`, "/");
  else await resolveNotification("disk");
  return { ...freed, free: space.free, total: space.total };
}
