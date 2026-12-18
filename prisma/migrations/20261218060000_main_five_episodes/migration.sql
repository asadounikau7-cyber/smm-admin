-- 2026-12-17 Andrei chose (decision card) 5 episodes per series on main channels instead of 3:
-- the passed unique series ran short (main line ≈ 1.3 days). Series already out get parts 4-5 (extendMain).
UPDATE "Setting" SET value = jsonb_set(value::jsonb, '{mainEpisodes}', '5') WHERE key = 'ytConveyor';
