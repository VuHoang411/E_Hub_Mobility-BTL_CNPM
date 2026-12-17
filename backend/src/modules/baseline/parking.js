import crypto from 'node:crypto';
import { audit } from '../../core/audit.js';
import { clock } from '../../core/clock.js';
import { query, withTransaction } from '../../core/db.js';
import { badRequest, conflict, notFound } from '../../core/errors.js';
import { holds } from '../../core/holds.js';
import { notify } from '../../core/notify.js';
import { getSetting } from '../../core/settings.js';
import { transition } from '../../core/stateMachine.js';

function parseDate(value, field) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) {
    throw badRequest('INVALID_PARKING_WINDOW', `Thời điểm ${field} không hợp lệ.`);
  }
  return date;
}

async function expireDueBookings(tx, now) {
  const { rows } = await tx.query(
    `SELECT id, user_id, hold_id, status
     FROM parking_bookings
     WHERE status = 'BOOKED' AND end_at <= $1
     ORDER BY end_at, id`,
    [now]
  );

  for (const candidate of rows) {
    await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [candidate.user_id]);
    const locked = await tx.query(
      `SELECT id, user_id, hold_id, status
       FROM parking_bookings
       WHERE id = $1 AND status = 'BOOKED' AND end_at <= $2
       FOR UPDATE`,
      [candidate.id, now]
    );
    const booking = locked.rows[0];
    if (!booking) continue;
    const nextStatus = transition('PARKING_BOOKING', booking.status, 'NO_SHOW');
    await tx.query('UPDATE parking_bookings SET status = $2 WHERE id = $1', [booking.id, nextStatus]);
    await holds.release(booking.hold_id, {
      ownerType: 'PARKING_BOOKING',
      ownerId: booking.id,
      targetStatus: 'EXPIRED',
    }, tx);

    const user = await tx.query('SELECT no_show_strikes FROM users WHERE id = $1 FOR UPDATE', [booking.user_id]);
    if (!user.rows[0]) continue;
    const strikes = Number(user.rows[0].no_show_strikes) + 1;
    const blockedUntil = strikes >= 3 ? new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) : null;
    await tx.query(
      `UPDATE users
       SET no_show_strikes = $2,
           booking_blocked_until = CASE WHEN $3::timestamptz IS NULL THEN booking_blocked_until ELSE $3 END
       WHERE id = $1`,
      [booking.user_id, strikes, blockedUntil]
    );
    await notify(
      booking.user_id,
      'PARKING_NO_SHOW',
      'Lịch đỗ xe quá hạn',
      strikes >= 3 ? 'Bạn đã có 3 lần không đến; quyền đặt chỗ bị tạm khóa 7 ngày demo.' : 'Lịch đỗ xe đã chuyển thành không đến và được ghi nhận một lần.',
      { type: 'PARKING_BOOKING', id: booking.id },
      tx
    );
  }
}

export async function listParkingWorkspace(userId) {
  return withTransaction(async (tx) => {
    const now = clock.now();
    await expireDueBookings(tx, now);
    const [user, vehicles, trips, hubs, bookings] = await Promise.all([
      tx.query('SELECT no_show_strikes, booking_blocked_until FROM users WHERE id = $1', [userId]),
      tx.query(
        `SELECT v.id, v.code, v.type, v.status, v.health, v.battery_pct, v.hub_id,
                h.code AS hub_code, h.name AS hub_name, s.code AS slot_code
         FROM vehicles v
         LEFT JOIN hubs h ON h.id = v.hub_id
         LEFT JOIN parking_slots s ON s.id = v.slot_id
         WHERE v.ownership = 'PERSONAL' AND v.owner_id = $1
         ORDER BY v.code`,
        [userId]
      ),
      tx.query(
        `SELECT t.id AS trip_id, t.vehicle_id, v.code AS vehicle_code, h.code AS from_hub_code,
                t.started_at
         FROM trips t
         JOIN vehicles v ON v.id = t.vehicle_id
         JOIN hubs h ON h.id = t.from_hub_id
         WHERE t.student_id = $1 AND t.status = 'IN_PROGRESS'
         ORDER BY t.started_at DESC`,
        [userId]
      ),
      tx.query(
        `SELECT h.id, h.code, h.name, hc.total_slots,
                count(s.id) FILTER (WHERE s.status = 'FREE' AND s.is_active)::int AS free_slots
         FROM hubs h
         LEFT JOIN hub_configs hc ON hc.hub_id = h.id AND hc.is_active = true
         LEFT JOIN parking_slots s ON s.hub_id = h.id
         WHERE h.is_active = true
         GROUP BY h.id, hc.total_slots
         ORDER BY h.code`
      ),
      tx.query(
        `SELECT pb.*, v.code AS vehicle_code, h.code AS hub_code, h.name AS hub_name,
                s.code AS slot_code
         FROM parking_bookings pb
         JOIN vehicles v ON v.id = pb.vehicle_id
         JOIN hubs h ON h.id = pb.hub_id
         JOIN parking_slots s ON s.id = pb.slot_id
         WHERE pb.user_id = $1
         ORDER BY pb.start_at DESC
         LIMIT 50`,
        [userId]
      ),
    ]);
    return {
      items: bookings.rows,
      vehicles: vehicles.rows,
      trips: trips.rows,
      hubs: hubs.rows,
      account: user.rows[0] || null,
      now: now.toISOString(),
    };
  });
}

