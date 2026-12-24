import { readFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { apiUser, json } from "@/lib/apiAuth";
import { audit } from "@/lib/audit";
import { ytApplyBranding } from "@/lib/adapters/youtube";

/**
 * POST /api/v1/report/branding  { handle: "<youtube handle>" }
 * Puts the channel look kept in branding/<handle>/ (channel.json, banner.png) on the YouTube channel.
 */
export async function POST(req: Request) {
  const { user, error } = await apiUser(true);
  if (error) return error;
  const body = (await req.json().catch(() => null)) as { handle?: unknown } | null;
  const handle = typeof body?.handle === "string" ? body.handle : "";
  if (!/^[\w-][\w.-]*$/.test(handle)) return json({ error: "handle" }, 400);
  const account = await db.socialAccount.findFirst({ where: { platform: "YOUTUBE", handle } });
  if (!account) return json({ error: "not found" }, 404);
  const dir = path.join(process.cwd(), "branding", handle);
  const text = await readFile(path.join(dir, "channel.json"), "utf8").catch(() => null);
  if (!text) return json({ error: "нет оформления для этого канала" }, 404);
  const look = JSON.parse(text) as { description: string; keywords: string };
  const banner = await readFile(path.join(dir, "banner.png")).catch(() => undefined);
  try {
    const result = await ytApplyBranding(account, { ...look, banner });
    await audit("account.branding", "SocialAccount", account.id, user!.id, { via: "cloud api" });
    return json(result);
  } catch (e) {
    return json({ error: (e as Error).message }, 502);
  }
}
