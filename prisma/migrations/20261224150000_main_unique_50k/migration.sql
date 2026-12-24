-- The two new mains (24.12.2026) have nothing to post: every passed series whose story has under 10k views
-- elsewhere on YouTube is already out. The limit goes to 50k so the next ones can be lined up.
UPDATE "Setting" SET "value" = jsonb_set("value"::jsonb, '{mainMaxViews}', '50000') WHERE "key" = 'ytConveyor';
