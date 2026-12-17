import crypto from 'node:crypto';
import { audit } from '../../core/audit.js';
import { clock } from '../../core/clock.js';
import { query, withTransaction } from '../../core/db.js';
import { conflict, notFound } from '../../core/errors.js';
import { holds } from '../../core/holds.js';
import { aggregatePlanStatus, transition } from '../../core/stateMachine.js';
import * as chargingService from './charging.js';

async function markSuggestionStale(tx, suggestion) {
  const status = transition('SIM_SUGGESTION', suggestion.status, 'STALE');
  await tx.query('UPDATE sim_suggestions SET status = $2 WHERE id = $1', [suggestion.id, status]);
  return { stale: true, reason: 'Nguồn xe hoặc ô đích đã thay đổi; đề xuất được đánh dấu STALE.' };
}

export async function applySuggestion(suggestionId, actorId) {
  const outcome = await withTransaction(async (tx) => {
    const suggestionResult = await tx.query(
      `SELECT * FROM sim_suggestions WHERE id = $1 FOR UPDATE`,
      [suggestionId]
    );
    const suggestion = suggestionResult.rows[0];
    if (!suggestion) throw notFound('SIM_SUGGESTION_NOT_FOUND', 'Không tìm thấy đề xuất mô phỏng.');
    if (suggestion.status !== 'PROPOSED') throw conflict('SIM_SUGGESTION_NOT_PROPOSED', 'Đề xuất không còn ở trạng thái chờ áp dụng.');
    if (suggestion.action_type === 'REDIRECT_USERS' || suggestion.action_type === 'RESCHEDULE_CHARGING') {
      const now=clock.now();
      let hubId=suggestion.from_hub_id;
      if(suggestion.action_type==='REDIRECT_USERS'){
        const source=await tx.query('SELECT id,code FROM hubs WHERE id=$1 AND is_active=true',[suggestion.from_hub_id]);
        const destination=await tx.query('SELECT id,code FROM hubs WHERE id=$1 AND is_active=true',[suggestion.to_hub_id]);
        if(!source.rows[0]||!destination.rows[0])return markSuggestionStale(tx,suggestion);
        await tx.query(`INSERT INTO network_notices(hub_id,kind,message,is_active,created_by,created_at) VALUES($1,'REDIRECT',$2,true,$3,$4)`,[source.rows[0].id,`Hub ${source.rows[0].code} đang thiếu xe. Vui lòng đến ${destination.rows[0].code} để thuê xe.`,actorId,now]);
      }else{
        const hub=await tx.query('SELECT id FROM hubs WHERE id=$1 AND is_active=true',[suggestion.from_hub_id]);
        if(!hub.rows[0])return markSuggestionStale(tx,suggestion);
        hubId=hub.rows[0].id;
      }
      const status=transition('SIM_SUGGESTION',suggestion.status,'APPLIED');
      await tx.query('UPDATE sim_suggestions SET status=$2,applied_by=$3,applied_at=$4 WHERE id=$1',[suggestion.id,status,actorId,now]);
      await audit.write({actorId,action:'SIMULATION_SUGGESTION_APPLIED',entityType:'SIM_SUGGESTION',entityId:suggestion.id,before:{status:suggestion.status},after:{status,action_type:suggestion.action_type,hub_id:hubId}},tx);
      return {stale:false,action_type:suggestion.action_type,hub_id:hubId};
    }
    if (suggestion.action_type !== 'RELOCATE_VEHICLE' || !suggestion.from_hub_id || !suggestion.to_hub_id) {
      throw conflict('SIM_SUGGESTION_NOT_DISPATCHABLE', 'Chỉ đề xuất điều chuyển xe mới tạo được nhiệm vụ.');
    }

    const now = clock.now();
    const sourceResult = await tx.query(
      `SELECT h.id, h.code, hc.min_stock
       FROM hubs h
       JOIN hub_configs hc ON hc.hub_id = h.id AND hc.is_active = true
       WHERE h.id = $1 AND h.is_active = true
       FOR UPDATE OF h, hc`,
      [suggestion.from_hub_id]
    );
    const destinationResult = await tx.query(
      'SELECT id, code FROM hubs WHERE id = $1 AND is_active = true FOR UPDATE',
      [suggestion.to_hub_id]
    );
    if (!sourceResult.rows[0] || !destinationResult.rows[0]) return markSuggestionStale(tx, suggestion);

    const source = sourceResult.rows[0];
    const destination = destinationResult.rows[0];
    const vehicleResult = await tx.query(
      `SELECT v.* FROM vehicles v
       WHERE v.hub_id = $1 AND v.ownership = 'SHARED'
         AND v.status = 'AVAILABLE' AND v.health = 'GOOD'
         AND v.battery_pct >= 20
         AND NOT EXISTS (
           SELECT 1 FROM resource_holds rh
           WHERE rh.resource_type = 'VEHICLE' AND rh.resource_id = v.id AND rh.status = 'ACTIVE'
         )
         AND NOT EXISTS (
           SELECT 1 FROM incidents i
           WHERE i.resource_type = 'VEHICLE' AND i.resource_id = v.id
             AND i.status NOT IN ('CLOSED', 'CANCELLED')
         )
         ORDER BY v.battery_pct DESC, v.code
         FOR UPDATE OF v`,
      [source.id]
    );
    if (vehicleResult.rows.length - 1 < source.min_stock) return markSuggestionStale(tx, suggestion);
    const slotResult = await tx.query(
      `SELECT s.* FROM parking_slots s
       WHERE s.hub_id = $1 AND s.status = 'FREE' AND s.is_active = true
         AND NOT EXISTS (
           SELECT 1 FROM resource_holds rh
           WHERE rh.resource_type = 'SLOT' AND rh.resource_id = s.id AND rh.status = 'ACTIVE'
         )
       ORDER BY s.code
       FOR UPDATE OF s SKIP LOCKED
       LIMIT 1`,
      [destination.id]
    );
    if (!vehicleResult.rows[0] || !slotResult.rows[0]) return markSuggestionStale(tx, suggestion);

    const vehicle = vehicleResult.rows[0];
    const slot = slotResult.rows[0];
    const planId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const vehicleHold = await holds.acquire({
      resourceType: 'VEHICLE', resourceId: vehicle.id,
      ownerType: 'RELOCATION_TASK', ownerId: taskId,
    }, tx);
    const slotHold = await holds.acquire({
      resourceType: 'SLOT', resourceId: slot.id,
      ownerType: 'RELOCATION_TASK', ownerId: taskId,
    }, tx);
    const planResult = await tx.query(
      `INSERT INTO relocation_plans
         (id, status, created_by, approved_by, created_at, approved_at, auto_approved, reason)
       VALUES ($1, 'APPROVED', $2, $2, $3, $3, false, $4)
       RETURNING *`,
      [planId, actorId, now, suggestion.note || 'Áp dụng đề xuất What-if']
    );
    const taskResult = await tx.query(
      `INSERT INTO relocation_tasks
         (id, plan_id, vehicle_id, src_hub_id, dst_hub_id, dst_slot_id,
          vehicle_hold_id, slot_hold_id, staff_id, status, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'APPROVED', $10)
       RETURNING *`,
      [taskId, planId, vehicle.id, source.id, destination.id, slot.id,
        vehicleHold.id, slotHold.id, actorId, now]
    );
    const status = transition('SIM_SUGGESTION', suggestion.status, 'APPLIED');
    await tx.query(
      'UPDATE sim_suggestions SET status = $2, applied_by = $3, applied_at = $4 WHERE id = $1',
      [suggestion.id, status, actorId, now]
    );
    await audit.write({
      actorId, action: 'SIMULATION_SUGGESTION_APPLIED', entityType: 'SIM_SUGGESTION',
      entityId: suggestion.id, before: { status: suggestion.status },
      after: { status, plan_id: planId, task_id: taskId },
    }, tx);
    return { stale: false, plan: planResult.rows[0], task: taskResult.rows[0], vehicle_code: vehicle.code, src_code: source.code, dst_code: destination.code, dst_slot_code: slot.code };
  });

  if (outcome.stale) {
    throw conflict('SIM_SUGGESTION_STALE', outcome.reason, 'Chạy lại What-if để tạo đề xuất từ trạng thái hiện tại.');
  }
  if(outcome.action_type==='RESCHEDULE_CHARGING')await chargingService.assignChargers(outcome.hub_id);
  return outcome;
}

