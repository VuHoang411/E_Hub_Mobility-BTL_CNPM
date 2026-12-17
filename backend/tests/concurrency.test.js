import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { clock } from '../src/core/clock.js';
import { closePool, query, withTransaction } from '../src/core/db.js';
import { holds } from '../src/core/holds.js';
import * as reservationService from '../src/modules/reservation/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({
  path: path.resolve(__dirname, '../.env'),
});

const TEST_USER_PREFIX = 'test_conc_sv_';
const createdUserIds = [];
const touchedVehicleSnapshots = new Map();

async function getTableColumnSet(tableName) {
  const { rows } = await query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = $1`,
    [tableName]
  );
  return new Set(rows.map((r) => r.column_name));
}

async function createTestStudents(count) {
  const { rows: roleRows } = await query("SELECT id FROM roles WHERE code = 'STUDENT' LIMIT 1");
  assert.equal(roleRows.length, 1, 'Seed phai co vai tro STUDENT');
  const roleId = roleRows[0].id;
  const [userCols, userRoleCols] = await Promise.all([
    getTableColumnSet('users'),
    getTableColumnSet('user_roles'),
  ]);
  const hash = await bcrypt.hash('Test@123', 4);
  const now = clock.now();

  const users = [];
  for (let i = 1; i <= count; i += 1) {
    const username = `${TEST_USER_PREFIX}${String(i).padStart(2, '0')}`;
    const cols = ['username', 'full_name', 'password_hash', 'status'];
    const vals = [username, `Test Concurrency Student ${i}`, hash, 'ACTIVE'];
    const updateSets = ["status = 'ACTIVE'"];

    if (userCols.has('email')) {
      cols.push('email');
      vals.push(`${username}@test.hcmut.edu.vn`);
    }
    if (userCols.has('booking_blocked')) {
      cols.push('booking_blocked');
      vals.push(false);
      updateSets.push('booking_blocked = false');
    }
    if (userCols.has('booking_blocked_until')) {
      cols.push('booking_blocked_until');
      vals.push(null);
      updateSets.push('booking_blocked_until = NULL');
    }
    if (userCols.has('token_version')) {
      cols.push('token_version');
      vals.push(1);
    }
    if (userCols.has('created_at')) {
      cols.push('created_at');
      vals.push(now);
    }
    if (userCols.has('updated_at')) {
      cols.push('updated_at');
      vals.push(now);
      updateSets.push(`updated_at = $${cols.length}`);
    }

    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO users (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT (username) DO UPDATE
         SET ${updateSets.join(', ')}
       RETURNING id, username`,
      vals
    );
    const u = rows[0];
    createdUserIds.push(u.id);

    const urCols = ['user_id', 'role_id'];
    const urVals = [u.id, roleId];
    if (userRoleCols.has('granted_at')) {
      urCols.push('granted_at');
      urVals.push(now);
    }
    if (userRoleCols.has('created_at')) {
      urCols.push('created_at');
      urVals.push(now);
    }
    const urPlaceholders = urCols.map((_, idx) => `$${idx + 1}`).join(', ');
    await query(
      `INSERT INTO user_roles (${urCols.join(', ')})
       VALUES (${urPlaceholders})
       ON CONFLICT DO NOTHING`,
      urVals
    );
    users.push(u);
  }
  return users;
}

async function prepareBookableVehicles(count) {
  const now = clock.now();
  const { rows } = await query(
    `SELECT id, code, hub_id, status, health, battery_pct, last_telemetry_at
     FROM vehicles
     WHERE ownership = 'SHARED'
       AND status = 'AVAILABLE'
       AND health = 'GOOD'
       AND hub_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM resource_holds rh
         WHERE rh.resource_type = 'VEHICLE' AND rh.resource_id = vehicles.id AND rh.status = 'ACTIVE'
       )
     ORDER BY code ASC
     LIMIT $1`,
    [count]
  );
  assert.equal(rows.length, count, `Can it nhat ${count} xe AVAILABLE trong seed`);

  for (const v of rows) {
    if (!touchedVehicleSnapshots.has(v.id)) {
      touchedVehicleSnapshots.set(v.id, {
        status: v.status,
        health: v.health,
        battery_pct: v.battery_pct,
        last_telemetry_at: v.last_telemetry_at,
      });
    }
    await query(
      'UPDATE vehicles SET battery_pct = 85, last_telemetry_at = $2 WHERE id = $1',
      [v.id, now]
    );
  }
  return rows;
}

