import { query } from '../../core/db.js';

let cachedTableColumns = null;
let tableColumnsPromise = null;

async function getTableColumnsMap(tx = null) {
  if (cachedTableColumns) return cachedTableColumns;
  if (!tableColumnsPromise) {
    tableColumnsPromise = (async () => {
      const { rows } = await query(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name IN ('unmet_demand_events', 'network_notices', 'incidents', 'incident_affected')`,
        [],
        tx
      );
      const map = {
        unmet_demand_events: new Set(),
        network_notices: new Set(),
        incidents: new Set(),
        incident_affected: new Set(),
      };
      for (const row of rows) {
        if (map[row.table_name]) map[row.table_name].add(row.column_name);
      }
      return map;
    })();
  }
  try {
    cachedTableColumns = await tableColumnsPromise;
    return cachedTableColumns;
  } catch (error) {
    tableColumnsPromise = null;
    throw error;
  }
}

function buildOpenIncidentExistsSql(vehicleAlias, colsMap) {
  const incCols = colsMap?.incidents || new Set();
  const iaCols = colsMap?.incident_affected || new Set();
  const clauses = [];

  if (incCols.has('resource_type') && incCols.has('resource_id')) {
    clauses.push(`(inc.resource_type = 'VEHICLE' AND inc.resource_id = ${vehicleAlias}.id)`);
  } else if (incCols.has('entity_type') && incCols.has('entity_id')) {
    clauses.push(`(inc.entity_type = 'VEHICLE' AND inc.entity_id = ${vehicleAlias}.id)`);
  } else if (incCols.has('target_type') && incCols.has('target_id')) {
    clauses.push(`(inc.target_type = 'VEHICLE' AND inc.target_id = ${vehicleAlias}.id)`);
  } else if (incCols.has('vehicle_id')) {
    clauses.push(`(inc.vehicle_id = ${vehicleAlias}.id)`);
  }

  if (iaCols.has('incident_id')) {
    if (iaCols.has('entity_type') && iaCols.has('entity_id')) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM incident_affected ia
        WHERE ia.incident_id = inc.id
          AND ia.entity_type = 'VEHICLE'
          AND ia.entity_id = ${vehicleAlias}.id
      )`);
    } else if (iaCols.has('resource_type') && iaCols.has('resource_id')) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM incident_affected ia
        WHERE ia.incident_id = inc.id
          AND ia.resource_type = 'VEHICLE'
          AND ia.resource_id = ${vehicleAlias}.id
      )`);
    } else if (iaCols.has('target_type') && iaCols.has('target_id')) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM incident_affected ia
        WHERE ia.incident_id = inc.id
          AND ia.target_type = 'VEHICLE'
          AND ia.target_id = ${vehicleAlias}.id
      )`);
    } else if (iaCols.has('vehicle_id')) {
      clauses.push(`EXISTS (
        SELECT 1
        FROM incident_affected ia
        WHERE ia.incident_id = inc.id
          AND ia.vehicle_id = ${vehicleAlias}.id
      )`);
    }
  }

  if (clauses.length === 0) {
    return 'false';
  }

  const statusCond = incCols.has('status')
    ? "inc.status NOT IN ('CLOSED', 'RESOLVED', 'CANCELLED')"
    : 'true';

  return `EXISTS (
    SELECT 1
    FROM incidents inc
    WHERE ${statusCond}
      AND (${clauses.join(' OR ')})
  )`;
}

/**
 * Bieu thuc SQL tuong duong tuyet doi voi fleet.isBookable(vehicle, now) (§5.1).
 */
export function buildBookableSqlCondition({
  vehicleAlias = 'v',
  hubAlias = 'h',
  nowParam = '$1',
  minBatteryParam = '$2',
  freshMinutesParam = '$3',
  colsMap = cachedTableColumns,
} = {}) {
  const v = vehicleAlias;
  const h = hubAlias;
  const openIncidentSql = buildOpenIncidentExistsSql(v, colsMap);

  return `(
    ${v}.status = 'AVAILABLE'
    AND ${v}.health = 'GOOD'
    AND ${v}.battery_pct IS NOT NULL
    AND ${v}.battery_pct >= ${minBatteryParam}::numeric
    AND ${v}.last_telemetry_at IS NOT NULL
    AND (${nowParam}::timestamptz - ${v}.last_telemetry_at) <= (${freshMinutesParam}::int * INTERVAL '1 minute')
    AND ${v}.hub_id IS NOT NULL
    AND ${h}.is_active = true
    AND NOT EXISTS (
      SELECT 1
      FROM resource_holds rh
      WHERE rh.resource_type = 'VEHICLE'
        AND rh.resource_id = ${v}.id
        AND rh.status = 'ACTIVE'
        AND (rh.expires_at IS NULL OR rh.expires_at > ${nowParam}::timestamptz)
    )
    AND NOT (${openIncidentSql})
  )`;
}

