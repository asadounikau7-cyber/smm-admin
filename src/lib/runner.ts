import type { PublicationJob } from "@prisma/client";
import { db } from "./db";
import { adapterFor } from "./adapters";
import { AdapterError, type Outcome } from "./adapters/types";
import { validate } from "./validators";
import { checkOutage, notify, resolveNotification } from "./notify";
import { audit } from "./audit";
import { isQuotaError, quotaAllows, quotaPausedUntil, quotaReset } from "./ytQuota";

/** A few minutes after YouTube's daily reset, spread so the jobs don't all go at once. */
const afterReset = (until: Date) => new Date(until.getTime() + (2 + Math.random() * 20) * 60_000);

const LEASE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 6;

/**
 * YouTube counts every upload call against the project's 100 uploads a day, refused ones too.
 * After a channel hit its own daily cap (about 15) or the project ran out, the other jobs wait
 * instead of each spending a call on the same refusal.
 */
const CHANNEL_CAP_PAUSE_MS = 6 * 3600_000;
const PROJECT_CAP_PAUSE_MS = 60 * 60_000;
export async function uploadPauseUntil(job: Pick<PublicationJob, "id" | "accountId" | "platform">, now = new Date()) {
  if (job.platform !== "YOUTUBE") return null;
  const refused = (where: object, ms: number) =>
    db.publicationAttempt.findFirst({
      where: { step: "publish", ok: false, startedAt: { gt: new Date(now.getTime() - ms) }, jobId: { not: job.id }, ...where },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true },
    });
  const channel = await refused({ message: { contains: "exceeded the number of videos" }, job: { accountId: job.accountId } }, CHANNEL_CAP_PAUSE_MS);
  if (channel) return new Date(channel.startedAt.getTime() + CHANNEL_CAP_PAUSE_MS);
  // The 100 uploads a day are per Google project: only channels of the same project wait.
  const { ytProject } = await import("./adapters/youtube");
  const mine = await db.socialAccount.findUnique({ where: { id: job.accountId }, select: { credentials: true } });
  const capped = await db.publicationAttempt.findMany({
    where: { step: "publish", ok: false, startedAt: { gt: new Date(now.getTime() - PROJECT_CAP_PAUSE_MS) }, jobId: { not: job.id }, message: { contains: "Video Uploads per day" }, job: { platform: "YOUTUBE" } },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true, job: { select: { account: { select: { credentials: true } } } } },
    take: 20,
  });
  const project = capped.find((a) => !mine || ytProject(a.job.account) === ytProject(mine));
  if (project) return new Date(project.startedAt.getTime() + PROJECT_CAP_PAUSE_MS);
  return null;
}

