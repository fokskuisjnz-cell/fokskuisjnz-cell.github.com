KV ID: 8e3b183468a0b0d786401e8d859691bb
D1 ID: 4176d597-cd51-49c4-a2ae-c14edc1c62f4
    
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

-- หน้าเว็บอ่าน Log ล่าสุด และ /api/telemetry ลบแถวเก่า โดยเรียงตามเวลาอย่างเดียว
CREATE INDEX IF NOT EXISTS idx_telemetry_time
    ON telemetry_logs (created_at DESC);

-- ลบคำสั่งที่เก่ากว่า 24 ชั่วโมงอัตโนมัติ (กันตารางโตเรื่อย ๆ และกันคำสั่งค้างถูกรันทีหลัง)
CREATE TRIGGER IF NOT EXISTS trg_cmd_prune
AFTER INSERT ON bot_commands
BEGIN
    DELETE FROM bot_commands WHERE created_at < NEW.created_at - 86400000;
END;

-- เก็บประวัติสคริปต์ไว้ 20 เวอร์ชันล่าสุดต่อสคริปต์
CREATE TRIGGER IF NOT EXISTS trg_script_ver_prune
AFTER INSERT ON script_versions
BEGIN
    DELETE FROM script_versions
    WHERE script_id = NEW.script_id
      AND id NOT IN (
          SELECT id FROM script_versions
          WHERE script_id = NEW.script_id
          ORDER BY id DESC LIMIT 20
      );
END;
