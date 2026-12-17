import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { clock } from '../src/core/clock.js';
import { closePool, query } from '../src/core/db.js';
import * as fleetRepo from '../src/modules/fleet/repo.js';
import * as fleetService from '../src/modules/fleet/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({
  path: path.resolve(__dirname, '../.env'),
});

async function assertJsMatchesSql(now, thresholds) {
  const bookableCond = await fleetRepo.getBookableSqlCondition({
    vehicleAlias: 'v',
    hubAlias: 'h',
    nowParam: '$1',
    minBatteryParam: '$2',
    freshMinutesParam: '$3',
  });

  const [jsRows, sqlRes] = await Promise.all([
    fleetRepo.listVehiclesWithBookableContext({ now }),
    query(
      `SELECT v.id, (${bookableCond}) AS sql_bookable
       FROM vehicles v
       LEFT JOIN hubs h ON h.id = v.hub_id`,
      [now, thresholds.minBatteryPct, thresholds.freshMinutes]
    ),
  ]);

  const sqlMap = new Map(sqlRes.rows.map((r) => [r.id, Boolean(r.sql_bookable)]));
  assert.equal(jsRows.length, sqlMap.size);

  for (const row of jsRows) {
    const jsVal = fleetService.isBookable(row, now, thresholds);
    const sqlVal = sqlMap.get(row.id);
    assert.equal(
      jsVal,
      sqlVal,
      `Sai lech isBookable tren xe ${row.code} (${row.id}): JS=${jsVal}, SQL=${sqlVal}`
    );
  }
}

