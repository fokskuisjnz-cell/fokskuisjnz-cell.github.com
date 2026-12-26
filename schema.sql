-- NEXUS V7 Cloudflare D1 Schema
-- รันคำสั่ง: npx wrangler d1 execute nexus-v7-db --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS telemetry_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    player_name TEXT,
    place_id TEXT,
    status TEXT,
    fps INTEGER,
    level_info TEXT,
    note TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_bot_time
    ON telemetry_logs (bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bot_commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    action TEXT NOT NULL,
    payload TEXT,
    delivered INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cmd_pending
    ON bot_commands (bot_id, delivered, created_at ASC);

CREATE TABLE IF NOT EXISTS bot_configs (
    user_id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS script_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    script_id TEXT NOT NULL,
    version_num INTEGER NOT NULL,
    code TEXT NOT NULL,
    note TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_script_ver
    ON script_versions (script_id, version_num DESC);
