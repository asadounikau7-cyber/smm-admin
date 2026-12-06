"use server";

import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { isManual } from "@/lib/adapters";
import { revalidatePath } from "next/cache";
import type { AssetKind, PostFormat, Visibility, TikTokMode, Role } from "@prisma/client";
import { db } from "@/lib/db";
import { createSession, destroySession, requireOwner, requireUser } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { catalogConfigured, env } from "@/lib/env";
import { probePending, syncCatalog } from "@/lib/sync";
import { approveWeek, buildWeek, revalidatePlan } from "@/lib/planner";
import { parseLocal, toLocal, type Slot } from "@/lib/time";
import { adapterFor } from "@/lib/adapters";
import { ytSetPrivacy } from "@/lib/adapters/youtube";
import { makeCover } from "@/lib/covers";
import { FORMAT_PLATFORM } from "@/lib/validators";

const s = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v.trim() : "";
};
const n = (f: FormData, k: string) => (s(f, k) === "" ? null : Number(s(f, k)));
const b = (f: FormData, k: string) => f.get(k) === "on" || f.get(k) === "true";

// ---------- auth ----------
const attempts = new Map<string, { n: number; until: number }>();

export async function loginAction(f: FormData) {
  const email = s(f, "email").toLowerCase();
  const a = attempts.get(email);
  if (a && a.n >= 5 && a.until > Date.now()) redirect("/login?e=1");
  const user = await db.user.findUnique({ where: { email } });
  const ok = user && (await bcrypt.compare(s(f, "password"), user.passwordHash));
  if (!ok) {
    attempts.set(email, { n: (a?.n ?? 0) + 1, until: Date.now() + 15 * 60_000 });
    redirect("/login?e=1");
  }
  attempts.delete(email);
  await createSession(user!.id);
  await audit("user.login", "User", user!.id, user!.id);
  redirect("/");
}

export async function logoutAction() {
  await destroySession();
  redirect("/login");
}

// ---------- catalog ----------
export async function syncNowAction() {
  await requireUser();
  if (!catalogConfigured()) redirect("/catalog?err=" + encodeURIComponent("Источник не настроен: укажите B2_REGISTRY_URL или ключ B2 в .env"));
  let msg: string;
  try {
    const r = await syncCatalog();
    await db.notification.updateMany({ where: { dedupKey: "sync", resolved: false }, data: { resolved: true } });
    await probePending(20);
    msg = `Найдено ${r.seen}, новых ${r.created}, новых версий ${r.newVersions}, удалено ${r.deleted}, требуют разметки ${r.needsMapping}`;
  } catch (e) {
    redirect("/catalog?err=" + encodeURIComponent((e as Error).message));
  }
  revalidatePath("/catalog");
  redirect("/catalog?ok=" + encodeURIComponent(msg));
}

export async function updateAssetAction(f: FormData) {
  const u = await requireUser();
  const id = s(f, "id");
  let seriesId = s(f, "seriesId") || null;
  const newSeries = s(f, "newSeries");
  if (newSeries) {
    const slug = newSeries.toLowerCase().replace(/[^a-z0-9а-я]+/gi, "-").replace(/^-|-$/g, "");
    seriesId = (await db.series.upsert({ where: { slug }, update: {}, create: { slug, title: newSeries } })).id;
  }
  const season = n(f, "season");
  const number = n(f, "episode");
  let episodeId: string | null = null;
  if (seriesId && season != null && number != null)
    episodeId = (
      await db.episode.upsert({
        where: { seriesId_season_number: { seriesId, season, number } },
        update: {},
        create: { seriesId, season, number },
      })
    ).id;
  const kind = (s(f, "kind") || null) as AssetKind | null;
  const language = s(f, "language").toLowerCase() || null;
  const needsMapping = !(seriesId && kind && language && (kind === "TEASER" || kind === "COVER" || episodeId));
  await db.asset.update({
    where: { id },
    data: { seriesId, episodeId, kind, language, variant: s(f, "variant") || null, needsMapping, rightsConfirmed: b(f, "rightsConfirmed") },
  });
  await audit("asset.map", "Asset", id, u.id, { seriesId, episodeId, kind, language });
  revalidatePath("/catalog");
}

