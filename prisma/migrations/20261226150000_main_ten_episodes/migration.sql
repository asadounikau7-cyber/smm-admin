-- Andrei, 2026-12-26 (decision card): up to 10 episodes per series on the mains instead of 5.
UPDATE "Setting" SET "value" = jsonb_set("value"::jsonb, '{mainEpisodes}', '10') WHERE "key" = 'ytConveyor';
