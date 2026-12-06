import Link from "next/link";
import { db } from "@/lib/db";
import { PageHeader, PlatformTag, StatusBadge, Empty } from "@/components/ui";
import { dismissAllAction, dismissIssueAction, recoverFailedAction, resolveNotificationAction } from "@/app/actions";
import { recoverableWhere } from "@/lib/recover";
import { studioEditUrl } from "@/lib/adapters/youtube";
import { OverviewStats } from "@/components/overviewStats";
import { SocialPlan } from "@/components/socialPlan";
import { diskSpace, diskUsage, fmtGb, LOW_DISK } from "@/lib/diskCleanup";

export default async function Dashboard({ searchParams }: { searchParams: Promise<{ ok?: string }> }) {
  const sp = await searchParams;
  const [issues, notes, upcoming, lastSync, manual, counts, studio, recoverable, issueCount] = await Promise.all([
    db.publicationJob.findMany({
      where: { status: { in: ["ACTION_REQUIRED", "FAILED", "UNKNOWN", "CANCEL_PENDING"] }, OR: [{ errorCode: null }, { errorCode: { notIn: ["MANUAL", "DISMISSED"] } }], account: { status: "ACTIVE" } },
      include: { account: true },
      orderBy: { scheduledAt: "asc" },
      take: 30,
    }),
    db.notification.findMany({ where: { resolved: false }, orderBy: { updatedAt: "desc" }, take: 20 }),
    db.publicationJob.findMany({
      where: { status: { in: ["QUEUED", "SENT", "PROCESSING", "MANUALLY_SCHEDULED"] }, scheduledAt: { gte: new Date(Date.now() - 3600_000) } },
      include: { account: true },
      orderBy: { scheduledAt: "asc" },
      take: 12,
    }),
    db.setting.findUnique({ where: { key: "lastSync" } }),
    db.publicationJob.count({ where: { status: "ACTION_REQUIRED", errorCode: "MANUAL" } }),
    db.publicationJob.groupBy({ by: ["status"], _count: true, where: { scheduledAt: { gte: new Date(Date.now() - 7 * 86400_000) } } }),
    db.publicationJob.findMany({
      where: { status: "PROCESSING", platform: "YOUTUBE", meta: { path: ["adapter", "manualOpen"], equals: true } },
      include: { account: true },
      orderBy: { scheduledAt: "asc" },
      take: 50,
    }),
    db.publicationJob.count({ where: recoverableWhere }),
    db.publicationJob.count({ where: { status: { in: ["ACTION_REQUIRED", "FAILED", "UNKNOWN", "CANCEL_PENDING"] }, OR: [{ errorCode: null }, { errorCode: { notIn: ["MANUAL", "DISMISSED"] } }], account: { status: "ACTIVE" } } }),
  ]);
  const c = Object.fromEntries(counts.map((x) => [x.status, x._count])) as Record<string, number>;
  const sent = (c.PUBLISHED ?? 0) + (c.FAILED ?? 0) + (c.UNKNOWN ?? 0);
  const sync = lastSync?.value as { at?: string } | undefined;
  const disk = await diskSpace().catch(() => null);
  const used = await diskUsage().catch(() => null);

  return (
    <div>
      <PageHeader title="Обзор" />

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="В очереди" value={(c.QUEUED ?? 0) + (c.SENT ?? 0) + (c.PROCESSING ?? 0)} />
        <Stat label="Опубликовано за 7 дней" value={c.PUBLISHED ?? 0} />
        <Stat label="Доля подтверждённых" value={sent ? `${Math.round(((c.PUBLISHED ?? 0) / sent) * 100)}%` : "—"} />
        <Stat label="Синхронизация каталога" value={sync?.at ? new Date(sync.at).toLocaleString("ru-RU", { timeZone: "America/Winnipeg", dateStyle: "short", timeStyle: "short" }) : "не было"} />
        <Stat label="Место на сервере" value={disk ? `${fmtGb(disk.free)} из ${fmtGb(disk.total)}${disk.free < LOW_DISK ? " ⚠" : ""}` : "—"} />
        {used && <div className="col-span-2 -mt-2 text-xs muted md:col-span-5">Версии видео и фильмы: {fmtGb(used.renders)} · кэш B2: {fmtGb(used.cache)}</div>}
      </div>

      <OverviewStats />

      <SocialPlan />

      {studio.length > 0 && (
        <section className="card mb-4 p-4">
          <h2 className="mb-1 font-medium">Открыть в YouTube Studio: {studio.length}</h2>
          <p className="mb-3 text-xs muted">Время публикации наступило, а YouTube не дал открыть ролик через API. Откройте профиль Octo канала, нажмите «Открыть в Studio» и поставьте нужный доступ. Админка сама увидит это в течение 10 минут.</p>
          <div className="divide-y" style={{ borderColor: "var(--border)" }}>
            {studio.map((j) => (
              <div key={j.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="whitespace-nowrap muted">{j.localTime}</span>
                <span>@{j.account.handle}</span>
                <span className="flex-1 truncate">{j.title ?? j.caption.split("\n")[0]}</span>
                <span className="text-xs muted">{j.visibility === "PUBLIC" ? "открытый" : "по ссылке"}</span>
                <a href={studioEditUrl(j.externalId!)} target="_blank" className="btn btn-sm btn-primary">Открыть в Studio</a>
                <Link href={`/publications/${j.id}`} className="btn btn-sm">Задача</Link>
              </div>
            ))}
          </div>
        </section>
      )}

      {sp.ok && <div className="card mb-4 p-3 text-sm">{sp.ok}</div>}
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h2 className="font-medium">Очередь исключений{issueCount ? ` · ${issueCount}` : ""}</h2>
        {(issueCount > 0 || notes.length > 0) && (
          <form action={dismissAllAction}><button className="btn btn-sm" title="Убрать все уведомления и исключения из списка: задачи остаются как есть">Скрыть всё</button></form>
        )}
        {recoverable > 0 && (
          <form action={recoverFailedAction} className="ml-auto flex items-center gap-2">
            <span className="text-xs muted">Упали не по вине площадки: {recoverable}</span>
            <button className="btn btn-sm btn-primary">Перезапустить упавшие</button>
          </form>
        )}
      </div>
      {issues.length === 0 && notes.length === 0 ? (
        <Empty>Всё в порядке: нет задач, требующих вмешательства.</Empty>
      ) : (
        <div className="card mb-6 divide-y" style={{ borderColor: "var(--border)" }}>
          {issues.map((j) => (
            <div key={j.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <Link href={`/publications/${j.id}`} className="flex min-w-0 flex-1 flex-wrap items-center gap-3 hover:opacity-80">
                <StatusBadge status={j.status} />
                <PlatformTag platform={j.platform} />
                <span>@{j.account.handle}</span>
                <span className="muted">{j.localTime}</span>
                <span className="muted flex-1 truncate">{j.errorMessage}</span>
              </Link>
              <form action={dismissIssueAction}><input type="hidden" name="id" value={j.id} /><button className="btn btn-sm" title="Убрать из списка: задача остаётся как есть, ничего не отменяется">Скрыть</button></form>
            </div>
          ))}
          {notes.map((n) => (
            <div key={n.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">Уведомление{n.count > 1 ? ` ×${n.count}` : ""}</span>
              <span className="flex-1">{n.message}</span>
              {n.link && <Link className="btn btn-sm" href={n.link}>Открыть</Link>}
              <form action={resolveNotificationAction}><input type="hidden" name="id" value={n.id} /><button className="btn btn-sm">Скрыть</button></form>
            </div>
          ))}
        </div>
      )}

      <h2 className="mb-2 mt-6 font-medium">Ближайшие публикации</h2>
      {upcoming.length === 0 ? (
        <Empty>Нет запланированных публикаций. Соберите и утвердите неделю.</Empty>
      ) : (
        <div className="card scroll-x">
          <table className="tbl">
            <tbody>
              {upcoming.map((j) => (
                <tr key={j.id}>
                  <td className="whitespace-nowrap">{j.localTime}</td>
                  <td><PlatformTag platform={j.platform} /></td>
                  <td>@{j.account.handle}</td>
                  <td className="max-w-xs truncate">{j.title ?? j.caption.split("\n")[0]}</td>
                  <td><StatusBadge status={j.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="card p-4">
      <div className="text-xs muted">{label}</div>
      <div className="mt-1 text-xl font-semibold">{value}</div>
    </div>
  );
}
