import { db } from "./db";

/**
 * Story themes by reach on our channels (13.12.2026: CEO / ex-wife, mafia, maid Shorts got the views;
 * fantasy got almost none). Hot stories go first in every main channel's line and in the test line.
 */
const HOT = /\b(ceos?|billionaires?|tycoons?|bosse?s?|mafia|mob|revenge|vengeance|ex[- ]?(wife|husband)|divorced?|married|marriage|marry|wife|husband|bride|groom|heiress|maid|betray(ed|al)?|cheat(ed|ing)?|mistress|affair|contract|secretary|president|cinderella|fake|hidden|disguised?|undercover)\b/i;
const FANTASY = /\b(were(wolf|wolves)|wolf|wolves|alpha|luna|lycans?|dragons?|mer(man|men|maid|maids)|vampires?|demons?|succubus|fairy|fairies|witch(es)?|beasts?|gods?|goddess(es)?|system|reborn|rebirth|transmigrat\w*|immortals?|cultivat\w*|magic|elf|elves|monsters?|kingdom|emperor|empress|consort|prince|princess|kings?|queens?|sorcer\w*|spirits?|ghosts?|zombies?|apocalypse)\b/i;

/** 0 = hot (goes first), 1 = neutral, 2 = fantasy (goes last). */
export function themeRank(s: { title: string; hookTitle?: string | null; synopsis?: string | null }) {
  const text = [s.title, s.hookTitle ?? "", s.synopsis ?? ""].join(" \n ").replace(/['’]s\b/g, "");
  const hot = HOT.test(text);
  const fantasy = FANTASY.test(text);
  return hot && !fantasy ? 0 : !hot && fantasy ? 2 : 1;
}

/**
 * Channels whose viewers want fantasy: Midnight Vows (29.12.2026: beast-king brides 27–204 views per Short,
 * its mafia series 0, the opposite of the other channels). There fantasy goes first.
 */
const FANTASY_FIRST = new Set(["gradyplay-o4e"]);
export function channelRank(handle: string, s: Parameters<typeof themeRank>[0]) {
  if (!FANTASY_FIRST.has(handle)) return themeRank(s);
  return FANTASY.test([s.title, s.hookTitle ?? "", s.synopsis ?? ""].join(" \n ").replace(/['’]s\b/g, "")) ? 0 : 1 + themeRank(s);
}

/**
 * Series Andrei let onto one channel only although YouTube already shows them with more views than
 * mainMaxViews allows (30.12.2026: royal and wolf fantasy for Midnight Vows). They go to no other channel.
 */
const PICKS: Record<string, string[]> = {
  "gradyplay-o4e": [
    "The Wolf King's Vengeful Bride", "The Dragon Crowned Her", "SALT & CROWN", "The Queen's Marked Possession",
    "The Vampire's Forbidden Prince", "The Alpha's Fated Sacrifice", "Rejected by the Alpha, I Became the Lycan King", "Tamed by the Moon",
  ],
};
const norm = (t: string) => t.replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
const PICKED = new Map(Object.entries(PICKS).flatMap(([handle, titles]) => titles.map((t) => [norm(t), handle] as const)));
/** The only channel this series may go to, or null when it is not hand-picked. */
export const pickedFor = (title: string) => PICKED.get(norm(title)) ?? null;

/** Views at which a channel's best Short makes its series a hit: the next parts go before everything else. */
export const HIT_VIEWS = 100;

/** The series of the channel's best video, when it is a hit. */
export async function hitSeries(accountId: string) {
  const stat = await db.channelStat.findFirst({ where: { accountId }, orderBy: { day: "desc" }, select: { top: true } });
  const top = stat?.top as { id?: string; views?: number } | null | undefined;
  if (!top?.id || (top.views ?? 0) < HIT_VIEWS) return null;
  const job = await db.publicationJob.findFirst({ where: { accountId, externalId: top.id }, select: { meta: true } });
  return (job?.meta as { seriesId?: string } | null)?.seriesId ?? null;
}

/**
 * Reorders a main channel's line by theme. Only series with nothing sent yet move (no job, or a job that is
 * still only planned), and they only swap places among themselves, so a series that has started keeps going. The one exception is the
 * channel's hit: its parts not sent yet come first.
 */
export async function prioritizeThemes(accountId: string) {
  const { handle } = await db.socialAccount.findUniqueOrThrow({ where: { id: accountId }, select: { handle: true } });
  const hit = await hitSeries(accountId);
  const items = await db.channelQueueItem.findMany({
    where: { accountId },
    orderBy: { position: "asc" },
    include: { series: { select: { id: true, title: true, hookTitle: true, synopsis: true } } },
  });
  const jobs = new Map(
    (await db.publicationJob.findMany({ where: { id: { in: items.flatMap((i) => (i.jobId ? [i.jobId] : [])) } }, select: { id: true, status: true, externalId: true } })).map((j) => [j.id, j]),
  );
  const groups = new Map<string, typeof items>();
  for (const i of items) groups.set(i.seriesId, [...(groups.get(i.seriesId) ?? []), i]);
  const waiting = (i: (typeof items)[number]) => {
    const j = i.jobId ? jobs.get(i.jobId) : null;
    return !j || (j.status === "QUEUED" && !j.externalId);
  };
  const free = [...groups.values()].map((g) => (g[0].seriesId === hit ? g.filter(waiting) : g)).filter((g) => g.length && g.every(waiting));
  const ranked = free.map((g, k) => ({ g, k, rank: g[0].seriesId === hit ? -1 : channelRank(handle, g[0].series) })).sort((a, b) => a.rank - b.rank || a.k - b.k);
  const positions = free.flatMap((g) => g.map((i) => i.position)).sort((a, b) => a - b);
  const order = ranked.flatMap((r) => r.g);
  // A hit's later parts can sit behind other series even when the series themselves are in the right order.
  const misplaced = new Set(order.filter((i, k) => i.position !== positions[k]).map((i) => i.seriesId));
  if (!misplaced.size) return 0;
  await db.$transaction(order.map((i, k) => db.channelQueueItem.update({ where: { id: i.id }, data: { position: positions[k] } })));
  return misplaced.size;
}
