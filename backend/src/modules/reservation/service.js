import crypto from 'node:crypto';
import { audit } from '../../core/audit.js';
import { clock } from '../../core/clock.js';
import { query, withTransaction } from '../../core/db.js';
import { badRequest, conflict, forbidden, notFound } from '../../core/errors.js';
import { holds } from '../../core/holds.js';
import { getSetting, getSettingsMap } from '../../core/settings.js';
import { transition } from '../../core/stateMachine.js';
import * as fleetService from '../fleet/service.js';
import * as operationsService from '../operations/service.js';
import * as repo from './repo.js';
import { isDemoMode, demoStore } from '../../core/demoStore.js';
import { notify } from '../../core/notify.js';

const DEFAULT_HOLD_MINUTES = 15;
const DEFAULT_GRACE_MINUTES = 3;
const DEFAULT_MANUAL_EXTEND_MINUTES = 10;

let expiryIntervalHandle = null;
let sweepInFlight = false;

function generateReservationCode(now) {
  const shifted = new Date(now.getTime() + 7 * 3600 * 1000);
  const ymd = shifted.toISOString().slice(0, 10).replaceAll('-', '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `RSV-${ymd}-${rand}`;
}

function isStudentAccountActive(user) {
  if (!user) return false;
  if (user.is_active === false) return false;
  if (user.status && String(user.status).toUpperCase() !== 'ACTIVE') return false;
  return true;
}

function classifyPgUniqueConflict(err) {
  const constraint = String(err?.constraint || '').toLowerCase();
  const detail = String(err?.detail || '').toLowerCase();
  const table = String(err?.table || '').toLowerCase();

  if (
    table === 'reservations' ||
    constraint.includes('student') ||
    constraint.includes('reservation') ||
    detail.includes('student_id')
  ) {
    return 'ACTIVE_RESERVATION_EXISTS';
  }
  return 'VEHICLE_JUST_TAKEN';
}

async function handleVehicleJustTaken({ studentId, vehicleId, hubId, hubLat, hubLng, vehicleType, now }) {
  const alternatives = await fleetService.listAlternativeBookableVehicles({
    hubId,
    excludeVehicleId: vehicleId,
    now,
    limit: 5,
  });

  if (alternatives.length === 0) {
    await fleetService.recordUnmetDemand({
      ts: now,
      studentId,
      hubId: hubId || null,
      lat: hubLat !== undefined && hubLat !== null ? Number(hubLat) : null,
      lng: hubLng !== undefined && hubLng !== null ? Number(hubLng) : null,
      vehicleType: vehicleType || null,
      reason: 'BOOKING_FAILED',
    });
  }

  throw conflict(
    'VEHICLE_JUST_TAKEN',
    'Xe vừa có người khác đặt giữ chỗ.',
    alternatives.length > 0
      ? 'Chọn một xe sẵn sàng khác tại cùng Hub bên dưới.'
      : 'Hub này hiện không còn xe sẵn sàng khác; hệ thống đã ghi nhận nhu cầu.',
    {
      alternatives,
      unmet_demand_recorded: alternatives.length === 0,
    }
  );
}

/**
 * Ham het han dung chung cho (a) truy cap luoi va (b) tick 30s.
 * - Khoa dong reservation (FOR UPDATE) + kiem tra status PENDING.
 * - Neu check_in_started_at != null va chua gia han grace -> +3 phut (1 lan).
 * - Nguoc lai -> EXPIRED, release hold DUNG CHU, xe ve AVAILABLE neu va chi neu hold cua don nay dang ACTIVE.
 */
export async function expireIfDue(reservationId) {
  if (!reservationId) {
    return { action: 'NOOP', reservation: null };
  }

  const graceMinutes = Number(await getSetting('booking.grace_minutes', DEFAULT_GRACE_MINUTES)) || DEFAULT_GRACE_MINUTES;

  return withTransaction(async (tx) => {
    const reservation = await repo.findReservationById(reservationId, { forUpdate: true }, tx);
    if (!reservation) {
      return { action: 'NOT_FOUND', reservation: null };
    }
    if (reservation.status !== 'PENDING') {
      return { action: 'NOOP', reservation };
    }

    const now = clock.now();
    const expiresAt = new Date(reservation.expires_at);
    if (expiresAt.getTime() > now.getTime()) {
      return { action: 'NOT_DUE', reservation };
    }

    // Truong hop dang check-in va chua dung luot grace 3 phut
    if (reservation.check_in_started_at && !reservation.grace_extended) {
      const nextExpiresAt = new Date(now.getTime() + graceMinutes * 60 * 1000);
      const updated = await repo.updateReservationGraceExtend(
        { id: reservation.id, expiresAt: nextExpiresAt },
        tx
      );

      if (reservation.hold_id) {
        await holds.extendExpiry(
          reservation.hold_id,
          {
            ownerType: 'RESERVATION',
            ownerId: reservation.id,
            expiresAt: nextExpiresAt,
          },
          tx
        );
      }

      await repo.insertNotificationInTx(
        {
          userId: reservation.student_id,
          type: 'RESERVATION_GRACE',
          title: `Gia hạn tự động +${graceMinutes} phút nhận xe`,
          body: `Đơn ${reservation.code} đang làm thủ tục nhận xe nên được cộng thêm ${graceMinutes} phút (1 lần duy nhất).`,
          refType: 'RESERVATION',
          refId: reservation.id,
          createdAt: now,
        },
        tx
      );

      await audit.write(
        {
          actorId: reservation.student_id,
          action: 'RESERVATION_GRACE_EXTENDED',
          entityType: 'RESERVATION',
          entityId: reservation.id,
          before: { expires_at: reservation.expires_at, grace_extended: false },
          after: { expires_at: updated.expires_at, grace_extended: true },
          note: `Gia han grace +${graceMinutes} phut khi dang check-in`,
        },
        tx
      );

      return { action: 'GRACE_EXTENDED', reservation: updated };
    }

    // Het han that su -> khoa xe, chuyen EXPIRED, release hold dung chu
    const nextStatus = transition('RESERVATION', reservation.status, 'EXPIRED');
    const updatedReservation = await repo.updateReservationStatus(
      {
        id: reservation.id,
        status: nextStatus,
        cancelReason: 'EXPIRED',
        completedAt: now,
      },
      tx
    );

    const holdResult = await holds.release(
      reservation.hold_id,
      {
        ownerType: 'RESERVATION',
        ownerId: reservation.id,
        targetStatus: 'EXPIRED',
      },
      tx
    );

    let vehicleReleased = false;
    // Xe ve AVAILABLE neu va chi neu hold cua don nay dang ACTIVE (holdResult.released === true)
    if (holdResult.released) {
      const { vehicle } = await fleetService.lockVehicleAndSlotForBooking(
        reservation.vehicle_id,
        now,
        tx
      );
      if (vehicle && vehicle.status === 'RESERVED') {
        await fleetService.transitionVehicleStatus(vehicle.id, 'AVAILABLE', tx);
        vehicleReleased = true;
      }
    }

    await repo.insertNotificationInTx(
      {
        userId: reservation.student_id,
        type: 'RESERVATION_EXPIRED',
        title: `Đơn đặt xe ${reservation.code} đã hết hạn`,
        body: 'Hết thời gian giữ chỗ nên hệ thống đã tự động giải phóng phương tiện.',
        refType: 'RESERVATION',
        refId: reservation.id,
        createdAt: now,
      },
      tx
    );

    await audit.write(
      {
        actorId: null,
        action: 'RESERVATION_EXPIRED',
        entityType: 'RESERVATION',
        entityId: reservation.id,
        before: { status: 'PENDING' },
        after: {
          status: 'EXPIRED',
          hold_released: holdResult.released,
          vehicle_released: vehicleReleased,
        },
        note: 'Tu dong het han don dat xe qua han',
      },
      tx
    );

    return {
      action: 'EXPIRED',
      reservation: updatedReservation,
      hold_released: holdResult.released,
      vehicle_released: vehicleReleased,
    };
  });
}

export async function sweepExpiredReservations({ studentId = null, vehicleId = null, limit = 50 } = {}) {
  const now = clock.now();
  const dueIds = await repo.listDuePendingReservationIds({ now, studentId, vehicleId, limit });
  const results = [];
  for (const id of dueIds) {
    try {
      const r = await expireIfDue(id);
      results.push({ id, action: r.action });
    } catch (err) {
      console.error('[reservation.sweep] Loi khi xu ly het han don:', id, err.message);
    }
  }
  return results;
}

export function startReservationExpiryWorker({ intervalMs = 30_000 } = {}) {
  if (expiryIntervalHandle) return expiryIntervalHandle;

  expiryIntervalHandle = setInterval(async () => {
    if (sweepInFlight) return;
    sweepInFlight = true;
    try {
      await sweepExpiredReservations({ limit: 50 });
    } catch (err) {
      console.error('[reservation.tick] Loi sweep het han:', err.message);
    } finally {
      sweepInFlight = false;
    }
  }, intervalMs);

  return expiryIntervalHandle;
}

export function stopReservationExpiryWorker() {
  if (expiryIntervalHandle) {
    clearInterval(expiryIntervalHandle);
    expiryIntervalHandle = null;
  }
}

/**
 * UC03: POST /api/reservations { vehicleId, hubId? }
 * Mot transaction theo §5.2: khoa user -> vehicle -> slot.
 */
export async function createReservation({ studentId, vehicleId, hubId = null }) {
  if (!studentId) {
    throw badRequest('MISSING_STUDENT_ID', 'Thiếu thông tin tài khoản sinh viên.');
  }
  if (!vehicleId) {
    throw badRequest('MISSING_VEHICLE_ID', 'Vui lòng chọn phương tiện cần đặt.');
  }

  if (isDemoMode()) {
    const existing=[...demoStore.reservations.values()].find(r=>r.student_id===studentId&&['PENDING','ACTIVE'].includes(r.status));
    if(existing) throw conflict('ACTIVE_RESERVATION_EXISTS','Sinh viên đã có một đơn/chuyến đang hiệu lực.','Hủy hoặc hoàn tất đơn hiện tại trước khi đặt xe mới.');
    const v=demoStore.vehicles.find(x=>x.id===vehicleId);
    if(!v||!fleetService.isBookable(v,clock.now())) throw conflict('VEHICLE_JUST_TAKEN','Xe vừa có người khác giữ chỗ hoặc hiện không khả dụng.','Chọn xe sẵn sàng khác tại Hub.');
    const now=clock.now(); const holdId=demoStore.id('hold');
    const reservation={id:demoStore.id('reservation'),code:`RSV-${now.toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,student_id:studentId,vehicle_id:v.id,hub_id:v.hub_id,slot_id:v.slot_id,hold_id:holdId,status:'PENDING',created_at:now.toISOString(),expires_at:new Date(now.getTime()+15*60000).toISOString(),check_in_started_at:null,grace_extended:false,manual_extended:false,activated_at:null,completed_at:null,cancel_reason:null};
    v.status=transition('VEHICLE',v.status,'RESERVED'); v.has_active_hold=true;
    demoStore.holds.set(holdId,{id:holdId,resource_type:'VEHICLE',resource_id:v.id,owner_type:'RESERVATION',owner_id:reservation.id,status:'ACTIVE',expires_at:reservation.expires_at});
    demoStore.reservations.set(reservation.id,reservation);
    await notify(studentId,'RESERVATION_CREATED','Đã giữ xe thành công',`Xe ${v.code} được giữ đến ${reservation.expires_at}.`,{type:'RESERVATION',id:reservation.id});
    return {reservation,vehicle:{id:v.id,code:v.code,status:v.status,health:v.health,battery_pct:v.battery_pct,hub_id:v.hub_id}};
  }

  // Truy cap luoi: giai phong don qua han cua sinh vien hoac cua xe nay truoc khi dat
  await sweepExpiredReservations({ studentId, vehicleId, limit: 10 });

  const now = clock.now();
  const settings = await getSettingsMap(
    ['booking.hold_minutes', 'vehicle.min_battery_pct', 'telemetry.fresh_minutes']
  );
  const holdMinutes = Number(settings['booking.hold_minutes'] ?? DEFAULT_HOLD_MINUTES) || DEFAULT_HOLD_MINUTES;
  const thresholds = {
    minBatteryPct: Number(settings['vehicle.min_battery_pct'] ?? fleetService.DEFAULT_MIN_BATTERY_PCT),
    freshMinutes: Number(settings['telemetry.fresh_minutes'] ?? fleetService.DEFAULT_TELEMETRY_FRESH_MINUTES),
  };

  let txOutcome;
  try {
    txOutcome = await withTransaction(async (tx) => {
      // 1. Khoa user (§5.2 thu tu 1: user)
      const user = await repo.lockUserById(studentId, tx);
      if (!user) {
        throw notFound('USER_NOT_FOUND', 'Không tìm thấy tài khoản sinh viên.');
      }
      if (!isStudentAccountActive(user)) {
        throw forbidden(
          'ACCOUNT_INACTIVE',
          'Tài khoản đang bị khóa hoặc chưa kích hoạt nên không thể đặt xe.',
          'Liên hệ Quản trị viên để kiểm tra trạng thái tài khoản.'
        );
      }
      if (
        user.booking_blocked === true ||
        (user.booking_blocked_until && new Date(user.booking_blocked_until).getTime() > now.getTime())
      ) {
        throw forbidden(
          'BOOKING_BLOCKED',
          'Tài khoản của bạn hiện đang bị tạm chặn quyền đặt xe do vi phạm no-show.',
          'Liên hệ nhân viên vận hành hoặc chờ hết thời hạn tạm khóa.'
        );
      }

      // Kiem tra don dang hieu luc cua sinh vien (chot chan them ngoai unique partial index)
      const existingActive = await repo.findActiveReservationByStudent(studentId, tx);
      if (existingActive) {
        throw conflict(
          'ACTIVE_RESERVATION_EXISTS',
          `Bạn đang có đơn đặt/chuyến đi hiệu lực (${existingActive.code}).`,
          'Mỗi sinh viên chỉ được giữ tối đa 1 xe tại một thời điểm.'
        );
      }

      // 2 & 3. Khoa vehicle -> slot (§5.2 thu tu 2 -> 3)
      const { vehicle, slot } = await fleetService.lockVehicleAndSlotForBooking(vehicleId, now, tx);

      if (hubId && String(vehicle.hub_id) !== String(hubId)) {
        throw conflict(
          'VEHICLE_HUB_MISMATCH',
          `Xe ${vehicle.code} không còn nằm tại Hub đã chọn.`,
          'Tải lại danh sách xe của Hub để chọn xe khả dụng.'
        );
      }

      const bookable =
        vehicle.ownership === 'SHARED' && fleetService.isBookable(vehicle, now, thresholds);

      if (!bookable) {
        const justTaken = vehicle.status === 'RESERVED' || Boolean(vehicle.has_active_hold);
        if (justTaken) {
          return {
            ok: false,
            conflictType: 'VEHICLE_JUST_TAKEN',
            hubId: vehicle.hub_id,
            hubLat: vehicle.hub_lat,
            hubLng: vehicle.hub_lng,
            vehicleType: vehicle.type,
          };
        }

        const reasons = fleetService.collectUnavailableReasons(vehicle, now, thresholds);
        throw conflict(
          'VEHICLE_NOT_BOOKABLE',
          `Xe ${vehicle.code} hiện không khả dụng để đặt.`,
          reasons[0] || 'Vui lòng chọn phương tiện khác.'
        );
      }

      // 4. Tao hold VEHICLE + chuyen AVAILABLE -> RESERVED + tao reservation PENDING + notification
      const reservationId = crypto.randomUUID();
      const reservationCode = generateReservationCode(now);
      const expiresAt = new Date(now.getTime() + holdMinutes * 60 * 1000);

      const hold = await holds.acquire(
        {
          resourceType: 'VEHICLE',
          resourceId: vehicle.id,
          ownerType: 'RESERVATION',
          ownerId: reservationId,
          startAt: now,
          endAt: expiresAt,
          expiresAt,
        },
        tx
      );

      await fleetService.transitionVehicleStatus(vehicle.id, 'RESERVED', tx);

      const reservation = await repo.insertReservation(
        {
          id: reservationId,
          code: reservationCode,
          studentId,
          vehicleId: vehicle.id,
          hubId: vehicle.hub_id,
          slotId: slot ? slot.id : vehicle.slot_id,
          holdId: hold.id,
          status: 'PENDING',
          createdAt: now,
          expiresAt,
        },
        tx
      );

      await repo.insertNotificationInTx(
        {
          userId: studentId,
          type: 'RESERVATION_CREATED',
          title: `Đã giữ xe ${vehicle.code} trong ${holdMinutes} phút`,
          body: `Mã đơn ${reservationCode} tại ${vehicle.hub_name}. Vui lòng đến nhận xe trước khi hết giờ giữ chỗ.`,
          refType: 'RESERVATION',
          refId: reservation.id,
          createdAt: now,
        },
        tx
      );

      await audit.write(
        {
          actorId: studentId,
          action: 'RESERVATION_CREATED',
          entityType: 'RESERVATION',
          entityId: reservation.id,
          after: {
            code: reservation.code,
            vehicle_id: vehicle.id,
            hub_id: vehicle.hub_id,
            hold_id: hold.id,
            expires_at: reservation.expires_at,
          },
          note: `Dat giu xe ${vehicle.code} (${holdMinutes} phut)`,
        },
        tx
      );

      return {
        ok: true,
        reservationId: reservation.id,
      };
    });
  } catch (err) {
    if (err && err.code === '23505') {
      const conflictCode = classifyPgUniqueConflict(err);
      if (conflictCode === 'ACTIVE_RESERVATION_EXISTS') {
        throw conflict(
          'ACTIVE_RESERVATION_EXISTS',
          'Bạn đã có một đơn đặt hoặc chuyến đi đang hiệu lực.',
          'Mỗi sinh viên chỉ được giữ tối đa 1 xe tại một thời điểm.'
        );
      }
      const vehDetail = await fleetService.getVehicleDetail(vehicleId).catch(() => null);
      await handleVehicleJustTaken({
        studentId,
        vehicleId,
        hubId: vehDetail?.vehicle?.hub_id || hubId,
        hubLat: vehDetail?.vehicle?.hub_lat,
        hubLng: vehDetail?.vehicle?.hub_lng,
        vehicleType: vehDetail?.vehicle?.type,
        now,
      });
    }
    throw err;
  }

  if (!txOutcome.ok && txOutcome.conflictType === 'VEHICLE_JUST_TAKEN') {
    await handleVehicleJustTaken({
      studentId,
      vehicleId,
      hubId: txOutcome.hubId,
      hubLat: txOutcome.hubLat,
      hubLng: txOutcome.hubLng,
      vehicleType: txOutcome.vehicleType,
      now,
    });
  }

  const detailed = await repo.findReservationWithDetails(txOutcome.reservationId);
  return {
    reservation: detailed,
    hold_minutes: holdMinutes,
  };
}

/**
 * UC03: POST /api/reservations/:id/cancel (chi chu don, chi PENDING).
 */
export async function cancelReservation({ reservationId, studentId, reason = 'STUDENT_CANCELLED' }) {
  if (!reservationId) {
    throw badRequest('MISSING_RESERVATION_ID', 'Thiếu mã đơn đặt xe.');
  }

  if (isDemoMode()) {
    const r=demoStore.reservations.get(reservationId);
    if(!r) throw notFound('RESERVATION_NOT_FOUND','Không tìm thấy đơn đặt xe.');
    if(r.student_id!==studentId) throw forbidden('FORBIDDEN_RESERVATION_OWNER','Bạn không phải chủ đơn đặt xe này.');
    if(r.status!=='PENDING') throw conflict('RESERVATION_NOT_PENDING',`Không thể hủy đơn ở trạng thái ${r.status}.`,'Chỉ đơn PENDING mới có thể hủy.');
    r.status=transition('RESERVATION',r.status,'CANCELLED'); r.cancel_reason=reason; r.completed_at=clock.now().toISOString();
    const v=demoStore.vehicles.find(x=>x.id===r.vehicle_id); if(v){v.status=transition('VEHICLE',v.status,'AVAILABLE');v.has_active_hold=false;}
    const h=demoStore.holds.get(r.hold_id); if(h) h.status='RELEASED';
    await notify(studentId,'RESERVATION_CANCELLED','Đã hủy đặt xe','Đơn đặt xe đã được hủy và phương tiện đã được giải phóng.',{type:'RESERVATION',id:r.id});
    return {reservation:r,vehicle_released:true};
  }

  // Truy cap luoi: xu ly het han neu da qua gio truoc khi huy
  await expireIfDue(reservationId);

  const now = clock.now();

  const updatedId = await withTransaction(async (tx) => {
    const reservation = await repo.findReservationById(reservationId, { forUpdate: true }, tx);
    if (!reservation) {
      throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
    }
    if (String(reservation.student_id) !== String(studentId)) {
      throw forbidden(
        'FORBIDDEN_RESERVATION_OWNER',
        'Bạn không phải chủ đơn đặt xe này nên không thể hủy.'
      );
    }
    if (reservation.status !== 'PENDING') {
      throw conflict(
        'RESERVATION_NOT_PENDING',
        `Không thể hủy đơn ở trạng thái ${reservation.status}.`,
        'Chỉ đơn đang chờ nhận (PENDING) mới có thể hủy.'
      );
    }

    const nextStatus = transition('RESERVATION', reservation.status, 'CANCELLED');
    await repo.updateReservationStatus(
      {
        id: reservation.id,
        status: nextStatus,
        cancelReason: String(reason || 'STUDENT_CANCELLED').slice(0, 120),
        completedAt: now,
      },
      tx
    );

    const holdResult = await holds.release(
      reservation.hold_id,
      {
        ownerType: 'RESERVATION',
        ownerId: reservation.id,
        targetStatus: 'RELEASED',
      },
      tx
    );

    let vehicleReleased = false;
    if (holdResult.released) {
      const { vehicle } = await fleetService.lockVehicleAndSlotForBooking(
        reservation.vehicle_id,
        now,
        tx
      );
      if (vehicle && vehicle.status === 'RESERVED') {
        await fleetService.transitionVehicleStatus(vehicle.id, 'AVAILABLE', tx);
        vehicleReleased = true;
      }
    }

    await repo.insertNotificationInTx(
      {
        userId: studentId,
        type: 'RESERVATION_CANCELLED',
        title: `Đã hủy đơn đặt xe ${reservation.code}`,
        body: 'Phương tiện đã được giải phóng trở lại Hub.',
        refType: 'RESERVATION',
        refId: reservation.id,
        createdAt: now,
      },
      tx
    );

    await audit.write(
      {
        actorId: studentId,
        action: 'RESERVATION_CANCELLED',
        entityType: 'RESERVATION',
        entityId: reservation.id,
        before: { status: 'PENDING' },
        after: { status: 'CANCELLED', vehicle_released: vehicleReleased },
        note: String(reason || 'STUDENT_CANCELLED'),
      },
      tx
    );

    return reservation.id;
  });

  const detailed = await repo.findReservationWithDetails(updatedId);
  return { reservation: detailed };
}

/**
 * UC03: POST /api/reservations/:id/extend
 * +10 phut (cau hinh booking.manual_extend_minutes), toi da 1 lan, chi khi Hub con >= min_stock + 1 xe bookable.
 */
export async function extendReservation({ reservationId, studentId }) {
  if (!reservationId) {
    throw badRequest('MISSING_RESERVATION_ID', 'Thiếu mã đơn đặt xe.');
  }

  if (isDemoMode()) {
    const r=demoStore.reservations.get(reservationId);
    if(!r) throw notFound('RESERVATION_NOT_FOUND','Không tìm thấy đơn đặt xe.');
    if(r.student_id!==studentId) throw forbidden('FORBIDDEN_RESERVATION_OWNER','Bạn không phải chủ đơn đặt xe này.');
    if(r.status!=='PENDING') throw conflict('RESERVATION_NOT_PENDING',`Không thể gia hạn đơn ở trạng thái ${r.status}.`);
    if(r.manual_extended) throw conflict('MANUAL_EXTEND_ALREADY_USED','Đơn đã sử dụng lượt gia hạn thủ công.','Chỉ được gia hạn thủ công một lần.');
    r.manual_extended=true; r.expires_at=new Date(new Date(r.expires_at).getTime()+10*60000).toISOString();
    const h=demoStore.holds.get(r.hold_id); if(h) h.expires_at=r.expires_at;
    await notify(studentId,'RESERVATION_EXTENDED','Đã gia hạn giữ xe',`Đơn được gia hạn thêm 10 phút đến ${r.expires_at}.`,{type:'RESERVATION',id:r.id});
    return {reservation:r,extended_by_minutes:10};
  }

  await expireIfDue(reservationId);

  const extendMinutes =
    Number(await getSetting('booking.manual_extend_minutes', DEFAULT_MANUAL_EXTEND_MINUTES)) ||
    DEFAULT_MANUAL_EXTEND_MINUTES;

  const now = clock.now();

  const updatedId = await withTransaction(async (tx) => {
    const reservation = await repo.findReservationById(reservationId, { forUpdate: true }, tx);
    if (!reservation) {
      throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
    }
    if (String(reservation.student_id) !== String(studentId)) {
      throw forbidden(
        'FORBIDDEN_RESERVATION_OWNER',
        'Bạn không phải chủ đơn đặt xe này nên không thể gia hạn.'
      );
    }
    if (reservation.status !== 'PENDING') {
      throw conflict(
        'RESERVATION_NOT_PENDING',
        `Không thể gia hạn đơn ở trạng thái ${reservation.status}.`,
        'Chỉ đơn đang chờ nhận (PENDING) mới có thể gia hạn.'
      );
    }
    if (new Date(reservation.expires_at).getTime() <= now.getTime()) {
      throw conflict(
        'RESERVATION_EXPIRED',
        'Đơn đặt xe đã hết hạn giữ chỗ.',
        'Vui lòng tạo đơn đặt mới.'
      );
    }
    if (reservation.manual_extended) {
      throw conflict(
        'RESERVATION_ALREADY_EXTENDED',
        'Đơn này đã được gia hạn thủ công 1 lần trước đó.',
        'Mỗi đơn đặt xe chỉ được gia hạn thủ công tối đa 1 lần.'
      );
    }

    const { minStock, bookableCount } = await fleetService.getHubMinStockAndBookableCount(
      reservation.hub_id,
      now,
      tx
    );

    if (bookableCount < minStock + 1) {
      throw conflict(
        'HUB_STOCK_LOW_FOR_EXTEND',
        `Không thể gia hạn vì Hub chỉ còn ${bookableCount} xe sẵn sàng (cần tối thiểu ${minStock + 1} xe).`,
        'Vui lòng đến nhận xe đúng hạn hoặc hủy đơn nếu chưa thể khởi hành.'
      );
    }

    const newExpiresAt = new Date(
      new Date(reservation.expires_at).getTime() + extendMinutes * 60 * 1000
    );

    const updated = await repo.updateReservationManualExtend(
      { id: reservation.id, expiresAt: newExpiresAt },
      tx
    );

    if (reservation.hold_id) {
      await holds.extendExpiry(
        reservation.hold_id,
        {
          ownerType: 'RESERVATION',
          ownerId: reservation.id,
          expiresAt: newExpiresAt,
        },
        tx
      );
    }

    await repo.insertNotificationInTx(
      {
        userId: studentId,
        type: 'RESERVATION_EXTENDED',
        title: `Đã gia hạn đơn ${reservation.code} thêm ${extendMinutes} phút`,
        body: `Thời gian giữ chỗ mới đã được cộng thêm ${extendMinutes} phút (đã dùng 1/1 lượt gia hạn).`,
        refType: 'RESERVATION',
        refId: reservation.id,
        createdAt: now,
      },
      tx
    );

    await audit.write(
      {
        actorId: studentId,
        action: 'RESERVATION_MANUAL_EXTENDED',
        entityType: 'RESERVATION',
        entityId: reservation.id,
        before: { expires_at: reservation.expires_at, manual_extended: false },
        after: {
          expires_at: updated.expires_at,
          manual_extended: true,
          hub_bookable_count: bookableCount,
          hub_min_stock: minStock,
        },
        note: `Gia han thu cong +${extendMinutes} phut`,
      },
      tx
    );

    return reservation.id;
  });

  const detailed = await repo.findReservationWithDetails(updatedId);
  return {
    reservation: detailed,
    extended_minutes: extendMinutes,
  };
}

/**
 * Danh dau bat dau check-in nhan xe (UC03 grace 3' & UC04).
 * Khoa dong reservation (FOR UPDATE) de dong bo chat voi expireIfDue().
 */
export async function startCheckIn({ reservationId, studentId }) {
  if (!reservationId) {
    throw badRequest('MISSING_RESERVATION_ID', 'Thiếu mã đơn đặt xe.');
  }

  if (isDemoMode()) {
    const r=demoStore.reservations.get(reservationId);
    if(!r) throw notFound('RESERVATION_NOT_FOUND','Không tìm thấy đơn đặt xe.');
    if(r.student_id!==studentId) throw forbidden('FORBIDDEN_RESERVATION_OWNER','Bạn không phải chủ đơn đặt xe này.');
    if(r.status!=='PENDING') throw conflict('RESERVATION_NOT_PENDING',`Đơn đặt xe hiện ở trạng thái ${r.status}.`);
    const now=clock.now();
    if(new Date(r.expires_at).getTime()<=now.getTime()&&!r.check_in_started_at&&!r.grace_extended){r.grace_extended=true;r.expires_at=new Date(now.getTime()+3*60000).toISOString();return {reservation:r,grace_extended:true,vehicle_unlocked:false,device_command:null};}
    if(new Date(r.expires_at).getTime()<=now.getTime()){r.status=transition('RESERVATION',r.status,'EXPIRED');r.completed_at=now.toISOString();const v=demoStore.vehicles.find(x=>x.id===r.vehicle_id);if(v){v.status=transition('VEHICLE',v.status,'AVAILABLE');v.has_active_hold=false;}const h=demoStore.holds.get(r.hold_id);if(h){h.status=transition('RESOURCE_HOLD',h.status,'EXPIRED');}throw conflict('RESERVATION_EXPIRED','Thời gian giữ xe đã hết.','Đặt lại xe hoặc chọn phương tiện khác.');}
    r.check_in_started_at=now.toISOString();
    return {reservation:r,grace_extended:false,vehicle_unlocked:false,device_command:null};
  }

  const graceMinutes =
    Number(await getSetting('booking.grace_minutes', DEFAULT_GRACE_MINUTES)) ||
    DEFAULT_GRACE_MINUTES;

  const outcome = await withTransaction(async (tx) => {
    const reservation = await repo.findReservationById(reservationId, { forUpdate: true }, tx);
    if (!reservation) {
      throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
    }
    if (String(reservation.student_id) !== String(studentId)) {
      throw forbidden('FORBIDDEN_RESERVATION_OWNER', 'Bạn không phải chủ đơn đặt xe này.');
    }
    if (reservation.status !== 'PENDING') {
      throw conflict(
        'RESERVATION_NOT_PENDING',
        `Đơn đặt xe hiện ở trạng thái ${reservation.status}, không thể bắt đầu nhận xe.`
      );
    }

    const now = clock.now();
    const expiresAt = new Date(reservation.expires_at);

    // Neu da qua gio truoc khi bat dau check-in -> het han nhat quan trong cung lock
    if (expiresAt.getTime() <= now.getTime() && !reservation.check_in_started_at) {
      const nextStatus = transition('RESERVATION', reservation.status, 'EXPIRED');
      await repo.updateReservationStatus(
        { id: reservation.id, status: nextStatus, cancelReason: 'EXPIRED', completedAt: now },
        tx
      );
      const holdResult = await holds.release(
        reservation.hold_id,
        { ownerType: 'RESERVATION', ownerId: reservation.id, targetStatus: 'EXPIRED' },
        tx
      );
      if (holdResult.released) {
        const { vehicle } = await fleetService.lockVehicleAndSlotForBooking(
          reservation.vehicle_id,
          now,
          tx
        );
        if (vehicle && vehicle.status === 'RESERVED') {
          await fleetService.transitionVehicleStatus(vehicle.id, 'AVAILABLE', tx);
        }
      }
      return { expired: true, reservationId: reservation.id };
    }

    const updated = await repo.updateReservationCheckInStarted(
      { id: reservation.id, checkInStartedAt: now },
      tx
    );

    // Neu dang check-in dung thoi diem het gio va chua grace -> cap grace 3' luon
    if (expiresAt.getTime() <= now.getTime() && !updated.grace_extended) {
      const nextExpiresAt = new Date(now.getTime() + graceMinutes * 60 * 1000);
      await repo.updateReservationGraceExtend({ id: updated.id, expiresAt: nextExpiresAt }, tx);
      if (updated.hold_id) {
        await holds.extendExpiry(
          updated.hold_id,
          { ownerType: 'RESERVATION', ownerId: updated.id, expiresAt: nextExpiresAt },
          tx
        );
      }
    }

    return { expired: false, reservationId: updated.id };
  });

  if (outcome.expired) {
    throw conflict(
      'RESERVATION_EXPIRED',
      'Đơn đặt xe đã hết hạn giữ chỗ trước khi bạn bắt đầu nhận xe.',
      'Vui lòng đặt lại xe khác.'
    );
  }

  const detailed = await repo.findReservationWithDetails(outcome.reservationId);
  return { reservation: detailed };
}

function presentReservation(detailed) {
  if (!detailed) return null;
  return {
    ...detailed,
    vehicle: detailed.vehicle_id
      ? {
          id: detailed.vehicle_id,
          code: detailed.vehicle_code,
          type: detailed.vehicle_type,
          model: detailed.vehicle_model,
          battery_pct:
            detailed.vehicle_battery_pct !== null && detailed.vehicle_battery_pct !== undefined
              ? Number(detailed.vehicle_battery_pct)
              : null,
          status: detailed.vehicle_status,
          health: detailed.vehicle_health,
        }
      : null,
    hub: detailed.hub_id
      ? {
          id: detailed.hub_id,
          code: detailed.hub_code,
          name: detailed.hub_name,
          lat: detailed.hub_lat !== undefined ? Number(detailed.hub_lat) : null,
          lng: detailed.hub_lng !== undefined ? Number(detailed.hub_lng) : null,
        }
      : null,
  };
}

/**
 * Lay don dang hieu luc va lich su gan day cua sinh vien (co lazy expiration).
 */
export async function getMyReservations(studentId) {
  if (isDemoMode()) {
    const now=clock.now();
    const mine=[...demoStore.reservations.values()].filter(r=>r.student_id===studentId).sort((a,b)=>new Date(b.created_at)-new Date(a.created_at));
    for(const r of mine){if(r.status==='PENDING'&&new Date(r.expires_at)<=now){r.status=transition('RESERVATION',r.status,'EXPIRED');r.completed_at=now.toISOString();const v=demoStore.vehicles.find(x=>x.id===r.vehicle_id);if(v){v.status=transition('VEHICLE',v.status,'AVAILABLE');v.has_active_hold=false;}const h=demoStore.holds.get(r.hold_id);if(h)h.status=transition('RESOURCE_HOLD',h.status,'EXPIRED');}}
    const active=mine.find(r=>['PENDING','ACTIVE'].includes(r.status))||null;
    const history=mine.filter(r=>r!==active).slice(0,15);
    const attach=(r)=>{if(!r)return null;const v=demoStore.vehicles.find(x=>x.id===r.vehicle_id);const hub=demoStore.hubs.find(x=>x.id===r.hub_id);return {...r,vehicle:v?{id:v.id,code:v.code,type:v.type,model:v.model,status:v.status,health:v.health,battery_pct:v.battery_pct,hub_id:v.hub_id}:null,hub:hub?{id:hub.id,code:hub.code,name:hub.name}:null};};
    const current=attach(active);if(current)current.extend_eligibility={can_extend:current.status==='PENDING'&&!current.manual_extended,reason:current.manual_extended?'Đã gia hạn thủ công':'',extend_minutes:10};
    return {current,history:history.map(attach),active_count:current?1:0};
  }
  await sweepExpiredReservations({ studentId, limit: 10 });

  const now = clock.now();
  const [active, history, extendMinutes] = await Promise.all([
    repo.findActiveReservationByStudent(studentId),
    repo.listStudentReservations(studentId, { limit: 15 }),
    getSetting('booking.manual_extend_minutes', DEFAULT_MANUAL_EXTEND_MINUTES),
  ]);

  let current = null;
  if (active) {
    const detailed = await repo.findReservationWithDetails(active.id);
    if (detailed) {
      let extendEligibility = {
        can_extend: false,
        reason: null,
        extend_minutes: Number(extendMinutes) || DEFAULT_MANUAL_EXTEND_MINUTES,
      };
      if (detailed.status === 'PENDING') {
        if (detailed.manual_extended) {
          extendEligibility.reason = 'Đã sử dụng lượt gia hạn thủ công (tối đa 1 lần).';
        } else {
          const { minStock, bookableCount } = await fleetService.getHubMinStockAndBookableCount(
            detailed.hub_id,
            now
          );
          if (bookableCount >= minStock + 1) {
            extendEligibility.can_extend = true;
          } else {
            extendEligibility.reason = `Hub chỉ còn ${bookableCount} xe sẵn sàng (cần tối thiểu ${minStock + 1} xe để gia hạn).`;
          }
        }
      }
      current = {
        ...presentReservation(detailed),
        extend_eligibility: extendEligibility,
      };
    }
  }

  return {
    current,
    history: history.map(presentReservation),
    clock_now: now.toISOString(),
  };
}

export async function getReservationById(reservationId, actor) {
  if (isDemoMode()) {
    const r=demoStore.reservations.get(reservationId);
    if(!r) throw notFound('RESERVATION_NOT_FOUND','Không tìm thấy đơn đặt xe.');
    const isStaff=Array.isArray(actor?.roles)&&actor.roles.some(role=>['OPERATOR','MANAGER','ADMIN'].includes(role));
    if(!isStaff&&r.student_id!==actor?.id) throw forbidden('FORBIDDEN_RESERVATION_VIEW','Bạn không có quyền xem đơn đặt xe này.');
    const v=demoStore.vehicles.find(x=>x.id===r.vehicle_id); const hub=demoStore.hubs.find(x=>x.id===r.hub_id);
    return {reservation:{...r,vehicle:v||null,hub:hub||null}};
  }
  await expireIfDue(reservationId);
  const detailed = await repo.findReservationWithDetails(reservationId);
  if (!detailed) {
    throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
  }

  const isStaff =
    Array.isArray(actor?.roles) &&
    actor.roles.some((r) => ['OPERATOR', 'MANAGER', 'ADMIN'].includes(r));

  if (!isStaff && String(detailed.student_id) !== String(actor?.id)) {
    throw forbidden('FORBIDDEN_RESERVATION_VIEW', 'Bạn không có quyền xem đơn đặt xe này.');
  }

  return { reservation: presentReservation(detailed) };
}

/**
 * UC04: POST /api/reservations/:id/unlock
 * Bat dau check-in -> gui lenh UNLOCK -> cho ACK (§5.4) -> chi khi ACKED moi IN_USE + tao trip.
 */
export async function unlockReservation({ reservationId, studentId, timeoutMs = null } = {}) {
  if (!reservationId) {
    throw badRequest('MISSING_RESERVATION_ID', 'Thiếu mã đơn đặt xe.');
  }

  // Bat dau check-in de kich hoat grace 3 phut neu sat gio het han
  const checkInRes = await startCheckIn({ reservationId, studentId }).catch((err) => {
    if (err?.code === 'RESERVATION_NOT_PENDING') return null;
    throw err;
  });

  if (isDemoMode()) {
    const reservation = demoStore.reservations.get(reservationId);
    if (!reservation) throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
    if (reservation.student_id !== studentId) throw forbidden('FORBIDDEN_RESERVATION_OWNER', 'Bạn không phải chủ đơn đặt xe này.');
    if (reservation.status === 'ACTIVE') {
      return { reservation, trip: demoStore.trips.find((trip) => trip.reservation_id === reservationId), already_active:true };
    }
    if (reservation.status !== 'PENDING') throw conflict('RESERVATION_NOT_PENDING', `Không thể mở khóa đơn ở trạng thái ${reservation.status}.`);
    const vehicle = demoStore.vehicles.find((item) => item.id === reservation.vehicle_id);
    if (!vehicle) throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy xe.');
    const command = await operationsService.createDeviceCommand({
      deviceType:'LOCK', targetId:vehicle.id, command:'UNLOCK',
      payload:{reservation_id:reservation.id}, requestedBy:studentId,
    });
    const ack = await operationsService.awaitCommand(command.id, timeoutMs || operationsService.DEFAULT_COMMAND_TIMEOUT_MS);
    if (ack.status !== 'ACKED') throw conflict('DEVICE_UNLOCK_FAILED', `Mở khóa xe không thành công (${ack.status}).`);
    const now = clock.now();
    const trip = { id:demoStore.id('trip'), reservation_id:reservation.id, student_id:studentId,
      vehicle_id:vehicle.id, from_hub_id:vehicle.hub_id, to_hub_id:null,
      started_at:now.toISOString(), ended_at:null, soc_start:Number(vehicle.battery_pct),
      soc_end:null, energy_kwh:null, distance_km:null, status:'IN_PROGRESS' };
    reservation.status=transition('RESERVATION',reservation.status,'ACTIVE');
    reservation.activated_at=now.toISOString();
    const hold=demoStore.holds.get(reservation.hold_id); if(hold)hold.status='CONSUMED';
    vehicle.status=transition('VEHICLE',vehicle.status,'IN_USE'); vehicle.has_active_hold=false; vehicle.is_locked=false; vehicle.hub_id=null; vehicle.slot_id=null;
    demoStore.trips.unshift(trip);
    await notify(studentId,'TRIP_STARTED','Chuyến đi đã bắt đầu',`Xe ${vehicle.code} đã mở khóa.`,{type:'TRIP',id:trip.id});
    await audit.write({actorId:studentId,action:'RESERVATION_UNLOCKED',entityType:'RESERVATION',entityId:reservation.id,before:{status:'PENDING'},after:{status:'ACTIVE',trip_id:trip.id,command_id:ack.id}});
    return { reservation:{...reservation,vehicle,hub:demoStore.hubs.find((hub)=>hub.id===trip.from_hub_id)}, vehicle, trip, device_command:ack };
  }

  const currentBeforeCmd = await repo.findReservationWithDetails(reservationId);
  if (!currentBeforeCmd) {
    throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
  }
  if (String(currentBeforeCmd.student_id) !== String(studentId)) {
    throw forbidden('FORBIDDEN_RESERVATION_OWNER', 'Bạn không phải chủ đơn đặt xe này.');
  }
  if (currentBeforeCmd.status === 'ACTIVE') {
    const existingTrip = await repo.findActiveTripByReservation(currentBeforeCmd.id);
    return {
      reservation: presentReservation(currentBeforeCmd),
      trip: existingTrip,
      already_active: true,
    };
  }
  if (currentBeforeCmd.status !== 'PENDING') {
    throw conflict(
      'RESERVATION_NOT_PENDING',
      `Không thể mở khóa đơn ở trạng thái ${currentBeforeCmd.status}.`,
      'Chỉ đơn PENDING mới có thể nhận xe.'
    );
  }

  const cmd = await operationsService.createDeviceCommand({
    deviceType: 'LOCK',
    targetId: currentBeforeCmd.vehicle_id,
    command: 'UNLOCK',
    payload: {
      reservation_id: currentBeforeCmd.id,
      reservation_code: currentBeforeCmd.code,
    },
    requestedBy: studentId,
  });

  const ackResult = await operationsService.awaitCommand(
    cmd.id,
    timeoutMs || operationsService.DEFAULT_COMMAND_TIMEOUT_MS
  );

  if (ackResult.status !== 'ACKED') {
    throw conflict(
      'DEVICE_UNLOCK_FAILED',
      `Mở khóa xe không thành công (${ackResult.status}: ${ackResult.payload?.reason || 'Thiết bị không phản hồi'}).`,
      'Kiểm tra trạng thái khóa xe hoặc cấu hình Virtual Device trong Simulator rồi thử lại.',
      { device_command: ackResult }
    );
  }

  const now = clock.now();
  const outcome = await withTransaction(async (tx) => {
    const reservation = await repo.findReservationById(reservationId, { forUpdate: true }, tx);
    if (!reservation) {
      throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
    }
    if (reservation.status !== 'PENDING') {
      throw conflict(
        'RESERVATION_NOT_PENDING',
        `Đơn đặt xe đã chuyển sang ${reservation.status} trong lúc chờ thiết bị.`,
        'Làm mới trạng thái chuyến của bạn.'
      );
    }

    const nextStatus = transition('RESERVATION', reservation.status, 'ACTIVE');
    if (nextStatus !== 'ACTIVE') {
      throw conflict('INVALID_RESERVATION_STATE', 'Trạng thái đơn không hợp lệ.');
    }

    await holds.consume(
      reservation.hold_id,
      { ownerType: 'RESERVATION', ownerId: reservation.id },
      tx
    );

    const { vehicle, freed_slot } = await fleetService.unlockVehicleForTrip(reservation.vehicle_id, tx);

    const updatedRes = await repo.activateReservation(
      {
        id: reservation.id,
        activatedAt: now,
        checkInStartedAt: checkInRes?.reservation?.check_in_started_at || now,
      },
      tx
    );

    const trip = await repo.insertTrip(
      {
        reservationId: reservation.id,
        studentId,
        vehicleId: reservation.vehicle_id,
        fromHubId: reservation.hub_id,
        startedAt: now,
        socStart: vehicle.battery_pct,
      },
      tx
    );

    await repo.insertNotificationInTx(
      {
        userId: studentId,
        type: 'TRIP_STARTED',
        title: `Đã mở khóa xe ${vehicle.code}`,
        body: `Chuyến đi từ ${currentBeforeCmd.hub_name || 'Hub'} đã bắt đầu. Chúc bạn di chuyển an toàn!`,
        refType: 'TRIP',
        refId: trip.id,
        createdAt: now,
      },
      tx
    );

    await audit.write(
      {
        actorId: studentId,
        action: 'RESERVATION_UNLOCKED',
        entityType: 'RESERVATION',
        entityId: reservation.id,
        before: { status: 'PENDING' },
        after: { status: 'ACTIVE', trip_id: trip.id, vehicle_status: vehicle.status, command_id: ackResult.id },
        note: `Mo khoa nhan xe ${vehicle.code} thanh cong`,
      },
      tx
    );

    return {
      reservationId: updatedRes.id,
      vehicle,
      freedSlot: freed_slot,
      trip,
    };
  });

  const detailed = await repo.findReservationWithDetails(outcome.reservationId);
  return {
    reservation: presentReservation(detailed),
    vehicle: outcome.vehicle,
    trip: outcome.trip,
    device_command: ackResult,
  };
}

/**
 * UC05: POST /api/reservations/:id/return
 * Chon Hub dich -> kiem tra o trong -> LOCK + CHECK_DOCK ACK -> ket thuc trip, tinh §7.1 & phan loai xe sau tra.
 */
export async function returnVehicle({
  reservationId,
  studentId,
  toHubId,
  reportedFault = false,
  faultNote = null,
  timeoutMs = null,
} = {}) {
  if (!reservationId) {
    throw badRequest('MISSING_RESERVATION_ID', 'Thiếu mã đơn/chuyến đi.');
  }
  if (!toHubId) {
    throw badRequest('MISSING_DESTINATION_HUB', 'Vui lòng chọn Hub đích để trả xe.');
  }

  if (isDemoMode()) {
    const reservation=demoStore.reservations.get(reservationId);
    if(!reservation)throw notFound('RESERVATION_NOT_FOUND','Không tìm thấy đơn đặt xe.');
    if(reservation.student_id!==studentId)throw forbidden('FORBIDDEN_RESERVATION_OWNER','Bạn không phải chủ chuyến đi này.');
    if(reservation.status!=='ACTIVE')throw conflict('TRIP_NOT_ACTIVE',`Đơn hiện ở trạng thái ${reservation.status}, không thể trả xe.`);
    const trip=demoStore.trips.find((item)=>item.reservation_id===reservationId&&item.status==='IN_PROGRESS');
    const vehicle=demoStore.vehicles.find((item)=>item.id===reservation.vehicle_id);
    const hub=demoStore.hubs.find((item)=>item.id===toHubId);
    if(!trip||!vehicle||!hub)throw notFound('RETURN_RESOURCE_NOT_FOUND','Không tìm thấy chuyến đi, xe hoặc Hub đích.');
    const parked=demoStore.vehicles.filter((item)=>item.hub_id===hub.id&&item.slot_id).length;
    if(parked>=hub.slots){
      const alternatives=demoStore.hubs.filter((item)=>item.id!==hub.id)
        .map((item)=>({...item,distance_km:Math.round(fleetService.haversineKm(hub.lat,hub.lng,item.lat,item.lng)*100)/100}))
        .sort((a,b)=>a.distance_km-b.distance_km);
      await fleetService.recordUnmetDemand({ts:clock.now(),studentId,hubId:hub.id,reason:'HUB_FULL'});
      throw conflict('HUB_FULL',`Hub ${hub.name} đã hết ô đỗ.`, 'Chọn Hub khác để trả xe.',{alternatives});
    }
    const targetSlotId=`slot-${hub.id}-${parked+1}`;
    const [lockCmd,dockCmd]=await Promise.all([
      operationsService.createDeviceCommand({deviceType:'LOCK',targetId:vehicle.id,command:'LOCK',payload:{reservation_id:reservation.id,hub_id:hub.id},requestedBy:studentId}),
      operationsService.createDeviceCommand({deviceType:'SLOT_SENSOR',targetId:targetSlotId,command:'CHECK_DOCK',payload:{reservation_id:reservation.id,vehicle_id:vehicle.id,hub_id:hub.id},requestedBy:studentId}),
    ]);
    const timeout=timeoutMs||operationsService.DEFAULT_COMMAND_TIMEOUT_MS;
    const [lockAck,dockAck]=await Promise.all([operationsService.awaitCommand(lockCmd.id,timeout),operationsService.awaitCommand(dockCmd.id,timeout)]);
    if(lockAck.status!=='ACKED'||dockAck.status!=='ACKED')throw conflict(dockAck.payload?.reason==='WRONG_DOCK_POSITION'?'WRONG_DOCK_POSITION':'RETURN_DEVICE_CHECK_FAILED','Khóa xe hoặc cảm biến ô đỗ chưa xác nhận thành công.','Chỉnh xe vào đúng ô rồi thử lại.',{lock_command:lockAck,dock_command:dockAck});
    const fromHub=demoStore.hubs.find((item)=>item.id===trip.from_hub_id);
    const distanceKm=Math.round(fleetService.haversineKm(fromHub.lat,fromHub.lng,hub.lat,hub.lng)*1.3*100)/100;
    const energyKwh=Math.round(distanceKm*Number(vehicle.consumption_kwh_per_km)*1000)/1000;
    const socEnd=Math.round(Math.max(0,Number(trip.soc_start)-(energyKwh/Number(vehicle.battery_capacity_kwh))*100)*10)/10;
    const nextHealth=reportedFault&&vehicle.health==='GOOD'?'NEEDS_CHECK':vehicle.health;
    const nextStatus=reportedFault||nextHealth!=='GOOD'?'PENDING_INSPECTION':socEnd<20?'NEEDS_CHARGE':'AVAILABLE';
    const now=clock.now();
    vehicle.status=transition('VEHICLE',vehicle.status,nextStatus);
    Object.assign(vehicle,{status:nextStatus,health:nextHealth,hub_id:hub.id,slot_id:targetSlotId,
      slot_code:`${hub.code}-${String(parked+1).padStart(2,'0')}`,hub_code:hub.code,hub_name:hub.name,
      hub_lat:hub.lat,hub_lng:hub.lng,lat:hub.lat,lng:hub.lng,battery_pct:socEnd,
      last_telemetry_at:now.toISOString(),is_locked:true,has_active_hold:false});
    trip.to_hub_id=hub.id;trip.ended_at=now.toISOString();trip.soc_end=socEnd;
    trip.energy_kwh=energyKwh;trip.distance_km=distanceKm;trip.status='COMPLETED';
    reservation.status=transition('RESERVATION',reservation.status,'COMPLETED');reservation.completed_at=now.toISOString();
    if(reportedFault){vehicle.health='NEEDS_CHECK';demoStore.incidents.unshift({id:demoStore.id('incident'),code:`INC-DEMO-${Date.now()}`,type:'VEHICLE_FAULT',resource_type:'VEHICLE',resource_id:vehicle.id,hub_id:hub.id,priority:'MEDIUM',status:'NEW',description:faultNote||'Sinh viên báo lỗi khi trả xe',detected_at:now.toISOString()});}
    await notify(studentId,'TRIP_COMPLETED','Đã trả xe thành công',`Quãng đường ${distanceKm} km, pin còn ${socEnd}%. Xe: ${nextStatus}.`,{type:'TRIP',id:trip.id});
    await audit.write({actorId:studentId,action:'TRIP_RETURNED',entityType:'TRIP',entityId:trip.id,after:{to_hub_id:hub.id,distance_km:distanceKm,soc_end:socEnd,status:nextStatus},note:faultNote});
    return {reservation,trip,vehicle,hub,slot:{id:targetSlotId,code:vehicle.slot_code},device_commands:[lockAck,dockAck],charging_request:nextStatus==='NEEDS_CHARGE'?{type:'NORMAL',battery_at_request:socEnd}:null};
  }

  const resDetail = await repo.findReservationWithDetails(reservationId);
  if (!resDetail) {
    throw notFound('RESERVATION_NOT_FOUND', 'Không tìm thấy đơn đặt xe.');
  }
  if (String(resDetail.student_id) !== String(studentId)) {
    throw forbidden('FORBIDDEN_RESERVATION_OWNER', 'Bạn không phải chủ chuyến đi này.');
  }
  if (resDetail.status !== 'ACTIVE') {
    throw conflict(
      'TRIP_NOT_ACTIVE',
      `Đơn hiện ở trạng thái ${resDetail.status}, không thể trả xe.`,
      'Hãy nhận xe (UNLOCK) trước khi thực hiện trả xe.'
    );
  }

  const activeTrip = await repo.findActiveTripByReservation(reservationId);
  if (!activeTrip) {
    throw conflict('ACTIVE_TRIP_NOT_FOUND', 'Không tìm thấy chuyến đi đang diễn ra cho đơn này.');
  }

  const now = clock.now();
  // Kiem tra o trong va lay slot muc tieu (chua chiem, chi xac dinh target cho CHECK_DOCK)
  const slotCheck = await withTransaction(async (tx) =>
    fleetService.findSlotForVehicleReturn({ hubId: toHubId, studentId, now }, tx)
  );

  if (!slotCheck.slot) {
    await fleetService.recordUnmetDemand({
      ts: now,
      studentId,
      hubId: toHubId,
      reason: 'HUB_FULL',
    });
    const alternatives = await fleetService.listAlternativeHubsForReturn({
      excludeHubId: toHubId,
      fromLat: slotCheck.hub.lat,
      fromLng: slotCheck.hub.lng,
      now,
    });
    throw conflict(
      'HUB_FULL',
      `Hub ${slotCheck.hub.name} hiện đã hết ô đỗ trống.`,
      alternatives.length > 0
        ? 'Chọn một Hub lân cận còn ô trống bên dưới để trả xe.'
        : 'Hiện toàn mạng đang đầy ô đỗ; vui lòng liên hệ nhân viên vận hành.',
      { alternatives }
    );
  }

  // Gui song song 2 lenh vat ly LOCK + CHECK_DOCK va doi ACK (§5.4, §8 UC05)
  const [lockCmd, dockCmd] = await Promise.all([
    operationsService.createDeviceCommand({
      deviceType: 'LOCK',
      targetId: resDetail.vehicle_id,
      command: 'LOCK',
      payload: { reservation_id: reservationId, hub_id: toHubId },
      requestedBy: studentId,
    }),
    operationsService.createDeviceCommand({
      deviceType: 'SLOT_SENSOR',
      targetId: slotCheck.slot.id,
      command: 'CHECK_DOCK',
      payload: { reservation_id: reservationId, vehicle_id: resDetail.vehicle_id, hub_id: toHubId },
      requestedBy: studentId,
    }),
  ]);

  const effectiveTimeout = timeoutMs || operationsService.DEFAULT_COMMAND_TIMEOUT_MS;
  const [lockAck, dockAck] = await Promise.all([
    operationsService.awaitCommand(lockCmd.id, effectiveTimeout),
    operationsService.awaitCommand(dockCmd.id, effectiveTimeout),
  ]);

  if (lockAck.status !== 'ACKED' || dockAck.status !== 'ACKED') {
    const dockReason = dockAck.payload?.reason;
    const isWrongDock = dockReason === 'WRONG_DOCK_POSITION';
    throw conflict(
      isWrongDock ? 'WRONG_DOCK_POSITION' : 'RETURN_DEVICE_CHECK_FAILED',
      isWrongDock
        ? 'Cảm biến phát hiện xe đỗ sai vị trí trong ô đỗ.'
        : 'Khóa xe hoặc cảm biến ô đỗ chưa xác nhận thành công.',
      'Chỉnh lại vị trí xe vào đúng ô đỗ và nhấn trả xe lại (chuyến đi vẫn đang được giữ).',
      { lock_command: lockAck, dock_command: dockAck }
    );
  }

  const settings = await getSettingsMap(['vehicle.min_battery_pct', 'charging.urgent_pct', 'charging.target_pct']);
  const minBatteryPct = Number(settings['vehicle.min_battery_pct'] ?? 20);
  const urgentPct = Number(settings['charging.urgent_pct'] ?? 15);
  const targetPct = Number(settings['charging.target_pct'] ?? 90);

  const returnNow = clock.now();
  const outcome = await withTransaction(async (tx) => {
    const reservation = await repo.findReservationById(reservationId, { forUpdate: true }, tx);
    if (!reservation || reservation.status !== 'ACTIVE') {
      throw conflict('TRIP_NOT_ACTIVE', 'Chuyến đi không còn ở trạng thái ACTIVE.');
    }

    const trip = await repo.findActiveTripByReservation(reservationId, { forUpdate: true }, tx);
    if (!trip) {
      throw conflict('ACTIVE_TRIP_NOT_FOUND', 'Không tìm thấy chuyến đi đang diễn ra.');
    }

    // Re-check o do trong cung transaction
    const finalSlotCheck = await fleetService.findSlotForVehicleReturn(
      { hubId: toHubId, studentId, now: returnNow },
      tx
    );
    if (!finalSlotCheck.slot) {
      throw conflict('HUB_FULL', 'Ô đỗ tại Hub đích vừa có xe khác sử dụng.');
    }

    const { vehicle: lockedVehicle } = await fleetService.lockVehicleAndSlotForBooking(
      reservation.vehicle_id,
      returnNow,
      tx
    );
    const fromHub = await fleetService.getHubDetail(trip.from_hub_id).then((r) => r.hub);
    const toHub = finalSlotCheck.hub;

    // §7.1 Cong thuc tieu hao nang luong
    const straightKm = fleetService.haversineKm(
      Number(fromHub.lat),
      Number(fromHub.lng),
      Number(toHub.lat),
      Number(toHub.lng)
    );
    const distanceKm = Math.round(straightKm * 1.3 * 100) / 100;
    const consumption = Number(lockedVehicle.consumption_kwh_per_km || 0.012);
    const capacity = Number(lockedVehicle.battery_capacity_kwh || 0.5);
    const socStart = Number(trip.soc_start ?? lockedVehicle.battery_pct ?? 80);
    const energyKwh = Math.round(distanceKm * consumption * 1000) / 1000;
    const socEnd = Math.round(Math.max(0, socStart - (energyKwh / capacity) * 100) * 10) / 10;

    // Phan loai xe sau tra (§4.1 & §5.7 & UC05)
    let nextHealth = lockedVehicle.health;
    if (reportedFault && nextHealth === 'GOOD') {
      nextHealth = 'NEEDS_CHECK';
    }

    let nextVehicleStatus;
    if (reportedFault || nextHealth !== 'GOOD') {
      nextVehicleStatus = 'PENDING_INSPECTION';
    } else if (socEnd < minBatteryPct) {
      nextVehicleStatus = 'NEEDS_CHARGE';
    } else {
      nextVehicleStatus = 'AVAILABLE';
    }

    const { vehicle: updatedVehicle, slot: updatedSlot } = await fleetService.completeVehicleReturn(
      {
        vehicleId: lockedVehicle.id,
        toHub,
        slotId: finalSlotCheck.slot.id,
        nextStatus: nextVehicleStatus,
        nextHealth,
        batteryPct: socEnd,
        tripId: trip.id,
        studentId,
        reportedFault: Boolean(reportedFault),
        faultNote,
        now: returnNow,
      },
      tx
    );

    // Neu sinh vien co dat o do TRIP truoc do -> hoan tat booking & release hold
    if (finalSlotCheck.parkingBooking) {
      await query(
        `UPDATE parking_bookings SET status = 'COMPLETED' WHERE id = $1`,
        [finalSlotCheck.parkingBooking.id],
        tx
      );
      if (finalSlotCheck.parkingBooking.hold_id) {
        await holds.consume(
          finalSlotCheck.parkingBooking.hold_id,
          { ownerType: 'PARKING_BOOKING', ownerId: finalSlotCheck.parkingBooking.id },
          tx
        );
      }
    }

    // Neu pin < nguong min -> tao ChargingRequest tu dong (UC05 -> UC12)
    let chargingRequest = null;
    if (nextVehicleStatus === 'NEEDS_CHARGE') {
      chargingRequest = await repo.insertAutoChargingRequest(
        {
          vehicleId: lockedVehicle.id,
          hubId: toHub.id,
          requesterId: null,
          type: socEnd <= urgentPct ? 'URGENT' : 'NORMAL',
          batteryAtRequest: socEnd,
          targetPct,
          requestedAt: returnNow,
        },
        tx
      );
    }

    const completedTrip = await repo.completeTrip(
      {
        id: trip.id,
        toHubId: toHub.id,
        endedAt: returnNow,
        socEnd,
        energyKwh,
        distanceKm,
      },
      tx
    );

    transition('RESERVATION', reservation.status, 'COMPLETED');
    await repo.updateReservationStatus(
      { id: reservation.id, status: 'COMPLETED', completedAt: returnNow },
      tx
    );

    await repo.insertNotificationInTx(
      {
        userId: studentId,
        type: 'TRIP_COMPLETED',
        title: `Đã trả xe ${updatedVehicle.code} tại ${toHub.name}`,
        body: `Quãng đường ${distanceKm} km, pin còn ${socEnd}%. Trạng thái xe: ${nextVehicleStatus}.`,
        refType: 'TRIP',
        refId: completedTrip.id,
        createdAt: returnNow,
      },
      tx
    );

    await audit.write(
      {
        actorId: studentId,
        action: 'TRIP_RETURNED',
        entityType: 'TRIP',
        entityId: completedTrip.id,
        before: { status: 'IN_PROGRESS', hub_id: trip.from_hub_id },
        after: {
          status: 'COMPLETED',
          to_hub_id: toHub.id,
          slot_id: updatedSlot.id,
          vehicle_status: nextVehicleStatus,
          reported_fault: Boolean(reportedFault),
          soc_end: socEnd,
          distance_km: distanceKm,
        },
        note: reportedFault ? `Sinh viên báo lỗi: ${faultNote || 'Không có mô tả'}` : null,
      },
      tx
    );

    return {
      reservationId: reservation.id,
      vehicle: updatedVehicle,
      slot: updatedSlot,
      trip: completedTrip,
      chargingRequest,
    };
  });

  const detailed = await repo.findReservationWithDetails(outcome.reservationId);
  return {
    reservation: presentReservation(detailed),
    vehicle: outcome.vehicle,
    slot: outcome.slot,
    trip: outcome.trip,
    charging_request: outcome.chargingRequest,
    device_commands: { lock: lockAck, check_dock: dockAck },
  };
}

export const reservationService = {
  createReservation,
  cancelReservation,
  extendReservation,
  startCheckIn,
  unlockReservation,
  returnVehicle,
  expireIfDue,
  sweepExpiredReservations,
  startReservationExpiryWorker,
  stopReservationExpiryWorker,
  getMyReservations,
  getReservationById,
};

export default reservationService;