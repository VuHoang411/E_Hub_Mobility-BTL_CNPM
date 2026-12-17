import crypto from 'node:crypto';
import { clock } from '../../core/clock.js';
import { query, withTransaction } from '../../core/db.js';
import { holds } from '../../core/holds.js';
import { transition } from '../../core/stateMachine.js';

function scoreRequest(request, now) {
  const battery = Number(request.battery_pct ?? request.battery_at_request ?? 100);
  const waitMinutes = Math.max(0, (now.getTime() - new Date(request.requested_at).getTime()) / 60_000);
  const reserved = request.reserved_start && request.reserved_end
    && now >= new Date(request.reserved_start) && now <= new Date(request.reserved_end) ? 1 : 0;
  const score = 0.40 * (100 - battery) / 100
    + 0.25 * 0
    + 0.25 * reserved
    + 0.10 * Math.min(waitMinutes / 45, 1);
  return { score, tier: battery <= 15 ? 1 : 0, waitMinutes };
}

async function returnFaultedAllocations(tx, hubId) {
  const { rows } = await tx.query(
    `SELECT ca.id AS allocation_id, ca.request_id, ca.hold_id, ca.status AS allocation_status,
            cr.status AS request_status
     FROM charging_allocations ca
     JOIN charging_requests cr ON cr.id = ca.request_id
     JOIN chargers c ON c.id = ca.charger_id
     WHERE c.hub_id = $1 AND c.status = 'FAULTY'
       AND ca.status IN ('ALLOCATED', 'ACTIVE')
       AND cr.status = 'ALLOCATED'
     FOR UPDATE OF ca, cr`,
    [hubId]
  );

  for (const allocation of rows) {
    const allocationStatus = transition('CHARGING_ALLOCATION', allocation.allocation_status, 'RELEASED');
    await tx.query('UPDATE charging_allocations SET status = $2 WHERE id = $1', [allocation.allocation_id, allocationStatus]);
    await holds.release(allocation.hold_id, {
      ownerType: 'CHARGING_ALLOCATION',
      ownerId: allocation.allocation_id,
    }, tx);
    // The demo queue deliberately returns this request to WAITING after its assigned port fails.
    await tx.query("UPDATE charging_requests SET status = 'WAITING' WHERE id = $1", [allocation.request_id]);
  }
}

export async function assignChargers(hubId) {
  return withTransaction(async (tx) => {
    const now = clock.now();
    await returnFaultedAllocations(tx, hubId);

    const { rows: waiting } = await tx.query(
      `SELECT cr.*, v.code AS vehicle_code, v.connector_type, v.battery_pct
       FROM charging_requests cr
       JOIN vehicles v ON v.id = cr.vehicle_id
       WHERE cr.hub_id = $1 AND cr.status = 'WAITING'
         AND NOT EXISTS (
           SELECT 1 FROM charging_allocations existing
           WHERE existing.request_id = cr.id AND existing.status IN ('ALLOCATED', 'ACTIVE')
         )
       ORDER BY cr.requested_at, cr.id
       FOR UPDATE OF cr`,
      [hubId]
    );

    const ranked = waiting.map((request) => ({
      request,
      ...scoreRequest(request, now),
    })).sort((a, b) => b.tier - a.tier
      || b.score - a.score
      || b.waitMinutes - a.waitMinutes
      || new Date(a.request.requested_at) - new Date(b.request.requested_at)
      || String(a.request.id).localeCompare(String(b.request.id)));

    const assigned = [];
    for (const item of ranked) {
      const request = item.request;
      await tx.query('UPDATE charging_requests SET priority_score = $2 WHERE id = $1', [request.id, item.score]);
      const startAt = request.reserved_start && new Date(request.reserved_start) > now
        ? new Date(request.reserved_start)
        : now;
      const endAt = request.reserved_end && new Date(request.reserved_end) > startAt
        ? new Date(request.reserved_end)
        : new Date(startAt.getTime() + 45 * 60_000);
      const chargerResult = await tx.query(
        `SELECT c.* FROM chargers c
         WHERE c.hub_id = $1 AND c.connector_type = $2 AND c.status = 'FREE'
           AND NOT EXISTS (
             SELECT 1 FROM resource_holds rh
             WHERE rh.resource_type = 'CHARGER' AND rh.resource_id = c.id AND rh.status = 'ACTIVE'
               AND (rh.expires_at IS NULL OR rh.expires_at > $3)
               AND tstzrange(rh.start_at, rh.end_at, '[)') && tstzrange($4, $5, '[)')
             )
         ORDER BY c.power_kw DESC, c.code
         FOR UPDATE OF c SKIP LOCKED
         LIMIT 1`,
        [hubId, request.connector_type, now, startAt, endAt]
      );
      const charger = chargerResult.rows[0];
      if (!charger) continue;

      const allocationId = crypto.randomUUID();
      const hold = await holds.acquire({
        resourceType: 'CHARGER',
        resourceId: charger.id,
        ownerType: 'CHARGING_ALLOCATION',
        ownerId: allocationId,
        start: startAt,
        end: endAt,
        expiresAt: endAt,
      }, tx);
      const allocation = await tx.query(
        `INSERT INTO charging_allocations
           (id, request_id, charger_id, hold_id, start_at, end_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'ALLOCATED')
         RETURNING *`,
        [allocationId, request.id, charger.id, hold.id, startAt, endAt]
      );
      const nextStatus = transition('CHARGING_REQUEST', request.status, 'ALLOCATED');
      await tx.query('UPDATE charging_requests SET status = $2 WHERE id = $1', [request.id, nextStatus]);
      assigned.push({ request_id: request.id, allocation: allocation.rows[0], charger_code: charger.code, priority_score: item.score, priority_tier: item.tier });
    }
    return assigned;
  });
}

export async function assignAllChargers() {
  const { rows } = await query('SELECT id FROM hubs WHERE is_active = true ORDER BY code');
  const assigned = [];
  for (const hub of rows) assigned.push(...await assignChargers(hub.id));
  return assigned;
}

export const chargingService = { assignChargers, assignAllChargers };
