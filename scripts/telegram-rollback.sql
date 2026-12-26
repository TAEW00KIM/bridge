-- Gives a database back to a Bridge version from before each bot had its own Telegram connection.
-- The version before knows one connection: the oldest one here goes back to it. It leaves the table, the
-- others stay and are there again after the next update. Quit Bridge first.
BEGIN IMMEDIATE;
INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('app', '{}', '');
UPDATE app_settings
SET value = json_set(value, '$.telegram', json((
  SELECT json_object(
    'enabled', json('true'),
    'botToken', token,
    'botId', bot_id,
    'allowedUsers', json(allowed_users),
    'allowCompany', json(CASE allow_company WHEN 1 THEN 'true' ELSE 'false' END),
    'claudePermMode', claude_perm_mode
  )
  FROM telegram_links ORDER BY created_at, rowid LIMIT 1
)))
WHERE key = 'app' AND EXISTS (SELECT 1 FROM telegram_links);
UPDATE OR IGNORE connector_conversations SET connector = 'telegram' WHERE connector = (SELECT 'telegram:' || bot_id || ':' || telegram_id FROM telegram_links ORDER BY created_at, rowid LIMIT 1);
UPDATE OR IGNORE connector_events SET connector = 'telegram' WHERE connector = (SELECT 'telegram:' || bot_id || ':' || telegram_id FROM telegram_links ORDER BY created_at, rowid LIMIT 1);
UPDATE OR IGNORE connector_channels SET connector = 'telegram' WHERE connector = (SELECT 'telegram:' || bot_id || ':' || telegram_id FROM telegram_links ORDER BY created_at, rowid LIMIT 1);
UPDATE connector_outbox SET connector = 'telegram' WHERE connector = (SELECT 'telegram:' || bot_id || ':' || telegram_id FROM telegram_links ORDER BY created_at, rowid LIMIT 1);
DELETE FROM telegram_links WHERE rowid = (SELECT rowid FROM telegram_links ORDER BY created_at, rowid LIMIT 1);
COMMIT;