export async function updateSeriesAction(f: FormData) {
  const u = await requireUser();
  const id = s(f, "id");
  const lang = s(f, "contentLang");
  await db.series.update({
    where: { id },
    data: { title: s(f, "title"), hashtags: s(f, "hashtags") || null, synopsis: s(f, "synopsis") || null, ...(f.has("hookTitle") ? { hookTitle: s(f, "hookTitle").slice(0, 90) || null } : {}), ...(["en", "es"].includes(lang) ? { contentLang: lang } : {}) },
  });
  await audit("series.update", "Series", id, u.id);
  revalidatePath("/catalog");
}

export async function updateEpisodeTitleAction(f: FormData) {
  await requireUser();
  await db.episode.update({ where: { id: s(f, "id") }, data: { title: s(f, "title") || null } });
  revalidatePath("/catalog");
}

// ---------- accounts ----------
/** TikTok (by hand or Upload-Post) or Instagram through Upload-Post. Geo puts the account in the conveyor. */
export async function addTikTokAccountAction(f: FormData) {
  const u = await requireOwner();
  const platform = s(f, "platform") === "INSTAGRAM" ? ("INSTAGRAM" as const) : ("TIKTOK" as const);
  const handle = s(f, "handle").replace(/^@/, "");
  if (!handle) redirect("/accounts?err=" + encodeURIComponent("Укажите @аккаунт"));
  const mode = (s(f, "mode") === "PARTNER" ? "PARTNER" : "MANUAL") as TikTokMode;
  const profile = s(f, "uploadPostProfile");
  if (mode === "PARTNER" && !profile) redirect("/accounts?err=" + encodeURIComponent("Укажите имя профиля Upload-Post, где подключён этот аккаунт"));
  const externalId = mode === "PARTNER" ? profile : handle;
  const geo = ["US", "UK"].includes(s(f, "geo")) ? s(f, "geo") : null;
  const octoProfileId = s(f, "octoProfileId") || null;
  const a = await db.socialAccount.upsert({
    where: { platform_externalId: { platform, externalId } },
    update: { handle, language: s(f, "language") || null, tiktokMode: mode, status: "ACTIVE", geo, role: "MAIN", ...(octoProfileId ? { octoProfileId } : {}) },
    create: { platform, externalId, handle, language: s(f, "language") || "en", tiktokMode: mode, geo, role: "MAIN", octoProfileId },
  });
  await audit("account.add", "SocialAccount", a.id, u.id, { platform, handle, mode, geo });
  revalidatePath("/accounts");
  revalidatePath("/tiktok");
  revalidatePath("/instagram");
  const back = s(f, "back");
  if (back === "/tiktok" || back === "/instagram") redirect(`${back}?ok=` + encodeURIComponent(`@${handle} добавлен: сериалы появятся в плане в течение пары минут`));
}

export async function updateAccountAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  const status = s(f, "status") as "ACTIVE" | "DISABLED" | "";
  await db.socialAccount.update({
    where: { id },
    data: {
      language: s(f, "language") || null,
      ...(status ? { status } : {}),
      ...(f.has("geo") ? { geo: ["US", "UK"].includes(s(f, "geo")) ? s(f, "geo") : null } : {}),
      ...(f.has("role") ? { role: s(f, "role") === "TEST" ? ("TEST" as const) : ("MAIN" as const) } : {}),
      ...(f.has("editTemplateId") ? { editTemplateId: s(f, "editTemplateId") || null } : {}),
      ...(s(f, "mode") ? { tiktokMode: s(f, "mode") as TikTokMode } : {}),
    },
  });
  await audit("account.update", "SocialAccount", id, u.id);
  revalidatePath("/accounts");
}

export async function checkAccountAction(f: FormData) {
  await requireUser();
  const a = await db.socialAccount.findUniqueOrThrow({ where: { id: s(f, "id") } });
  const ad = adapterFor(a);
  const r = ad ? await ad.checkAccount(a) : { ok: true };
  await db.socialAccount.update({
    where: { id: a.id },
    data: { lastCheckedAt: new Date(), lastError: r.ok ? null : r.error, status: r.ok ? (a.status === "DISABLED" ? "DISABLED" : "ACTIVE") : "NEEDS_RECONNECT" },
  });
  if (r.ok) {
    // Access is back: release jobs that were paused because of this account.
    await db.publicationJob.updateMany({
      where: { accountId: a.id, status: "ACTION_REQUIRED", errorCode: "AUTH", scheduledAt: { gt: new Date() } },
      data: { status: "QUEUED", errorCode: null, errorMessage: null, attemptCount: 0, nextAttemptAt: null },
    });
  }
  revalidatePath("/accounts");
}

