import path from "node:path";
import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { DateTime } from "luxon";
import type { Compilation, Episode, Prisma, Series, SocialAccount } from "@prisma/client";
import { db } from "./db";
import { probe, run } from "./media";
import { mediaUrl } from "./mediaSource";
import { sourceFor } from "./variants";
import { getOrCreatePlan } from "./planner";
import { toLocal, weekStartFor } from "./time";
import { RENDERS_DIR, renderPath } from "./renderStore";
import { ytLongUploads, ytVideoHealth } from "./adapters/youtube";
import { GEOS, getConveyorSettings, isGeo } from "./conveyor";
import { notify } from "./notify";
import { CHILD_SKIP } from "./childSafety";
import { audit } from "./audit";

/**
 * Films: a whole series as one long vertical video (episodes back to back, chapters in the description).
 * Any series that passed its test gets one (long-episode series first, they have no Shorts). Built on the
 * server without re-encoding (up to 15 minutes while no film channel is phone-verified), tested privately
 * on a test channel (Content ID checks every minute of it), then published as a regular video on the
 * film channels, one a day each.
 */

/** Minutes a private film must stay clean after YouTube processed it. */
const FILM_WAIT_MIN = 60;
/** Films waiting (built, in test or passed) per film channel beyond what's scheduled; building pauses above this. */
const FILM_PIPELINE_PER_CHANNEL = 2;
/** Films planned ahead per channel. */
const FILM_DAYS_AHEAD = 2;
const BUILD_TIMEOUT_MS = 3 * 3600_000;
/** YouTube rejects longer uploads from channels that are not phone-verified; a little margin under 15:00. */
export const UNVERIFIED_MAX_SEC = 15 * 60 - 15;

export type Chapter = { season: number; number: number; at: number };

const clean = (s: string) => s.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
export const clock = (sec: number) => {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};

/** Title, description (with chapters YouTube turns into a timeline) and tags of a film. */
export function filmMeta(series: Pick<Series, "title" | "synopsis"> & { hookTitle?: string | null }, chapters: Chapter[], total = chapters.length) {
  const name = clean(series.title);
  const head = series.hookTitle ? clean(series.hookTitle) : name;
  const partial = chapters.length < total;
  const suffix = partial ? ` | Parts 1-${chapters.length}` : " | Full Series";
  const title = head.length + suffix.length <= 100 ? `${head}${suffix}` : `${head.slice(0, 100 - suffix.length - 1).trimEnd()}…${suffix}`;
  const multiSeason = new Set(chapters.map((c) => c.season)).size > 1;
  const lines = chapters.map((c) => `${clock(c.at)} ${multiSeason ? `Season ${c.season} ` : ""}Part ${c.number}`);
  const description = [
    partial ? `${name}: parts 1-${chapters.length} of ${total} in one video.` : `${name}: the full series, all ${chapters.length} parts in one video.`,
    series.synopsis ? clean(series.synopsis) : null,
    "",
    ...lines,
    "",
    "Subscribe for a new drama every day!",
    "",
    "#drama #shortdrama #fullseries #minidrama #dramaseries",
  ]
    .filter((l) => l !== null)
    .join("\n")
    .slice(0, 4900);
  const tags = [name, `${name} full series`, "drama full series", "short drama full", "full movie drama", "mini drama", "drama series"].map((t) => t.slice(0, 100));
  return { title, description, tags };
}

export async function filmAccounts() {
  const s = await getConveyorSettings();
  const [test, mains] = await Promise.all([
    s.filmTestAccountId ? db.socialAccount.findUnique({ where: { id: s.filmTestAccountId } }) : null,
    db.socialAccount.findMany({ where: { id: { in: s.filmAccountIds }, status: "ACTIVE" } }),
  ]);
  return { s, test: test?.status === "ACTIVE" ? test : null, mains };
}

export const filmCandidates: Prisma.SeriesWhereInput = {
  stage: "IN_WORK",
  bannedAt: null,
  compilation: null,
  AND: [
    { OR: [{ contentLang: null }, { contentLang: "en" }] },
    // NOT alone would drop rows with no mainSkip (NULL in SQL).
    { OR: [{ mainSkip: null }, { NOT: { mainSkip: { startsWith: CHILD_SKIP } } }] },
  ],
};

