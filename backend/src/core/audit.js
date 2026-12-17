import { query } from './db.js';
import { clock } from './clock.js';
import { demoStore, isDemoMode } from './demoStore.js';

/**
 * Ghi nhat ky kiem toan vao bang audit_logs (§3.1, §5.9).
 * Dung cho: doi vai tro/khoa tai khoan, cau hinh, phe duyet plan,
 * override uu tien sac, ap dung de xuat mo phong, xac minh camera,
 * xem bang chung, dong su co.
 */
export async function write(
  {
    actorId = null,
    action,
    entityType,
    entityId = null,
    before = null,
    after = null,
    note = null,
  },
  tx = null
) {
  if (!action || !entityType) {
    throw new Error('audit.write yeu cau action va entityType.');
  }

  const ts = clock.now();
  if (isDemoMode()) {
    const entry = {
      id: demoStore.id('audit'),
      ts: ts.toISOString(),
      actor_id: actorId,
      action: String(action),
      entity_type: String(entityType),
      entity_id: entityId == null ? null : String(entityId),
      before: before ?? null,
      after: after ?? null,
      note,
    };
    demoStore.auditLogs.unshift(entry);
    return entry;
  }
  const { rows } = await query(
    `INSERT INTO audit_logs (
      ts, actor_id, action, entity_type, entity_id, before, after, note
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
    RETURNING id, ts, actor_id, action, entity_type, entity_id, before, after, note`,
    [
      ts,
      actorId,
      String(action),
      String(entityType),
      entityId == null ? null : String(entityId),
      before === undefined || before === null ? null : JSON.stringify(before),
      after === undefined || after === null ? null : JSON.stringify(after),
      note,
    ],
    tx
  );
  return rows[0];
}

export async function listLogs({ limit = 100, entityType = null, actorId = null } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  if (isDemoMode()) {
    return demoStore.auditLogs
      .filter((entry) => (!entityType || entry.entity_type === entityType)
        && (!actorId || entry.actor_id === actorId))
      .slice(0, safeLimit);
  }
  const conditions = [];
  const params = [];

  if (entityType) {
    params.push(entityType);
    conditions.push(`al.entity_type = $${params.length}`);
  }
  if (actorId) {
    params.push(actorId);
    conditions.push(`al.actor_id = $${params.length}`);
  }

  params.push(safeLimit);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows } = await query(
    `SELECT al.id, al.ts, al.actor_id, u.username AS actor_username, u.full_name AS actor_name,
            al.action, al.entity_type, al.entity_id, al.before, al.after, al.note
     FROM audit_logs al
     LEFT JOIN users u ON u.id = al.actor_id
     ${whereClause}
     ORDER BY al.ts DESC
     LIMIT $${params.length}`,
    params
  );
  return rows;
}

export const audit = {
  write,
  listLogs,
};

export default audit;