-- Velvet gets almost no Shorts views (30 Shorts since 7.12: 12 views; Plot Twist: 94). The two dead channels
-- (Velvet, Cliffhanger) are the only ones whose edit has a vignette, so Velvet drops it (Andrei, 15.12: «разберись»).
-- updatedAt = NOW() remakes the versions of episodes not out yet.
UPDATE "EditTemplate" SET "recipe" = jsonb_set("recipe", '{vignette}', 'false'::jsonb),
  "notes" = COALESCE("notes", '') || ' С 15.12.2026 без виньетки.', "updatedAt" = NOW() WHERE "id" = 'tpl_ch_velvet';