export async function deleteAccountAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  const active = await db.publicationJob.count({ where: { accountId: id, status: { in: ["QUEUED", "SENT", "PROCESSING", "MANUALLY_SCHEDULED"] } } });
  if (active) redirect("/accounts?err=" + encodeURIComponent(`У аккаунта ${active} активных задач: сначала отмените их`));
  await db.publicationJob.deleteMany({ where: { accountId: id, status: { in: ["DRAFT", "BLOCKED"] } } });
  await db.socialAccount.update({ where: { id }, data: { status: "DISABLED", credentials: null } });
  await audit("account.disable", "SocialAccount", id, u.id);
  revalidatePath("/accounts");
}

// ---------- rules ----------
export async function saveRuleAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  const days = f.getAll("weekday").map(Number);
  const times = s(f, "times").split(/[,\s]+/).filter((t) => /^\d{1,2}:\d{2}$/.test(t)).map((t) => t.padStart(5, "0"));
  const slots: Slot[] = days.flatMap((weekday) => times.map((time) => ({ weekday, time })));
  const account = await db.socialAccount.findUniqueOrThrow({ where: { id: s(f, "accountId") } });
  const format = s(f, "format") as PostFormat;
  if (FORMAT_PLATFORM[format] !== account.platform) redirect(`/rules/${id || "new"}?err=` + encodeURIComponent("Формат не подходит площадке аккаунта"));
  const offsetFromRuleId = s(f, "offsetFromRuleId") || null;
  const offsetHours = n(f, "offsetHours");
  const data = {
    name: s(f, "name") || "Правило",
    enabled: b(f, "enabled"),
    seriesId: s(f, "seriesId"),
    assetKind: s(f, "assetKind") as AssetKind,
    language: s(f, "language").toLowerCase(),
    accountId: account.id,
    format,
    visibility: (s(f, "visibility") || "PUBLIC") as Visibility,
    timezone: s(f, "timezone") || env().BASE_TIMEZONE,
    slots: offsetFromRuleId ? [] : slots,
    offsetFromRuleId,
    offsetMinutes: offsetFromRuleId && offsetHours != null ? Math.round(offsetHours * 60) : null,
    captionTemplate: s(f, "captionTemplate") || "{title}",
    cta: s(f, "cta") || null,
    hashtags: s(f, "hashtags") || null,
    strictOrder: b(f, "strictOrder"),
    maxEpisodes: n(f, "maxEpisodes") && n(f, "maxEpisodes")! > 0 ? Math.floor(n(f, "maxEpisodes")!) : null,
    requireVariant: b(f, "requireVariant"),
    madeForKids: b(f, "madeForKids"),
    aiDisclosure: b(f, "aiDisclosure"),
    paidPromotion: b(f, "paidPromotion"),
  };
  if (!data.offsetFromRuleId && !slots.length) redirect(`/rules/${id || "new"}?err=` + encodeURIComponent("Укажите дни и время или смещение от выпуска серии"));
  const rule = id ? await db.releaseRule.update({ where: { id }, data }) : await db.releaseRule.create({ data });
  await audit(id ? "rule.update" : "rule.create", "ReleaseRule", rule.id, u.id);
  revalidatePath("/rules");
  redirect("/rules");
}

export async function deleteRuleAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  await db.publicationJob.deleteMany({ where: { ruleId: id, status: { in: ["DRAFT", "BLOCKED"] } } });
  await db.releaseRule.delete({ where: { id } });
  await audit("rule.delete", "ReleaseRule", id, u.id);
  revalidatePath("/rules");
  redirect("/rules");
}

// ---------- weekly plan ----------
export async function buildWeekAction(f: FormData) {
  const u = await requireUser();
  const weekStart = new Date(s(f, "weekStart"));
  await buildWeek(weekStart, u.id);
  revalidatePath("/plan");
  redirect(`/plan?week=${s(f, "week")}`);
}

