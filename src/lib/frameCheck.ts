import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { db } from "./db";
import { env } from "./env";
import { probe, run } from "./media";
import { mediaUrl } from "./mediaSource";
import { sourceFor } from "./variants";
import { takeChildSeriesOff } from "./childSafety";
import { notify } from "./notify";

/**
 * Frame check before main channels. YouTube's child-safety removals hit stories whose titles carry no
 * child word (Plot Twist, 18.12.2026: first strike). So before a series' episodes go out on a main channel,
 * a few frames of each waiting episode are shown to Claude; children on screen (or any doubt) take the
 * series off public YouTube, the same way the word filter does. Andrei's rule: any doubt → don't publish.
 * Runs only when the owner has entered an Anthropic API key in «Ключи площадок».
 */
const MODEL = "claude-opus-5-5";
const FRAMES_PER_EPISODE = 3;
const EPISODES = 3;

const Verdict = z.object({
  verdict: z.enum(["no_children", "child_present", "unsure"]),
  reason: z.string(),
});
export type FrameVerdict = z.infer<typeof Verdict>;

const PROMPT = `These frames come from a vertical short drama (several frames from each of its first episodes).
YouTube removes videos that show minors in harmful, sexualised or emotionally distressing situations, and our channels have already been penalised for it.
Look at every frame. Answer:
- "child_present" if any person in any frame looks younger than about 16 (a baby, a child or a young teenager), even in the background.
- "unsure" if you cannot tell whether someone is a minor.
- "no_children" only if everyone shown is clearly an adult.
In "reason" say in one short English sentence what you saw (which frame, who), without guessing names or plot.`;

/** JPEG frames (small) at evenly spread points of one episode. */
export async function grabFrames(url: string, durationSec: number, n = FRAMES_PER_EPISODE): Promise<Buffer[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "frames-"));
  try {
    const out: Buffer[] = [];
    for (let i = 0; i < n; i++) {
      const at = Math.max(0.5, (durationSec * (i + 1)) / (n + 1));
      const file = path.join(dir, `${i}.jpg`);
      // Seek before -i: ffmpeg reads only around that point of the remote file (small memory, no download).
      const r = await run("nice", ["-n", "15", "ffmpeg", "-nostdin", "-loglevel", "error", "-ss", at.toFixed(1), "-i", url, "-frames:v", "1", "-vf", "scale=384:-2", "-q:v", "5", "-y", file], 90_000);
      if (r.code === 0) out.push(await readFile(file).catch(() => Buffer.alloc(0)));
    }
    return out.filter((b) => b.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Claude's look at the frames. A refusal or an unreadable answer counts as "unsure". */
export async function judgeFrames(frames: Buffer[], client = new Anthropic({ apiKey: env().ANTHROPIC_API_KEY })): Promise<FrameVerdict> {
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(Verdict) },
    messages: [
      {
        role: "user",
        content: [
          ...frames.map((f) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: f.toString("base64") } })),
          { type: "text" as const, text: PROMPT },
        ],
      },
    ],
  });
  if (response.stop_reason === "refusal") return { verdict: "unsure", reason: `model declined (${response.stop_details?.category ?? "no category"})` };
  return response.parsed_output ?? { verdict: "unsure", reason: "no readable answer" };
}

/** Series lined up on a main channel with an episode not uploaded yet, never frame-checked: soonest slot first. */
async function dueSeries(limit: number) {
  const items = await db.channelQueueItem.findMany({
    where: { account: { role: "MAIN", platform: "YOUTUBE" }, series: { frameCheckAt: null, stage: "IN_WORK", mainSkip: null } },
    select: { seriesId: true, episodeId: true, position: true, jobId: true },
    orderBy: { position: "asc" },
  });
  const jobs = new Map(
    (await db.publicationJob.findMany({ where: { id: { in: items.map((i) => i.jobId).filter(Boolean) as string[] } }, select: { id: true, externalId: true, status: true, scheduledAt: true } })).map((j) => [j.id, j]),
  );
  const open = items.filter((i) => {
    const j = i.jobId ? jobs.get(i.jobId) : null;
    return !j || (!j.externalId && j.status === "QUEUED");
  });
  const soon = (i: (typeof open)[number]) => (i.jobId ? jobs.get(i.jobId)!.scheduledAt.getTime() : Number.MAX_SAFE_INTEGER);
  const bySeries = new Map<string, { eps: string[]; at: number }>();
  for (const i of open) {
    const g = bySeries.get(i.seriesId) ?? { eps: [], at: Number.MAX_SAFE_INTEGER };
    if (g.eps.length < EPISODES) g.eps.push(i.episodeId);
    g.at = Math.min(g.at, soon(i));
    bySeries.set(i.seriesId, g);
  }
  return [...bySeries].sort((a, b) => a[1].at - b[1].at).slice(0, limit);
}

/** Worker: frame-checks a few series per run. Returns what it decided, for the log. */
export async function checkFrames(limit = 3): Promise<string[]> {
  if (!env().ANTHROPIC_API_KEY) return [];
  const out: string[] = [];
  for (const [seriesId, g] of await dueSeries(limit)) {
    const series = await db.series.findUnique({ where: { id: seriesId }, select: { title: true } });
    if (!series) continue;
    try {
      const frames: Buffer[] = [];
      for (const episodeId of g.eps) {
        const src = await sourceFor(episodeId, "en");
        if (!src) continue;
        const url = await mediaUrl(src.asset, src.version, 1800, { internal: true });
        const dur = src.version.durationSec ?? (await probe(url).then((p) => p.durationSec ?? 60).catch(() => 60));
        frames.push(...(await grabFrames(url, dur)));
      }
      if (!frames.length) throw new Error("no frames could be read");
      const v = await judgeFrames(frames);
      const note = `${v.verdict}: ${v.reason}`.slice(0, 300);
      await db.series.update({ where: { id: seriesId }, data: { frameCheckAt: new Date(), frameCheck: note } });
      if (v.verdict !== "no_children") {
        const n = await takeChildSeriesOff(seriesId, `кадры: ${v.verdict === "unsure" ? "есть сомнение" : "ребёнок в кадре"}`);
        await notify(`frames:${seriesId}`, "frames", `«${series.title}» снят с боевых до выхода: проверка кадров — ${note}. Снято публикаций: ${n}.`, `/catalog?series=${seriesId}`);
        out.push(`${series.title}: OFF (${note})`);
      } else out.push(`${series.title}: ok`);
    } catch (e) {
      const msg = (e as Error).message;
      console.warn(`[frames] ${series.title}: ${msg.slice(0, 200)}`);
      // A bad key or no credit: stop for this run; the series stays unchecked and is tried again later.
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError || /credit|billing/i.test(msg)) break;
    }
  }
  return out;
}
