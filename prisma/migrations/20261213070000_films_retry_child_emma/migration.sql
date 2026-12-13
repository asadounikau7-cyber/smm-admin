-- Emma's Magic Brush is a child-centred story (pulled from TikTok on 2026-12-06), but its title has no
-- word the child filter knows: keep it off public YouTube mains and films.
UPDATE "Series"
SET "mainSkip" = 'Дети в сюжете (вручную): правила YouTube о безопасности детей'
WHERE "title" ILIKE 'Emma%Magic Brush%';

UPDATE "Compilation" c
SET "status" = 'FAILED', "note" = 'Дети в сюжете (вручную): фильм не выпускается'
FROM "Series" s
WHERE c."seriesId" = s."id" AND s."title" ILIKE 'Emma%Magic Brush%'
  AND c."status" IN ('QUEUED', 'BUILDING', 'READY', 'TESTING', 'PASSED');

-- Films that failed only because a rebuild reused the earlier build's file name go back to the line.
UPDATE "Compilation"
SET "status" = 'QUEUED', "note" = 'Повторная сборка после исправления', "testJobId" = NULL, "mainJobId" = NULL, "accountId" = NULL
WHERE "status" = 'FAILED' AND "note" LIKE '%Unique constraint failed%versionKey%';

-- Its not-yet-public YouTube jobs are called off and its waiting episodes leave the main lines.
UPDATE "PublicationJob" j
SET "status" = CASE WHEN j."externalId" IS NULL THEN 'CANCELLED'::"JobStatus" ELSE 'CANCEL_PENDING'::"JobStatus" END, "nextAttemptAt" = NULL
FROM "Series" s
WHERE s."title" ILIKE 'Emma%Magic Brush%' AND j."platform" = 'YOUTUBE' AND j."visibility" = 'PUBLIC'
  AND j."status" IN ('QUEUED', 'SENT', 'PROCESSING') AND j."meta"->>'seriesId' = s."id";

DELETE FROM "ChannelQueueItem" q
USING "Series" s, "SocialAccount" a
WHERE q."seriesId" = s."id" AND q."accountId" = a."id" AND a."platform" = 'YOUTUBE' AND s."title" ILIKE 'Emma%Magic Brush%';