export async function approveWeekAction(f: FormData) {
  const u = await requireOwner();
  const res = await approveWeek(s(f, "planId"), u.id, s(f, "approveKey") || randomUUID(), b(f, "allowPartial"));
  revalidatePath("/plan");
  if (!res.ok) redirect(`/plan?week=${s(f, "week")}&confirm=1&key=${s(f, "approveKey")}`);
  const msg = `Утверждено: в очередь ${res.queued}, вручную (TikTok) ${res.manual}${res.skippedBlocked ? `, пропущено заблокированных ${res.skippedBlocked}` : ""}${res.replay ? " (повторный запрос)" : ""}`;
  redirect(`/plan?week=${s(f, "week")}&ok=${encodeURIComponent(msg)}`);
}

export async function editDraftAction(f: FormData) {
  const u = await requireUser();
  const id = s(f, "id");
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id } });
  if (!["DRAFT", "BLOCKED"].includes(job.status)) throw new Error("Утверждённую задачу меняйте в разделе «Публикации»");
  const local = s(f, "localTime").replace("T", " ");
  const scheduledAt = local ? parseLocal(local, job.timezone) : job.scheduledAt;
  const meta = (job.meta ?? {}) as Record<string, unknown>;
  const vId = s(f, "assetVersionId");
  await db.publicationJob.update({
    where: { id, rowVersion: job.rowVersion },
    data: {
      scheduledAt,
      localTime: toLocal(scheduledAt, job.timezone),
      deadlineAt: new Date(scheduledAt.getTime() + env().CATCHUP_WINDOW_MIN * 60_000),
      caption: s(f, "caption") || job.caption,
      title: s(f, "title") || job.title,
      visibility: (s(f, "visibility") || job.visibility) as Visibility,
      assetVersionId: vId || job.assetVersionId,
      manualEdit: true,
      rowVersion: { increment: 1 },
      meta: { ...meta, timeConfirmed: b(f, "timeConfirmed") || Boolean(local && local !== job.localTime), extraReasons: vId ? [] : (meta.extraReasons as string[] | undefined) ?? [] },
    },
  });
  await audit("draft.edit", "PublicationJob", id, u.id);
  await revalidatePlan(job.planId);
  revalidatePath("/plan");
}

export async function toggleExcludeAction(f: FormData) {
  await requireUser();
  const id = s(f, "id");
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id } });
  await db.publicationJob.update({ where: { id }, data: { excluded: !job.excluded, manualEdit: true } });
  await revalidatePlan(job.planId);
  revalidatePath("/plan");
}

export async function generateCoverAction(f: FormData) {
  await requireUser();
  const id = s(f, "id");
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id }, include: { assetVersion: { include: { asset: { include: { series: true } } } } } });
  if (!job.assetVersion) throw new Error("Нет файла");
  const vertical = (job.assetVersion.height ?? 1) >= (job.assetVersion.width ?? 0);
  const title = s(f, "coverTitle") || job.assetVersion.asset.series?.title || "";
  const coverKey = await makeCover(job.assetVersion.asset, job.assetVersion, title, vertical, Number(s(f, "atSec") || 1));
  await db.publicationJob.update({ where: { id }, data: { coverKey } });
  revalidatePath("/plan");
  revalidatePath(`/publications/${id}`);
}

// ---------- approved jobs ----------
async function bump(id: string, rowVersion: number, data: Parameters<typeof db.publicationJob.update>[0]["data"], userId: string, action: string) {
  const r = await db.publicationJob.updateMany({ where: { id, rowVersion }, data: { ...(data as object), rowVersion: { increment: 1 } } });
  if (!r.count) throw new Error("Задача изменилась, обновите страницу");
  await audit(action, "PublicationJob", id, userId);
}

export async function cancelJobAction(f: FormData) {
  const u = await requireOwner();
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id: s(f, "id") } });
  const handedOver = ["SENT", "PROCESSING"].includes(job.status) || Boolean(job.externalId);
  await bump(job.id, Number(s(f, "rowVersion")), handedOver ? { status: "CANCEL_PENDING", nextAttemptAt: null } : { status: "CANCELLED" }, u.id, "job.cancel");
  revalidatePath("/publications");
}

