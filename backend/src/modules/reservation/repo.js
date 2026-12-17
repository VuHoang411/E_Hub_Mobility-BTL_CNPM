import { query } from '../../core/db.js';

let cachedNotifCols = null;
let notifColumnsPromise = null;

async function getNotificationColumns(tx = null) {
  if (cachedNotifCols) return cachedNotifCols;
  if (!notifColumnsPromise) {
    notifColumnsPromise = query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'notifications'`,
      [],
      tx
    ).then(({ rows }) => new Set(rows.map((row) => row.column_name)));
  }
  try {
    cachedNotifCols = await notifColumnsPromise;
    return cachedNotifCols;
  } catch (error) {
    notifColumnsPromise = null;
    throw error;
  }
}

export async function lockUserById(userId, tx) {
  const { rows } = await query(
    'SELECT * FROM users WHERE id = $1 FOR UPDATE',
    [userId],
    tx
  );
  return rows[0] || null;
}

export async function findActiveReservationByStudent(studentId, tx = null) {
  const { rows } = await query(
    `SELECT *
     FROM reservations
     WHERE student_id = $1
       AND status IN ('PENDING', 'ACTIVE')
     ORDER BY created_at DESC
     LIMIT 1`,
    [studentId],
    tx
  );
  return rows[0] || null;
}

export async function findReservationById(id, { forUpdate = false } = {}, tx = null) {
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const { rows } = await query(
    `SELECT * FROM reservations WHERE id = $1${lockSql}`,
    [id],
    tx
  );
  return rows[0] || null;
}

export async function findReservationWithDetails(id, tx = null) {
  const { rows } = await query(
    `SELECT
       r.*,
       v.code AS vehicle_code,
       v.type AS vehicle_type,
       v.model AS vehicle_model,
       v.battery_pct AS vehicle_battery_pct,
       v.status AS vehicle_status,
       v.health AS vehicle_health,
       h.code AS hub_code,
       h.name AS hub_name,
       h.lat AS hub_lat,
       h.lng AS hub_lng,
       ps.code AS slot_code,
       rh.status AS hold_status,
       rh.expires_at AS hold_expires_at
     FROM reservations r
     JOIN vehicles v ON v.id = r.vehicle_id
     JOIN hubs h ON h.id = r.hub_id
     LEFT JOIN parking_slots ps ON ps.id = r.slot_id
     LEFT JOIN resource_holds rh ON rh.id = r.hold_id
     WHERE r.id = $1`,
    [id],
    tx
  );
  return rows[0] || null;
}

export async function listStudentReservations(studentId, { limit = 15 } = {}, tx = null) {
  const { rows } = await query(
    `SELECT
       r.*,
       v.code AS vehicle_code,
       v.type AS vehicle_type,
       v.model AS vehicle_model,
       v.battery_pct AS vehicle_battery_pct,
       v.status AS vehicle_status,
       h.code AS hub_code,
       h.name AS hub_name,
       ps.code AS slot_code,
       rh.status AS hold_status
     FROM reservations r
     JOIN vehicles v ON v.id = r.vehicle_id
     JOIN hubs h ON h.id = r.hub_id
     LEFT JOIN parking_slots ps ON ps.id = r.slot_id
     LEFT JOIN resource_holds rh ON rh.id = r.hold_id
     WHERE r.student_id = $1
     ORDER BY r.created_at DESC
     LIMIT $2`,
    [studentId, limit],
    tx
  );
  return rows;
}

export async function listDuePendingReservationIds({ now, studentId = null, vehicleId = null, limit = 50 }) {
  const conditions = [`status = 'PENDING'`, 'expires_at <= $1::timestamptz'];
  const params = [now];

  if (studentId && vehicleId) {
    params.push(studentId, vehicleId);
    conditions.push(`(student_id = $${params.length - 1} OR vehicle_id = $${params.length})`);
  } else if (studentId) {
    params.push(studentId);
    conditions.push(`student_id = $${params.length}`);
  } else if (vehicleId) {
    params.push(vehicleId);
    conditions.push(`vehicle_id = $${params.length}`);
  }

  params.push(limit);

  const { rows } = await query(
    `SELECT id
     FROM reservations
     WHERE ${conditions.join(' AND ')}
     ORDER BY expires_at ASC
     LIMIT $${params.length}`,
    params
  );
  return rows.map((r) => r.id);
}

export async function insertReservation(
  {
    id,
    code,
    studentId,
    vehicleId,
    hubId,
    slotId,
    holdId,
    status = 'PENDING',
    createdAt,
    expiresAt,
  },
  tx
) {
  const { rows } = await query(
    `INSERT INTO reservations (
      id,
      code,
      student_id,
      vehicle_id,
      hub_id,
      slot_id,
      hold_id,
      status,
      created_at,
      expires_at,
      grace_extended,
      manual_extended
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, false)
    RETURNING *`,
    [id, code, studentId, vehicleId, hubId, slotId, holdId, status, createdAt, expiresAt],
    tx
  );
  return rows[0];
}

export async function updateReservationStatus(
  { id, status, cancelReason = null, completedAt = null },
  tx
) {
  const { rows } = await query(
    `UPDATE reservations
     SET status = $2,
         cancel_reason = COALESCE($3, cancel_reason),
         completed_at = COALESCE($4, completed_at)
     WHERE id = $1
     RETURNING *`,
    [id, status, cancelReason, completedAt],
    tx
  );
  return rows[0];
}

export async function updateReservationManualExtend({ id, expiresAt }, tx) {
  const { rows } = await query(
    `UPDATE reservations
     SET expires_at = $2,
         manual_extended = true
     WHERE id = $1
     RETURNING *`,
    [id, expiresAt],
    tx
  );
  return rows[0];
}

export async function updateReservationGraceExtend({ id, expiresAt }, tx) {
  const { rows } = await query(
    `UPDATE reservations
     SET expires_at = $2,
         grace_extended = true
     WHERE id = $1
     RETURNING *`,
    [id, expiresAt],
    tx
  );
  return rows[0];
}

export async function updateReservationCheckInStarted({ id, checkInStartedAt }, tx) {
  const { rows } = await query(
    `UPDATE reservations
     SET check_in_started_at = COALESCE(check_in_started_at, $2)
     WHERE id = $1
     RETURNING *`,
    [id, checkInStartedAt],
    tx
  );
  return rows[0];
}

/**
 * Ghi thong bao trong cung transaction (§5.2 quy tac 3: thong bao song/chet cung transaction).
 */
export async function insertNotificationInTx(
  { userId, type = 'RESERVATION', title, body, refType = 'RESERVATION', refId = null, createdAt },
  tx
) {
  const cols = await getNotificationColumns(tx);
  const insertCols = [];
  const params = [];

  if (cols.has('user_id')) {
    params.push(userId);
    insertCols.push('user_id');
  }
  if (cols.has('kind')) {
    params.push(type);
    insertCols.push('kind');
  } else if (cols.has('type')) {
    params.push(type);
    insertCols.push('type');
  }
  if (cols.has('title')) {
    params.push(title);
    insertCols.push('title');
  }
  if (cols.has('body')) {
    params.push(body);
    insertCols.push('body');
  } else if (cols.has('message')) {
    params.push(body);
    insertCols.push('message');
  }
  if (cols.has('ref_type')) {
    params.push(refType);
    insertCols.push('ref_type');
  }
  if (cols.has('ref_id')) {
    params.push(refId);
    insertCols.push('ref_id');
  }
  if (cols.has('created_at')) {
    params.push(createdAt);
    insertCols.push('created_at');
  }

  if (insertCols.length === 0) return null;

  const placeholders = insertCols.map((_, idx) => `$${idx + 1}`).join(', ');
  const { rows } = await query(
    `INSERT INTO notifications (${insertCols.join(', ')})
     VALUES (${placeholders})
     RETURNING *`,
    params,
    tx
  );
  return rows[0] || null;
}

export async function activateReservation({ id, activatedAt, checkInStartedAt }, tx) {
  const { rows } = await query(
    `UPDATE reservations
     SET status = 'ACTIVE',
         activated_at = $2,
         check_in_started_at = COALESCE(check_in_started_at, $3)
     WHERE id = $1
     RETURNING *`,
    [id, activatedAt, checkInStartedAt],
    tx
  );
  return rows[0] || null;
}

export async function insertTrip(
  { reservationId, studentId, vehicleId, fromHubId, startedAt, socStart },
  tx
) {
  const { rows } = await query(
    `INSERT INTO trips (
       reservation_id, student_id, vehicle_id, from_hub_id, started_at, soc_start, status
     ) VALUES ($1, $2, $3, $4, $5, $6, 'IN_PROGRESS')
     RETURNING *`,
    [reservationId, studentId, vehicleId, fromHubId, startedAt, socStart],
    tx
  );
  return rows[0];
}

export async function findActiveTripByReservation(reservationId, { forUpdate = false } = {}, tx = null) {
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const { rows } = await query(
    `SELECT * FROM trips
     WHERE reservation_id = $1 AND status = 'IN_PROGRESS'
     ORDER BY started_at DESC
     LIMIT 1${lockSql}`,
    [reservationId],
    tx
  );
  return rows[0] || null;
}

export async function completeTrip(
  { id, toHubId, endedAt, socEnd, energyKwh, distanceKm },
  tx
) {
  const { rows } = await query(
    `UPDATE trips
     SET to_hub_id = $2,
         ended_at = $3,
         soc_end = $4,
         energy_kwh = $5,
         distance_km = $6,
         status = 'COMPLETED'
     WHERE id = $1
     RETURNING *`,
    [id, toHubId, endedAt, socEnd, energyKwh, distanceKm],
    tx
  );
  return rows[0] || null;
}

export async function insertAutoChargingRequest(
  { vehicleId, hubId, requesterId = null, type, batteryAtRequest, targetPct = 90, requestedAt },
  tx
) {
  const { rows } = await query(
    `INSERT INTO charging_requests (
       vehicle_id, hub_id, requester_id, type, battery_at_request, target_pct, requested_at, status, priority_score
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'WAITING', 0)
     RETURNING *`,
    [vehicleId, hubId, requesterId, type, batteryAtRequest, targetPct, requestedAt],
    tx
  );
  return rows[0];
}