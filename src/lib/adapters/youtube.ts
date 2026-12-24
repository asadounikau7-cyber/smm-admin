import type { PublicationJob, SocialAccount } from "@prisma/client";
import { db } from "../db";
import { env } from "../env";
import { decryptJson, encryptJson } from "../crypto";
import { mediaStream } from "../mediaSource";
import { notify, resolveNotification } from "../notify";
import { audit } from "../audit";
import { youtubeMeta, YT_META_VERSION } from "../ytMeta";
import { AdapterError, classifyHttp, httpJson, type JobCtx, type Outcome, type PlatformAdapter } from "./types";
import { markQuotaExhausted, quotaPausedUntil, spendUnits, unitCost, type YtProject } from "../ytQuota";

export const YT_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/youtube",
  // Comments ("Part 2 →" under Part 1) need this one; channels connected before it was added must reconnect once.
  "https://www.googleapis.com/auth/youtube.force-ssl",
];
const COMMENT_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

/** `project`: which Google project granted the tokens (2 = the test channels' project); missing = 1. */
type YtCreds = { access_token: string; refresh_token: string; expires_at: number; scope?: string; project?: YtProject };

/** OAuth client of a Google project. */
export function googleClient(project: YtProject = 1) {
  const e = env();
  return project === 2 ? { id: e.GOOGLE2_CLIENT_ID ?? "", secret: e.GOOGLE2_CLIENT_SECRET ?? "" } : { id: e.GOOGLE_CLIENT_ID ?? "", secret: e.GOOGLE_CLIENT_SECRET ?? "" };
}

/** The Google project whose units and uploads this channel spends. */
export function ytProject(account: Pick<SocialAccount, "credentials">): YtProject {
  try {
    return decryptJson<YtCreds>(account.credentials)?.project === 2 ? 2 : 1;
  } catch {
    return 1;
  }
}

/** Uploads public videos this many hours ahead and lets YouTube publish them natively via publishAt. */
const LEAD_HOURS = 6;

export async function ytAccessToken(account: SocialAccount): Promise<string> {
  const c = decryptJson<YtCreds>(account.credentials);
  if (!c?.refresh_token) throw new AdapterError("AUTH", "Нет refresh token для YouTube");
  if (c.expires_at > Date.now() + 60_000) return c.access_token;
  const client = googleClient(c.project === 2 ? 2 : 1);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      refresh_token: c.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const j = await res.json();
  if (!res.ok) {
    if (j.error === "invalid_grant") throw new AdapterError("AUTH", "Доступ к YouTube отозван или истёк (invalid_grant)");
    throw new AdapterError("TRANSIENT", `Google token: ${JSON.stringify(j).slice(0, 200)}`);
  }
  const next: YtCreds = { ...c, access_token: j.access_token, expires_at: Date.now() + j.expires_in * 1000, scope: j.scope ?? c.scope };
  await db.socialAccount.update({ where: { id: account.id }, data: { credentials: encryptJson(next), tokenExpiresAt: new Date(next.expires_at) } });
  return next.access_token;
}

