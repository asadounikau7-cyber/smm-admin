import { db } from "@/lib/db";
import { apiUser, json } from "@/lib/apiAuth";

/**
 * GET /api/v1/report/videos?days=7 — views/likes of every public video the admin put on main channels
 * in the last N days (YouTube Data API, 1 unit per 50 videos). For comparing channels and cuts per video.
 */
export async function GET(req: Request) {
  const { error } = await apiUser();
  if (error) return error;
  const days = Math.min(30, Math.max(1, Number(new URL(req.url).searchParams.get("days")) || 7));
  const jobs = await db.publicationJob.findMany({
    where: {
      platform: "YOUTUBE",
      visibility: "PUBLIC",
      status: "PUBLISHED",
      externalId: { not: null },
      scheduledAt: { gte: new Date(Date.now() - days * 86400_000) },
      account: { role: "MAIN", status: "ACTIVE" },
    },
    include: { account: true },
    orderBy: { scheduledAt: "asc" },
  });
  const { ytVideoStats } = await import("@/lib/adapters/youtube");
  const byAccount = new Map<string, typeof jobs>();
  for (const j of jobs) byAccount.set(j.accountId, [...(byAccount.get(j.accountId) ?? []), j]);
  const out: unknown[] = [];
  const errors: string[] = [];
  for (const list of byAccount.values()) {
    let stats = new Map<string, { views: number; likes: number; comments: number; privacy: string }>();
    try {
      stats = await ytVideoStats(list[0].account, list.map((j) => j.externalId!));
    } catch (e) {
      errors.push(`@${list[0].account.handle}: ${(e as Error).message.slice(0, 200)}`);
    }
    for (const j of list) {
      const st = stats.get(j.externalId!);
      out.push({ channel: list[0].account.handle, at: j.scheduledAt, title: j.title, film: j.format === "YT_VIDEO", url: j.externalUrl, id: j.externalId, ...(st ?? { views: null }) });
    }
  }
  return json({ days, videos: out, errors });
}
