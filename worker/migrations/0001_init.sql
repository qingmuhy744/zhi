CREATE TABLE IF NOT EXISTS devices (
  key TEXT PRIMARY KEY,
  fcm_token TEXT NOT NULL,
  device_name TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_updated_at ON devices(updated_at);
