import { db } from "./db";

/**
 * YouTube removes dramas that show children being mistreated (child safety policy) the moment they go
 * public: private tests don't catch it, and each removal is a warning, then strikes, per channel.
 * Since 2026-11-26 (3 removals in a day) series with children in the story stay off public YouTube.
 */
const CHILD = /\b(bab(y|ies)|son|sons|daughters?|dadd(y|ies)|dads?|mommy|mummy|kids?|child(ren)?|toddlers?|tots?|twins|triplets|quadruplets|quintuplets|tiny|little (tyrants?|miracles?|whisperers?|matchmakers?|ones?|darlings?|girls?|princess(es)?|angels?|geniuses)|geniuses|single (father|dad|mom|mother)|orphans?|newborns?|infants?|boy|schoolgirls?|schoolboys?|nann(y|ies)|babysitters?)\b|(?<![\w-])([1-9]|1[0-2]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[- ]years?[- ]olds?\b/i;

export const CHILD_SKIP = "Дети в сюжете";

/** The word that puts a series at risk, or null. */
export function childRisk(s: { title: string; synopsis?: string | null; hookTitle?: string | null }) {
  const m = [s.title, s.hookTitle ?? "", s.synopsis ?? ""].join(" \n ").replace(/['’]s\b/g, "").match(CHILD);
  return m ? m[0].toLowerCase() : null;
}

export const isChildSkip = (mainSkip: string | null | undefined) => Boolean(mainSkip?.startsWith(CHILD_SKIP));

/**
 * Takes child-themed series off the main channels and the film line: not-yet-public episodes are called off
 * (uploaded ones are kept private), queue items dropped, films in the works stopped. Already public videos stay.
 */
export async function dropChildSeries(now = new Date()) {
  const series = await db.series.findMany({
    // NOT alone would drop rows with no mainSkip (NULL in SQL), hence the OR.
    where: { stage: "IN_WORK", OR: [{ mainSkip: null }, { NOT: { mainSkip: { startsWith: CHILD_SKIP } } }] },
    select: { id: true, title: true, synopsis: true, hookTitle: true },
  });
  const out: string[] = [];
  for (const s of series) {
    const word = childRisk(s);
    if (!word) continue;
    const n = await takeChildSeriesOff(s.id, `«${word}»`, now);
    out.push(`${s.title} («${word}», ${n} публикаций снято)`);
  }
  return out;
}

/**
 * One series off the main channels and the film line for children in the story (found by the word filter
 * or judged by a person / Claude from the content). Returns how many publications were called off.
 */
export async function takeChildSeriesOff(seriesId: string, why: string, now = new Date()) {
  const jobs = await db.publicationJob.findMany({
    where: {
      platform: "YOUTUBE", visibility: "PUBLIC", status: { in: ["QUEUED", "SENT", "PROCESSING"] },
      meta: { path: ["seriesId"], equals: seriesId }, scheduledAt: { gt: new Date(now.getTime() + 2 * 60_000) },
    },
  });
  for (const j of jobs) await db.publicationJob.update({ where: { id: j.id }, data: { status: j.externalId ? "CANCEL_PENDING" : "CANCELLED", nextAttemptAt: null } });
  await db.channelQueueItem.deleteMany({ where: { seriesId, account: { platform: "YOUTUBE" } } });
  await db.compilation.updateMany({
    where: { seriesId, status: { in: ["QUEUED", "BUILDING", "READY", "TESTING", "PASSED"] } },
    data: { status: "FAILED", note: `${CHILD_SKIP} (${why}): фильм не выпускается` },
  });
  await db.series.update({ where: { id: seriesId }, data: { mainSkip: `${CHILD_SKIP} (${why}): правила YouTube о безопасности детей` } });
  return jobs.length;
}