export async function performTaskAction(taskId, action, actorId) {
  const normalizedAction = String(action || '').toLowerCase();
  if (!['accept', 'depart', 'arrive'].includes(normalizedAction)) {
    throw conflict('INVALID_TASK_ACTION', 'Chỉ hỗ trợ nhận nhiệm vụ, rời Hub và xác nhận đã đến.');
  }

  return withTransaction(async (tx) => {
    const taskResult = await tx.query('SELECT * FROM relocation_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    const task = taskResult.rows[0];
    if (!task) throw notFound('TASK_NOT_FOUND', 'Không tìm thấy nhiệm vụ điều chuyển.');
    const now = clock.now();

    if (normalizedAction === 'accept') {
      const status = transition('RELOCATION_TASK', task.status, 'ACCEPTED');
      const result = await tx.query(
        'UPDATE relocation_tasks SET status = $2, staff_id = $3 WHERE id = $1 RETURNING *',
        [task.id, status, actorId]
      );
      await audit.write({ actorId, action: 'RELOCATION_TASK_ACCEPT', entityType: 'RELOCATION_TASK', entityId: task.id, before: { status: task.status }, after: { status } }, tx);
      return { task: result.rows[0] };
    }

    const vehicleResult = await tx.query('SELECT * FROM vehicles WHERE id = $1 FOR UPDATE', [task.vehicle_id]);
    const vehicle = vehicleResult.rows[0];
    if (!vehicle) throw notFound('DISPATCH_VEHICLE_NOT_FOUND', 'Xe điều chuyển không còn tồn tại.');

    if (normalizedAction === 'depart') {
      const taskStatus = transition('RELOCATION_TASK', task.status, 'IN_TRANSIT');
      if (vehicle.hub_id !== task.src_hub_id || vehicle.status !== 'AVAILABLE') {
        throw conflict('DISPATCH_VEHICLE_CHANGED', 'Xe không còn khả dụng tại Hub nguồn.');
      }
      const vehicleStatus = transition('VEHICLE', vehicle.status, 'IN_TRANSIT');
      if (vehicle.slot_id) {
        const sourceSlotResult = await tx.query('SELECT * FROM parking_slots WHERE id = $1 FOR UPDATE', [vehicle.slot_id]);
        const sourceSlot = sourceSlotResult.rows[0];
        if (sourceSlot?.status === 'OCCUPIED' && sourceSlot.current_vehicle_id === vehicle.id) {
          transition('SLOT', sourceSlot.status, 'FREE');
          await tx.query("UPDATE parking_slots SET status = 'FREE', current_vehicle_id = NULL WHERE id = $1", [sourceSlot.id]);
        }
      }
      await tx.query(
        "UPDATE vehicles SET status = $2, hub_id = NULL, slot_id = NULL, is_locked = true WHERE id = $1",
        [vehicle.id, vehicleStatus]
      );
      const updatedTask = await tx.query(
        'UPDATE relocation_tasks SET status = $2, departed_at = $3 WHERE id = $1 RETURNING *',
        [task.id, taskStatus, now]
      );
      const planResult = await tx.query('SELECT * FROM relocation_plans WHERE id = $1 FOR UPDATE', [task.plan_id]);
      if (planResult.rows[0]?.status === 'APPROVED') {
        const planStatus = transition('RELOCATION_PLAN', planResult.rows[0].status, 'IN_PROGRESS');
        await tx.query('UPDATE relocation_plans SET status = $2 WHERE id = $1', [task.plan_id, planStatus]);
      }
      await audit.write({ actorId, action: 'RELOCATION_TASK_DEPART', entityType: 'RELOCATION_TASK', entityId: task.id, before: { status: task.status }, after: { status: taskStatus, vehicle_status: vehicleStatus } }, tx);
      return { task: updatedTask.rows[0] };
    }

    const taskStatus = transition('RELOCATION_TASK', task.status, 'COMPLETED');
    const vehicleStatus = transition('VEHICLE', vehicle.status, 'AVAILABLE');
    if (vehicle.status !== 'IN_TRANSIT' || vehicle.hub_id !== null) {
      throw conflict('TASK_NOT_IN_TRANSIT', 'Xe phải rời Hub nguồn trước khi xác nhận đã đến.');
    }
    const destinationSlotResult = await tx.query('SELECT * FROM parking_slots WHERE id = $1 FOR UPDATE', [task.dst_slot_id]);
    const destinationSlot = destinationSlotResult.rows[0];
    if (!destinationSlot || destinationSlot.status !== 'FREE') {
      throw conflict('DISPATCH_DESTINATION_FULL', 'Ô đỗ đích không còn trống; nhiệm vụ chưa được hoàn tất.');
    }
    transition('SLOT', destinationSlot.status, 'OCCUPIED');
    await tx.query(
      "UPDATE parking_slots SET status = 'OCCUPIED', current_vehicle_id = $2 WHERE id = $1",
      [destinationSlot.id, vehicle.id]
    );
    await tx.query(
      `UPDATE vehicles SET status = $2, hub_id = $3, slot_id = $4,
         lat = h.lat, lng = h.lng, is_locked = true
       FROM hubs h WHERE vehicles.id = $1 AND h.id = $3`,
      [vehicle.id, vehicleStatus, task.dst_hub_id, destinationSlot.id]
    );
    const vehicleReleased = await holds.release(task.vehicle_hold_id, { ownerType: 'RELOCATION_TASK', ownerId: task.id }, tx);
    const slotReleased = await holds.release(task.slot_hold_id, { ownerType: 'RELOCATION_TASK', ownerId: task.id }, tx);
    if (!vehicleReleased.released || !slotReleased.released) {
      throw conflict('DISPATCH_HOLD_OWNERSHIP_MISMATCH', 'Không thể giải phóng hold vì chủ sở hữu không trùng với nhiệm vụ.');
    }
    const updatedTask = await tx.query(
      'UPDATE relocation_tasks SET status = $2, arrived_at = $3 WHERE id = $1 RETURNING *',
      [task.id, taskStatus, now]
    );
    const planResult = await tx.query('SELECT * FROM relocation_plans WHERE id = $1 FOR UPDATE', [task.plan_id]);
    if (planResult.rows[0]) {
      const tasksResult = await tx.query('SELECT id, status, departed_at FROM relocation_tasks WHERE plan_id = $1', [task.plan_id]);
      const aggregate = aggregatePlanStatus(tasksResult.rows.map((row) => row.id === task.id ? { ...row, status: taskStatus } : row));
      if (aggregate && aggregate !== planResult.rows[0].status) {
        const planStatus = transition('RELOCATION_PLAN', planResult.rows[0].status, aggregate);
        await tx.query('UPDATE relocation_plans SET status = $2 WHERE id = $1', [task.plan_id, planStatus]);
      }
    }
    await audit.write({ actorId, action: 'RELOCATION_TASK_ARRIVE', entityType: 'RELOCATION_TASK', entityId: task.id, before: { status: task.status }, after: { status: taskStatus, vehicle_status: vehicleStatus } }, tx);
    return { task: updatedTask.rows[0] };
  });
}

export const dispatchService = { applySuggestion, performTaskAction };
