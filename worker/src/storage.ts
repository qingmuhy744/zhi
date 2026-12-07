import type { DeviceRecord } from "./types";

export interface SaveDeviceInput {
  key: string;
  fcmToken: string;
  deviceName: string;
}

export async function saveDevice(db: D1Database, input: SaveDeviceInput): Promise<DeviceRecord> {
  const nowIso = new Date().toISOString();
  const row = await db
    .prepare(
      `INSERT INTO devices (key, fcm_token, device_name, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(key) DO UPDATE SET
         fcm_token = excluded.fcm_token,
         device_name = excluded.device_name,
         updated_at = excluded.updated_at
       RETURNING key, fcm_token, device_name, created_at, updated_at`,
    )
    .bind(input.key, input.fcmToken, input.deviceName, nowIso, nowIso)
    .first<DeviceRecord>();

  if (row) {
    return row;
  }

  return {
    key: input.key,
    fcm_token: input.fcmToken,
    device_name: input.deviceName,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

export async function getDevice(db: D1Database, key: string): Promise<DeviceRecord | null> {
  return db
    .prepare(
      `SELECT key, fcm_token, device_name, created_at, updated_at
       FROM devices
       WHERE key = ?1`,
    )
    .bind(key)
    .first<DeviceRecord>();
}

export async function deleteDevice(db: D1Database, key: string): Promise<void> {
  await db.prepare(`DELETE FROM devices WHERE key = ?1`).bind(key).run();
}

export async function countDevices(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS count FROM devices`)
    .first<{ count: number | string }>();
  if (!row) {
    return 0;
  }
  const n = Number(row.count);
  return Number.isFinite(n) ? n : 0;
}