export async function rescheduleJobAction(f: FormData) {
  const u = await requireOwner();
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id: s(f, "id") }, include: { account: true, assetVersion: { include: { asset: true } } } });
  const at = parseLocal(s(f, "localTime").replace("T", " "), job.timezone);
  if (at.getTime() < Date.now()) throw new Error("Новое время в прошлом");
  const ad = adapterFor(job.account);
  if (job.externalId && ad?.reschedule) await ad.reschedule(job, ((job.meta as any)?.adapter ?? {}) as Record<string, unknown>, at);
  else if (job.externalId && !ad?.reschedule) throw new Error("Площадка не поддерживает перенос уже переданной публикации");
  const back = ["FAILED", "ACTION_REQUIRED", "UNKNOWN"].includes(job.status) && !job.externalId;
  await bump(
    job.id,
    Number(s(f, "rowVersion")),
    {
      scheduledAt: at,
      localTime: toLocal(at, job.timezone),
      deadlineAt: new Date(at.getTime() + env().CATCHUP_WINDOW_MIN * 60_000),
      ...(back ? { status: isManual(job.account) ? "ACTION_REQUIRED" : "QUEUED", errorCode: null, errorMessage: null, attemptCount: 0, nextAttemptAt: null } : {}),
    },
    u.id,
    "job.reschedule",
  );
  revalidatePath("/publications");
}

export async function retryJobAction(f: FormData) {
  const u = await requireOwner();
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id: s(f, "id") } });
  if (job.status === "UNKNOWN" && !b(f, "confirmRepost")) throw new Error("Подтвердите повторный пост: результат прошлой попытки неизвестен");
  const meta = (job.meta ?? {}) as Record<string, unknown>;
  const at = job.scheduledAt.getTime() < Date.now() ? new Date(Date.now() + 2 * 60_000) : job.scheduledAt;
  await bump(
    job.id,
    Number(s(f, "rowVersion")),
    {
      status: "QUEUED",
      attemptCount: 0,
      nextAttemptAt: null,
      errorCode: null,
      errorMessage: null,
      externalId: null,
      externalUrl: null,
      scheduledAt: at,
      localTime: toLocal(at, job.timezone),
      deadlineAt: new Date(at.getTime() + env().CATCHUP_WINDOW_MIN * 60_000),
      meta: { ...meta, adapter: {} },
    },
    u.id,
    "job.retry",
  );
  revalidatePath("/publications");
}

/** «Перезапустить упавшие» on the dashboard: everything that failed on our side goes back (see recover.ts). */
export async function recoverFailedAction() {
  const u = await requireOwner();
  const { recoverFailedJobs } = await import("@/lib/recover");
  const r = await recoverFailedJobs();
  await audit("job.recover", "PublicationJob", null, u.id, r);
  revalidatePath("/");
  revalidatePath("/publications");
  redirect(
    "/?ok=" +
      encodeURIComponent(`Перезапущено: сверка залитых ${r.reconcile}, боевые в очередь ${r.mainLine}, тесты заново ${r.retests} сериалов, повтор ${r.retried}; скрыто уведомлений ${r.notes}`),
  );
}

export async function manualStatusAction(f: FormData) {
  const u = await requireUser();
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id: s(f, "id") } });
  const target = s(f, "target") as "MANUALLY_SCHEDULED" | "PUBLISHED";
  const url = s(f, "url") || null;
  if (target === "PUBLISHED" && !url) throw new Error("Для «Опубликовано» нужна ссылка на пост");
  const meta = (job.meta ?? {}) as Record<string, unknown>;
  await bump(
    job.id,
    Number(s(f, "rowVersion")),
    { status: target, externalUrl: url ?? job.externalUrl, errorMessage: null, meta: { ...meta, operatorConfirmed: { by: u.email, at: new Date().toISOString() } } },
    u.id,
    `job.manual.${target.toLowerCase()}`,
  );
  revalidatePath("/publications");
  revalidatePath("/");
}

export async function resolveNotificationAction(f: FormData) {
  await requireUser();
  await db.notification.update({ where: { id: s(f, "id") }, data: { resolved: true } });
  revalidatePath("/");
}

