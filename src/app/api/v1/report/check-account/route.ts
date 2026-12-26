import { db } from "@/lib/db";
import { apiUser, json } from "@/lib/apiAuth";
import { audit } from "@/lib/audit";
import { recheckAccount } from "@/lib/accountCheck";

/** POST /api/v1/report/check-account  { handle }: same as «Проверить» on the Accounts page. */
export async function POST(req: Request) {
  const { user, error } = await apiUser(true);
  if (error) return error;
  const body = (await req.json().catch(() => null)) as { handle?: unknown } | null;
  const a = typeof body?.handle === "string" ? await db.socialAccount.findFirst({ where: { platform: "YOUTUBE", handle: body.handle } }) : null;
  if (!a) return json({ error: "not found" }, 404);
  const r = await recheckAccount(a.id);
  await audit("account.check", "SocialAccount", a.id, user!.id, { ...r, via: "cloud api" });
  return json(r);
}
