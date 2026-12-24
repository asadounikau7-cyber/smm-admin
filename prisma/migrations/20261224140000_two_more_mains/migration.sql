-- Andrei, 2026-12-24 (decision card): two test channels become main channels, since the English catalog is
-- tested. Whole episodes with the climax clip first and the series hook on top, each in its own look.
INSERT INTO "EditTemplate" ("id","name","notes","recipe","variation","createdAt","updatedAt") VALUES
('tpl_ch_sweetpayback', 'Sweet Payback', 'С 24.12.2026: сначала 2,5 с кульминации, сверху завязка {hook} 3 с, тёплый цвет.',
 '{"trimStart": 0.5, "trimEnd": null, "maxDuration": null, "hook": null, "zoom": 1.12, "panX": 0, "panY": -0.02, "speed": 1.05, "preset": "warm", "brightness": 0.01, "contrast": 1.03, "saturation": 1.06, "sharpen": true, "grain": 0, "vignette": false, "fadeIn": 0, "fadeOut": 0, "volume": 1, "texts": [{"text": "{hook}", "from": 0, "to": 3, "pos": "top", "size": 62, "color": "#FF9B3D", "box": true}], "coverTime": 1}'::jsonb,
 '{"zoom": [1.1, 1.16], "panX": [-0.15, 0.15], "panY": [-0.08, 0.04], "speed": [1.04, 1.07], "trimStart": [0.3, 1.2], "brightness": [0, 0.03], "saturation": [1.02, 1.12], "hookFrom": [12, 30], "hookLength": 2.5, "hookChance": 1}'::jsonb, NOW(), NOW()),
('tpl_ch_midnightvows', 'Midnight Vows', 'С 24.12.2026: сначала 2,5 с кульминации, сверху завязка {hook} 3 с, холодный цвет.',
 '{"trimStart": 0.5, "trimEnd": null, "maxDuration": null, "hook": null, "zoom": 1.13, "panX": 0, "panY": 0, "speed": 1.05, "preset": "cool", "brightness": 0.01, "contrast": 1.05, "saturation": 1.02, "sharpen": false, "grain": 0, "vignette": false, "fadeIn": 0, "fadeOut": 0, "volume": 1, "texts": [{"text": "{hook}", "from": 0, "to": 3, "pos": "top", "size": 62, "color": "#9DB4FF", "box": true}], "coverTime": 1}'::jsonb,
 '{"zoom": [1.1, 1.16], "panX": [-0.12, 0.15], "panY": [-0.06, 0.06], "speed": [1.04, 1.07], "trimStart": [0.3, 1.2], "brightness": [0, 0.03], "saturation": [0.96, 1.08], "hookFrom": [12, 30], "hookLength": 2.5, "hookChance": 1}'::jsonb, NOW(), NOW())
ON CONFLICT ("id") DO NOTHING;
UPDATE "SocialAccount" SET "role" = 'MAIN', "editTemplateId" = 'tpl_ch_sweetpayback' WHERE "platform" = 'YOUTUBE' AND "handle" = 'andreisadovnikov3';
UPDATE "SocialAccount" SET "role" = 'MAIN', "editTemplateId" = 'tpl_ch_midnightvows' WHERE "platform" = 'YOUTUBE' AND "handle" = 'gradyplay-o4e';