/** «Скрыть всё»: every alert and every listed exception is marked seen. Nothing on the platforms changes. */
export async function dismissAllAction() {
  const u = await requireUser();
  const notes = await db.notification.updateMany({ where: { resolved: false }, data: { resolved: true } });
  const jobs = await db.publicationJob.updateMany({
    where: { status: { in: ["ACTION_REQUIRED", "FAILED", "UNKNOWN", "CANCEL_PENDING"] }, OR: [{ errorCode: null }, { errorCode: { notIn: ["MANUAL", "DISMISSED"] } }] },
    data: { errorCode: "DISMISSED" },
  });
  await audit("issues.dismissed_all", "Notification", null, u.id, { notes: notes.count, jobs: jobs.count });
  revalidatePath("/");
}

/** Takes a job off «Очередь исключений» once a person has seen it. Nothing on the platform changes. */
export async function dismissIssueAction(f: FormData) {
  const u = await requireUser();
  const id = s(f, "id");
  await db.publicationJob.updateMany({ where: { id, status: { in: ["ACTION_REQUIRED", "FAILED", "UNKNOWN", "CANCEL_PENDING"] } }, data: { errorCode: "DISMISSED" } });
  await audit("job.issue.dismissed", "PublicationJob", id, u.id);
  revalidatePath("/");
}

// ---------- settings ----------
export async function saveSettingsAction(f: FormData) {
  const u = await requireOwner();
  const set = (key: string, value: unknown) => db.setting.upsert({ where: { key }, update: { value: value as object }, create: { key, value: value as object } });
  await set("requireRights", b(f, "requireRights"));
  await set("youtubeDailyUploads", Number(s(f, "youtubeDailyUploads") || 6));
  await audit("settings.update", "Setting", null, u.id);
  revalidatePath("/settings");
}

export async function saveIntegrationKeysAction(f: FormData) {
  const u = await requireOwner();
  const { INTEGRATION_KEYS, invalidKeys, saveIntegrationKeys } = await import("@/lib/integrationKeys");
  const values = Object.fromEntries(INTEGRATION_KEYS.map((k) => [k, s(f, k)]));
  const clear = INTEGRATION_KEYS.filter((k) => f.get(`clear_${k}`) === "on");
  const bad = invalidKeys(values);
  if (bad.length)
    redirect("/settings?err=" + encodeURIComponent(`Не сохранено: не похоже на настоящий ключ — ${bad.join(", ")}. Возможно, браузер подставил туда пароль; очистите поле и вставьте ключ заново`));
  await saveIntegrationKeys(values, clear);
  await audit("settings.keys", "Setting", "integrationKeys", u.id, { set: INTEGRATION_KEYS.filter((k) => values[k]), clear });
  revalidatePath("/settings");
  revalidatePath("/accounts");
  // A Backblaze key is checked right away, so a wrong one shows here and not as failed uploads later.
  if (values.B2_KEY_ID || values.B2_APP_KEY) {
    const { b2Token } = await import("@/lib/b2auth");
    let err: string | null = null;
    try {
      await b2Token(true);
    } catch (e) {
      err = (e as Error).message;
    }
    if (err) redirect("/settings?err=" + encodeURIComponent(`Ключи сохранены, но ${err}`));
    redirect("/settings?ok=" + encodeURIComponent("Ключ Backblaze принят: файлы из закрытого бакета снова скачиваются"));
  }
  // A Gmail app password is tried with a real test letter.
  if (values.GMAIL_APP_PASSWORD) {
    const { sendMail } = await import("@/lib/notify");
    let err: string | null = null;
    try {
      await sendMail("Админка: проверка писем об авариях", "Это проверочное письмо. Если админка заметит сбой (ключ, токен, B2, сервер), письмо придёт сюда сразу.");
    } catch (e) {
      err = (e as Error).message;
    }
    if (err) redirect("/settings?err=" + encodeURIComponent(`Пароль сохранён, но письмо не ушло: ${err.slice(0, 200)}`));
    redirect("/settings?ok=" + encodeURIComponent("Почта работает: проверочное письмо отправлено"));
  }
  redirect("/settings?ok=" + encodeURIComponent("Ключи сохранены. Подключать аккаунты можно сразу"));
}