/** Before a Data API call: none goes out while YouTube has refused the project's units for today. */
async function quotaGate(project: YtProject = 1) {
  const until = await quotaPausedUntil(new Date(), project);
  if (!until) return;
  const at = until.toLocaleString("ru-RU", { timeZone: env().BASE_TIMEZONE, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  throw new AdapterError("RATE_LIMIT", `Квота YouTube API на сегодня закончилась, жду сброса ${at}`, 403, Math.max(60, Math.ceil((until.getTime() - Date.now()) / 1000)));
}

/** After a call: counts its cost and remembers a «quotaExceeded» refusal until the reset. */
async function quotaAfter(project: YtProject, method: string, url: string, err?: unknown) {
  const quota = err instanceof AdapterError && err.httpStatus === 403 && err.kind === "RATE_LIMIT";
  if (quota) await markQuotaExhausted(new Date(), project).catch(() => {});
  else if (!(err instanceof AdapterError && err.kind === "TRANSIENT" && !err.httpStatus)) await spendUnits(unitCost(method, url), new Date(), project).catch(() => {});
}

async function api(account: SocialAccount, path: string, init: RequestInit = {}) {
  const project = ytProject(account);
  await quotaGate(project);
  const token = await ytAccessToken(account);
  const url = `https://www.googleapis.com/youtube/v3/${path}`;
  try {
    const r = await httpJson(url, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}`, "content-type": "application/json" } });
    await quotaAfter(project, init.method ?? "GET", url);
    return r;
  } catch (e) {
    await quotaAfter(project, init.method ?? "GET", url, e);
    throw e;
  }
}

const ytUrl = (job: Pick<PublicationJob, "format">, id: string) =>
  job.format === "YT_VIDEO" ? `https://www.youtube.com/watch?v=${id}` : `https://www.youtube.com/shorts/${id}`;

function statusBody(job: PublicationJob, scheduleNatively: boolean) {
  const meta = (job.meta ?? {}) as { madeForKids?: boolean; aiDisclosure?: boolean };
  const s: Record<string, unknown> = {
    selfDeclaredMadeForKids: Boolean(meta.madeForKids),
    containsSyntheticMedia: Boolean(meta.aiDisclosure),
  };
  if (scheduleNatively) {
    s.privacyStatus = "private";
    s.publishAt = job.scheduledAt.toISOString();
  } else s.privacyStatus = job.visibility.toLowerCase();
  return s;
}

function snippetBody(job: PublicationJob) {
  const tags = (job.meta as { tags?: unknown } | null)?.tags;
  return {
    title: job.title ?? "Video",
    description: job.caption,
    categoryId: "24",
    ...(Array.isArray(tags) && tags.length ? { tags } : {}),
  };
}

/**
 * Brings public (main channel) uploads to the current title/description format: rewrites the job's
 * text and, for a video already on YouTube, its snippet. A few per call to stay light on quota (50 units each).
 */
export async function refreshYoutubeMeta(limit = 100) {
  const jobs = await db.publicationJob.findMany({
    where: {
      platform: "YOUTUBE",
      visibility: "PUBLIC",
      manualEdit: false,
      // Only what isn't on YouTube yet: uploaded videos keep their title (Andrei, 2026-11-20).
      status: "QUEUED",
      externalId: null,
      createdAt: { gt: new Date(Date.now() - 60 * 86400_000) },
    },
    include: { account: true },
    orderBy: { scheduledAt: "asc" },
  });
  const done: string[] = [];
  for (const job of jobs) {
    if (done.length >= limit) break;
    const meta = (job.meta ?? {}) as Record<string, unknown>;
    if (typeof meta.episodeId !== "string") continue;
    const ep = await db.episode.findUnique({ where: { id: meta.episodeId }, include: { series: true } });
    if (!ep) continue;
    const m = youtubeMeta(ep.series, ep);
    // Up to date already (format version and text, e.g. a hook title added later).
    if (meta.ytMeta === YT_META_VERSION && job.title === m.title && job.caption === m.description) continue;
    const next = { ...job, title: m.title, caption: m.description, meta: { ...meta, tags: m.tags, ytMeta: YT_META_VERSION } };
    let error: string | null = null;
    if (job.externalId) {
      try {
        await api(job.account, "videos?part=snippet", { method: "PUT", body: JSON.stringify({ id: job.externalId, snippet: snippetBody(next) }) });
      } catch (e) {
        error = (e as Error).message.slice(0, 300);
        console.error(`[youtube] snippet ${job.externalId}:`, error);
        if (/quota/i.test(error)) break; // try again tomorrow
      }
    }
    await db.publicationJob.update({
      where: { id: job.id },
      data: { title: m.title, caption: m.description, meta: { ...next.meta, ...(error ? { ytMetaError: error } : {}) } },
    });
    if (!error && job.externalId) await audit("youtube.snippet.set", "PublicationJob", job.id, null, { videoId: job.externalId, was: job.title, to: m.title });
    done.push(m.title);
  }
  return done;
}

async function sessionStatus(sessionUrl: string, size: number) {
  const res = await fetch(sessionUrl, { method: "PUT", headers: { "content-range": `bytes */${size}`, "content-length": "0" } });
  if (res.status === 200 || res.status === 201) return { done: true as const, video: await res.json() };
  if (res.status === 308) {
    const range = res.headers.get("range");
    const next = range ? Number(range.split("-")[1]) + 1 : 0;
    return { done: false as const, next };
  }
  if (res.status === 404 || res.status === 410) return { done: false as const, expired: true, next: 0 };
  throw classifyHttp(res, await res.text());
}

export const youtube: PlatformAdapter = {
  capabilities: { nativeSchedule: true, reschedule: true, cancel: true, autoPublish: true },

  leadMinutes(job) {
    return job.visibility === "PUBLIC" ? LEAD_HOURS * 60 : 0;
  },

  async checkAccount(account) {
    try {
      const { body } = await api(account, "channels?part=id,snippet&mine=true");
      const ch = body.items?.[0];
      if (!ch) return { ok: false, error: "Канал не найден" };
      if (ch.id !== account.externalId) return { ok: false, error: `Токен принадлежит другому каналу (${ch.id})` };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async publish(job, state) {
    if (!job.assetVersion) throw new AdapterError("INVALID", "Нет файла");
    const { asset } = job.assetVersion;
    const size = Number(job.assetVersion.size);
    // Native schedule only works for a private video that hasn't been published, at least a few minutes ahead.
    const scheduleNatively = job.visibility === "PUBLIC" && job.scheduledAt.getTime() - Date.now() > 5 * 60_000;
    let sessionUrl = state.sessionUrl as string | undefined;
    let offset = 0;

    if (sessionUrl) {
      const st = await sessionStatus(sessionUrl, size);
      if (st.done) return afterUpload(job, st.video.id, scheduleNatively);
      if ("expired" in st && st.expired) {
        // The session is gone and YouTube never confirmed a finished upload, so nothing was created.
        sessionUrl = undefined;
      } else offset = st.next;
    }

    if (!sessionUrl) {
      const token = await ytAccessToken(job.account);
      const meta = {
        snippet: snippetBody(job),
        status: statusBody(job, scheduleNatively),
      };
      const project = ytProject(job.account);
      await quotaGate(project);
      const res = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-length": String(size),
          "x-upload-content-type": "video/*",
        },
        body: JSON.stringify(meta),
      });
      if (!res.ok) {
        const err = classifyHttp(res, await res.text());
        await quotaAfter(project, "POST", "https://www.googleapis.com/upload/youtube/v3/videos", err);
        throw err;
      }
      await quotaAfter(project, "POST", "https://www.googleapis.com/upload/youtube/v3/videos");
      sessionUrl = res.headers.get("location")!;
      // Persist the session before streaming so a crash resumes instead of re-uploading.
      await saveState(job.id, { sessionUrl, scheduleNatively });
    }

    const src = await mediaStream(asset, job.assetVersion, offset);
    let res: Response;
    try {
      res = await fetch(sessionUrl!, {
        method: "PUT",
        headers: {
          "content-length": String(size - offset),
          ...(offset > 0 ? { "content-range": `bytes ${offset}-${size - 1}/${size}` } : {}),
        },
        body: src.stream as unknown as BodyInit,
        // @ts-expect-error Node fetch streaming body
        duplex: "half",
      });
    } catch (e) {
      throw new AdapterError("TRANSIENT", `Обрыв загрузки: ${(e as Error).message}`);
    }
    if (res.status === 200 || res.status === 201) {
      const video = await res.json();
      return afterUpload(job, video.id, scheduleNatively);
    }
    if (res.status === 308) throw new AdapterError("TRANSIENT", "Загрузка прервана, будет продолжена");
    throw classifyHttp(res, await res.text());
  },

  async reconcile(job, state) {
    const id = job.externalId ?? (state.videoId as string | undefined);
    if (!id) {
      if (state.sessionUrl && job.assetVersion) {
        const st = await sessionStatus(state.sessionUrl as string, Number(job.assetVersion.size));
        if (st.done) return afterUpload(job, st.video.id, Boolean(state.scheduleNatively));
      }
      throw new AdapterError("UNKNOWN_RESULT", "Нет ID ролика: результат загрузки неизвестен");
    }
    const { body } = await api(job.account, `videos?part=status,processingDetails&id=${id}`);
    const v = body.items?.[0];
    if (!v) throw new AdapterError("MODERATION", "Ролик не найден на YouTube (удалён или отклонён)");
    const st = v.status;
    if (st.uploadStatus === "rejected" || st.uploadStatus === "failed")
      throw new AdapterError("MODERATION", `YouTube: ${st.uploadStatus} ${st.rejectionReason ?? st.failureReason ?? ""}`);
    const url = ytUrl(job, id);
    const target = job.visibility.toLowerCase();
    const recheck = (sec: number) => Math.max(60, Math.min(900, Math.round(sec)));
    if (st.uploadStatus !== "processed")
      return { status: "PROCESSING", externalId: id, externalUrl: url, recheckInSec: recheck((job.scheduledAt.getTime() - Date.now()) / 1000) };
    if (target === "private" || st.privacyStatus !== "private") {
      if (state.manualOpen) await resolveNotification(`studio:${job.id}`);
      const note = st.privacyStatus !== target ? `Доступ на YouTube: ${PRIVACY_RU[st.privacyStatus] ?? st.privacyStatus}` : undefined;
      return { status: "PUBLISHED", externalId: id, externalUrl: url, note };
    }
    // Private on YouTube, but the job wants it open. Wait for the slot (YouTube may open it itself via publishAt).
    let publishAt = st.publishAt ? Date.parse(st.publishAt) : 0;
    // YouTube's publish time must match the job (it moves with the conveyor order or «Перенести»).
    // If it differs or is missing, set it again; YouTube's read-back can lag, so each check repeats this
    // until it matches rather than trusting one read.
    if (state.scheduledNatively && Math.abs(publishAt - job.scheduledAt.getTime()) > 60_000 && job.scheduledAt.getTime() > Date.now() + 10 * 60_000) {
      await api(job.account, "videos?part=status", {
        method: "PUT",
        body: JSON.stringify({ id, status: { privacyStatus: "private", publishAt: job.scheduledAt.toISOString(), selfDeclaredMadeForKids: Boolean((job.meta as any)?.madeForKids) } }),
      });
      await audit("youtube.publishAt.set", "PublicationJob", job.id, null, { videoId: id, was: publishAt ? new Date(publishAt).toISOString() : null, to: job.scheduledAt.toISOString() });
      publishAt = job.scheduledAt.getTime();
    }
    const dueAt = Math.max(job.scheduledAt.getTime(), publishAt ? publishAt + 10 * 60_000 : 0);
    const when = publishAt
      ? `YouTube откроет ${new Date(publishAt).toLocaleString("ru-RU", { timeZone: job.timezone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`
      : "без расписания на YouTube, откроется в слот";
    // Waiting for the slot: one look per hour at most (each look is an API call; the Content ID check
    // before opening is guardMainUploads' job), and right after the slot.
    if (Date.now() < dueAt)
      return { status: "PROCESSING", externalId: id, externalUrl: url, recheckInSec: Math.max(60, Math.min(3600, Math.round((dueAt - Date.now()) / 1000 + 30))), note: `Загружено закрытым, ${when}` };
    // The slot has passed and the video is still private: try opening it through the API once.
    if (!state.apiOpenTried) {
      const meta = (job.meta ?? {}) as { madeForKids?: boolean; aiDisclosure?: boolean };
      let res: string;
      try {
        const r = await ytSetPrivacy(job.account, id, target as "public" | "unlisted", meta);
        res = r.privacyStatus;
      } catch (e) {
        if (e instanceof AdapterError && (e.kind === "TRANSIENT" || e.kind === "RATE_LIMIT" || e.kind === "AUTH")) throw e;
        res = `ошибка: ${(e as Error).message.slice(0, 200)}`;
      }
      await audit("youtube.api.open", "PublicationJob", job.id, null, { videoId: id, target, result: res });
      if (res === target) return { status: "PUBLISHED", externalId: id, externalUrl: url, state: { apiOpenTried: true, apiOpenResult: res }, note: "Открыт через API" };
      return studioTask(job, id, url, { apiOpenTried: true, apiOpenResult: res });
    }
    return studioTask(job, id, url, {});
  },
  async cancel(job, state) {
    const id = job.externalId ?? (state.videoId as string | undefined);
    await resolveNotification(`studio:${job.id}`);
    if (!id) return; // nothing uploaded yet
    // Keep the uploaded file but make sure it never goes public.
    // The whole status part is replaced, so leaving publishAt out clears the schedule.
    let put: any;
    try {
      put = (await api(job.account, "videos?part=status", {
        method: "PUT",
        body: JSON.stringify({ id, status: { privacyStatus: "private", selfDeclaredMadeForKids: Boolean((job.meta as any)?.madeForKids) } }),
      })).body;
    } catch (e) {
      // Deleted on YouTube (e.g. by hand in Studio): nothing left that could go public.
      if (/404|videoNotFound|cannot be found/i.test((e as Error).message)) return;
      throw e;
    }
    // A publishAt already in the past is what's left after YouTube opened the video at its slot; it never fires again.
    const clean = (st: any) => st?.privacyStatus === "private" && (!st.publishAt || Date.parse(st.publishAt) <= Date.now());
    // The update's own answer is what YouTube kept; a separate read right after it often lags.
    if (clean(put?.status)) return;
    const { body } = await api(job.account, `videos?part=status&id=${id}`);
    const st = body.items?.[0]?.status;
    if (!body.items?.length || clean(st)) return; // gone, or private with no schedule
    // Still scheduled: try again shortly while the slot is ahead, hand to a person once it has passed.
    if (job.scheduledAt.getTime() > Date.now() - 3600_000) throw new AdapterError("TRANSIENT", "YouTube ещё не подтвердил отмену, повторю");
    throw new AdapterError("UNKNOWN_RESULT", "YouTube не подтвердил отмену");
  },

  async reschedule(job, state, at) {
    const id = job.externalId ?? (state.videoId as string | undefined);
    if (!id) return; // not uploaded yet: the new time is enough
    await api(job.account, "videos?part=status", {
      method: "PUT",
      body: JSON.stringify({ id, status: { privacyStatus: "private", publishAt: at.toISOString(), selfDeclaredMadeForKids: Boolean((job.meta as any)?.madeForKids) } }),
    });
    // YouTube's read-back lags, so no check here: each status check compares and sets the time again.
  },
};

const PRIVACY_RU: Record<string, string> = { public: "открытый", unlisted: "по ссылке", private: "закрытый" };

export const studioEditUrl = (videoId: string) => `https://studio.youtube.com/video/${videoId}/edit`;

/** The API could not open the video: hand it to a person, keep checking until it is open in Studio. */
async function studioTask(job: JobCtx, id: string, url: string, extra: Record<string, unknown>): Promise<Outcome> {
  const target = PRIVACY_RU[job.visibility.toLowerCase()] ?? job.visibility;
  const note = `Откройте ролик в Studio (доступ «${target}»): ${studioEditUrl(id)}`;
  if (!(job.meta as any)?.adapter?.manualOpen)
    await notify(`studio:${job.id}`, "studio", `@${job.account.handle}: время публикации наступило, откройте ролик в Studio`, `/publications/${job.id}`);
  return { status: "PROCESSING", externalId: id, externalUrl: url, state: { ...extra, manualOpen: true }, recheckInSec: 600, note };
}

/**
 * Changes a video's visibility through the API and reads back what YouTube actually kept.
 * Unaudited Google projects may be refused or silently left private.
 */
export async function ytSetPrivacy(
  account: SocialAccount,
  videoId: string,
  privacy: "public" | "unlisted" | "private",
  meta: { madeForKids?: boolean; aiDisclosure?: boolean } = {},
) {
  await api(account, "videos?part=status", {
    method: "PUT",
    body: JSON.stringify({
      id: videoId,
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: Boolean(meta.madeForKids), containsSyntheticMedia: Boolean(meta.aiDisclosure) },
    }),
  });
  const { body } = await api(account, `videos?part=status&id=${videoId}`);
  const st = body.items?.[0]?.status;
  if (!st) throw new AdapterError("MODERATION", "Ролик не найден на YouTube");
  return { privacyStatus: st.privacyStatus as string, publishAt: (st.publishAt as string | undefined) ?? null };
}

async function saveState(jobId: string, patch: Record<string, unknown>) {
  const j = await db.publicationJob.findUniqueOrThrow({ where: { id: jobId }, select: { meta: true } });
  const meta = (j.meta ?? {}) as Record<string, any>;
  await db.publicationJob.update({ where: { id: jobId }, data: { meta: { ...meta, adapter: { ...(meta.adapter ?? {}), ...patch } } } });
}

async function afterUpload(job: JobCtx, videoId: string, scheduledNatively: boolean): Promise<Outcome> {
  await saveState(job.id, { videoId });
  if (job.coverKey) {
    try {
      await uploadThumbnail(job, videoId);
    } catch (e) {
      console.warn(`[youtube] thumbnail failed for ${videoId}: ${(e as Error).message}`);
    }
  }
  return {
    status: "PROCESSING",
    externalId: videoId,
    externalUrl: ytUrl(job, videoId),
    state: { videoId, scheduledNatively },
    recheckInSec: 120,
    note: scheduledNatively ? "Загружено, YouTube опубликует в назначенное время" : "Загружено",
  };
}

async function uploadThumbnail(job: JobCtx, videoId: string) {
  const { readCover } = await import("../covers");
  const buf = await readCover(job.coverKey!);
  const project = ytProject(job.account);
  await quotaGate(project);
  const token = await ytAccessToken(job.account);
  const url = `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${videoId}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "image/jpeg" },
    body: new Uint8Array(buf),
  });
  const err = res.ok ? undefined : classifyHttp(res, await res.text());
  await quotaAfter(project, "POST", url, err);
  if (err) throw err;
}

export function googleAuthUrl(state: string, codeChallenge: string, project: YtProject = 1) {
  const e = env();
  const p = new URLSearchParams({
    client_id: googleClient(project).id,
    redirect_uri: `${e.APP_URL}/api/oauth/youtube/callback`,
    response_type: "code",
    scope: YT_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent select_account",
    include_granted_scopes: "true",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

export async function googleExchange(code: string, verifier: string, project: YtProject = 1) {
  const e = env();
  const client = googleClient(project);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      code_verifier: verifier,
      client_id: client.id,
      client_secret: client.secret,
      redirect_uri: `${e.APP_URL}/api/oauth/youtube/callback`,
      grant_type: "authorization_code",
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Google: ${JSON.stringify(j)}`);
  const creds: YtCreds = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + j.expires_in * 1000, scope: j.scope, ...(project === 2 ? { project } : {}) };
  const ch = await fetch("https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true", {
    headers: { authorization: `Bearer ${creds.access_token}` },
  }).then((r) => r.json());
  const items = (ch.items ?? []) as { id: string; snippet: { title: string; customUrl?: string } }[];
  return { creds, channels: items };
}

