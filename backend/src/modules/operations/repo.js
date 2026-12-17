import { query } from '../../core/db.js';

export async function insertDeviceCommand(
  { deviceType, targetId, command, payload, requestedBy, requestedAt },
  tx = null
) {
  const { rows } = await query(
    `INSERT INTO device_commands (
      device_type, target_id, command, status, payload, requested_by, requested_at, acked_at
    ) VALUES ($1, $2, $3, 'PENDING', $4::jsonb, $5, $6, NULL)
    RETURNING *`,
    [deviceType, targetId, command, JSON.stringify(payload || {}), requestedBy, requestedAt],
    tx
  );
  return rows[0];
}

export async function findDeviceCommandById(id, { forUpdate = false } = {}, tx = null) {
  const lockClause = forUpdate ? 'FOR UPDATE' : '';
  const { rows } = await query(
    `SELECT * FROM device_commands WHERE id = $1 ${lockClause}`,
    [id],
    tx
  );
  return rows[0] || null;
}

export async function listPendingDeviceCommands(limit = 50, tx = null) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { rows } = await query(
    `SELECT *
     FROM device_commands
     WHERE status = 'PENDING'
     ORDER BY requested_at ASC
     LIMIT $1`,
    [safeLimit],
    tx
  );
  return rows;
}

export async function listRecentDeviceCommands(limit = 30, tx = null) {
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 200);
  const { rows } = await query(
    `SELECT dc.*, u.username AS requested_by_username
     FROM device_commands dc
     LEFT JOIN users u ON u.id = dc.requested_by
     ORDER BY dc.requested_at DESC
     LIMIT $1`,
    [safeLimit],
    tx
  );
  return rows;
}

export async function updateDeviceCommandStatus(
  { id, status, payload, ackedAt },
  tx
) {
  const { rows } = await tx.query(
    `UPDATE device_commands
     SET status = $2,
         payload = $3::jsonb,
         acked_at = $4
     WHERE id = $1
     RETURNING *`,
    [id, status, JSON.stringify(payload || {}), ackedAt]
  );
  return rows[0] || null;
}

export async function findTelemetryLatest(sourceType, sourceId, { forUpdate = false } = {}, tx = null) {
  const lockClause = forUpdate ? 'FOR UPDATE' : '';
  const { rows } = await query(
    `SELECT *
     FROM telemetry_latest
     WHERE source_type = $1 AND source_id = $2
     ${lockClause}`,
    [sourceType, sourceId],
    tx
  );
  return rows[0] || null;
}

export async function findTelemetrySourceContext(sourceType, sourceId, tx = null) {
  const tables = {
    VEHICLE: `SELECT id, hub_id FROM vehicles WHERE id = $1 FOR UPDATE`,
    SLOT: `SELECT id, hub_id FROM parking_slots WHERE id = $1 FOR UPDATE`,
    CHARGER: `SELECT id, hub_id FROM chargers WHERE id = $1 FOR UPDATE`,
  };
  const sql = tables[sourceType];
  if (!sql) return null;
  const { rows } = await query(sql, [sourceId], tx);
  return rows[0] || null;
}

export async function listAlertRules(tx = null) {
  const { rows } = await query(
    `SELECT id, metric, hub_type, threshold, severity
     FROM alert_rules
     WHERE is_enabled = true
     ORDER BY metric, threshold DESC, severity DESC`,
    [],
    tx
  );
  return rows;
}

export async function listAlertHubMeasurements(
  { hubId = null, minBatteryPct = 20, freshMinutes = 5, now },
  tx = null
) {
  const { rows } = await query(
    `SELECT h.id AS hub_id, h.code AS hub_code, h.name AS hub_name, h.type AS hub_type,
       COUNT(DISTINCT ps.id) FILTER (WHERE ps.is_active = true)::int AS total_slots,
       COUNT(DISTINCT ps.id) FILTER (WHERE ps.is_active = true AND ps.status = 'OCCUPIED')::int AS occupied_slots,
       COUNT(DISTINCT v.id) FILTER (
         WHERE v.status = 'AVAILABLE' AND v.health = 'GOOD'
             AND v.battery_pct IS NOT NULL AND v.battery_pct >= $2
           AND v.last_telemetry_at IS NOT NULL
           AND v.last_telemetry_at >= $3::timestamptz - ($4::int * INTERVAL '1 minute')
           AND NOT EXISTS (
             SELECT 1 FROM resource_holds rh
             WHERE rh.resource_type = 'VEHICLE' AND rh.resource_id = v.id AND rh.status = 'ACTIVE'
               AND (rh.expires_at IS NULL OR rh.expires_at > $3::timestamptz)
           )
           AND NOT EXISTS (
             SELECT 1 FROM incidents i
             WHERE i.resource_type = 'VEHICLE' AND i.resource_id = v.id
               AND i.status NOT IN ('CLOSED', 'CANCELLED')
           )
       )::int AS available_vehicles
     FROM hubs h
     LEFT JOIN parking_slots ps ON ps.hub_id = h.id
     LEFT JOIN vehicles v ON v.hub_id = h.id
     WHERE h.is_active = true AND ($1::uuid IS NULL OR h.id = $1)
     GROUP BY h.id, h.code, h.name, h.type
     ORDER BY h.code`,
    [hubId, minBatteryPct, now, freshMinutes],
    tx
  );
  return rows;
}