async function getCheckAllowedValues(tableName) {
  const { rows } = await query(
    `SELECT c.conname, pg_get_constraintdef(c.oid) AS def
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = $1
       AND c.contype = 'c'`,
    [tableName]
  );

  const allowedByCol = new Map();
  for (const r of rows) {
    const def = String(r.def || '');
    const colMatch =
      def.match(/\(?([a-z_][a-z0-9_]*)\)?(?:::[a-z ]+)?\s*=\s*ANY/i) ||
      def.match(/\(?([a-z_][a-z0-9_]*)\)?(?:::[a-z ]+)?\s*IN\s*\(/i);
    if (!colMatch) continue;
    const colName = colMatch[1];
    const literals = [...def.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    if (literals.length > 0) {
      allowedByCol.set(colName, literals);
    }
  }
  return allowedByCol;
}

function pickAllowedValue(allowedByCol, colName, preferredList) {
  const allowed = allowedByCol.get(colName);
  if (!allowed || allowed.length === 0) {
    return preferredList[0];
  }
  for (const candidate of preferredList) {
    if (allowed.includes(candidate)) return candidate;
  }
  return allowed[0];
}

async function insertSyntheticOpenIncident(vehicle, now) {
  const [{ rows: colsInfo }, allowedByCol] = await Promise.all([
    query(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'incidents'`
    ),
    getCheckAllowedValues('incidents'),
  ]);
  const colMap = new Map(colsInfo.map((c) => [c.column_name, c]));

  const cols = [];
  const vals = [];
  const add = (col, val) => {
    if (colMap.has(col) && !cols.includes(col)) {
      cols.push(col);
      vals.push(val);
    }
  };

  const slaDue = new Date(now.getTime() + 30 * 60 * 1000);
  const openStatus = pickAllowedValue(allowedByCol, 'status', ['NEW', 'ACKNOWLEDGED', 'IN_PROGRESS']);
  const validSource = pickAllowedValue(allowedByCol, 'source', [
    'MANUAL',
    'OPERATOR',
    'ALERT',
    'SYSTEM',
    'CAMERA',
    'STUDENT_REPORT',
    'IOT',
    'SIMULATOR',
  ]);
  const validType = pickAllowedValue(allowedByCol, 'type', [
    'VEHICLE_FAULT',
    'VEHICLE',
    'HARDWARE',
    'MECHANICAL',
    'BATTERY',
    'OTHER',
  ]);
  const validPriority = pickAllowedValue(allowedByCol, 'priority', ['HIGH', 'MEDIUM', 'LOW', 'CRITICAL']);
  const validSeverity = pickAllowedValue(allowedByCol, 'severity', ['HIGH', 'MEDIUM', 'LOW', 'CRITICAL']);

  add('code', `INC-TEST-${crypto.randomBytes(3).toString('hex').toUpperCase()}`);
  add('status', openStatus);
  add('priority', validPriority);
  add('severity', validSeverity);
  add('type', validType);
  add('category', pickAllowedValue(allowedByCol, 'category', ['VEHICLE', 'HARDWARE', 'OTHER']));
  add('source', validSource);
  add('title', 'Test open incident for isBookable');
  add('description', 'Synthetic incident inserted by automated test');
  add('resource_type', 'VEHICLE');
  add('resource_id', vehicle.id);
  add('entity_type', 'VEHICLE');
  add('entity_id', vehicle.id);
  add('target_type', 'VEHICLE');
  add('target_id', vehicle.id);
  add('vehicle_id', vehicle.id);
  add('hub_id', vehicle.hub_id);
  add('detected_at', now);
  add('reported_at', now);
  add('sla_due_at', slaDue);
  add('sla_deadline_at', slaDue);
  add('created_at', now);
  add('updated_at', now);

  for (const col of colsInfo) {
    if (col.is_nullable === 'NO' && col.column_default === null && !cols.includes(col.column_name)) {
      const allowed = allowedByCol.get(col.column_name);
      if (allowed && allowed.length > 0) {
        add(col.column_name, allowed[0]);
        continue;
      }
      const dt = String(col.data_type || '').toLowerCase();
      if (dt.includes('timestamp') || dt === 'date') {
        add(col.column_name, now);
      } else if (dt === 'boolean') {
        add(col.column_name, false);
      } else if (dt.includes('int') || dt === 'numeric') {
        add(col.column_name, 0);
      } else if (dt === 'uuid') {
        add(col.column_name, crypto.randomUUID());
      } else {
        add(col.column_name, 'TEST');
      }
    }
  }

  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await query(
    `INSERT INTO incidents (${cols.join(', ')}) VALUES (${placeholders}) RETURNING id`,
    vals
  );
  const incidentId = rows[0].id;

  // Chi chen incident_affected neu bang incidents khong tu luu resource_type/resource_id
  const hasDirectLink =
    (colMap.has('resource_type') && colMap.has('resource_id')) ||
    (colMap.has('entity_type') && colMap.has('entity_id')) ||
    colMap.has('vehicle_id');

  if (!hasDirectLink) {
    const { rows: iaColsInfo } = await query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'incident_affected'`
    );
    const iaSet = new Set(iaColsInfo.map((c) => c.column_name));
    if (iaSet.has('incident_id') && iaSet.has('entity_type') && iaSet.has('entity_id')) {
      await query(
        'INSERT INTO incident_affected (incident_id, entity_type, entity_id) VALUES ($1, $2, $3)',
        [incidentId, 'VEHICLE', vehicle.id]
      );
    }
  }

  return incidentId;
}

describe('§5.1 fleet.isBookable(vehicle, now) — Doi chieu JS va SQL', () => {
  before(async () => {
    await clock.init();
  });

  after(async () => {
    await closePool();
  });

  test('Cho ket qua trung khop 100% tren toan bo du lieu seed', async () => {
    const now = clock.now();
    const thresholds = await fleetService.getFleetThresholds();
    await assertJsMatchesSql(now, thresholds);
  });

  test('Cho ket qua trung khop 100% qua tat ca truong hop bien (hold, incident, telemetry cu, pin < 20%, hub ngung)', async () => {
    const now = clock.now();
    const thresholds = await fleetService.getFleetThresholds();

    const { rows: vehRows } = await query(
      `SELECT v.*
       FROM vehicles v
       JOIN hubs h ON h.id = v.hub_id
       WHERE v.ownership = 'SHARED'
         AND v.status = 'AVAILABLE'
         AND v.health = 'GOOD'
         AND h.is_active = true
         AND NOT EXISTS (
           SELECT 1 FROM resource_holds rh
           WHERE rh.resource_type = 'VEHICLE' AND rh.resource_id = v.id AND rh.status = 'ACTIVE'
         )
       ORDER BY v.code ASC
       LIMIT 2`
    );
    assert.ok(vehRows.length >= 2, 'Can it nhat 2 xe SHARED AVAILABLE trong seed');

    const v1 = vehRows[0];
    const v2 = vehRows[1];
    let createdHoldId = null;
    let createdIncidentId = null;

    try {
      // 1. Bien telemetry cu (> 5 phut)
      await query(
        'UPDATE vehicles SET battery_pct = 90, last_telemetry_at = $2 WHERE id = $1',
        [v1.id, new Date(now.getTime() - (thresholds.freshMinutes + 2) * 60 * 1000)]
      );
      await assertJsMatchesSql(now, thresholds);

      // 2. Bien pin < 20% va pin NULL
      await query(
        'UPDATE vehicles SET battery_pct = $2, last_telemetry_at = $3 WHERE id = $1',
        [v1.id, thresholds.minBatteryPct - 1, now]
      );
      await assertJsMatchesSql(now, thresholds);

      await query(
        'UPDATE vehicles SET battery_pct = NULL, last_telemetry_at = $2 WHERE id = $1',
        [v1.id, now]
      );
      await assertJsMatchesSql(now, thresholds);

      // 3. Bien health != GOOD
      await query(
        "UPDATE vehicles SET battery_pct = 85, health = 'NEEDS_CHECK', last_telemetry_at = $2 WHERE id = $1",
        [v1.id, now]
      );
      await assertJsMatchesSql(now, thresholds);

      // Khoi phuc v1 ve trang thai san sang de test hold & incident
      await query(
        "UPDATE vehicles SET battery_pct = 85, health = 'GOOD', last_telemetry_at = $2 WHERE id = $1",
        [v1.id, now]
      );
      await assertJsMatchesSql(now, thresholds);

      // 4. Bien co resource_hold ACTIVE tren xe
      const { rows: holdRows } = await query(
        `INSERT INTO resource_holds (
           resource_type, resource_id, owner_type, owner_id, start_at, end_at, expires_at, status, created_at
         ) VALUES ('VEHICLE', $1, 'RELOCATION_TASK', $2, $3, $4, $4, 'ACTIVE', $3)
         RETURNING id`,
        [v1.id, crypto.randomUUID(), now, new Date(now.getTime() + 15 * 60 * 1000)]
      );
      createdHoldId = holdRows[0].id;
      await assertJsMatchesSql(now, thresholds);

      await query('DELETE FROM resource_holds WHERE id = $1', [createdHoldId]);
      createdHoldId = null;

      // 5. Bien co incident dang mo tren xe
      createdIncidentId = await insertSyntheticOpenIncident(v1, now);
      await assertJsMatchesSql(now, thresholds);

      await query('DELETE FROM incident_affected WHERE incident_id = $1', [createdIncidentId]).catch(() => {});
      await query('DELETE FROM incidents WHERE id = $1', [createdIncidentId]);
      createdIncidentId = null;

      // 6. Bien Hub ngung hoat dong (is_active = false)
      await query('UPDATE hubs SET is_active = false WHERE id = $1', [v2.hub_id]);
      await assertJsMatchesSql(now, thresholds);
    } finally {
      if (createdHoldId) {
        await query('DELETE FROM resource_holds WHERE id = $1', [createdHoldId]).catch(() => {});
      }
      if (createdIncidentId) {
        await query('DELETE FROM incident_affected WHERE incident_id = $1', [createdIncidentId]).catch(() => {});
        await query('DELETE FROM incidents WHERE id = $1', [createdIncidentId]).catch(() => {});
      }
      await query('UPDATE hubs SET is_active = true WHERE id = $1', [v2.hub_id]).catch(() => {});
      for (const orig of [v1, v2]) {
        await query(
          `UPDATE vehicles
           SET status = $2, health = $3, battery_pct = $4, last_telemetry_at = $5
           WHERE id = $1`,
          [orig.id, orig.status, orig.health, orig.battery_pct, orig.last_telemetry_at]
        ).catch(() => {});
      }
    }
  });
});