export async function getBookableSqlCondition(options = {}, tx = null) {
  const colsMap = await getTableColumnsMap(tx);
  return buildBookableSqlCondition({ ...options, colsMap });
}

export async function listVehiclesWithBookableContext(
  { hubId = null, vehicleId = null, ownership = null, now },
  tx = null
) {
  const colsMap = await getTableColumnsMap(tx);
  const openIncidentSql = buildOpenIncidentExistsSql('v', colsMap);

  const conditions = [];
  const params = [now];

  if (hubId) {
    params.push(hubId);
    conditions.push(`v.hub_id = $${params.length}`);
  }
  if (vehicleId) {
    params.push(vehicleId);
    conditions.push(`v.id = $${params.length}`);
  }
  if (ownership && ownership !== 'ALL') {
    params.push(ownership);
    conditions.push(`v.ownership = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows } = await query(
    `SELECT
       v.id,
       v.code,
       v.ownership,
       v.owner_id,
       v.type,
       v.model,
       v.battery_pct,
       v.battery_capacity_kwh,
       v.consumption_kwh_per_km,
       v.max_charge_kw,
       v.connector_type,
       v.status,
       v.health,
       v.hub_id,
       v.slot_id,
       v.is_locked,
       v.lat,
       v.lng,
       v.last_telemetry_at,
       v.last_charged_at,
       h.code AS hub_code,
       h.name AS hub_name,
       h.type AS hub_type,
       h.lat AS hub_lat,
       h.lng AS hub_lng,
       COALESCE(h.is_active, false) AS hub_is_active,
       ps.code AS slot_code,
       EXISTS (
         SELECT 1
         FROM resource_holds rh
         WHERE rh.resource_type = 'VEHICLE'
           AND rh.resource_id = v.id
           AND rh.status = 'ACTIVE'
           AND (rh.expires_at IS NULL OR rh.expires_at > $1::timestamptz)
       ) AS has_active_hold,
       (${openIncidentSql}) AS has_open_incident
     FROM vehicles v
     LEFT JOIN hubs h ON h.id = v.hub_id
     LEFT JOIN parking_slots ps ON ps.id = v.slot_id
     ${whereClause}
     ORDER BY v.code ASC`,
    params,
    tx
  );
  return rows;
}

export async function aggregateHubsForSearch(
  { now, minBatteryPct, freshMinutes, vehicleType = null },
  tx = null
) {
  const bookableCond = await getBookableSqlCondition({
    vehicleAlias: 'v',
    hubAlias: 'h',
    nowParam: '$1',
    minBatteryParam: '$2',
    freshMinutesParam: '$3',
  }, tx);

  const params = [now, minBatteryPct, freshMinutes];
  let typeFilterSql = '';
  if (vehicleType && vehicleType !== 'ALL') {
    params.push(vehicleType);
    typeFilterSql = `AND ve.type = $${params.length}`;
  }

  const { rows } = await query(
    `WITH vehicle_eval AS (
       SELECT
         v.id,
         v.hub_id,
         v.ownership,
         v.type,
         v.battery_pct,
         (${bookableCond}) AS is_bookable
       FROM vehicles v
       JOIN hubs h ON h.id = v.hub_id
       WHERE h.is_active = true
     )
     SELECT
       h.id,
       h.code,
       h.name,
       h.type,
       h.lat,
       h.lng,
       h.is_active,
       hc.total_slots,
       hc.min_stock,
       hc.max_stock,
       COUNT(ve.id) FILTER (
         WHERE ve.ownership = 'SHARED'
           AND ve.is_bookable
           ${typeFilterSql}
       )::int AS bookable_vehicles,
       COUNT(ve.id) FILTER (
         WHERE ve.ownership = 'SHARED'
           AND ve.is_bookable
       )::int AS total_bookable_any_type,
       COUNT(ve.id) FILTER (
         WHERE ve.ownership = 'SHARED'
           AND ve.type = 'BIKE'
           AND ve.is_bookable
       )::int AS bookable_bikes,
       COUNT(ve.id) FILTER (
         WHERE ve.ownership = 'SHARED'
           AND ve.type = 'MOTORCYCLE'
           AND ve.is_bookable
       )::int AS bookable_motorcycles,
       ROUND(
         AVG(ve.battery_pct) FILTER (
           WHERE ve.ownership = 'SHARED'
             AND ve.is_bookable
             ${typeFilterSql}
         )::numeric,
         1
       ) AS avg_battery_pct,
       (
         SELECT COUNT(*)::int
         FROM parking_slots ps
         WHERE ps.hub_id = h.id
           AND ps.is_active = true
           AND ps.status = 'FREE'
           AND NOT EXISTS (
             SELECT 1
             FROM resource_holds rh2
             WHERE rh2.resource_type = 'SLOT'
               AND rh2.resource_id = ps.id
               AND rh2.status = 'ACTIVE'
               AND (rh2.expires_at IS NULL OR rh2.expires_at > $1::timestamptz)
           )
       ) AS free_slots
     FROM hubs h
     LEFT JOIN hub_configs hc ON hc.hub_id = h.id AND hc.is_active = true
     LEFT JOIN vehicle_eval ve ON ve.hub_id = h.id
     WHERE h.is_active = true
     GROUP BY
       h.id, h.code, h.name, h.type, h.lat, h.lng, h.is_active,
       hc.total_slots, hc.min_stock, hc.max_stock
     ORDER BY h.code ASC`,
    params,
    tx
  );
  return rows;
}

export async function findHubById(hubId, tx = null) {
  const { rows } = await query(
    `SELECT
       h.id,
       h.code,
       h.name,
       h.type,
       h.lat,
       h.lng,
       h.is_active,
       hc.version AS config_version,
       hc.total_slots,
       hc.min_stock,
       hc.max_stock,
       hc.max_vehicles,
       hc.occupancy_warn,
       hc.occupancy_crit
     FROM hubs h
     LEFT JOIN hub_configs hc ON hc.hub_id = h.id AND hc.is_active = true
     WHERE h.id = $1`,
    [hubId],
    tx
  );
  return rows[0] || null;
}

export async function countFreeSlotsAtHub(hubId, now, tx = null) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS free_slots
     FROM parking_slots ps
     WHERE ps.hub_id = $1
       AND ps.is_active = true
       AND ps.status = 'FREE'
       AND NOT EXISTS (
         SELECT 1
         FROM resource_holds rh
         WHERE rh.resource_type = 'SLOT'
           AND rh.resource_id = ps.id
           AND rh.status = 'ACTIVE'
           AND (rh.expires_at IS NULL OR rh.expires_at > $2::timestamptz)
       )`,
    [hubId, now],
    tx
  );
  return rows[0]?.free_slots ?? 0;
}

export async function countBookableSharedVehiclesAtHub(
  { hubId, now, minBatteryPct, freshMinutes },
  tx = null
) {
  const bookableCond = await getBookableSqlCondition({
    vehicleAlias: 'v',
    hubAlias: 'h',
    nowParam: '$1',
    minBatteryParam: '$2',
    freshMinutesParam: '$3',
  }, tx);

  const { rows } = await query(
    `SELECT COUNT(*)::int AS cnt
     FROM vehicles v
     JOIN hubs h ON h.id = v.hub_id
     WHERE v.hub_id = $4
       AND v.ownership = 'SHARED'
       AND ${bookableCond}`,
    [now, minBatteryPct, freshMinutes, hubId],
    tx
  );
  return rows[0]?.cnt ?? 0;
}

export async function listAlternativeBookableVehicles(
  { hubId, excludeVehicleId = null, now, minBatteryPct, freshMinutes, limit = 5 },
  tx = null
) {
  const bookableCond = await getBookableSqlCondition({
    vehicleAlias: 'v',
    hubAlias: 'h',
    nowParam: '$1',
    minBatteryParam: '$2',
    freshMinutesParam: '$3',
  }, tx);

  const params = [now, minBatteryPct, freshMinutes, hubId];
  let excludeSql = '';
  if (excludeVehicleId) {
    params.push(excludeVehicleId);
    excludeSql = `AND v.id <> $${params.length}`;
  }
  params.push(limit);

  const { rows } = await query(
    `SELECT
       v.id,
       v.code,
       v.type,
       v.model,
       v.battery_pct,
       v.battery_capacity_kwh,
       v.consumption_kwh_per_km,
       v.hub_id,
       v.slot_id,
       ps.code AS slot_code
     FROM vehicles v
     JOIN hubs h ON h.id = v.hub_id
     LEFT JOIN parking_slots ps ON ps.id = v.slot_id
     WHERE v.hub_id = $4
       AND v.ownership = 'SHARED'
       ${excludeSql}
       AND ${bookableCond}
     ORDER BY v.battery_pct DESC, v.code ASC
     LIMIT $${params.length}`,
    params,
    tx
  );
  return rows;
}

export async function insertUnmetDemandEvent(
  { ts, studentId = null, hubId = null, lat = null, lng = null, vehicleType = null, reason },
  tx = null
) {
  const colsMap = await getTableColumnsMap(tx);
  const cols = colsMap.unmet_demand_events;

  const insertCols = [];
  const params = [];

  if (cols.has('ts')) {
    params.push(ts);
    insertCols.push('ts');
  }
  if (cols.has('user_id')) {
    params.push(studentId);
    insertCols.push('user_id');
  } else if (cols.has('student_id')) {
    params.push(studentId);
    insertCols.push('student_id');
  }
  if (cols.has('hub_id')) {
    params.push(hubId);
    insertCols.push('hub_id');
  }
  if (cols.has('lat')) {
    params.push(lat);
    insertCols.push('lat');
  }
  if (cols.has('lng')) {
    params.push(lng);
    insertCols.push('lng');
  }
  if (cols.has('vehicle_type')) {
    params.push(vehicleType);
    insertCols.push('vehicle_type');
  }
  if (cols.has('reason')) {
    params.push(reason);
    insertCols.push('reason');
  }

  if (insertCols.length === 0) return null;

  const placeholders = insertCols.map((_, idx) => `$${idx + 1}`).join(', ');
  const { rows } = await query(
    `INSERT INTO unmet_demand_events (${insertCols.join(', ')})
     VALUES (${placeholders})
     RETURNING *`,
    params,
    tx
  );
  return rows[0] || null;
}

export async function listActiveNetworkNotices(now, tx = null) {
  const colsMap = await getTableColumnsMap(tx);
  const cols = colsMap.network_notices;

  const conditions = [];
  const params = [];

  if (cols.has('is_active')) {
    conditions.push('is_active = true');
  }
  if (cols.has('starts_at')) {
    params.push(now);
    conditions.push(`(starts_at IS NULL OR starts_at <= $${params.length}::timestamptz)`);
  }
  if (cols.has('ends_at')) {
    params.push(now);
    conditions.push(`(ends_at IS NULL OR ends_at > $${params.length}::timestamptz)`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderCol = cols.has('created_at') ? 'created_at DESC' : 'id DESC';

  const { rows } = await query(
    `SELECT * FROM network_notices ${whereClause} ORDER BY ${orderCol} LIMIT 20`,
    params,
    tx
  );
  return rows;
}

export async function findVehicleForUpdate(vehicleId, tx) {
  const { rows } = await query(
    'SELECT * FROM vehicles WHERE id = $1 FOR UPDATE',
    [vehicleId],
    tx
  );
  return rows[0] || null;
}

export async function findSlotForUpdate(slotId, tx) {
  if (!slotId) return null;
  const { rows } = await query(
    'SELECT id, code, hub_id, status, is_active FROM parking_slots WHERE id = $1 FOR UPDATE',
    [slotId],
    tx
  );
  return rows[0] || null;
}

export async function updateVehicleStatus(vehicleId, nextStatus, tx) {
  const { rows } = await query(
    `UPDATE vehicles
     SET status = $2
     WHERE id = $1
     RETURNING *`,
    [vehicleId, nextStatus],
    tx
  );
  return rows[0] || null;
}

export async function updateVehicleOnUnlock(vehicleId, tx) {
  const { rows } = await query(
    `UPDATE vehicles
     SET status = 'IN_USE',
         is_locked = false,
         slot_id = NULL
     WHERE id = $1
     RETURNING *`,
    [vehicleId],
    tx
  );
  return rows[0] || null;
}

export async function updateSlotStatusAndVehicle(slotId, { status, currentVehicleId }, tx) {
  const { rows } = await query(
    `UPDATE parking_slots
     SET status = $2,
         current_vehicle_id = $3
     WHERE id = $1
     RETURNING *`,
    [slotId, status, currentVehicleId],
    tx
  );
  return rows[0] || null;
}

export async function findFreeSlotForReturn({ hubId, now }, tx) {
  const { rows } = await query(
    `SELECT ps.*
     FROM parking_slots ps
     WHERE ps.hub_id = $1
       AND ps.is_active = true
       AND ps.status = 'FREE'
       AND NOT EXISTS (
         SELECT 1
         FROM resource_holds rh
         WHERE rh.resource_type = 'SLOT'
           AND rh.resource_id = ps.id
           AND rh.status = 'ACTIVE'
           AND (
             (rh.start_at IS NOT NULL AND rh.end_at IS NOT NULL AND tstzrange(rh.start_at, rh.end_at, '[)') && tstzrange($2::timestamptz, ($2::timestamptz + INTERVAL '30 minutes'), '[)'))
             OR (rh.start_at IS NULL AND (rh.expires_at IS NULL OR rh.expires_at > $2::timestamptz))
           )
       )
     ORDER BY ps.code ASC
     LIMIT 1
     FOR UPDATE OF ps`,
    [hubId, now],
    tx
  );
  return rows[0] || null;
}

export async function findStudentTripParkingBooking({ studentId, hubId, now }, tx) {
  const { rows } = await query(
    `SELECT pb.*, ps.code AS slot_code, ps.status AS slot_status
     FROM parking_bookings pb
     JOIN parking_slots ps ON ps.id = pb.slot_id
     WHERE pb.user_id = $1
       AND pb.hub_id = $2
       AND pb.mode = 'TRIP'
       AND pb.status IN ('BOOKED', 'CHECKED_IN')
       AND pb.end_at >= $3::timestamptz
     ORDER BY pb.start_at DESC
     LIMIT 1
     FOR UPDATE OF pb, ps`,
    [studentId, hubId, now],
    tx
  );
  return rows[0] || null;
}

export async function updateVehicleOnReturn(
  { vehicleId, status, health, hubId, slotId, batteryPct, lat, lng, now },
  tx
) {
  const { rows } = await query(
    `UPDATE vehicles
     SET status = $2,
         health = $3,
         hub_id = $4,
         slot_id = $5,
         is_locked = true,
         battery_pct = $6,
         lat = $7,
         lng = $8,
         last_telemetry_at = $9
     WHERE id = $1
     RETURNING *`,
    [vehicleId, status, health, hubId, slotId, batteryPct, lat, lng, now],
    tx
  );
  return rows[0] || null;
}

export async function updateVehicleTelemetry({ vehicleId, batteryPct, lat, lng, sensorTs }, tx) {
  const { rows } = await query(
    `UPDATE vehicles
     SET battery_pct = COALESCE($2, battery_pct),
         lat = COALESCE($3, lat),
         lng = COALESCE($4, lng),
         last_telemetry_at = $5
     WHERE id = $1
     RETURNING id, battery_pct, lat, lng, last_telemetry_at`,
    [vehicleId, batteryPct, lat, lng, sensorTs],
    tx
  );
  return rows[0] || null;
}

export async function listAlternativeHubsWithFreeSlots({ excludeHubId, now }, tx = null) {
  const { rows } = await query(
    `SELECT h.id, h.code, h.name, h.type, h.lat, h.lng,
       (
         SELECT COUNT(*)::int
         FROM parking_slots ps
         WHERE ps.hub_id = h.id
           AND ps.is_active = true
           AND ps.status = 'FREE'
           AND NOT EXISTS (
             SELECT 1
             FROM resource_holds rh
             WHERE rh.resource_type = 'SLOT'
               AND rh.resource_id = ps.id
               AND rh.status = 'ACTIVE'
               AND (rh.expires_at IS NULL OR rh.expires_at > $2::timestamptz)
           )
       ) AS free_slots
     FROM hubs h
     WHERE h.is_active = true
       AND h.id <> $1
     ORDER BY h.code ASC`,
    [excludeHubId, now],
    tx
  );
  return rows.filter((r) => Number(r.free_slots) > 0);
}

export async function updateVehicleHealth(vehicleId, health, tx) {
  const { rows } = await query(
    `UPDATE vehicles
     SET health = $2
     WHERE id = $1
     RETURNING id, code, status, health, hub_id, slot_id`,
    [vehicleId, health],
    tx
  );
  return rows[0] || null;
}

export async function insertVehicleInspection(
  { vehicleId, tripId = null, inspectorId = null, source, result, note, createdAt },
  tx
) {
  const { rows } = await query(
    `INSERT INTO vehicle_inspections (
      vehicle_id, trip_id, inspector_id, source, result, note, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING *`,
    [vehicleId, tripId, inspectorId, source, result, note, createdAt],
    tx
  );
  return rows[0];
}