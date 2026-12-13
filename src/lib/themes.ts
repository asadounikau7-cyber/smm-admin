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
 * Reorders a main channel's line by theme. Only series with nothing sent yet move (no job, or a job that is
 * still only planned), and they only swap places among themselves, so a series that has started keeps going.
 */
export async function prioritizeThemes(accountId: string) {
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
  const free = [...groups.values()].filter((g) =>
    g.every((i) => {
      const j = i.jobId ? jobs.get(i.jobId) : null;
      return !j || (j.status === "QUEUED" && !j.externalId);
    }),
  );
  const ranked = free.map((g, k) => ({ g, k, rank: themeRank(g[0].series) })).sort((a, b) => a.rank - b.rank || a.k - b.k);
  if (ranked.every((r, k) => r.k === k)) return 0;
  const positions = free.flatMap((g) => g.map((i) => i.position)).sort((a, b) => a - b);
  const order = ranked.flatMap((r) => r.g);
  await db.$transaction(order.map((i, k) => db.channelQueueItem.update({ where: { id: i.id }, data: { position: positions[k] } })));
  return ranked.filter((r, k) => r.k !== k).length;
}
