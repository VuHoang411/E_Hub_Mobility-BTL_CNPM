import bcrypt from 'bcryptjs';
import { clock } from '../../core/clock.js';
import { query } from '../../core/db.js';
import { conflict } from '../../core/errors.js';
import * as fleetRepo from '../fleet/repo.js';
import * as fleetService from '../fleet/service.js';
import * as reservationService from '../reservation/service.js';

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

async function ensure20SimulatorStudents() {
  const { rows: roleRows } = await query(
    "SELECT id FROM roles WHERE code = 'STUDENT' LIMIT 1"
  );
  if (roleRows.length === 0) {
    throw conflict('MISSING_STUDENT_ROLE', 'Không tìm thấy vai trò STUDENT trong CSDL.');
  }
  const studentRoleId = roleRows[0].id;
  const [userCols, userRoleCols] = await Promise.all([
    getTableColumnSet('users'),
    getTableColumnSet('user_roles'),
  ]);
  const passwordHash = await bcrypt.hash('Demo@123', 6);
  const now = clock.now();

  const students = [];
  for (let i = 1; i <= 20; i += 1) {
    const username = `sim_student_${String(i).padStart(2, '0')}`;
    const fullName = `Sinh viên mô phỏng #${i}`;

    const cols = ['username', 'full_name', 'password_hash', 'status'];
    const vals = [username, fullName, passwordHash, 'ACTIVE'];
    const updateSets = ["status = 'ACTIVE'"];

    if (userCols.has('email')) {
      cols.push('email');
      vals.push(`${username}@sim.hcmut.edu.vn`);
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
    const user = rows[0];

    const urCols = ['user_id', 'role_id'];
    const urVals = [user.id, studentRoleId];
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

    const { rows: oldPending } = await query(
      "SELECT id FROM reservations WHERE student_id = $1 AND status = 'PENDING'",
      [user.id]
    );
    for (const r of oldPending) {
      await reservationService
        .cancelReservation({ reservationId: r.id, studentId: user.id, reason: 'SIMULATOR_RESET' })
        .catch(() => {});
    }

    students.push(user);
  }

  return students;
}

/**
 * Kich ban §9 (P1.2): "Tai dong thoi: 20 request cung 1 xe".
 */
export async function runConcurrent20SameVehicle({ vehicleId = null } = {}) {
  const now = clock.now();
  const thresholds = await fleetService.getFleetThresholds();
  const bookableCond = await fleetRepo.getBookableSqlCondition({
    vehicleAlias: 'v',
    hubAlias: 'h',
    nowParam: '$1',
    minBatteryParam: '$2',
    freshMinutesParam: '$3',
  });

  let targetVehicle = null;
  if (vehicleId) {
    const { rows } = await query(
      `SELECT v.id, v.code, v.hub_id, h.code AS hub_code
       FROM vehicles v
       JOIN hubs h ON h.id = v.hub_id
       WHERE v.id = $4 AND v.ownership = 'SHARED' AND ${bookableCond}`,
      [now, thresholds.minBatteryPct, thresholds.freshMinutes, vehicleId]
    );
    targetVehicle = rows[0] || null;
  } else {
    const { rows } = await query(
      `SELECT v.id, v.code, v.hub_id, h.code AS hub_code
       FROM vehicles v
       JOIN hubs h ON h.id = v.hub_id
       WHERE v.ownership = 'SHARED' AND ${bookableCond}
       ORDER BY (h.code = 'HUB_METRO') DESC, v.battery_pct DESC, v.code ASC
       LIMIT 1`,
      [now, thresholds.minBatteryPct, thresholds.freshMinutes]
    );
    targetVehicle = rows[0] || null;
  }

  if (!targetVehicle) {
    throw conflict(
      'NO_BOOKABLE_VEHICLE_FOR_SCENARIO',
      'Hiện không có xe nào sẵn sàng đặt (bookable) để chạy kịch bản 20 request đồng thời.',
      'Hãy bấm "Reset về seed" hoặc kiểm tra đồng hồ demo không bị lệch quá 5 phút so với telemetry.'
    );
  }

  const students = await ensure20SimulatorStudents();
  const startedAt = Date.now();

  const settled = await Promise.allSettled(
    students.map((st) =>
      reservationService.createReservation({
        studentId: st.id,
        vehicleId: targetVehicle.id,
      })
    )
  );

  const elapsedMs = Date.now() - startedAt;

  let succeeded = 0;
  let conflicts409 = 0;
  let otherErrors = 0;
  let winner = null;
  let sampleConflict = null;

  settled.forEach((item, idx) => {
    if (item.status === 'fulfilled') {
      succeeded += 1;
      winner = {
        username: students[idx].username,
        reservation_id: item.value.reservation.id,
        reservation_code: item.value.reservation.code,
      };
    } else {
      const err = item.reason;
      if (err?.status === 409 && err?.code === 'VEHICLE_JUST_TAKEN') {
        conflicts409 += 1;
        if (!sampleConflict) {
          sampleConflict = {
            code: err.code,
            message: err.message,
            alternatives_count: err.extra?.alternatives?.length ?? 0,
          };
        }
      } else {
        otherErrors += 1;
      }
    }
  });

  return {
    scenario: 'concurrent-20-same-vehicle',
    passed: succeeded === 1 && conflicts409 === 19 && otherErrors === 0,
    target_vehicle: targetVehicle,
    total_requests: 20,
    succeeded,
    conflicts_409: conflicts409,
    other_errors: otherErrors,
    elapsed_ms: elapsedMs,
    winner,
    sample_conflict: sampleConflict,
  };
}