const REJECTION_RU: Record<string, string> = {
  claim: "заявка Content ID",
  copyright: "нарушение авторских прав",
  duplicate: "дубликат уже загруженного видео",
  inappropriate: "недопустимый контент",
  legal: "юридическая жалоба",
  length: "слишком длинное",
  termsOfUse: "нарушение правил YouTube",
  trademark: "товарный знак",
  uploaderAccountClosed: "канал закрыт",
  uploaderAccountSuspended: "канал заблокирован",
};

export type VideoHealth =
  | { state: "ok"; note: string }
  | { state: "pending"; note: string }
  /** `region` is set when the only problem is Content ID blocking the video in some countries. */
  | { state: "bad"; note: string; region?: { blocked?: string[]; allowed?: string[] } };

/**
 * What YouTube says about an uploaded video right now: removed, rejected, blocked by Content ID in some countries,
 * still processing, or clean. Claims that only take the money (no block) are not visible through the API.
 */
export async function ytVideoHealth(account: SocialAccount, videoId: string, expectedPrivacy: string): Promise<VideoHealth> {
  const { body } = await api(account, `videos?part=status,contentDetails,processingDetails&id=${videoId}`);
  const v = body.items?.[0];
  if (!v) return { state: "bad", note: "Ролик удалён с YouTube или недоступен" };
  const st = v.status ?? {};
  if (st.uploadStatus === "rejected") return { state: "bad", note: `YouTube отклонил: ${REJECTION_RU[st.rejectionReason] ?? st.rejectionReason ?? "без причины"}` };
  if (st.uploadStatus === "failed") return { state: "bad", note: `YouTube не смог обработать файл: ${st.failureReason ?? ""}`.trim() };
  if (st.uploadStatus === "deleted") return { state: "bad", note: "Ролик удалён" };
  const rr = v.contentDetails?.regionRestriction;
  if (st.uploadStatus !== "processed") return { state: "pending", note: "YouTube ещё обрабатывает ролик" };
  if (expectedPrivacy !== "private" && st.privacyStatus === "private") return { state: "bad", note: "YouTube сделал ролик закрытым" };
  if (v.contentDetails?.contentRating?.ytRating === "ytAgeRestricted")
    return { state: "bad", note: "18+: YouTube поставил возрастное ограничение (такие Shorts почти не показываются)" };
  if (rr?.blocked?.length)
    return { state: "bad", note: `Заблокирован в ${rr.blocked.length} странах (Content ID): ${rr.blocked.slice(0, 8).join(", ")}${rr.blocked.length > 8 ? "…" : ""}`, region: { blocked: rr.blocked } };
  if (rr?.allowed) return { state: "bad", note: `Доступен только в ${rr.allowed.length} странах (Content ID): ${rr.allowed.slice(0, 8).join(", ")}`, region: { allowed: rr.allowed } };
  return { state: "ok", note: "Ролик доступен, блокировок нет" };
}