/** Series that get a film: every one that passed its test, English, long-episode ones (no Shorts for them) first. */
export async function queueFilms() {
  const { mains } = await filmAccounts();
  if (!mains.length) return 0;
  const max = FILM_PIPELINE_PER_CHANNEL * mains.length;
  // Films checked on a channel that no longer takes films wait there (private) until it does again: they
  // don't hold the line of the channels that do.
  const active = await db.compilation.count({
    where: { status: { in: ["QUEUED", "BUILDING", "READY", "TESTING", "PASSED"] }, OR: [{ accountId: null }, { accountId: { in: mains.map((m) => m.id) } }] },
  });
  if (active >= max) return 0;
  const next = await db.series.findMany({
    where: filmCandidates,
    orderBy: [{ mainSkip: { sort: "asc", nulls: "last" } }, { inWorkAt: { sort: "asc", nulls: "last" } }],
    take: max - active,
    select: { id: true },
  });
  for (const s of next) await db.compilation.create({ data: { seriesId: s.id } });
  return next.length;
}

async function source(ep: Episode, language: string) {
  const src = await sourceFor(ep.id, language);
  if (!src) return null;
  let version = src.version;
  if (!version.probedAt) {
    try {
      const p = await probe(await mediaUrl(src.asset, version, 600, { internal: true }));
      version = await db.assetVersion.update({ where: { id: version.id }, data: { ...p, probedAt: new Date(), probeError: null } });
    } catch (e) {
      version = await db.assetVersion.update({ where: { id: version.id }, data: { probedAt: new Date(), probeError: (e as Error).message.slice(0, 500) } });
    }
  }
  return { asset: src.asset, version };
}

class FilmError extends Error {}

/** One episode re-encoded to the common film format: 1080x1920 (letterboxed if needed), 30 fps, H.264 + AAC. */
export function normalizeArgs(input: string, output: string) {
  return [
    "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file,http,https,tcp,tls,crypto", "-i", input,
    "-map", "0:v:0", "-map", "0:a:0",
    "-vf", "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-threads", "2",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2", "-movflags", "+faststart", output,
  ];
}

