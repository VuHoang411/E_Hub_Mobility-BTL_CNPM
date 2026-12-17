import { query } from './db.js';
import { clock } from './clock.js';
import { notFound } from './errors.js';
import { isDemoMode, demoStore } from './demoStore.js';

let savepointSeq = 0;

/**
 * Ghi thong bao vao bang notifications trong cung transaction nghiep vu (§5.2, §5.9).
 * Quy tac 10: That bai ghi thong bao KHONG duoc lam hong nghiep vu — khi chay trong tx,
 * su dung SAVEPOINT de rollback cuc bo neu co loi DB ma khong lam abort transaction chinh.
 */
export async function notify(userId, kind, title, body, ref = null, tx = null) {
  if (!userId || !kind || !title) {
    console.warn('[notify] Bo qua thong bao thieu tham so bat buoc:', { userId, kind, title });
    return null;
  }

  const refType = ref?.type ?? ref?.refType ?? ref?.ref_type ?? null;
  const refIdRaw = ref?.id ?? ref?.refId ?? ref?.ref_id ?? null;
  const refId = refIdRaw == null ? null : String(refIdRaw);
  const createdAt = clock.now();

  const sql = `
    INSERT INTO notifications (
      user_id, kind, title, body, ref_type, ref_id, created_at, read_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)
    RETURNING id, user_id, kind, title, body, ref_type, ref_id, created_at, read_at
  `;
  const params = [userId, String(kind), String(title), String(body ?? ''), refType, refId, createdAt];

  if (isDemoMode()) {
    const item = { id:demoStore.id('noti'), user_id:userId, kind:String(kind), title:String(title), body:String(body??''), ref_type:refType, ref_id:refId, created_at:createdAt.toISOString(), read_at:null };
    const arr = demoStore.notifications.get(userId)||[];
    arr.unshift(item); demoStore.notifications.set(userId,arr);
    return item;
  }

  if (tx) {
    savepointSeq += 1;
    const spName = `sp_notify_${savepointSeq}`;
    try {
      await tx.query(`SAVEPOINT ${spName}`);
      const { rows } = await tx.query(sql, params);
      await tx.query(`RELEASE SAVEPOINT ${spName}`);
      return rows[0];
    } catch (err) {
      try {
        await tx.query(`ROLLBACK TO SAVEPOINT ${spName}`);
        await tx.query(`RELEASE SAVEPOINT ${spName}`);
      } catch (rbErr) {
        console.error('[notify] Loi khi rollback savepoint thong bao:', rbErr.message);
      }
      console.error('[notify] Ghi thong bao trong transaction that bai (da bo qua an toan):', err.message);
      return null;
    }
  }

  try {
    const { rows } = await query(sql, params);
    return rows[0];
  } catch (err) {
    console.error('[notify] Ghi thong bao that bai (da bo qua an toan):', err.message);
    return null;
  }
}

export async function listForUser(userId, { unreadOnly = false, limit = 50 } = {}) {
  if (isDemoMode()) {
    let items=demoStore.notifications.get(userId)||[];
    if(unreadOnly) items=items.filter(i=>!i.read_at);
    const safeLimit=Math.min(Math.max(Number(limit)||50,1),200);
    const all=demoStore.notifications.get(userId)||[];
    return { items:items.slice(0,safeLimit), unread_count:all.filter(i=>!i.read_at).length };
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const unreadFilter = unreadOnly ? 'AND read_at IS NULL' : '';

  const [listRes, countRes] = await Promise.all([
    query(
      `SELECT id, user_id, kind, title, body, ref_type, ref_id, created_at, read_at
       FROM notifications
       WHERE user_id = $1 ${unreadFilter}
       ORDER BY created_at DESC
       LIMIT $2`,
      [userId, safeLimit]
    ),
    query(
      `SELECT count(*)::int AS unread_count
       FROM notifications
       WHERE user_id = $1 AND read_at IS NULL`,
      [userId]
    ),
  ]);

  return {
    items: listRes.rows,
    unread_count: countRes.rows[0].unread_count,
  };
}

export async function markRead(notificationId, userId) {
  if (isDemoMode()) {
    const item=(demoStore.notifications.get(userId)||[]).find(i=>i.id===notificationId);
    if(!item) throw notFound('NOTIFICATION_NOT_FOUND','Không tìm thấy thông báo thuộc tài khoản của bạn.','Thông báo không tồn tại hoặc thuộc người dùng khác.');
    item.read_at=clock.now().toISOString();
    return item;
  }
  const now = clock.now();
  const { rows } = await query(
    `UPDATE notifications
     SET read_at = COALESCE(read_at, $3)
     WHERE id = $1 AND user_id = $2
     RETURNING id, user_id, kind, title, body, ref_type, ref_id, created_at, read_at`,
    [notificationId, userId, now]
  );

  if (rows.length === 0) {
    throw notFound(
      'NOTIFICATION_NOT_FOUND',
      'Khong tim thay thong bao thuoc tai khoan cua ban.',
      'Thong bao khong ton tai hoac thuoc nguoi dung khac.'
    );
  }
  return rows[0];
}

export default notify;