/**
 * Deletes from YouTube the private test uploads this admin made on a channel (before it becomes a
 * main channel). Only our own test jobs are touched, never other videos on the channel; a series
 * still in testing keeps its video. Returns how many videos were deleted.
 */
export async function deleteTestUploads(accountId: string, userId: string | null) {
  const account = await db.socialAccount.findUniqueOrThrow({ where: { id: accountId } });
  const jobs = await db.publicationJob.findMany({
    where: { accountId, platform: "YOUTUBE", visibility: { not: "PUBLIC" }, externalId: { not: null }, instanceKey: { startsWith: "test:" } },
  });
  let deleted = 0;
  const errors: string[] = [];
  for (const job of jobs) {
    const meta = (job.meta ?? {}) as Record<string, unknown>;
    if (meta.deletedFromYouTube) continue;
    const testing = await db.series.findFirst({ where: { testJobId: job.id, stage: "TESTING" } });
    if (testing) continue;
    try {
      await api(account, `videos?id=${job.externalId}`, { method: "DELETE" });
    } catch (e) {
      const msg = (e as Error).message;
      if (!/404|notFound|videoNotFound/i.test(msg)) {
        errors.push(`${job.externalId}: ${msg.slice(0, 120)}`);
        continue;
      }
    }
    await db.publicationJob.update({ where: { id: job.id }, data: { meta: { ...meta, deletedFromYouTube: new Date().toISOString() } } });
    deleted++;
  }
  await audit("youtube.testUploads.deleted", "SocialAccount", accountId, userId, { deleted, errors });
  return { deleted, errors };
}

