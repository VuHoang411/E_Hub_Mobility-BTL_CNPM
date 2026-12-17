import { query } from './db.js';
import { isDemoMode } from './demoStore.js';

const demoSettings = new Map([
  ['booking.hold_minutes',15], ['booking.grace_minutes',3], ['booking.manual_extend_minutes',10],
  ['vehicle.min_battery_pct',20], ['telemetry.fresh_minutes',5], ['telemetry.track_label_seconds',30],
  ['charging.target_pct',90], ['charging.urgent_pct',15], ['charging.max_wait_minutes',45],
  ['dispatch.min_battery_pct',30], ['dispatch.auto_approve_max_vehicles',3],
  ['demo.clock',{anchor_sim:new Date().toISOString(),anchor_real:new Date().toISOString(),speed:1}]
]);

/**
 * Doc gia tri 1 cau hinh theo key tu bang settings (§3.10, §6).
 */
export async function getSetting(key, defaultValue = undefined, client = null) {
  if (isDemoMode()) return demoSettings.has(key) ? demoSettings.get(key) : defaultValue;

  const { rows } = await query(
    'SELECT value FROM settings WHERE key = $1',
    [key],
    client
  );
  if (rows.length === 0) return defaultValue;
  return rows[0].value;
}

/**
 * Doc nhieu cau hinh theo danh sach key, tra ve object { [key]: value }.
 */
export async function getSettingsMap(keys = [], client = null) {
  if (isDemoMode()) {
    if (!Array.isArray(keys) || keys.length === 0) {
      return Object.fromEntries(demoSettings.entries());
    }
    return Object.fromEntries(keys.filter((key) => demoSettings.has(key)).map((key) => [key, demoSettings.get(key)]));
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    const { rows } = await query('SELECT key, value FROM settings', [], client);
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
  const { rows } = await query(
    'SELECT key, value FROM settings WHERE key = ANY($1::text[])',
    [keys],
    client
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/**
 * Doc danh sach day du cac dong settings (co version, updated_by, updated_at).
 */
export async function listSettings(client = null) {
  if (isDemoMode()) {
    return [...demoSettings.entries()].map(([key, value]) => ({ key, value, version:1, updated_by:null, updated_at:new Date().toISOString() }));
  }
  const { rows } = await query(
    'SELECT key, value, version, updated_by, updated_at FROM settings ORDER BY key ASC',
    [],
    client
  );
  return rows;
}

/**
 * Cap nhat hoac tao moi 1 dong settings va tang version.
 * Bat buoc truyen updatedAt tu clock.now() (khong dung NOW() cua SQL).
 */
export async function setSetting(key, value, { actorId = null, updatedAt, tx = null }) {
  if (isDemoMode()) {
    demoSettings.set(key, value);
    return { key, value, version:1, updated_by:actorId, updated_at:updatedAt?.toISOString?.() || updatedAt };
  }

  if (!(updatedAt instanceof Date) || Number.isNaN(updatedAt.getTime())) {
    throw new Error('setSetting yeu cau tham so updatedAt hop le (tu clock.now()).');
  }

  const { rows } = await query(
    `INSERT INTO settings (key, value, version, updated_by, updated_at)
     VALUES ($1, $2::jsonb, 1, $3, $4)
     ON CONFLICT (key) DO UPDATE
     SET value = EXCLUDED.value,
         version = settings.version + 1,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at
     RETURNING key, value, version, updated_by, updated_at`,
    [key, JSON.stringify(value), actorId, updatedAt],
    tx
  );
  return rows[0];
}