export async function listAlertChargerMeasurements({ hubId = null } = {}, tx = null) {
  const { rows } = await query(
    `SELECT c.id AS charger_id, c.hub_id, h.code AS hub_code, h.type AS hub_type,
       COALESCE(tl.sensor_ts, c.last_signal_at) AS last_signal_at,
       tl.operational, tl.temperature_c
     FROM chargers c
     JOIN hubs h ON h.id = c.hub_id
     LEFT JOIN telemetry_latest tl ON tl.source_type = 'CHARGER' AND tl.source_id = c.id
     WHERE h.is_active = true AND c.status NOT IN ('FAULTY', 'MAINTENANCE')
       AND ($1::uuid IS NULL OR h.id = $1)
     ORDER BY h.code, c.code`,
    [hubId],
    tx
  );
  return rows;
}

export async function findAlertByDedupKey(dedupKey, tx) {
  const { rows } = await tx.query(
    `SELECT * FROM alerts
     WHERE dedup_key = $1 AND status IN ('NEW', 'SEEN')
     ORDER BY first_at DESC
     LIMIT 1
     FOR UPDATE`,
    [dedupKey]
  );
  return rows[0] || null;
}

export async function findAlertRecipient(tx) {
  const { rows } = await tx.query(
    `SELECT u.id
     FROM users u
     JOIN user_roles ur ON ur.user_id = u.id AND ur.revoked_at IS NULL
     JOIN roles r ON r.id = ur.role_id
     WHERE u.status = 'ACTIVE' AND r.code = 'MANAGER'
     ORDER BY u.username
     LIMIT 1`
  );
  if (rows[0]) return rows[0].id;
  const fallback = await tx.query(
    `SELECT u.id
     FROM users u
     JOIN user_roles ur ON ur.user_id = u.id AND ur.revoked_at IS NULL
     JOIN roles r ON r.id = ur.role_id
     WHERE u.status = 'ACTIVE' AND r.code = 'ADMIN'
     ORDER BY u.username
     LIMIT 1`
  );
  return fallback.rows[0]?.id || null;
}

export async function insertAlert(record, tx) {
  const { rows } = await tx.query(
    `INSERT INTO alerts (
       rule_id, hub_id, resource_type, resource_id, dedup_key, severity, status,
       occurrence_count, first_at, last_at, last_notified_severity, recipient_id, message
     ) VALUES ($1, $2, $3, $4, $5, $6, 'NEW', 1, $7, $7, $6, $8, $9)
     RETURNING *`,
    [record.ruleId, record.hubId, record.resourceType, record.resourceId,
      record.dedupKey, record.severity, record.now, record.recipientId, record.message]
  );
  return rows[0];
}

export async function updateAlertOccurrence({ id, severity, now, message, notifySeverity }, tx) {
  const { rows } = await tx.query(
    `UPDATE alerts
     SET occurrence_count = occurrence_count + 1,
         last_at = $2,
         severity = $3,
         message = $4,
         last_notified_severity = COALESCE($5, last_notified_severity)
     WHERE id = $1
     RETURNING *`,
    [id, now, severity, message, notifySeverity]
  );
  return rows[0] || null;
}

export async function listAlerts({ status = null, limit = 50 } = {}, tx = null) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { rows } = await query(
    `SELECT a.*, h.code AS hub_code, h.name AS hub_name
     FROM alerts a
     LEFT JOIN hubs h ON h.id = a.hub_id
     WHERE ($1::text IS NULL OR a.status = $1)
     ORDER BY CASE a.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END,
       a.last_at DESC
     LIMIT $2`,
    [status, safeLimit],
    tx
  );
  return rows;
}

export async function findAlertForUpdate(id, tx) {
  const { rows } = await tx.query('SELECT * FROM alerts WHERE id = $1 FOR UPDATE', [id]);
  return rows[0] || null;
}

export async function setAlertStatus(id, status, tx) {
  const { rows } = await tx.query(
    `UPDATE alerts SET status = $2 WHERE id = $1 RETURNING *`,
    [id, status]
  );
  return rows[0] || null;
}

export async function pruneTelemetryLog(cutoff, tx = null) {
  const { rowCount } = await query(
    'DELETE FROM telemetry_log WHERE sensor_ts < $1',
    [cutoff],
    tx
  );
  return rowCount || 0;
}

export async function markTelemetryOutdated(cutoff, tx = null) {
  const { rowCount } = await query(
    `UPDATE telemetry_latest
     SET is_outdated = true
     WHERE is_outdated = false AND sensor_ts < $1`,
    [cutoff],
    tx
  );
  return rowCount || 0;
}

