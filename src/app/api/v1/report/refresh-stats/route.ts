import { apiUser, json } from "@/lib/apiAuth";

/** POST /api/v1/report/refresh-stats — same as «Обновить сейчас» on /stats (YouTube API, quota-gated). */
export async function POST() {
  const { error } = await apiUser();
  if (error) return error;
  const { collectChannelStats } = await import("@/lib/adapters/youtube");
  const ok = await collectChannelStats();
  return json({ channels: ok });
}
