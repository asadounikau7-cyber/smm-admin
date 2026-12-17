import { db } from "@/lib/db";
import { apiUser, json } from "@/lib/apiAuth";
import { audit } from "@/lib/audit";
import { takeChildSeriesOff } from "@/lib/childSafety";

/**
 * POST /api/v1/report/skip-child  { ids: ["<seriesId>"], reason: "..." }
 * Andrei's standing rule: any doubt about a series' content → keep it off public YouTube without asking.
 * Same effect as the child-word filter: future main/film publications called off, queue dropped. Uploaded
 * public videos are not touched.
 */
export async function POST(req: Request) {
  const { user, error } = await apiUser();
  if (error) return error;
  const body = (await req.json().catch(() => null)) as { ids?: unknown; reason?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string") : [];
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 120) : "вручную";
  if (!ids.length) return json({ error: "ids: [seriesId]" }, 400);
  const out: { id: string; title?: string; cancelled?: number; error?: string }[] = [];
  for (const id of ids) {
    const s = await db.series.findUnique({ where: { id }, select: { title: true } });
    if (!s) { out.push({ id, error: "not found" }); continue; }
    out.push({ id, title: s.title, cancelled: await takeChildSeriesOff(id, reason) });
    await audit("series.child.skip", "Series", id, user!.id, { reason, via: "cloud api" });
  }
  return json({ done: out });
}
