import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { loadIntegrationKeys } from "@/lib/integrationKeys";
import { Empty, Flash, PageHeader, PlatformTag } from "@/components/ui";
import { ytProject } from "@/lib/adapters/youtube";
import { addTikTokAccountAction, checkAccountAction, deleteAccountAction, updateAccountAction } from "@/app/actions";

const STATUS: Record<string, string> = { ACTIVE: "Активен", NEEDS_RECONNECT: "Нужно переподключить", DISABLED: "Отключён" };

export default async function AccountsPage({ searchParams }: { searchParams: Promise<{ ok?: string; err?: string }> }) {
  const sp = await searchParams;
  await loadIntegrationKeys();
  const templates = await db.editTemplate.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
  const accounts = await db.socialAccount.findMany({ orderBy: [{ platform: "asc" }, { handle: "asc" }], include: { octoProfile: true, _count: { select: { jobs: true } } } });
  const e = env();
  const ytReady = Boolean(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET);
  const yt2Ready = Boolean(e.GOOGLE2_CLIENT_ID && e.GOOGLE2_CLIENT_SECRET);
  const igReady = Boolean(e.INSTAGRAM_APP_ID && e.INSTAGRAM_APP_SECRET);

  return (
    <div>
      <PageHeader title="Аккаунты">
        {ytReady ? <a href="/api/oauth/youtube/start" className="btn">+ YouTube канал</a> : <span className="btn opacity-50" title="Вставьте ключи Google в «Настройках»">+ YouTube (не настроено)</span>}
        {yt2Ready && <a href="/api/oauth/youtube/start?project=2" className="btn" title="Тестовые каналы: своя квота YouTube API и свои 100 загрузок в день">+ YouTube через проект для тестов</a>}
        {igReady ? <a href="/api/oauth/instagram/start" className="btn">+ Instagram</a> : <span className="btn opacity-50" title="Вставьте ключи Instagram в «Настройках»">+ Instagram (не настроено)</span>}
      </PageHeader>
      <Flash msg={sp.ok} />
      <Flash msg={sp.err} kind="err" />

      {accounts.length === 0 ? (
        <Empty>Аккаунтов пока нет. Подключите YouTube или Instagram через кнопки выше, TikTok добавляется формой ниже.</Empty>
      ) : (
        <div className="card scroll-x mb-6">
          <table className="tbl">
            <thead><tr><th>Площадка</th><th>Аккаунт</th><th>Язык</th><th>Гео · роль / режим</th><th>Статус</th><th>Проверен</th><th></th></tr></thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.id}>
                  <td><PlatformTag platform={a.platform} /></td>
                  <td>
                    <div className="font-medium">@{a.handle}</div>
                    <div className="text-xs muted">{a.displayName ?? a.externalId}{a.octoProfile ? ` · Octo: ${a.octoProfile.title}` : ""}{a.platform === "YOUTUBE" && ytProject(a) === 2 ? " · проект для тестов" : ""}</div>
                  </td>
                  <td colSpan={2}>
                    <form key={`${a.id}-${a.geo}-${a.role}-${a.language}-${a.editTemplateId}`} action={updateAccountAction} className="flex gap-1">
                      <input type="hidden" name="id" value={a.id} />
                      <input name="language" defaultValue={a.language ?? ""} placeholder="en" className="input w-16" />
                      <select name="geo" defaultValue={a.geo ?? ""} className="input w-20" title="Гео аудитории: без гео аккаунт в конвейере не участвует">
                        <option value="">гео</option>
                        <option value="US">US</option>
                        <option value="UK">UK</option>
                      </select>
                      {a.platform === "YOUTUBE" && (
                        <select name="role" defaultValue={a.role} className="input w-28" title="Роль в YouTube-конвейере">
                          <option value="MAIN">Боевой</option>
                          <option value="TEST">Тестовый</option>
                        </select>
                      )}
                      <select name="editTemplateId" defaultValue={a.editTemplateId ?? ""} className="input w-44" title="Шаблон уникализации аккаунта">
                        <option value="">Без шаблона (оригинал)</option>
                        {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                      {(a.platform === "TIKTOK" || (a.platform === "INSTAGRAM" && a.tiktokMode)) && (
                        <select name="mode" defaultValue={a.tiktokMode ?? "MANUAL"} className="input w-36">
                          <option value="MANUAL">Вручную (пакет)</option>
                          <option value="PARTNER">Upload-Post</option>
                        </select>
                      )}
                      <button className="btn btn-sm">OK</button>
                    </form>
                  </td>
                  <td>
                    <span className={a.status === "ACTIVE" ? "text-green-600" : a.status === "NEEDS_RECONNECT" ? "text-red-600" : "muted"}>{STATUS[a.status]}</span>
                    {a.lastError && <div className="max-w-xs truncate text-xs text-red-600" title={a.lastError}>{a.lastError}</div>}
                  </td>
                  <td className="text-xs muted whitespace-nowrap">{a.lastCheckedAt?.toLocaleString("ru-RU", { timeZone: e.BASE_TIMEZONE }) ?? "—"}</td>
                  <td className="whitespace-nowrap">
                    <div className="flex gap-1">
                      <form action={checkAccountAction}><input type="hidden" name="id" value={a.id} /><button className="btn btn-sm">Проверить</button></form>
                      {a.status === "NEEDS_RECONNECT" && a.platform !== "TIKTOK" && (
                        <a className="btn btn-sm btn-primary" href={`/api/oauth/${a.platform.toLowerCase()}/start`}>Переподключить</a>
                      )}
                      {a.status !== "DISABLED" ? (
                        <form action={deleteAccountAction}><input type="hidden" name="id" value={a.id} /><button className="btn btn-sm btn-danger">Отключить</button></form>
                      ) : (
                        <form action={updateAccountAction}><input type="hidden" name="id" value={a.id} /><input type="hidden" name="language" value={a.language ?? ""} /><input type="hidden" name="status" value="ACTIVE" /><button className="btn btn-sm">Включить</button></form>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2 className="mb-2 font-medium">Добавить TikTok или Instagram</h2>
      <form action={addTikTokAccountAction} className="card grid gap-3 p-4 md:grid-cols-7 md:items-end">
        <div>
          <label className="label">Площадка</label>
          <select name="platform" className="input">
            <option value="TIKTOK">TikTok</option>
            <option value="INSTAGRAM">Instagram</option>
          </select>
        </div>
        <div><label className="label">@аккаунт</label><input name="handle" required className="input" placeholder="@channel_en" /></div>
        <div><label className="label">Язык</label><input name="language" className="input" placeholder="en" /></div>
        <div>
          <label className="label">Гео</label>
          <select name="geo" className="input" defaultValue="US">
            <option value="US">US</option>
            <option value="UK">UK</option>
            <option value="">без гео (не в конвейере)</option>
          </select>
        </div>
        <div>
          <label className="label">Режим</label>
          <select name="mode" className="input" defaultValue="MANUAL">
            <option value="MANUAL">Вручную: готовый пакет (файл + подпись)</option>
            <option value="PARTNER">Upload-Post (сам публикует, платно)</option>
          </select>
        </div>
        <div><label className="label">Профиль Upload-Post</label><input name="uploadPostProfile" className="input" placeholder="только для Upload-Post" /></div>
        <button className="btn btn-primary">Добавить</button>
      </form>
      <p className="mt-2 text-xs muted">
        TikTok и Instagram с гео получают сериалы, прошедшие тест на YouTube: каждый сериал на один аккаунт площадки, по слотам из Настроек. В ручном режиме админка готовит пакет к каждому слоту (видео + подпись), его ставят по инструкции на странице публикации. Upload-Post: один профиль = один TikTok + один Instagram.
      </p>
      <p className="mt-2 text-xs muted">
        Аккаунты YouTube и Instagram подключаются через OAuth владельцем аккаунта: пароли не нужны. Пока приложения Google и Meta не прошли проверку, подключать можно только аккаунты, добавленные в тестировщики.
      </p>
    </div>
  );
}
