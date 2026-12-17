import { query } from '../../core/db.js';

/**
 * Truy van danh muc chi-doc phuc vu cac o chon (dropdown) trong Simulator Console.
 * Simulator KHONG duoc phep UPDATE/INSERT truc tiep cac bang nghiep vu tai day (§9).
 */
export async function listCatalogForSimulator() {
  const [hubsRes, slotsRes, vehiclesRes, chargersRes] = await Promise.all([
    query(
      `SELECT id, code, name, type, lat, lng, is_active
       FROM hubs
       ORDER BY code ASC`
    ),
    query(
      `SELECT id, hub_id, code, status, current_vehicle_id
       FROM parking_slots
       ORDER BY code ASC`
    ),
    query(
      `SELECT id, code, ownership, type, battery_pct, status, health, hub_id, slot_id
       FROM vehicles
       ORDER BY code ASC`
    ),
    query(
      `SELECT id, hub_id, code, power_kw, connector_type, status, temperature_c, last_signal_at
       FROM chargers
       ORDER BY code ASC`
    ),
  ]);

  return {
    hubs: hubsRes.rows,
    slots: slotsRes.rows,
    vehicles: vehiclesRes.rows,
    chargers: chargersRes.rows,
  };
}

/**
 * Tim mot tai khoan dang hoat dong co quyen USE_SIMULATOR de Virtual Device
 * ky token xac thuc hop le khi goi lai API thiet bi that (POST /api/device-commands/:id/ack).
 */
export async function findActiveSimulatorActor() {
  const { rows } = await query(
    `SELECT u.id, u.username, u.token_version
     FROM users u
     JOIN user_roles ur ON ur.user_id = u.id AND ur.revoked_at IS NULL
     JOIN role_permissions rp ON rp.role_id = ur.role_id
     WHERE u.status = 'ACTIVE'
       AND rp.permission_code = 'USE_SIMULATOR'
     ORDER BY CASE WHEN u.username = 'admin1' THEN 0 ELSE 1 END, u.username ASC
     LIMIT 1`
  );
  return rows[0] || null;
}

export async function findUserByUsername(username) {
  const { rows } = await query(
    'SELECT id, username, token_version FROM users WHERE username = $1',
    [username]
  );
  return rows[0] || null;
}