export async function changeMyPasswordAction(f: FormData) {
  const u = await requireUser();
  const me = await db.user.findUniqueOrThrow({ where: { id: u.id } });
  if (!(await bcrypt.compare(s(f, "current"), me.passwordHash))) redirect("/settings?err=" + encodeURIComponent("Текущий пароль неверный"));
  const password = s(f, "password");
  if (password.length < 4) redirect("/settings?err=" + encodeURIComponent("Новый пароль минимум 4 символа"));
  await db.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(password, 12) } });
  await audit("user.password", "User", u.id, u.id);
  redirect("/settings?ok=" + encodeURIComponent("Пароль изменён"));
}

export async function createUserAction(f: FormData) {
  const u = await requireOwner();
  const email = s(f, "email").toLowerCase();
  const password = s(f, "password");
  if (password.length < 4) redirect("/settings?err=" + encodeURIComponent("Пароль минимум 4 символа"));
  const created = await db.user.upsert({
    where: { email },
    update: { passwordHash: await bcrypt.hash(password, 12), role: (s(f, "role") || "OPERATOR") as Role },
    create: { email, name: s(f, "name") || null, passwordHash: await bcrypt.hash(password, 12), role: (s(f, "role") || "OPERATOR") as Role },
  });
  await audit("user.upsert", "User", created.id, u.id, { email });
  revalidatePath("/settings");
  redirect("/settings?ok=" + encodeURIComponent(`Пользователь ${email} сохранён`));
}

export async function deleteUserAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  if (id === u.id) redirect("/settings?err=" + encodeURIComponent("Нельзя удалить себя"));
  await db.auditEvent.updateMany({ where: { userId: id }, data: { userId: null } });
  await db.user.delete({ where: { id } });
  revalidatePath("/settings");
}

export async function toggleSeriesActiveAction(f: FormData) {
  await requireUser();
  const id = s(f, "id");
  const cur = await db.series.findUniqueOrThrow({ where: { id } });
  if (cur.bannedAt && !cur.active) redirect(`/catalog?series=${id}&err=` + encodeURIComponent("Сериал забанен (Inactive). Сначала верните его в активные"));
  await db.series.update({ where: { id }, data: { active: !cur.active } });
  revalidatePath("/catalog");
}

/** Banned / Inactive: the series drops out of plans and new versions; already queued posts are reported, not touched. */
export async function setSeriesBanAction(f: FormData) {
  const u = await requireUser();
  const id = s(f, "id");
  const ban = s(f, "ban") === "1";
  const back = `/catalog?series=${id}${s(f, "q") ? `&q=${encodeURIComponent(s(f, "q"))}` : ""}`;
  await db.series.update({
    where: { id },
    data: ban ? { bannedAt: new Date(), banReason: s(f, "reason") || null, active: false } : { bannedAt: null, banReason: null },
  });
  await audit(ban ? "series.ban" : "series.unban", "Series", id, u.id, { reason: s(f, "reason") || null });
  revalidatePath("/catalog");
  if (!ban) redirect(back + "&ok=" + encodeURIComponent("Сериал снова активен"));
  // Conveyor: uploads that haven't started are dropped (a test slot then goes to the next series).
  const pending = await db.publicationJob.findMany({
    where: { meta: { path: ["seriesId"], equals: id }, status: { in: ["QUEUED", "DRAFT", "BLOCKED"] }, externalId: null },
    select: { id: true },
  });
  if (pending.length) {
    await db.publicationJob.updateMany({ where: { id: { in: pending.map((p) => p.id) } }, data: { status: "CANCELLED", nextAttemptAt: null } });
    await audit("series.ban.cancelJobs", "Series", id, u.id, { jobs: pending.map((p) => p.id) });
  }
  await db.channelQueueItem.deleteMany({ where: { seriesId: id, jobId: null } });
  await db.series.update({ where: { id }, data: { testQueuedAt: null } });
  const queued = await db.publicationJob.count({ where: { rule: { seriesId: id }, status: { in: ["QUEUED", "MANUALLY_SCHEDULED", "ACTION_REQUIRED"] } } });
  redirect(
    back + "&ok=" + encodeURIComponent(
      `Сериал помечен как Inactive (забанен) и больше не попадёт в план недели и новые версии` +
        (queued ? `. Внимание: ${queued} публикаций уже утверждены — отмените их в «Публикациях», если нужно` : ""),
    ),
  );
}

