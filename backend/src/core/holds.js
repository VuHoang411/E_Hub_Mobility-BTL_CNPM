import { clock } from './clock.js';
import { query } from './db.js';
import { badRequest } from './errors.js';

const VALID_RESOURCE_TYPES = new Set(['VEHICLE', 'SLOT', 'CHARGER']);
const VALID_OWNER_TYPES = new Set([
  'RESERVATION',
  'PARKING_BOOKING',
  'CHARGING_ALLOCATION',
  'RELOCATION_TASK',
]);

/**
 * §5.3 holds.acquire({ resourceType, resourceId, ownerType, ownerId, start, end, expiresAt }, tx)
 * Tao ban ghi resource_holds o trang thai ACTIVE trong cung transaction voi thao tac chiem tai nguyen.
 */
export async function acquire(
  {
    resourceType,
    resourceId,
    ownerType,
    ownerId,
    start = null,
    end = null,
    startAt = null,
    endAt = null,
    expiresAt = null,
  },
  tx
) {
  if (!tx) {
    throw badRequest('HOLD_REQUIRES_TX', 'holds.acquire bat buoc chay trong transaction.');
  }
  if (!VALID_RESOURCE_TYPES.has(resourceType)) {
    throw badRequest('INVALID_HOLD_RESOURCE_TYPE', `Loai tai nguyen hold khong hop le: ${resourceType}.`);
  }
  if (!VALID_OWNER_TYPES.has(ownerType)) {
    throw badRequest('INVALID_HOLD_OWNER_TYPE', `Loai chu so huu hold khong hop le: ${ownerType}.`);
  }
  if (!resourceId || !ownerId) {
    throw badRequest('MISSING_HOLD_IDS', 'Thieu resourceId hoac ownerId khi tao hold.');
  }

  const now = clock.now();
  const effectiveStart = startAt || start || now;
  const effectiveEnd = endAt || end || expiresAt || null;

  const { rows } = await query(
    `INSERT INTO resource_holds (
      resource_type,
      resource_id,
      owner_type,
      owner_id,
      start_at,
      end_at,
      expires_at,
      status,
      created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8)
    RETURNING *`,
    [
      resourceType,
      resourceId,
      ownerType,
      ownerId,
      effectiveStart,
      effectiveEnd,
      expiresAt,
      now,
    ],
    tx
  );

  return rows[0];
}

/**
 * §5.3 holds.release(holdId, { ownerType, ownerId, targetStatus = 'RELEASED' }, tx)
 * Chi giai phong neu hold dang ACTIVE VA owner khop tuyet doi.
 * Sai chu -> bo qua, ghi log, tra { released: false, reason: 'OWNER_MISMATCH' }.
 */
export async function release(holdId, { ownerType, ownerId, targetStatus = 'RELEASED' } = {}, tx) {
  if (!tx) {
    throw badRequest('HOLD_REQUIRES_TX', 'holds.release bat buoc chay trong transaction.');
  }
  if (!holdId) {
    return { released: false, reason: 'NO_HOLD_ID', hold: null };
  }

  const nextStatus = targetStatus === 'EXPIRED' ? 'EXPIRED' : 'RELEASED';

  const { rows } = await query(
    'SELECT * FROM resource_holds WHERE id = $1 FOR UPDATE',
    [holdId],
    tx
  );
  const existing = rows[0] || null;

  if (!existing) {
    console.warn('[holds.release] Khong tim thay hold de giai phong:', { holdId, ownerType, ownerId });
    return { released: false, reason: 'NOT_FOUND', hold: null };
  }

  if (existing.status !== 'ACTIVE') {
    return { released: false, reason: 'NOT_ACTIVE', hold: existing };
  }

  if (existing.owner_type !== ownerType || String(existing.owner_id) !== String(ownerId)) {
    console.warn('[holds.release] Tu choi giai phong hold vi sai chu:', {
      hold_id: holdId,
      expected_owner: { ownerType: existing.owner_type, ownerId: existing.owner_id },
      actual_owner: { ownerType, ownerId },
    });
    return { released: false, reason: 'OWNER_MISMATCH', hold: existing };
  }

  const { rows: updatedRows } = await query(
    `UPDATE resource_holds
     SET status = $2
     WHERE id = $1
     RETURNING *`,
    [holdId, nextStatus],
    tx
  );

  return {
    released: true,
    reason: null,
    hold: updatedRows[0],
  };
}

/**
 * §5.3 holds.consume(holdId, { ownerType, ownerId }, tx)
 * Danh dau hold da duoc dung het (vi du khi sinh vien nhan xe thanh cong o UC04).
 */
export async function consume(holdId, { ownerType, ownerId } = {}, tx) {
  if (!tx) {
    throw badRequest('HOLD_REQUIRES_TX', 'holds.consume bat buoc chay trong transaction.');
  }
  if (!holdId) {
    return { consumed: false, reason: 'NO_HOLD_ID', hold: null };
  }

  const { rows } = await query(
    'SELECT * FROM resource_holds WHERE id = $1 FOR UPDATE',
    [holdId],
    tx
  );
  const existing = rows[0] || null;

  if (!existing) {
    return { consumed: false, reason: 'NOT_FOUND', hold: null };
  }

  if (existing.status !== 'ACTIVE') {
    return { consumed: false, reason: 'NOT_ACTIVE', hold: existing };
  }

  if (existing.owner_type !== ownerType || String(existing.owner_id) !== String(ownerId)) {
    console.warn('[holds.consume] Tu choi consume hold vi sai chu:', {
      hold_id: holdId,
      expected_owner: { ownerType: existing.owner_type, ownerId: existing.owner_id },
      actual_owner: { ownerType, ownerId },
    });
    return { consumed: false, reason: 'OWNER_MISMATCH', hold: existing };
  }

  const { rows: updatedRows } = await query(
    `UPDATE resource_holds
     SET status = 'CONSUMED'
     WHERE id = $1
     RETURNING *`,
    [holdId],
    tx
  );

  return {
    consumed: true,
    reason: null,
    hold: updatedRows[0],
  };
}

/**
 * Gia han thoi diem het han cua hold chinh chu (dung cho UC03 extend +10' va grace +3').
 */
export async function extendExpiry(holdId, { ownerType, ownerId, expiresAt }, tx) {
  if (!tx) {
    throw badRequest('HOLD_REQUIRES_TX', 'holds.extendExpiry bat buoc chay trong transaction.');
  }
  const { rows } = await query(
    `UPDATE resource_holds
     SET expires_at = $4,
         end_at = $4
     WHERE id = $1
       AND status = 'ACTIVE'
       AND owner_type = $2
       AND owner_id = $3
     RETURNING *`,
    [holdId, ownerType, ownerId, expiresAt],
    tx
  );
  return rows[0] || null;
}

export async function findById(holdId, tx = null) {
  const { rows } = await query(
    'SELECT * FROM resource_holds WHERE id = $1',
    [holdId],
    tx
  );
  return rows[0] || null;
}

export const holds = {
  acquire,
  release,
  consume,
  extendExpiry,
  findById,
};

export default holds;