import { db } from "@/lib/db";
import { apiUser, json } from "@/lib/apiAuth";
import { audit } from "@/lib/audit";
import { childRisk } from "@/lib/childSafety";

/**
 * POST /api/v1/report/hooks  { hooks: { "<seriesId>": "<hook line>" } }
 * Fills hook titles like the /hooks page does. Only empty hooks are filled (a person's hook is never replaced),
 * a hook with a child word is refused. Only not-yet-uploaded episodes ever use it.
 */
export async function POST(req: Request) {
  const { user, error } = await apiUser();
  if (error) return error;
  const body = (await req.json().catch(() => null)) as { hooks?: Record<string, unknown> } | null;
  if (!body?.hooks || typeof body.hooks !== "object") return json({ error: "hooks: { seriesId: text }" }, 400);
  const saved: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const [id, v] of Object.entries(body.hooks)) {
    const hook = typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 90) : "";
    if (!hook) { skipped.push({ id, reason: "empty" }); continue; }
    const s = await db.series.findUnique({ where: { id }, select: { title: true, hookTitle: true } });
    if (!s) { skipped.push({ id, reason: "not found" }); continue; }
    if (s.hookTitle) { skipped.push({ id, reason: "already has a hook" }); continue; }
    const word = childRisk({ title: "", hookTitle: hook });
    if (word) { skipped.push({ id, reason: `child word: ${word}` }); continue; }
    await db.series.update({ where: { id }, data: { hookTitle: hook } });
    saved.push(id);
  }
  await audit("series.hooks.saved", "Series", null, user!.id, { count: saved.length, via: "cloud api" });
  return json({ saved: saved.length, skipped });
}