/** Public numbers of one channel right now: channel totals plus likes/comments over its public videos. */
/** Whether the channel may upload videos longer than 15 minutes (phone-verified): "allowed", "eligible" or "disallowed". */
/**
 * Why a video is gone, as YouTube tells any viewer (the API only says "not found"): the public watch page
 * carries the reason, e.g. "This video has been removed for violating YouTube's Terms of Service".
 */
export async function ytPublicReason(videoId: string): Promise<string | null> {
  if (process.env.VITEST) return null;
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en&gl=US`, {
      headers: { "accept-language": "en-US,en;q=0.9", "user-agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(15_000),
    });
    const html = await res.text();
    const m = html.match(/"playabilityStatus":\{"status":"(\w+)"(?:,"reason":"((?:[^"\\]|\\.)*)")?/);
    if (!m || m[1] === "OK") return null;
    return m[2] ? JSON.parse(`"${m[2]}"`) : m[1];
  } catch {
    return null;
  }
}

/** The reason in plain Russian with what it means for the channel. */
export function removalHint(reason: string | null) {
  if (!reason) return "Причину YouTube не показал: проверьте почту канала и Studio";
  if (/community guidelines|правил сообщества/i.test(reason)) return `«${reason}»: нарушение правил сообщества. Это предупреждение, вторая такая же за 90 дней даёт страйк`;
  if (/terms of service|условий использования/i.test(reason)) return `«${reason}»: нарушение Условий использования (обычно спам, повторно использованный контент или обман). Подробности в почте канала и в Studio`;
  if (/copyright|авторск/i.test(reason)) return `«${reason}»: жалоба правообладателя`;
  return `«${reason}»`;
}

export async function ytLongUploads(account: SocialAccount): Promise<string> {
  const { body } = await api(account, "channels?part=status&mine=true");
  return String(body.items?.[0]?.status?.longUploadsStatus ?? "unknown");
}

export async function ytChannelSnapshot(account: SocialAccount) {
  const { body: ch } = await api(account, "channels?part=statistics,contentDetails&mine=true");
  const c = ch.items?.[0];
  if (!c) throw new Error("Канал не найден");
  const st = c.statistics ?? {};
  const uploads: string | undefined = c.contentDetails?.relatedPlaylists?.uploads;
  const ids: string[] = [];
  let page = "";
  for (let i = 0; uploads && i < 6; i++) {
    const { body } = await api(account, `playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}${page ? `&pageToken=${page}` : ""}`);
    for (const it of body.items ?? []) if (it.contentDetails?.videoId) ids.push(it.contentDetails.videoId);
    if (!body.nextPageToken) break;
    page = body.nextPageToken;
  }
  let likes = 0, comments = 0, publicVideos = 0;
  let top: { id: string; title: string; views: number } | null = null;
  for (let i = 0; i < ids.length; i += 50) {
    const { body } = await api(account, `videos?part=statistics,status,snippet&id=${ids.slice(i, i + 50).join(",")}`);
    for (const v of body.items ?? []) {
      if (v.status?.privacyStatus !== "public") continue;
      publicVideos++;
      likes += Number(v.statistics?.likeCount ?? 0);
      comments += Number(v.statistics?.commentCount ?? 0);
      const views = Number(v.statistics?.viewCount ?? 0);
      if (!top || views > top.views) top = { id: v.id, title: String(v.snippet?.title ?? "").slice(0, 120), views };
    }
  }
  return {
    subscribers: Number(st.subscriberCount ?? 0),
    views: Number(st.viewCount ?? 0),
    videos: Number(st.videoCount ?? 0),
    likes,
    comments,
    publicVideos,
    top,
  };
}

/** Public numbers of the given videos of one channel (videos.list, 1 unit per 50 ids). */
export async function ytVideoStats(account: SocialAccount, ids: string[]) {
  const out = new Map<string, { views: number; likes: number; comments: number; privacy: string }>();
  for (let i = 0; i < ids.length; i += 50) {
    const { body } = await api(account, `videos?part=statistics,status&id=${ids.slice(i, i + 50).join(",")}`);
    for (const v of body.items ?? [])
      out.set(v.id, { views: Number(v.statistics?.viewCount ?? 0), likes: Number(v.statistics?.likeCount ?? 0), comments: Number(v.statistics?.commentCount ?? 0), privacy: String(v.status?.privacyStatus ?? "") });
  }
  return out;
}

/**
 * Channel look: description, keywords and banner. YouTube's API can't change the channel's name or avatar
 * (only YouTube Studio can). The rest of the branding settings is sent back as it was.
 */
export async function ytApplyBranding(account: SocialAccount, b: { description: string; keywords: string; banner?: Buffer }) {
  const read = async () => (await api(account, "channels?part=snippet,brandingSettings&mine=true")).body.items?.[0];
  const ch = await read();
  if (!ch) throw new Error("Канал не найден");
  // The connected token must belong to the channel this account stands for.
  if (account.externalId && account.externalId !== ch.id) throw new Error(`Токен от другого канала (${ch.id})`);
  let bannerUrl: string | undefined;
  if (b.banner) {
    const project = ytProject(account);
    await quotaGate(project);
    const token = await ytAccessToken(account);
    const r = await httpJson("https://www.googleapis.com/upload/youtube/v3/channelBanners/insert?uploadType=media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "image/png" },
      body: new Uint8Array(b.banner),
    });
    await quotaAfter(project, "POST", "https://www.googleapis.com/youtube/v3/channelBanners");
    bannerUrl = r.body.url;
  }
  const old = ch.brandingSettings ?? {};
  await api(account, "channels?part=brandingSettings", {
    method: "PUT",
    body: JSON.stringify({
      id: ch.id,
      brandingSettings: {
        ...old,
        channel: { ...(old.channel ?? {}), description: b.description, keywords: b.keywords },
        ...(bannerUrl ? { image: { bannerExternalUrl: bannerUrl } } : {}),
      },
    }),
  });
  const now = await read();
  return {
    id: ch.id as string,
    title: now?.snippet?.title as string,
    customUrl: now?.snippet?.customUrl as string | undefined,
    description: now?.brandingSettings?.channel?.description as string | undefined,
    keywords: now?.brandingSettings?.channel?.keywords as string | undefined,
    banner: now?.brandingSettings?.image?.bannerExternalUrl as string | undefined,
  };
}

/** Worker: today's snapshot for every connected YouTube channel (overwritten through the day). */
export async function collectChannelStats(now = new Date()) {
  const { DateTime } = await import("luxon");
  const day = DateTime.fromJSDate(now, { zone: env().BASE_TIMEZONE }).toISODate()!;
  const accounts = await db.socialAccount.findMany({ where: { platform: "YOUTUBE", status: "ACTIVE", credentials: { not: null } } });
  let ok = 0;
  for (const a of accounts) {
    try {
      const s = await ytChannelSnapshot(a);
      const data = { ...s, top: s.top ?? undefined, takenAt: now };
      await db.channelStat.upsert({ where: { accountId_day: { accountId: a.id, day } }, update: data, create: { accountId: a.id, day, ...data } });
      ok++;
    } catch (e) {
      console.warn(`[stats] @${a.handle}: ${(e as Error).message}`);
    }
  }
  return ok;
}

/**
 * Series playlists on main channels: every episode uploaded to a main channel goes into that
 * channel's public playlist of its series, so recommendations can carry a viewer from part to part.
 * Adding to a playlist doesn't change the video itself. At most `limit` API writes per call (50 units each).
 */
export async function syncSeriesPlaylists(limit = 12) {
  const jobs = await db.publicationJob.findMany({
    where: {
      platform: "YOUTUBE",
      visibility: "PUBLIC",
      externalId: { not: null },
      status: { notIn: ["CANCELLED", "FAILED", "DRAFT", "BLOCKED"] },
      account: { role: "MAIN", status: "ACTIVE" },
      createdAt: { gt: new Date(Date.now() - 30 * 86400_000) },
    },
    include: { account: true, rule: { select: { seriesId: true } } },
    orderBy: { scheduledAt: "asc" },
  });
  let writes = 0;
  const added: string[] = [];
  for (const job of jobs) {
    if (writes >= limit) break;
    const meta = (job.meta ?? {}) as Record<string, unknown>;
    if (meta.playlistId || meta.playlistError) continue;
    const seriesId = (typeof meta.seriesId === "string" ? meta.seriesId : null) ?? job.rule?.seriesId;
    if (!seriesId) continue;
    const series = await db.series.findUnique({ where: { id: seriesId }, select: { title: true } });
    if (!series) continue;
    try {
      let pl = await db.channelPlaylist.findUnique({ where: { accountId_seriesId: { accountId: job.accountId, seriesId } } });
      if (!pl) {
        const name = series.title.replace(/[<>]/g, "").slice(0, 130);
        const { body } = await api(job.account, "playlists?part=snippet,status", {
          method: "POST",
          body: JSON.stringify({
            snippet: { title: `${name} — all parts`.slice(0, 150), description: `${name}: every part in order. Subscribe for a new drama every day!` },
            status: { privacyStatus: "public" },
          }),
        });
        writes++;
        pl = await db.channelPlaylist.create({ data: { accountId: job.accountId, seriesId, playlistId: body.id } });
      }
      await api(job.account, "playlistItems?part=snippet", {
        method: "POST",
        body: JSON.stringify({ snippet: { playlistId: pl.playlistId, resourceId: { kind: "youtube#video", videoId: job.externalId } } }),
      });
      writes++;
      await db.publicationJob.update({ where: { id: job.id }, data: { meta: { ...meta, playlistId: pl.playlistId } } });
      added.push(`${series.title} → @${job.account.handle}`);
    } catch (e) {
      const msg = (e as Error).message;
      console.warn(`[playlists] ${job.externalId}: ${msg.slice(0, 200)}`);
      if (/quota/i.test(msg)) break;
      // Permanent refusals are remembered so the same video isn't retried every tick.
      if (/403|forbidden|insufficient|notFound|404/i.test(msg)) await db.publicationJob.update({ where: { id: job.id }, data: { meta: { ...meta, playlistError: msg.slice(0, 200) } } });
    }
  }
  return added;
}

/** Whether the channel's grant allows comments. null: not known yet (learned on the next token refresh). */
export function ytCanComment(account: SocialAccount): boolean | null {
  const c = decryptJson<YtCreds>(account.credentials);
  if (!c?.scope) return null;
  return c.scope.split(" ").includes(COMMENT_SCOPE);
}

/**
 * "Part N+1 →" comment from the channel under Part N, once Part N+1 is public on the same main channel.
 * Pinning isn't available in the API; the channel's own comment still shows with the creator badge.
 * Adds a comment, doesn't change the video. At most `limit` comments per call (50 units each).
 */
export async function postNextPartComments(limit = 10) {
  const jobs = await db.publicationJob.findMany({
    where: {
      platform: "YOUTUBE",
      visibility: "PUBLIC",
      status: "PUBLISHED",
      externalId: { not: null },
      account: { role: "MAIN", status: "ACTIVE" },
      createdAt: { gt: new Date(Date.now() - 30 * 86400_000) },
    },
    include: { account: true, rule: { select: { seriesId: true } } },
  });
  const epIds = jobs.map((j) => (j.meta as Record<string, unknown> | null)?.episodeId).filter((x): x is string => typeof x === "string");
  const eps = new Map((await db.episode.findMany({ where: { id: { in: epIds } }, select: { id: true, seriesId: true, season: true, number: true } })).map((e) => [e.id, e]));
  const key = (acc: string, series: string, season: number, n: number) => `${acc}|${series}|${season}|${n}`;
  const byKey = new Map<string, (typeof jobs)[number]>();
  for (const j of jobs) {
    const ep = eps.get(String((j.meta as Record<string, unknown> | null)?.episodeId));
    if (ep) byKey.set(key(j.accountId, ep.seriesId, ep.season, ep.number), j);
  }
  const allowed = new Map<string, boolean>();
  const posted: string[] = [];
  for (const j of jobs) {
    if (posted.length >= limit) break;
    const meta = (j.meta ?? {}) as Record<string, unknown>;
    if (meta.nextComment || meta.nextCommentError) continue;
    const ep = eps.get(String(meta.episodeId));
    if (!ep) continue;
    const next = byKey.get(key(j.accountId, ep.seriesId, ep.season, ep.number + 1));
    if (!next?.externalId) continue;
    if (!allowed.has(j.accountId)) allowed.set(j.accountId, ytCanComment(j.account) === true);
    if (!allowed.get(j.accountId)) continue;
    const text = `Part ${ep.number + 1} → https://youtube.com/shorts/${next.externalId}`;
    try {
      const { body } = await api(j.account, "commentThreads?part=snippet", {
        method: "POST",
        body: JSON.stringify({ snippet: { videoId: j.externalId, topLevelComment: { snippet: { textOriginal: text } } } }),
      });
      await db.publicationJob.update({ where: { id: j.id }, data: { meta: { ...meta, nextComment: body.id ?? true } } });
      posted.push(`@${j.account.handle} ${j.externalId}: ${text}`);
    } catch (e) {
      const msg = (e as Error).message;
      console.warn(`[comments] ${j.externalId}: ${msg.slice(0, 200)}`);
      if (/quota/i.test(msg)) break;
      if (/insufficient|scope/i.test(msg)) { allowed.set(j.accountId, false); continue; }
      // Comments turned off on the video, video gone, etc.: don't retry it every tick.
      if (/403|forbidden|commentsDisabled|notFound|404/i.test(msg)) await db.publicationJob.update({ where: { id: j.id }, data: { meta: { ...meta, nextCommentError: msg.slice(0, 200) } } });
    }
  }
  return posted;
}