export async function createParkingBooking({ userId, mode: rawMode, vehicleId, tripId, hubId, startAt, endAt }) {
  const mode = String(rawMode || 'PERSONAL').toUpperCase();
  if (!['TRIP', 'PERSONAL'].includes(mode)) {
    throw badRequest('INVALID_PARKING_MODE', 'Chỉ hỗ trợ TRIP hoặc PERSONAL.');
  }
  if (!hubId) throw badRequest('MISSING_HUB_ID', 'Vui lòng chọn Hub cần đặt chỗ đỗ.');

  const now = clock.now();
  const start = mode === 'TRIP' ? now : (startAt ? parseDate(startAt, 'bắt đầu') : now);
  let end;
  if (mode === 'TRIP') {
    const duration = Number(await getSetting('trip.parking_hold_minutes', 30));
    end = new Date(now.getTime() + duration * 60_000);
  } else {
    end = endAt ? parseDate(endAt, 'kết thúc') : new Date(start.getTime() + 30 * 60_000);
  }
  if (start < now || end <= start) {
    throw badRequest('INVALID_PARKING_WINDOW', 'Khung giờ phải bắt đầu từ hiện tại trở đi và thời điểm kết thúc phải sau thời điểm bắt đầu.');
  }

  return withTransaction(async (tx) => {
    const userResult = await tx.query('SELECT no_show_strikes, booking_blocked_until FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!userResult.rows[0]) throw notFound('USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
    if (userResult.rows[0].booking_blocked_until && new Date(userResult.rows[0].booking_blocked_until) > now) {
      throw conflict('BOOKING_TEMPORARILY_BLOCKED', 'Tài khoản đang bị tạm khóa quyền đặt chỗ do không đến nhận lịch.', 'Chờ hết thời hạn khóa theo đồng hồ demo hoặc liên hệ quản lý.');
    }

    let selectedVehicleId = vehicleId;
    if (mode === 'TRIP') {
      if (!tripId) throw badRequest('MISSING_TRIP_ID', 'Hãy chọn chuyến đang diễn ra để đặt ô trả xe.');
      const trip = await tx.query(
        `SELECT vehicle_id FROM trips
         WHERE id = $1 AND student_id = $2 AND status = 'IN_PROGRESS'
         FOR UPDATE`,
        [tripId, userId]
      );
      if (!trip.rows[0]) throw conflict('ACTIVE_TRIP_NOT_FOUND', 'Không tìm thấy chuyến đang diễn ra thuộc tài khoản của bạn.');
      selectedVehicleId = trip.rows[0].vehicle_id;
    }
    if (!selectedVehicleId) throw badRequest('MISSING_VEHICLE_ID', 'Hãy chọn xe cần đăng ký đỗ.');

    const vehicleResult = await tx.query('SELECT * FROM vehicles WHERE id = $1 FOR UPDATE', [selectedVehicleId]);
    const vehicle = vehicleResult.rows[0];
    if (!vehicle) throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy xe đã chọn.');
    if (mode === 'PERSONAL' && (vehicle.ownership !== 'PERSONAL' || vehicle.owner_id !== userId)) {
      throw badRequest('VEHICLE_NOT_OWNED', 'Chỉ có thể đăng ký đỗ xe cá nhân thuộc tài khoản của bạn.');
    }
    if (mode === 'TRIP' && vehicle.status !== 'IN_USE') {
      throw conflict('TRIP_VEHICLE_NOT_IN_USE', 'Xe của chuyến đã chọn không còn đang được sử dụng.');
    }

    const existing = await tx.query(
      `SELECT 1 FROM parking_bookings
       WHERE vehicle_id = $1 AND status IN ('BOOKED', 'CHECKED_IN')
         AND tstzrange(start_at, end_at, '[)') && tstzrange($2, $3, '[)')
       LIMIT 1`,
      [vehicle.id, start, end]
    );
    if (existing.rows.length) throw conflict('VEHICLE_ALREADY_BOOKED', 'Xe đã có lịch đỗ trùng thời gian.');

    const hubResult = await tx.query('SELECT id FROM hubs WHERE id = $1 AND is_active = true', [hubId]);
    if (!hubResult.rows[0]) throw notFound('HUB_NOT_FOUND', 'Không tìm thấy Hub đang hoạt động.');
    const slotResult = await tx.query(
      `SELECT s.* FROM parking_slots s
       WHERE s.hub_id = $1 AND s.status = 'FREE' AND s.is_active = true
         AND NOT EXISTS (
           SELECT 1 FROM resource_holds rh
           WHERE rh.resource_type = 'SLOT' AND rh.resource_id = s.id AND rh.status = 'ACTIVE'
             AND (rh.expires_at IS NULL OR rh.expires_at > $4)
             AND tstzrange(rh.start_at, rh.end_at, '[)') && tstzrange($2, $3, '[)')
         )
       ORDER BY s.code
       FOR UPDATE OF s SKIP LOCKED
       LIMIT 1`,
      [hubId, start, end, now]
    );
    const slot = slotResult.rows[0];
    if (!slot) throw conflict('HUB_FULL', 'Hub không còn ô đỗ khả dụng trong khung giờ.', 'Chọn Hub lân cận còn chỗ hoặc khung giờ khác.');

    const bookingId = crypto.randomUUID();
    const hold = await holds.acquire({
      resourceType: 'SLOT', resourceId: slot.id, ownerType: 'PARKING_BOOKING', ownerId: bookingId,
      start, end, expiresAt: end,
    }, tx);
    const { rows } = await tx.query(
      `INSERT INTO parking_bookings
         (id, user_id, vehicle_id, hub_id, slot_id, hold_id, mode, start_at, end_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'BOOKED')
       RETURNING *`,
      [bookingId, userId, vehicle.id, hubId, slot.id, hold.id, mode, start, end]
    );
    await notify(userId, 'PARKING_BOOKED', 'Đã đặt ô đỗ', `Đặt ô ${slot.code} tại Hub thành công.`, { type: 'PARKING_BOOKING', id: bookingId }, tx);
    return { booking: { ...rows[0], vehicle_code: vehicle.code, slot_code: slot.code } };
  });
}

export async function cancelParkingBooking({ userId, bookingId }) {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `SELECT * FROM parking_bookings WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [bookingId, userId]
    );
    const booking = rows[0];
    if (!booking) throw notFound('PARKING_BOOKING_NOT_FOUND', 'Không tìm thấy lịch đỗ của bạn.');
    if (booking.status !== 'BOOKED') throw conflict('PARKING_BOOKING_NOT_CANCELLABLE', 'Chỉ có thể hủy lịch đang ở trạng thái đã đặt.');
    const status = transition('PARKING_BOOKING', booking.status, 'CANCELLED');
    await tx.query('UPDATE parking_bookings SET status = $2 WHERE id = $1', [booking.id, status]);
    await holds.release(booking.hold_id, { ownerType: 'PARKING_BOOKING', ownerId: booking.id }, tx);
    await notify(userId, 'PARKING_CANCELLED', 'Đã hủy lịch đỗ', 'Lịch đỗ xe đã được hủy.', { type: 'PARKING_BOOKING', id: booking.id }, tx);
    return { ok: true, status };
  });
}

export async function checkInParkingBooking({ userId, bookingId }) {
  return withTransaction(async (tx) => {
    const now = clock.now();
    await expireDueBookings(tx, now);
    const candidateResult = await tx.query(
      `SELECT pb.*, v.code AS vehicle_code FROM parking_bookings pb
       JOIN vehicles v ON v.id = pb.vehicle_id
       WHERE pb.id = $1 AND pb.user_id = $2`,
      [bookingId, userId]
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) throw notFound('PARKING_BOOKING_NOT_FOUND', 'Không tìm thấy lịch đỗ của bạn.');
    await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const lockedBooking = await tx.query(
      `SELECT pb.*, v.code AS vehicle_code FROM parking_bookings pb
       JOIN vehicles v ON v.id = pb.vehicle_id
       WHERE pb.id = $1 AND pb.user_id = $2 FOR UPDATE OF pb`,
      [bookingId, userId]
    );
    const booking = lockedBooking.rows[0];
    if (!booking) throw notFound('PARKING_BOOKING_NOT_FOUND', 'Không tìm thấy lịch đỗ của bạn.');
    if (booking.mode !== 'PERSONAL') throw conflict('TRIP_BOOKING_USES_RETURN_FLOW', 'Lịch TRIP được xác nhận khi trả xe từ màn hình chuyến đi.');
    if (booking.status !== 'BOOKED') throw conflict('PARKING_BOOKING_NOT_CHECKINABLE', 'Lịch đỗ không còn ở trạng thái có thể check-in.');
    if (now < new Date(booking.start_at) || now >= new Date(booking.end_at)) {
      throw conflict('OUTSIDE_CHECKIN_WINDOW', 'Chỉ check-in trong khung giờ đã đặt và trước khi lịch hết hạn.');
    }

    const vehicleResult = await tx.query('SELECT * FROM vehicles WHERE id = $1 FOR UPDATE', [booking.vehicle_id]);
    const vehicle = vehicleResult.rows[0];
    const targetResult = await tx.query('SELECT * FROM parking_slots WHERE id = $1 FOR UPDATE', [booking.slot_id]);
    const target = targetResult.rows[0];
    if (!vehicle || !target || target.status !== 'FREE') {
      throw conflict('PARKING_RESOURCE_CHANGED', 'Xe hoặc ô đỗ vừa thay đổi; hãy làm mới và chọn lịch còn hiệu lực.');
    }

    if (vehicle.slot_id && vehicle.slot_id !== target.id) {
      const oldResult = await tx.query('SELECT * FROM parking_slots WHERE id = $1 FOR UPDATE', [vehicle.slot_id]);
      const oldSlot = oldResult.rows[0];
      if (oldSlot?.current_vehicle_id === vehicle.id && oldSlot.status === 'OCCUPIED') {
        transition('SLOT', oldSlot.status, 'FREE');
        await tx.query("UPDATE parking_slots SET status = 'FREE', current_vehicle_id = NULL WHERE id = $1", [oldSlot.id]);
      }
    }
    transition('SLOT', target.status, 'OCCUPIED');
    await tx.query("UPDATE parking_slots SET status = 'OCCUPIED', current_vehicle_id = $2 WHERE id = $1", [target.id, vehicle.id]);
    await tx.query(
      `UPDATE vehicles SET hub_id = $2, slot_id = $3, lat = h.lat, lng = h.lng
       FROM hubs h WHERE vehicles.id = $1 AND h.id = $2`,
      [vehicle.id, booking.hub_id, target.id]
    );
    const status = transition('PARKING_BOOKING', booking.status, 'CHECKED_IN');
    await tx.query('UPDATE parking_bookings SET status = $2 WHERE id = $1', [booking.id, status]);
    await holds.consume(booking.hold_id, { ownerType: 'PARKING_BOOKING', ownerId: booking.id }, tx);
    await notify(userId, 'PARKING_CHECKED_IN', 'Đã nhận ô đỗ', `Xe ${vehicle.code} đã được ghi nhận tại ô đỗ.`, { type: 'PARKING_BOOKING', id: booking.id }, tx);
    return { booking: { ...booking, status } };
  });
}

export async function completeParkingBooking({ userId, bookingId }) {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `SELECT pb.*, v.slot_id AS vehicle_slot_id FROM parking_bookings pb
       JOIN vehicles v ON v.id = pb.vehicle_id
       WHERE pb.id = $1 AND pb.user_id = $2 FOR UPDATE OF pb, v`,
      [bookingId, userId]
    );
    const booking = rows[0];
    if (!booking) throw notFound('PARKING_BOOKING_NOT_FOUND', 'Không tìm thấy lịch đỗ của bạn.');
    if (booking.mode !== 'PERSONAL' || booking.status !== 'CHECKED_IN') {
      throw conflict('PARKING_BOOKING_NOT_COMPLETABLE', 'Chỉ có thể rời chỗ đỗ của lịch cá nhân đã check-in.');
    }
    const slotResult = await tx.query('SELECT * FROM parking_slots WHERE id = $1 FOR UPDATE', [booking.slot_id]);
    const slot = slotResult.rows[0];
    if (slot?.current_vehicle_id === booking.vehicle_id && slot.status === 'OCCUPIED') {
      transition('SLOT', slot.status, 'FREE');
      await tx.query("UPDATE parking_slots SET status = 'FREE', current_vehicle_id = NULL WHERE id = $1", [slot.id]);
    }
    await tx.query('UPDATE vehicles SET hub_id = NULL, slot_id = NULL WHERE id = $1', [booking.vehicle_id]);
    const status = transition('PARKING_BOOKING', booking.status, 'COMPLETED');
    await tx.query('UPDATE parking_bookings SET status = $2 WHERE id = $1', [booking.id, status]);
    await notify(userId, 'PARKING_COMPLETED', 'Đã rời ô đỗ', 'Lịch đỗ xe đã hoàn tất và ô được giải phóng.', { type: 'PARKING_BOOKING', id: booking.id }, tx);
    return { ok: true, status };
  });
}

export const parkingService = {
  listParkingWorkspace,
  createParkingBooking,
  cancelParkingBooking,
  checkInParkingBooking,
  completeParkingBooking,
};