export async function upsertTelemetryLatest(record, tx) {
  const { rows } = await tx.query(
    `INSERT INTO telemetry_latest (
      source_type, source_id, seq, sensor_ts, received_at,
      battery_pct, lat, lng, speed_kmh, temperature_c,
      occupied, operational, source_priority, is_outdated
    ) VALUES (
      $1, $2, $3, $4, $5,
      $6, $7, $8, $9, $10,
      $11, $12, $13, $14
    )
    ON CONFLICT (source_type, source_id) DO UPDATE
    SET seq = EXCLUDED.seq,
        sensor_ts = EXCLUDED.sensor_ts,
        received_at = EXCLUDED.received_at,
        battery_pct = COALESCE(EXCLUDED.battery_pct, telemetry_latest.battery_pct),
        lat = COALESCE(EXCLUDED.lat, telemetry_latest.lat),
        lng = COALESCE(EXCLUDED.lng, telemetry_latest.lng),
        speed_kmh = COALESCE(EXCLUDED.speed_kmh, telemetry_latest.speed_kmh),
        temperature_c = COALESCE(EXCLUDED.temperature_c, telemetry_latest.temperature_c),
        occupied = COALESCE(EXCLUDED.occupied, telemetry_latest.occupied),
        operational = COALESCE(EXCLUDED.operational, telemetry_latest.operational),
        source_priority = EXCLUDED.source_priority,
        is_outdated = EXCLUDED.is_outdated
    RETURNING *`,
    [
      record.sourceType,
      record.sourceId,
      record.seq,
      record.sensorTs,
      record.receivedAt,
      record.batteryPct,
      record.lat,
      record.lng,
      record.speedKmh,
      record.temperatureC,
      record.occupied,
      record.operational,
      record.sourcePriority,
      record.isOutdated,
    ]
  );
  return rows[0];
}

export async function insertTelemetryLog({ sourceType, sourceId, seq, sensorTs, payload }, tx) {
  const { rows } = await tx.query(
    `INSERT INTO telemetry_log (
      source_type, source_id, seq, sensor_ts, payload
    ) VALUES ($1, $2, $3, $4, $5::jsonb)
    RETURNING *`,
    [sourceType, sourceId, seq, sensorTs, JSON.stringify(payload || {})]
  );
  return rows[0];
}

export async function findRecentCameraEventByDedup(dedupKey, sinceDate, tx = null) {
  const { rows } = await query(
    `SELECT *
     FROM camera_events
     WHERE dedup_key = $1
       AND created_at >= $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [dedupKey, sinceDate],
    tx
  );
  return rows[0] || null;
}

export async function insertCameraEvent(record, tx) {
  const { rows } = await tx.query(
    `INSERT INTO camera_events (
      hub_id, slot_id, violation_type, confidence,
      evidence_ref, masked_ref, dedup_key, priority,
      status, verified_by, verified_at, note, created_at
    ) VALUES (
      $1, $2, $3, $4,
      $5, $6, $7, $8,
      $9, NULL, NULL, $10, $11
    )
    RETURNING *`,
    [
      record.hubId,
      record.slotId,
      record.violationType,
      record.confidence,
      record.evidenceRef,
      record.maskedRef,
      record.dedupKey,
      record.priority,
      record.status,
      record.note,
      record.createdAt,
    ]
  );
  return rows[0];
}

export async function listRecentCameraEvents(limit = 20, tx = null) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const { rows } = await query(
    `SELECT ce.*, h.code AS hub_code, h.name AS hub_name, ps.code AS slot_code
     FROM camera_events ce
     JOIN hubs h ON h.id = ce.hub_id
     LEFT JOIN parking_slots ps ON ps.id = ce.slot_id
     ORDER BY ce.created_at DESC
     LIMIT $1`,
    [safeLimit],
    tx
  );
  return rows;
}

/**
 * Ghi nhan loi ky thuat xe tu Simulator/Incident theo §0.2 A5 va §5.7:
 * CHI cap nhat vehicles.health, TUYET DOI khong ghi de vehicles.status (dac biet khi IN_USE).
 * Ghi chu: Khi module fleet hoan thien o P1.1, thao tac cap nhat bang vehicles se goi qua fleetService.
 */
export async function findVehicleForUpdate(vehicleId, tx) {
  const { rows } = await tx.query(
    'SELECT id, code, status, health, hub_id, slot_id FROM vehicles WHERE id = $1 FOR UPDATE',
    [vehicleId]
  );
  return rows[0] || null;
}

export async function updateVehicleHealth(vehicleId, health, tx) {
  const { rows } = await tx.query(
    `UPDATE vehicles
     SET health = $2
     WHERE id = $1
     RETURNING id, code, status, health, hub_id, slot_id`,
    [vehicleId, health]
  );
  return rows[0] || null;
}

export async function insertVehicleInspection(
  { vehicleId, tripId = null, inspectorId = null, source, result, note, createdAt },
  tx
) {
  const { rows } = await tx.query(
    `INSERT INTO vehicle_inspections (
      vehicle_id, trip_id, inspector_id, source, result, note, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING *`,
    [vehicleId, tripId, inspectorId, source, result, note, createdAt]
  );
  return rows[0];
}