// ---------- Octo Browser profiles ----------
export async function saveOctoProfileAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  const data = { title: s(f, "title"), octoUuid: s(f, "octoUuid") || null, proxyNote: s(f, "proxyNote") || null, notes: s(f, "notes") || null };
  if (!data.title) redirect("/profiles?err=" + encodeURIComponent("Укажите название профиля"));
  const p = id ? await db.octoProfile.update({ where: { id }, data }) : await db.octoProfile.create({ data });
  await audit(id ? "octo.update" : "octo.create", "OctoProfile", p.id, u.id);
  revalidatePath("/profiles");
}

export async function deleteOctoProfileAction(f: FormData) {
  const u = await requireOwner();
  const id = s(f, "id");
  await db.octoProfile.delete({ where: { id } });
  await audit("octo.delete", "OctoProfile", id, u.id);
  revalidatePath("/profiles");
}

export async function linkAccountProfileAction(f: FormData) {
  const u = await requireOwner();
  const accountId = s(f, "accountId");
  await db.socialAccount.update({ where: { id: accountId }, data: { octoProfileId: s(f, "profileId") || null } });
  await audit("account.octo", "SocialAccount", accountId, u.id, { profileId: s(f, "profileId") || null });
  revalidatePath("/profiles");
  revalidatePath("/accounts");
}

/** Queues a command for the agent on the owner's computer (works once the Octo plan has API access). */
export async function agentCommandAction(f: FormData) {
  const u = await requireUser();
  const type = s(f, "type") as "START_PROFILE" | "STOP_PROFILE" | "LIST_PROFILES";
  const profileId = s(f, "profileId") || null;
  if (profileId && type !== "LIST_PROFILES") {
    const p = await db.octoProfile.findUniqueOrThrow({ where: { id: profileId } });
    if (!p.octoUuid) redirect("/profiles?err=" + encodeURIComponent(`У профиля «${p.title}» не указан UUID из Octo`));
  }
  await db.agentCommand.create({ data: { type, profileId, url: s(f, "url") || null, createdById: u.id } });
  revalidatePath("/profiles");
  const back = s(f, "back");
  if (back.startsWith("/")) redirect(back);
}

/** Changes a YouTube video's visibility through the API and shows what YouTube actually kept. */
export async function setYtPrivacyAction(f: FormData) {
  const u = await requireOwner();
  const job = await db.publicationJob.findUniqueOrThrow({ where: { id: s(f, "id") }, include: { account: true } });
  const privacy = s(f, "privacy") as "public" | "unlisted" | "private";
  const back = (kind: "ok" | "err", msg: string) => `/publications/${job.id}?${kind}=${encodeURIComponent(msg)}`;
  if (job.platform !== "YOUTUBE" || !job.externalId || !["public", "unlisted", "private"].includes(privacy)) redirect(back("err", "Нечего менять"));
  let msg: string;
  let ok = false;
  try {
    const r = await ytSetPrivacy(job.account, job.externalId!, privacy, (job.meta ?? {}) as { madeForKids?: boolean; aiDisclosure?: boolean });
    ok = r.privacyStatus === privacy;
    msg = ok ? `YouTube принял: доступ «${privacy}»` : `YouTube оставил доступ «${r.privacyStatus}» вместо «${privacy}»: через API открыть нельзя, только в Studio`;
    await audit("youtube.api.privacy", "PublicationJob", job.id, u.id, { asked: privacy, got: r.privacyStatus });
  } catch (e) {
    msg = `YouTube отказал: ${(e as Error).message.slice(0, 300)}`;
    await audit("youtube.api.privacy", "PublicationJob", job.id, u.id, { asked: privacy, error: msg });
  }
  // Let the worker look at the video again right away.
  if (["PROCESSING", "SENT"].includes(job.status)) await db.publicationJob.update({ where: { id: job.id }, data: { nextAttemptAt: new Date() } });
  revalidatePath("/publications");
  redirect(back(ok ? "ok" : "err", msg));
}
