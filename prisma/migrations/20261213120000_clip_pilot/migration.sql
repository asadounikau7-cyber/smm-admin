-- Clip pilot (Andrei, 2026-12-13): StoryVibe and Velvet post 35-45 s clips (the last 38-48 s of the episode,
-- where it ends on its cliffhanger) instead of whole episodes; no climax clip in front, the series hook
-- stays on top for 3 s. Plot Twist and Cliffhanger keep whole episodes as the control.
-- updatedAt = NOW() makes the conveyor remake the versions of episodes that haven't gone out yet.
UPDATE "EditTemplate" SET "name" = 'StoryVibe TV — пилот нарезок', "notes" = 'С 13.12.2026: последние 38–48 с серии (финал-клиффхэнгер), сверху завязка {hook} 3 с, без клипа-крючка.',
  "variation" = ("variation" - 'hookFrom' - 'hookLength') || '{"hookChance": 0, "tail": [38, 48]}'::jsonb,
  "updatedAt" = NOW() WHERE "id" = 'tpl_ch_storyvibe';
UPDATE "EditTemplate" SET "name" = 'Velvet Drama — пилот нарезок', "notes" = 'С 13.12.2026: последние 38–48 с серии (финал-клиффхэнгер), сверху завязка {hook} 3 с, без клипа-крючка.',
  "variation" = ("variation" - 'hookFrom' - 'hookLength') || '{"hookChance": 0, "tail": [38, 48]}'::jsonb,
  "updatedAt" = NOW() WHERE "id" = 'tpl_ch_velvet';
