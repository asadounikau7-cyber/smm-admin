import { db } from "./db";
import { adapterFor } from "./adapters";

/** Asks the platform whether the account's access works; when it is back, jobs paused because of it go on. */
export async function recheckAccount(id: string) {
  const a = await db.socialAccount.findUniqueOrThrow({ where: { id } });
  const ad = adapterFor(a);
  const r: { ok: boolean; error?: string } = ad ? await ad.checkAccount(a) : { ok: true };
  const status = r.ok ? (a.status === "DISABLED" ? "DISABLED" : "ACTIVE") : "NEEDS_RECONNECT";
  await db.socialAccount.update({ where: { id: a.id }, data: { lastCheckedAt: new Date(), lastError: r.ok ? null : r.error, status } });
  let released = 0;
  if (r.ok) {
    released = (await db.publicationJob.updateMany({
      where: { accountId: a.id, status: "ACTION_REQUIRED", errorCode: "AUTH", scheduledAt: { gt: new Date() } },
      data: { status: "QUEUED", errorCode: null, errorMessage: null, attemptCount: 0, nextAttemptAt: null },
    })).count;
  }
  return { handle: a.handle, ok: r.ok, status, error: r.error ?? null, released };
}