function backoffSec(attempt: number, retryAfter?: number) {
  if (retryAfter) return retryAfter;
  const base = Math.min(30 * 2 ** attempt, 30 * 60);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

const adapterState = (j: PublicationJob) => (((j.meta ?? {}) as Record<string, any>).adapter ?? {}) as Record<string, unknown>;

/** Atomically takes a job for this worker; returns false if someone else holds it. */
export async function claim(jobId: string, statuses: PublicationJob["status"][]) {
  const now = new Date();
  const r = await db.publicationJob.updateMany({
    where: { id: jobId, status: { in: statuses }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
    data: { leaseUntil: new Date(now.getTime() + LEASE_MS) },
  });
  return r.count === 1;
}

async function loadCtx(jobId: string) {
  return db.publicationJob.findUniqueOrThrow({
    where: { id: jobId },
    include: { account: true, assetVersion: { include: { asset: true } } },
  });
}

/** Runs one step of a job: first send (QUEUED) or a follow-up check (SENT/PROCESSING). */
export async function runJob(jobId: string) {
  const job = await loadCtx(jobId);
  const adapter = adapterFor(job.account);
  if (!adapter) {
    await db.publicationJob.update({ where: { id: job.id }, data: { leaseUntil: null } });
    return;
  }
  const state = adapterState(job);
  const first = job.status === "QUEUED";
  if (job.platform === "YOUTUBE") {
    // No API units left today, or (for a new test upload) what is left is kept for the main channels.
    const { ytProject } = await import("./adapters/youtube");
    const project = ytProject(job.account);
    const paused = await quotaPausedUntil(new Date(), project);
    const saveForMain = !paused && first && job.account.role === "TEST" && !(await quotaAllows("test", new Date(), project));
    if (paused || saveForMain) {
      await db.publicationJob.update({ where: { id: job.id }, data: { leaseUntil: null, nextAttemptAt: afterReset(paused ?? quotaReset()) } });
      return;
    }
  }
  if (first) {
    const until = await uploadPauseUntil(job);
    if (until) {
      await db.publicationJob.update({ where: { id: job.id }, data: { leaseUntil: null, nextAttemptAt: until } });
      return;
    }
  }
  const attempt = await db.publicationAttempt.create({ data: { jobId: job.id, step: first ? "publish" : "reconcile" } });

  try {
    if (first) {
      // Pre-send re-check with the current account status and file.
      const reasons = validate({
        format: job.format,
        account: job.account,
        version: job.assetVersion ? { ...job.assetVersion, deleted: Boolean(job.assetVersion.asset.deletedAt) } : null,
        caption: job.caption,
        title: job.title,
      });
      if (reasons.length) throw new AdapterError(job.account.status === "NEEDS_RECONNECT" ? "AUTH" : "INVALID", reasons.join("; "));
    }
    const out: Outcome = first ? await adapter.publish(job, state) : await adapter.reconcile(job, state);
    await applyOutcome(job, out);
    await db.publicationAttempt.update({ where: { id: attempt.id }, data: { finishedAt: new Date(), ok: true, message: out.note ?? out.status, state: (out.state ?? undefined) as object | undefined } });
  } catch (e) {
    const err = e instanceof AdapterError ? e : new AdapterError("TRANSIENT", (e as Error).message);
    await db.publicationAttempt.update({
      where: { id: attempt.id },
      data: { finishedAt: new Date(), ok: false, errorCode: err.kind, httpStatus: err.httpStatus, message: err.message.slice(0, 1000) },
    });
    await applyError(job, err);
  }
}

async function applyOutcome(job: PublicationJob, out: Outcome) {
  const meta = (job.meta ?? {}) as Record<string, any>;
  const status = out.status === "PUBLISHED" ? "PUBLISHED" : out.status === "SENT" ? "SENT" : out.status === "ACTION_REQUIRED" ? "ACTION_REQUIRED" : "PROCESSING";
  await db.publicationJob.update({
    where: { id: job.id },
    data: {
      status,
      externalId: out.externalId ?? job.externalId,
      externalUrl: out.externalUrl ?? job.externalUrl,
      meta: { ...meta, adapter: { ...(meta.adapter ?? {}), ...(out.state ?? {}) } },
      leaseUntil: null,
      nextAttemptAt: out.recheckInSec ? new Date(Date.now() + out.recheckInSec * 1000) : null,
      errorCode: null,
      errorMessage: out.note ?? null,
    },
  });
  await resolveNotification(`outage:${job.platform}`); // a step went through: the outage is over
  if (status === "PUBLISHED") {
    await resolveNotification(`job:${job.id}`);
    await audit("job.published", "PublicationJob", job.id, null, { url: out.externalUrl ?? null });
  }
}

async function applyError(job: PublicationJob, err: AdapterError) {
  // Out of API units: nothing is wrong with the job itself, so no attempt is spent; it goes on after the reset.
  if (job.platform === "YOUTUBE" && err.kind === "RATE_LIMIT" && isQuotaError(err.message)) {
    await db.publicationJob.update({ where: { id: job.id }, data: { leaseUntil: null, errorCode: err.kind, errorMessage: err.message.slice(0, 1000), nextAttemptAt: afterReset(quotaReset()) } });
    return;
  }
  const attempts = job.attemptCount + 1;
  const base = { leaseUntil: null, attemptCount: attempts, errorCode: err.kind, errorMessage: err.message.slice(0, 1000) };
  const link = `/publications?job=${job.id}`;
  const outage = () => (err.kind === "MODERATION" || err.kind === "RATE_LIMIT" ? null : checkOutage(job.platform, err.message).catch((e) => console.warn(`[outage] ${(e as Error).message}`)));

  if ((err.kind === "TRANSIENT" || err.kind === "RATE_LIMIT") && attempts < MAX_ATTEMPTS) {
    await db.publicationJob.update({ where: { id: job.id }, data: { ...base, nextAttemptAt: new Date(Date.now() + backoffSec(attempts, err.retryAfterSec) * 1000) } });
    await outage();
    return;
  }
  if (err.kind === "AUTH") {
    await db.socialAccount.update({ where: { id: job.accountId }, data: { status: "NEEDS_RECONNECT", lastError: err.message.slice(0, 500) } });
    // Pause everything else waiting on this account.
    await db.publicationJob.updateMany({
      where: { accountId: job.accountId, status: "QUEUED", id: { not: job.id } },
      data: { status: "ACTION_REQUIRED", errorCode: "AUTH", errorMessage: "Пауза: нет доступа к аккаунту" },
    });
    await db.publicationJob.update({ where: { id: job.id }, data: { ...base, status: "ACTION_REQUIRED" } });
    const acc = await db.socialAccount.findUnique({ where: { id: job.accountId }, select: { handle: true, platform: true } });
    const who = acc ? `${acc.platform === "YOUTUBE" ? "YouTube" : acc.platform} @${acc.handle}` : "аккаунту";
    await notify(`account:${job.accountId}`, "auth", `Потерян доступ к ${acc ? who : "аккаунту"}. Задачи на паузе до переподключения. Ответ площадки: ${err.message.replace(/\s+/g, " ").slice(0, 160)}`, `/accounts`);
    return;
  }
  const status = err.kind === "UNKNOWN_RESULT" ? "UNKNOWN" : err.kind === "MODERATION" ? "ACTION_REQUIRED" : "FAILED";
  await db.publicationJob.update({ where: { id: job.id }, data: { ...base, status } });
  await outage();
  if (err.kind === "MODERATION" && job.platform === "YOUTUBE" && /не найден/i.test(err.message)) {
    const { stopSeriesAfterRemoval } = await import("./seriesTest");
    const stopped = await stopSeriesAfterRemoval(job.id, err.message).catch((e) => console.warn(`[removal] ${job.id}: ${(e as Error).message}`));
    if (stopped) return; // the series alert already says it all (and goes out by email at once)
  }
  const label = status === "UNKNOWN" ? "Результат публикации неизвестен, проверьте вручную" : status === "FAILED" ? "Ошибка публикации" : "Отклонено площадкой";
  // A private test upload that fails only makes its series fail the test; that is not something to act on.
  if ((job.meta as { purpose?: string } | null)?.purpose === "test" && status !== "UNKNOWN") return;
  await notify(`job:${job.id}`, err.kind.toLowerCase(), `${label}: ${err.message.slice(0, 200)}`, link);
}

/** Cancel/reschedule for jobs already handed to the platform. */
export async function runCancel(jobId: string) {
  const job = await loadCtx(jobId);
  const adapter = adapterFor(job.account);
  try {
    if (adapter && job.externalId) await adapter.cancel(job, adapterState(job));
    await db.publicationJob.update({ where: { id: job.id }, data: { status: "CANCELLED", leaseUntil: null, errorMessage: null } });
    await audit("job.cancelled", "PublicationJob", job.id, null);
  } catch (e) {
    const err = e instanceof AdapterError ? e : new AdapterError("TRANSIENT", (e as Error).message);
    if (err.kind === "TRANSIENT" || err.kind === "RATE_LIMIT") {
      await db.publicationJob.update({ where: { id: job.id }, data: { leaseUntil: null, nextAttemptAt: new Date(Date.now() + backoffSec(1, err.retryAfterSec) * 1000), errorMessage: err.message } });
      return;
    }
    await db.publicationJob.update({ where: { id: job.id }, data: { leaseUntil: null, status: "ACTION_REQUIRED", errorCode: err.kind, errorMessage: `Отмена не подтверждена: ${err.message}` } });
    await notify(`job:${job.id}`, "cancel", `Отмена не подтверждена площадкой: ${err.message.slice(0, 150)}`, `/publications?job=${job.id}`);
  }
}