/** Words of a name that carry meaning (lower case, 3+ letters). */
const nameWords = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !["the", "and", "for", "with", "her", "his", "you", "full", "episode", "drama", "movie"].includes(w)));

/**
 * The biggest YouTube video whose title carries this name (most of its words), by views.
 * 101 quota units: one search plus one statistics lookup.
 */
export async function ytBiggestNamesake(account: SocialAccount, name: string) {
  const want = nameWords(name);
  const { body } = await api(account, `search?part=snippet&type=video&maxResults=15&relevanceLanguage=en&q=${encodeURIComponent(name)}`);
  const ids: string[] = (body.items ?? []).map((i: any) => i.id?.videoId).filter(Boolean);
  if (!ids.length || !want.size) return { views: 0, top: null as string | null };
  const { body: st } = await api(account, `videos?part=snippet,statistics&id=${ids.join(",")}`);
  let best = { views: 0, top: null as string | null };
  // Our own channels' uploads of the story don't count as someone else showing it.
  const ours = new Set((await db.socialAccount.findMany({ where: { platform: "YOUTUBE" }, select: { externalId: true } })).map((a) => a.externalId));
  for (const v of st.items ?? []) {
    if (ours.has(v.snippet?.channelId)) continue;
    const have = nameWords(`${v.snippet?.title ?? ""}`);
    const hit = [...want].filter((w) => have.has(w)).length / want.size;
    const views = Number(v.statistics?.viewCount ?? 0);
    if (hit >= 0.6 && views > best.views) best = { views, top: `${v.snippet?.title} · ${v.snippet?.channelTitle} · ${views.toLocaleString("en-US")}` };
  }
  return best;
}