/** Concatenates every episode into one file without re-encoding; all episodes must share one format. */
export async function buildFilm(id: string, language = "en", maxSec?: number) {
  const comp = await db.compilation.findUniqueOrThrow({
    where: { id },
    include: { series: { include: { episodes: { orderBy: [{ season: "asc" }, { number: "asc" }] } } } },
  });
  const eps = comp.series.episodes;
  if (eps.length < 3) throw new FilmError(`Мало серий для фильма: ${eps.length}`);
  const files: { ep: Episode; asset: NonNullable<Awaited<ReturnType<typeof source>>>["asset"]; version: NonNullable<Awaited<ReturnType<typeof source>>>["version"] }[] = [];
  let length = 0;
  for (const ep of eps) {
    const f = await source(ep, language);
    if (!f) throw new FilmError(`Нет файла серии ${ep.number}`);
    if (f.version.probeError || !f.version.durationSec) throw new FilmError(`Серия ${ep.number} не читается`);
    if (!f.version.audioCodec) throw new FilmError(`В серии ${ep.number} нет звука`);
    // Not phone-verified: the first parts that fit in 15 minutes.
    if (maxSec && length + f.version.durationSec > maxSec) break;
    length += f.version.durationSec;
    files.push({ ep, ...f });
  }
  if (files.length < 3)
    throw new FilmError(`Первые 3 серии длиннее 15 минут: такой фильм YouTube примет только с канала, подтверждённого по телефону (youtube.com/verify). После подтверждения нажмите «Собрать заново»`);
  const sig = (v: (typeof files)[number]["version"]) => `${v.videoCodec}|${v.width}x${v.height}|${v.audioCodec}`;
  // Episodes in different formats can't be glued as they are: then every part is re-encoded to one format first.
  const mixed = files.some((f) => sig(f.version) !== sig(files[0].version));

  const bytes = files.reduce((n, f) => n + Number(f.version.size), 0);
  await mkdir(RENDERS_DIR, { recursive: true });
  const fs = await statfs(RENDERS_DIR);
  if (fs.bavail * fs.bsize < bytes * (mixed ? 3 : 1.5) + 2 * 1024 ** 3) throw new Error(`Мало места на сервере для фильма (${(bytes / 1024 ** 3).toFixed(1)} ГБ)`);

  // A build of its own name each time: a rebuilt film («Собрать заново») must not collide with the
  // version row of its earlier build (unique asset + file name), which jobs may still point to.
  const base = `film-${comp.series.slug}-${comp.id.slice(-6)}-${Date.now().toString(36)}`;
  const parts: string[] = [];
  let at = 0;
  const chapters: Chapter[] = [];
  const list: string[] = [];
  const listFile = renderPath(`${base}.txt`);
  const tmp = renderPath(`${base}.part.mp4`);
  try {
    for (const [i, f] of files.entries()) {
      await db.compilation.update({ where: { id }, data: { note: `${comp.note?.startsWith("Собирается") ? comp.note : "Собирается"}: серия ${i + 1} из ${files.length}` } });
      chapters.push({ season: f.ep.season, number: f.ep.number, at });
      const url = await mediaUrl(f.asset, f.version, 6 * 3600, { internal: true, download: true });
      if (!mixed) {
        at += f.version.durationSec!;
        list.push(`file '${url.replace(/'/g, "'\\''")}'`);
        continue;
      }
      const part = renderPath(`${base}-p${i + 1}.mp4`);
      parts.push(part);
      const r = await run("nice", ["-n", "15", "ffmpeg", ...normalizeArgs(url, part)], 40 * 60_000);
      if (r.code !== 0) throw new Error(`ffmpeg, серия ${f.ep.number}: ${r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
      at += (await probe(part)).durationSec ?? f.version.durationSec!;
      list.push(`file '${part.replace(/'/g, "'\\''")}'`);
    }
    await writeFile(listFile, list.join("\n") + "\n", "utf8");
    const r = await run(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file,http,https,tcp,tls,crypto", "-f", "concat", "-safe", "0", "-i", listFile,
        "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-movflags", "+faststart", tmp],
      BUILD_TIMEOUT_MS,
    );
    if (r.code !== 0) throw new Error(`ffmpeg: ${r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  } finally {
    await rm(listFile, { force: true });
    for (const p of parts) await rm(p, { force: true });
  }
  const p = await probe(tmp);
  if (!p.durationSec || Math.abs(p.durationSec - at) > Math.max(5, at * 0.02)) {
    await rm(tmp, { force: true });
    throw new FilmError(`Склейка вышла неполной: ${Math.round(p.durationSec ?? 0)} с из ${Math.round(at)}`);
  }
  const file = `${base}.mp4`;
  await rename(tmp, renderPath(file));
  const size = (await stat(renderPath(file))).size;
  const rights = files.every((f) => f.asset.rightsConfirmed);
  const asset = await db.asset.upsert({
    where: { objectKey: `local:renders/${base}` },
    update: {},
    create: { objectKey: `local:renders/${base}`, seriesId: comp.seriesId, kind: "VERTICAL", language, variant: "film", needsMapping: false, rightsConfirmed: rights },
  });
  await db.assetVersion.updateMany({ where: { assetId: asset.id, isCurrent: true }, data: { isCurrent: false } });
  const version = await db.assetVersion.create({
    data: {
      assetId: asset.id, versionKey: file, etag: createHash("sha1").update(`${file}|${size}`).digest("hex"), size: BigInt(size), lastModified: new Date(), isCurrent: true,
      probedAt: new Date(), durationSec: p.durationSec, width: p.width, height: p.height, videoCodec: p.videoCodec, audioCodec: p.audioCodec,
    },
  });
  await db.compilation.update({
    where: { id },
    data: { status: "READY", assetVersionId: version.id, durationSec: p.durationSec, episodes: files.length, chapters, note: `Собран: ${files.length < eps.length ? `серии 1–${files.length} из ${eps.length}` : `${files.length} серий`}, ${clock(p.durationSec)}` },
  });
  await audit("film.built", "Compilation", id, null, { series: comp.series.title, episodes: files.length, durationSec: p.durationSec, size });
}

/** Failed build attempts so far, read back from the note ("Повтор 2: …"). */
export function attempts(note: string | null | undefined) {
  const m = note?.match(/^(?:Повтор (\d+):|Собирается \(попытка (\d+)\))/);
  return m ? Number(m[1] ?? Number(m[2]) - 1) : 0;
}

export const MAX_BUILD_TRIES = 3;

/** After a failed try: back to the line with the reason, or failed for good on the last try. */
export function retryOrFail(triesOrNote: number | string | null | undefined, msg: string) {
  const done = (typeof triesOrNote === "number" ? triesOrNote : attempts(triesOrNote)) + 1;
  return done >= MAX_BUILD_TRIES
    ? { status: "FAILED" as const, note: `Не собрался ${done} раза: ${msg}`.slice(0, 500) }
    : { status: "QUEUED" as const, note: `Повтор ${done}: ${msg}`.slice(0, 500) };
}

let building: Promise<void> | null = null;
let buildingSince = 0;
let buildingId = "";

/** True when every film channel is phone-verified (YouTube takes uploads over 15 minutes). Unknown counts as no. */
export async function longUploadsAllowed(mains: SocialAccount[]) {
  if (!mains.length) return false;
  const all = await Promise.all(mains.map((m) => ytLongUploads(m).catch(() => "unknown")));
  return all.every((x) => x === "allowed");
}

/** Starts building the next queued film in the background (one at a time); a build cut off by a restart starts over. */
export async function maybeBuildFilm() {
  // A build that outlived its time limit is stuck (a download or ffmpeg that never returned): stop
  // waiting for it, so one hung build can't stop every film after it.
  if (building && Date.now() - buildingSince > BUILD_TIMEOUT_MS + 10 * 60_000) {
    console.error("[films] build hung, moving on");
    building = null;
    const h = await db.compilation.findUnique({ where: { id: buildingId }, select: { status: true, note: true } });
    if (h?.status === "BUILDING") await db.compilation.update({ where: { id: buildingId }, data: retryOrFail(h.note, "сборка зависла") });
  }
  if (building) return null;
  // Builds run only inside this worker. A BUILDING film it isn't building was cut off by a restart (every
  // deploy restarts the worker): it starts over now instead of blocking the line for 3 hours. Not the film's
  // fault, so the try isn't counted.
  for (const o of await db.compilation.findMany({ where: { status: "BUILDING" }, select: { id: true, note: true } })) {
    const tries = attempts(o.note);
    await db.compilation.update({ where: { id: o.id }, data: { status: "QUEUED", note: tries ? `Повтор ${tries}: сборка прервана перезапуском сервера` : "Сборка прервана перезапуском сервера, начнётся заново" } });
  }
  // Least recently tried first: a film that just failed goes behind the others instead of holding the line.
  const next = await db.compilation.findFirst({ where: { status: "QUEUED" }, orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }], include: { series: { select: { title: true } } } });
  if (!next) return null;
  const { mains } = await filmAccounts();
  const tries = attempts(next.note);
  await db.compilation.update({ where: { id: next.id }, data: { status: "BUILDING", note: tries ? `Собирается (попытка ${tries + 1})` : "Собирается" } });
  const maxSec = (await longUploadsAllowed(mains)) ? undefined : UNVERIFIED_MAX_SEC;
  buildingSince = Date.now();
  buildingId = next.id;
  const mine = (building = buildFilm(next.id, (mains[0]?.language || "en").toLowerCase(), maxSec)
    .catch(async (e) => {
      const msg = (e as Error).message.slice(0, 500);
      console.error(`[films] build ${next.series.title}: ${msg}`);
      // A problem with the files is final; disk space waits as long as it takes; anything else (a download,
      // ffmpeg) gets 3 tries, so one film that never builds can't hold every film after it.
      const data = e instanceof FilmError ? { status: "FAILED" as const, note: msg } : /Мало места/.test(msg) ? { status: "QUEUED" as const, note: msg } : retryOrFail(tries, msg);
      await db.compilation.update({ where: { id: next.id }, data });
    })
    .finally(() => {
      if (building === mine) building = null;
    }));
  return next.series.title;
}

function filmJobData(comp: Compilation & { series: Series }, account: SocialAccount, visibility: "PRIVATE" | "PUBLIC", scheduledAt: Date, tz: string, total?: number) {
  const { title, description, tags } = filmMeta(comp.series, (comp.chapters ?? []) as Chapter[], total);
  return {
    accountId: account.id,
    assetVersionId: comp.assetVersionId!,
    platform: "YOUTUBE" as const,
    format: "YT_VIDEO" as const,
    visibility,
    status: "QUEUED" as const,
    scheduledAt,
    localTime: toLocal(scheduledAt, tz),
    timezone: tz,
    deadlineAt: new Date(scheduledAt.getTime() + 12 * 3600_000),
    caption: description,
    title,
    tags,
  };
}

async function createJob(comp: Compilation & { series: Series }, account: SocialAccount, visibility: "PRIVATE" | "PUBLIC", at: Date, purpose: "film-test" | "film") {
  const tz = isGeo(account.geo) ? GEOS[account.geo].tz : "America/New_York";
  const plan = await getOrCreatePlan(weekStartFor(at, tz));
  const instanceKey = `${purpose}:${comp.id}:${Date.now()}`;
  const total = await db.episode.count({ where: { seriesId: comp.seriesId } });
  const { tags, ...data } = filmJobData(comp, account, visibility, at, tz, total);
  return db.publicationJob.create({
    data: {
      ...data,
      planId: plan.id,
      instanceKey,
      idempotencyKey: createHash("sha1").update(`${account.id}|${instanceKey}|${Date.now()}`).digest("hex"),
      meta: { purpose, compilationId: comp.id, seriesId: comp.seriesId, tags },
    },
  });
}

/** Built films go to the test channel privately; tested ones get a verdict after the wait. */
export async function testFilms(now = new Date()) {
  const { test, mains } = await filmAccounts();
  const events: string[] = [];
  for (const comp of await db.compilation.findMany({ where: { status: "READY" }, include: { series: true } })) {
    // Without a test channel the film is checked privately on the film channel it will come out on,
    // and that same upload is published after the check (no second upload).
    const target = test ?? (await leastBusy(mains));
    if (!target) break;
    const job = await createJob(comp, target, "PRIVATE", new Date(now.getTime() + 60_000), "film-test");
    await db.compilation.update({
      where: { id: comp.id },
      data: { status: "TESTING", testJobId: job.id, accountId: test ? null : target.id, note: `Закрытый тест на @${target.handle}` },
    });
    events.push(`test ${comp.series.title} → @${target.handle}`);
  }
  for (const comp of await db.compilation.findMany({ where: { status: "TESTING" }, include: { series: true } })) {
    const job = comp.testJobId ? await db.publicationJob.findUnique({ where: { id: comp.testJobId }, include: { account: true } }) : null;
    if (!job || ["FAILED", "CANCELLED", "BLOCKED"].includes(job.status)) {
      await fail(comp, `Тестовая загрузка не удалась: ${job?.errorMessage ?? job?.status ?? "нет задания"}`);
      continue;
    }
    if (job.status !== "PUBLISHED" || !job.externalId) {
      if (now.getTime() - comp.updatedAt.getTime() > 24 * 3600_000 && now.getTime() - job.createdAt.getTime() > 24 * 3600_000) await fail(comp, "Тест не завершился за сутки");
      continue;
    }
    if (now.getTime() - job.updatedAt.getTime() < FILM_WAIT_MIN * 60_000) continue;
    const h = await ytVideoHealth(job.account, job.externalId, "private");
    if (h.state === "pending") continue;
    if (h.state === "bad") {
      await fail(comp, h.note);
      events.push(`failed ${comp.series.title}: ${h.note}`);
      continue;
    }
    await db.compilation.update({ where: { id: comp.id }, data: { status: "PASSED", note: `Тест пройден: ${h.note}` } });
    events.push(`passed ${comp.series.title}`);
  }
  return events;
}

/** The film channel with the fewest films in the works. */
async function leastBusy(mains: SocialAccount[]) {
  const load = await Promise.all(
    mains.map(async (m) => ({ m, n: await db.compilation.count({ where: { accountId: m.id, status: { in: ["TESTING", "PASSED", "SCHEDULED"] } } }) })),
  );
  return load.sort((a, b) => a.n - b.n)[0]?.m ?? null;
}

async function fail(comp: Compilation & { series: Series }, note: string) {
  await db.compilation.update({ where: { id: comp.id }, data: { status: "FAILED", note } });
  await notify(`film:${comp.id}`, "film", `Фильм «${comp.series.title}» не прошёл тест: ${note.slice(0, 200)}`, "/films");
  await removeFile(comp);
}

async function removeFile(comp: Compilation) {
  if (!comp.assetVersionId) return;
  const v = await db.assetVersion.findUnique({ where: { id: comp.assetVersionId } });
  if (v) await rm(renderPath(v.versionKey), { force: true });
}

/** Passed films get the film slot on the film channels, one a day each, a couple of days ahead. */
export async function scheduleFilms(now = new Date()) {
  const { s, mains } = await filmAccounts();
  const planned: string[] = [];
  for (const account of mains) {
    const tz = isGeo(account.geo) ? GEOS[account.geo].tz : "America/New_York";
    const today = DateTime.fromJSDate(now, { zone: tz }).startOf("day");
    // As soon as possible: today only; the days after are planned when they come.
    for (let d = 0; d <= (s.filmAsap ? 0 : FILM_DAYS_AHEAD); d++) {
      const day = today.plus({ days: d });
      const taken = await db.publicationJob.findFirst({
        where: { accountId: account.id, status: { not: "CANCELLED" }, visibility: "PUBLIC", instanceKey: { startsWith: "film" }, scheduledAt: { gte: day.toJSDate(), lt: day.plus({ days: 1 }).toJSDate() } },
      });
      if (taken) continue;
      const comp = await db.compilation.findFirst({
        where: { status: "PASSED", OR: [{ accountId: null }, { accountId: account.id }] },
        orderBy: { updatedAt: "asc" },
        include: { series: true },
      });
      if (!comp) break;
      // A film already uploaded on this channel (checked in place) only needs YouTube to open it;
      // one still to upload needs time for a big file.
      const lead = comp.accountId === account.id ? 15 * 60_000 : 3 * 3600_000;
      let slot: Date;
      if (s.filmAsap) slot = new Date(now.getTime() + lead);
      else {
        const [h, m] = s.filmSlot.split(":").map(Number);
        slot = day.set({ hour: h, minute: m }).toJSDate();
        if (slot.getTime() < now.getTime() + lead) continue;
      }
      const job = comp.accountId ? await publishTested(comp, slot, tz) : await createJob(comp, account, "PUBLIC", slot, "film");
      await db.compilation.update({ where: { id: comp.id }, data: { status: "SCHEDULED", mainJobId: job.id, accountId: account.id, note: `Выйдет на @${account.handle} ${toLocal(slot, tz, "dd.MM HH:mm")}` } });
      planned.push(`${comp.series.title} → @${account.handle} ${slot.toISOString()}`);
    }
  }
  return planned;
}

/**
 * A film tested privately on its own channel: the same video gets the slot. The job turns public and
 * the YouTube step sets publishAt on the video, then follows it until it is open, like any main upload.
 */
async function publishTested(comp: Compilation, slot: Date, tz: string) {
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id: comp.testJobId! } });
  const meta = (job.meta ?? {}) as Record<string, any>;
  return db.publicationJob.update({
    where: { id: job.id },
    data: {
      visibility: "PUBLIC",
      status: "PROCESSING",
      scheduledAt: slot,
      localTime: toLocal(slot, tz),
      timezone: tz,
      deadlineAt: new Date(slot.getTime() + 12 * 3600_000),
      nextAttemptAt: new Date(),
      meta: { ...meta, purpose: "film", adapter: { ...(meta.adapter ?? {}), scheduledNatively: true } },
    },
  });
}

/** Scheduled films whose video went out are marked published and their file is freed. */
export async function settleFilms() {
  for (const comp of await db.compilation.findMany({ where: { status: "SCHEDULED" }, include: { series: true } })) {
    const job = comp.mainJobId ? await db.publicationJob.findUnique({ where: { id: comp.mainJobId } }) : null;
    if (job?.status === "PUBLISHED") {
      await db.compilation.update({ where: { id: comp.id }, data: { status: "PUBLISHED", note: `Опубликован: ${job.externalUrl ?? job.externalId}` } });
      await removeFile(comp);
    } else if (!job || ["FAILED", "CANCELLED", "BLOCKED"].includes(job.status)) {
      // The slot is lost; the film goes back to the line for the next free one.
      await db.compilation.update({ where: { id: comp.id }, data: { status: "PASSED", mainJobId: null, accountId: null, note: `Выкладка не удалась (${job?.errorMessage ?? job?.status ?? "нет задания"}), ждёт нового слота` } });
    }
  }
}

export async function runFilms(now = new Date()) {
  const { mains } = await filmAccounts();
  if (!mains.length) return [];
  const out: string[] = [];
  const q = await queueFilms();
  if (q) out.push(`queued ${q}`);
  const b = await maybeBuildFilm();
  if (b) out.push(`building ${b}`);
  out.push(...(await testFilms(now)));
  out.push(...(await scheduleFilms(now)));
  await settleFilms();
  return out;
}
