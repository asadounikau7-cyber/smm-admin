-- Uniqueization on every main channel (Andrei, 2026-11-28): the four channels that published originals
-- get the same strong edit as StoryVibe/Velvet (2.5 s climax clip first, the series hook as text for 3 s,
-- zoom 1.1-1.16, speed 1.04-1.08), each in its own look so no two channels share a version.
UPDATE "EditTemplate" SET "name" = 'DramaFlix Shorts — уникализация', "notes" = 'С 28.11.2026: сначала 2,5 с кульминации, сверху завязка {hook} 3 с, тёплый цвет.',
  "recipe" = '{"trimStart": 0.5, "trimEnd": null, "maxDuration": null, "hook": null, "zoom": 1.12, "panX": 0, "panY": -0.02, "speed": 1.05, "preset": "warm", "brightness": 0.01, "contrast": 1.02, "saturation": 1.08, "sharpen": true, "grain": 0, "vignette": false, "fadeIn": 0, "fadeOut": 0, "volume": 1, "texts": [{"text": "{hook}", "from": 0, "to": 3, "pos": "top", "size": 62, "color": "#FFB74D", "box": true}], "coverTime": 1}'::jsonb,
  "variation" = '{"zoom": [1.1, 1.16], "panX": [-0.15, 0.15], "panY": [-0.08, 0.04], "speed": [1.04, 1.07], "trimStart": [0.3, 1.2], "brightness": [0, 0.03], "saturation": [1.02, 1.12], "hookFrom": [12, 30], "hookLength": 2.5, "hookChance": 1}'::jsonb,
  "updatedAt" = NOW() WHERE "id" = 'tpl_ch_dramaflix';
UPDATE "EditTemplate" SET "name" = 'DramaRush — уникализация', "notes" = 'С 28.11.2026: сначала 2,5 с кульминации, сверху завязка {hook} 3 с, контраст и зерно.',
  "recipe" = '{"trimStart": 0.5, "trimEnd": null, "maxDuration": null, "hook": null, "zoom": 1.13, "panX": 0, "panY": 0, "speed": 1.06, "preset": "contrast", "brightness": 0, "contrast": 1, "saturation": 1, "sharpen": true, "grain": 6, "vignette": false, "fadeIn": 0, "fadeOut": 0, "volume": 1, "texts": [{"text": "{hook}", "from": 0, "to": 3, "pos": "top", "size": 62, "color": "white", "box": true}], "coverTime": 1}'::jsonb,
  "variation" = '{"zoom": [1.1, 1.16], "panX": [-0.15, 0.15], "panY": [-0.06, 0.06], "speed": [1.05, 1.08], "trimStart": [0.3, 1.2], "brightness": [-0.02, 0.02], "saturation": [0.95, 1.08], "hookFrom": [12, 30], "hookLength": 2.5, "hookChance": 1}'::jsonb,
  "updatedAt" = NOW() WHERE "id" = 'tpl_ch_dramarush';
UPDATE "EditTemplate" SET "name" = 'Plot Twist Daily — уникализация', "notes" = 'С 28.11.2026: сначала 2,5 с кульминации, сверху завязка {hook} 3 с, выцветший цвет.',
  "recipe" = '{"trimStart": 0.5, "trimEnd": null, "maxDuration": null, "hook": null, "zoom": 1.12, "panX": 0.03, "panY": 0, "speed": 1.05, "preset": "fade", "brightness": 0, "contrast": 1.05, "saturation": 1, "sharpen": false, "grain": 0, "vignette": false, "fadeIn": 0, "fadeOut": 0, "volume": 1, "texts": [{"text": "{hook}", "from": 0, "to": 3, "pos": "top", "size": 62, "color": "cyan", "box": true}], "coverTime": 1}'::jsonb,
  "variation" = '{"zoom": [1.1, 1.16], "panX": [-0.12, 0.15], "panY": [-0.08, 0.06], "speed": [1.04, 1.07], "trimStart": [0.3, 1.2], "brightness": [-0.01, 0.03], "saturation": [0.95, 1.1], "hookFrom": [12, 30], "hookLength": 2.5, "hookChance": 1}'::jsonb,
  "updatedAt" = NOW() WHERE "id" = 'tpl_ch_plottwist';
UPDATE "EditTemplate" SET "name" = 'Cliffhanger Club — уникализация', "notes" = 'С 28.11.2026: сначала 2,5 с кульминации, сверху завязка {hook} 3 с, контраст с виньеткой.',
  "recipe" = '{"trimStart": 0.5, "trimEnd": null, "maxDuration": null, "hook": null, "zoom": 1.12, "panX": 0, "panY": 0.02, "speed": 1.05, "preset": "contrast", "brightness": 0, "contrast": 1, "saturation": 0.95, "sharpen": false, "grain": 0, "vignette": true, "fadeIn": 0, "fadeOut": 0, "volume": 1, "texts": [{"text": "{hook}", "from": 0, "to": 3, "pos": "top", "size": 62, "color": "red", "box": true}], "coverTime": 1}'::jsonb,
  "variation" = '{"zoom": [1.1, 1.16], "panX": [-0.15, 0.12], "panY": [-0.06, 0.08], "speed": [1.04, 1.07], "trimStart": [0.3, 1.2], "brightness": [-0.02, 0.02], "saturation": [0.9, 1.02], "hookFrom": [12, 30], "hookLength": 2.5, "hookChance": 1}'::jsonb,
  "updatedAt" = NOW() WHERE "id" = 'tpl_ch_cliffhanger';
UPDATE "SocialAccount" SET "editTemplateId" = 'tpl_ch_dramaflix' WHERE "platform" = 'YOUTUBE' AND "handle" = 'dramaflixshortss';
UPDATE "SocialAccount" SET "editTemplateId" = 'tpl_ch_dramarush' WHERE "platform" = 'YOUTUBE' AND "handle" = 'dramarushstoriesall';
UPDATE "SocialAccount" SET "editTemplateId" = 'tpl_ch_plottwist' WHERE "platform" = 'YOUTUBE' AND "handle" = 'plottwistdailytvv';
UPDATE "SocialAccount" SET "editTemplateId" = 'tpl_ch_cliffhanger' WHERE "platform" = 'YOUTUBE' AND "handle" = 'cliffhangerclubtvx';
UPDATE "Setting" SET "value" = jsonb_set("value", '{channelVersions}', 'true'::jsonb) WHERE "key" = 'ytConveyor';
