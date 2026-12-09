-- Andrei 2026-12-09: main channels publish 4 Shorts a day, and only stories YouTube doesn't already show
-- (the biggest other video carrying the series name has under 10,000 views).
UPDATE "Setting"
SET "value" = jsonb_set(jsonb_set("value", '{mainSlots}', '["10:00", "14:00", "18:00", "21:00"]'::jsonb), '{mainMaxViews}', '10000'::jsonb)
WHERE "key" = 'ytConveyor';