async function cleanupTestArtifacts() {
  if (createdUserIds.length > 0) {
    const { rows: resRows } = await query(
      'SELECT id, hold_id FROM reservations WHERE student_id = ANY($1::uuid[])',
      [createdUserIds]
    );
    const resIds = resRows.map((r) => r.id);
    const holdIds = resRows.map((r) => r.hold_id).filter(Boolean);

    if (resIds.length > 0) {
      await query('DELETE FROM audit_logs WHERE entity_id = ANY($1::uuid[])', [resIds]).catch(() => {});
      await query('DELETE FROM reservations WHERE id = ANY($1::uuid[])', [resIds]);
    }
    await query('DELETE FROM notifications WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await query('DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await query('DELETE FROM audit_logs WHERE actor_user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    if (holdIds.length > 0) {
      await query('DELETE FROM resource_holds WHERE id = ANY($1::uuid[])', [holdIds]);
    }
    await query('DELETE FROM unmet_demand_events WHERE student_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await query('DELETE FROM user_roles WHERE user_id = ANY($1::uuid[])', [createdUserIds]);
    await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
  }

  for (const [vehicleId, snap] of touchedVehicleSnapshots.entries()) {
    await query(
      `UPDATE vehicles
       SET status = $2,
           health = $3,
           battery_pct = $4,
           last_telemetry_at = $5
       WHERE id = $1`,
      [vehicleId, snap.status, snap.health, snap.battery_pct, snap.last_telemetry_at]
    );
  }
}

describe('P1.2 Concurrency & Hold Ownership Tests (§5.2, §5.3, UC03)', () => {
  let students = [];
  let vehicles = [];

  before(async () => {
    await clock.init();
    students = await createTestStudents(22);
    vehicles = await prepareBookableVehicles(5);
  });

  after(async () => {
    try {
      await cleanupTestArtifacts();
    } finally {
      await closePool();
    }
  });

  test('(1) 20 request song song cung 1 xe tu 20 sinh vien -> dung 1 thanh cong, 19 tra 409 VEHICLE_JUST_TAKEN', async () => {
    const targetVehicle = vehicles[0];
    const batch20 = students.slice(0, 20);

    const results = await Promise.allSettled(
      batch20.map((st) =>
        reservationService.createReservation({
          studentId: st.id,
          vehicleId: targetVehicle.id,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1, `Phai co dung 1 request thanh cong, thuc te=${fulfilled.length}`);
    assert.equal(rejected.length, 19, `Phai co dung 19 request bi chan, thuc te=${rejected.length}`);

    for (const r of rejected) {
      assert.equal(r.reason?.status, 409, `Loi phai la HTTP 409, thuc te=${r.reason?.status}; code=${r.reason?.code}; message=${r.reason?.message}`);
      assert.equal(
        r.reason?.code,
        'VEHICLE_JUST_TAKEN',
        `Ma loi phai la VEHICLE_JUST_TAKEN, thuc te=${r.reason?.code}`
      );
    }

    const { rows: activeHolds } = await query(
      "SELECT * FROM resource_holds WHERE resource_type = 'VEHICLE' AND resource_id = $1 AND status = 'ACTIVE'",
      [targetVehicle.id]
    );
    assert.equal(activeHolds.length, 1);

    const { rows: vehRows } = await query('SELECT status FROM vehicles WHERE id = $1', [
      targetVehicle.id,
    ]);
    assert.equal(vehRows[0].status, 'RESERVED');
  });

  test('(2) 1 sinh vien gui 2 request song song cho 2 xe khac nhau -> dung 1 thanh cong, 1 tra 409 ACTIVE_RESERVATION_EXISTS', async () => {
    const student = students[20];
    const vA = vehicles[1];
    const vB = vehicles[2];

    const results = await Promise.allSettled([
      reservationService.createReservation({ studentId: student.id, vehicleId: vA.id }),
      reservationService.createReservation({ studentId: student.id, vehicleId: vB.id }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1, 'Chi duoc phep dung 1 don thanh cong cho 1 sinh vien');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.status, 409);
    assert.equal(rejected[0].reason?.code, 'ACTIVE_RESERVATION_EXISTS');

    const winnerVehicleId = fulfilled[0].value.reservation.vehicle_id;
    const otherVehicleId = winnerVehicleId === vA.id ? vB.id : vA.id;

    const { rows: otherVeh } = await query('SELECT status FROM vehicles WHERE id = $1', [
      otherVehicleId,
    ]);
    assert.equal(otherVeh[0].status, 'AVAILABLE', 'Xe con lai phai van la AVAILABLE');
  });

  test('(3) Het han (expireIfDue) vs bat dau check-in (startCheckIn) chay song song -> ket qua nhat quan + grace 3 phut (1 lan)', async () => {
    const student = students[21];
    const targetVehicle = vehicles[3];

    const created = await reservationService.createReservation({
      studentId: student.id,
      vehicleId: targetVehicle.id,
    });
    const resId = created.reservation.id;
    const now = clock.now();

    await query('UPDATE reservations SET expires_at = $2 WHERE id = $1', [
      resId,
      new Date(now.getTime() - 1000),
    ]);

    const [expRes, chkRes] = await Promise.allSettled([
      reservationService.expireIfDue(resId),
      reservationService.startCheckIn({ reservationId: resId, studentId: student.id }),
    ]);

    const { rows: resRows } = await query('SELECT * FROM reservations WHERE id = $1', [resId]);
    const { rows: holdRows } = await query('SELECT * FROM resource_holds WHERE id = $1', [
      created.reservation.hold_id,
    ]);
    const { rows: vehRows } = await query('SELECT status FROM vehicles WHERE id = $1', [
      targetVehicle.id,
    ]);

    const finalRes = resRows[0];
    const finalHold = holdRows[0];
    const finalVeh = vehRows[0];

    if (finalRes.status === 'EXPIRED') {
      assert.equal(finalHold.status, 'EXPIRED');
      assert.equal(finalVeh.status, 'AVAILABLE');
      assert.equal(chkRes.status, 'rejected');
    } else {
      assert.equal(finalRes.status, 'PENDING');
      assert.ok(finalRes.check_in_started_at, 'check_in_started_at phai duoc ghi');
      assert.equal(finalHold.status, 'ACTIVE');
      assert.equal(finalVeh.status, 'RESERVED');
      assert.equal(chkRes.status, 'fulfilled');
    }
    assert.equal(expRes.status, 'fulfilled');

    await query('UPDATE vehicles SET status = $2, battery_pct = 85, last_telemetry_at = $3 WHERE id = $1', [
      vehicles[4].id,
      'AVAILABLE',
      now,
    ]);
    if (finalRes.status === 'PENDING') {
      await reservationService.cancelReservation({ reservationId: resId, studentId: student.id });
    }

    const graceCreated = await reservationService.createReservation({
      studentId: student.id,
      vehicleId: vehicles[4].id,
    });
    const gId = graceCreated.reservation.id;

    await reservationService.startCheckIn({ reservationId: gId, studentId: student.id });
    await query('UPDATE reservations SET expires_at = $2 WHERE id = $1', [
      gId,
      new Date(now.getTime() - 1000),
    ]);
    const firstExpire = await reservationService.expireIfDue(gId);
    assert.equal(firstExpire.action, 'GRACE_EXTENDED');
    assert.equal(firstExpire.reservation.grace_extended, true);
    assert.equal(firstExpire.reservation.status, 'PENDING');

    await query('UPDATE reservations SET expires_at = $2 WHERE id = $1', [
      gId,
      new Date(now.getTime() - 1000),
    ]);
    const secondExpire = await reservationService.expireIfDue(gId);
    assert.equal(secondExpire.action, 'EXPIRED');
    assert.equal(secondExpire.reservation.status, 'EXPIRED');
    assert.equal(secondExpire.vehicle_released, true);

    const { rows: v4After } = await query('SELECT status FROM vehicles WHERE id = $1', [
      vehicles[4].id,
    ]);
    assert.equal(v4After[0].status, 'AVAILABLE');
  });

  test('(4) Release hold sai chu khong giai phong hold va khong doi trang thai xe', async () => {
    const student = students[21];
    const targetVehicle = vehicles[4];

    const created = await reservationService.createReservation({
      studentId: student.id,
      vehicleId: targetVehicle.id,
    });
    const holdId = created.reservation.hold_id;
    const wrongOwnerId = crypto.randomUUID();

    const wrongResult = await withTransaction(async (tx) => {
      const res = await holds.release(
        holdId,
        { ownerType: 'RESERVATION', ownerId: wrongOwnerId },
        tx
      );
      return res;
    });

    assert.equal(wrongResult.released, false);
    assert.equal(wrongResult.reason, 'OWNER_MISMATCH');

    const { rows: holdRows } = await query('SELECT status FROM resource_holds WHERE id = $1', [
      holdId,
    ]);
    assert.equal(holdRows[0].status, 'ACTIVE', 'Hold phai van la ACTIVE khi sai chu');

    const { rows: vehRows } = await query('SELECT status FROM vehicles WHERE id = $1', [
      targetVehicle.id,
    ]);
    assert.equal(vehRows[0].status, 'RESERVED', 'Xe phai van la RESERVED khi sai chu');
  });
});