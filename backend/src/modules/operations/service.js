import { EventEmitter } from 'node:events';
import { audit } from '../../core/audit.js';
import { clock } from '../../core/clock.js';
import { withTransaction } from '../../core/db.js';
import { badRequest, notFound } from '../../core/errors.js';
import { getSetting } from '../../core/settings.js';
import { transition } from '../../core/stateMachine.js';
import { notify } from '../../core/notify.js';
import { demoStore, isDemoMode } from '../../core/demoStore.js';
import * as fleetService from '../fleet/service.js';
import * as repo from './repo.js';

export const VALID_DEVICE_TYPES = Object.freeze(['LOCK', 'CHARGER', 'SLOT_SENSOR']);
export const VALID_COMMANDS = Object.freeze([
  'LOCK',
  'UNLOCK',
  'CHECK_DOCK',
  'CHECK_SAFETY',
  'ENABLE_POWER',
  'DISABLE_POWER',
  'LOCK_PORT',
]);
export const VALID_TELEMETRY_SOURCES = Object.freeze(['VEHICLE', 'SLOT', 'CHARGER']);
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const ALERT_SEVERITY_RANK = Object.freeze({ INFO: 1, WARNING: 2, CRITICAL: 3 });

// Kenh su kien noi bo de Virtual Device va awaitCommand phan ung tuc thi, khong spam DB
export const deviceCommandEvents = new EventEmitter();
deviceCommandEvents.setMaxListeners(100);

// Luu moc thoi gian thuc (ms) khi lenh duoc tao de tinh do tre ACK va timeout 10s doc lap voi toc do demo clock
const pendingRealCreatedAt = new Map();

export function getCommandRealCreatedAt(commandId) {
  return pendingRealCreatedAt.get(commandId) || null;
}

/**
 * Tao ban ghi device_commands o trang thai PENDING (§3.7, §5.4).
 * Su dung clock.now() cho requested_at.
 */
export async function createDeviceCommand(
  { deviceType, targetId, command, payload = {}, requestedBy = null },
  tx = null
) {
  if (!VALID_DEVICE_TYPES.includes(deviceType)) {
    throw badRequest(
      'INVALID_DEVICE_TYPE',
      `Loai thiet bi khong hop le: ${deviceType}.`,
      `Chi chap nhan: ${VALID_DEVICE_TYPES.join(', ')}.`
    );
  }
  if (!targetId) {
    throw badRequest('MISSING_TARGET_ID', 'Thieu ma doi tuong thiet bi (targetId).');
  }
  if (!VALID_COMMANDS.includes(command)) {
    throw badRequest(
      'INVALID_DEVICE_COMMAND',
      `Lenh thiet bi khong hop le: ${command}.`,
      `Chi chap nhan: ${VALID_COMMANDS.join(', ')}.`
    );
  }

  if (isDemoMode()) {
    const created = {
      id: demoStore.id('command'),
      device_type: deviceType,
      target_id: targetId,
      command,
      status: 'PENDING',
      payload: payload || {},
      requested_by: requestedBy,
      requested_at: clock.now().toISOString(),
      acked_at: null,
    };
    demoStore.deviceCommands.unshift(created);
    pendingRealCreatedAt.set(created.id, Date.now());
    deviceCommandEvents.emit('created', created);
    return created;
  }

  const created = await repo.insertDeviceCommand(
    {
      deviceType,
      targetId,
      command,
      payload,
      requestedBy,
      requestedAt: clock.now(),
    },
    tx
  );

  pendingRealCreatedAt.set(created.id, Date.now());
  deviceCommandEvents.emit('created', created);
  return created;
}

/**
 * Xac nhan ket qua lenh thiet bi (ACKED hoac FAILED) — dung cho endpoint POST /api/device-commands/:id/ack.
 * Moi chuyen trang thai bat buoc di qua stateMachine.transition().
 */
export async function ackDeviceCommand(
  commandId,
  { result = 'ACKED', payload = {}, reason = null } = {}
) {
  const normalizedResult = String(result || 'ACKED').toUpperCase();
  if (normalizedResult !== 'ACKED' && normalizedResult !== 'FAILED') {
    throw badRequest(
      'INVALID_ACK_RESULT',
      `Ket qua phan hoi thiet bi khong hop le: ${result}.`,
      'Chi chap nhan ACKED hoac FAILED.'
    );
  }

  if (isDemoMode()) {
    const existing = demoStore.deviceCommands.find((item) => item.id === commandId);
    if (!existing) throw notFound('DEVICE_COMMAND_NOT_FOUND', 'Không tìm thấy lệnh thiết bị.');
    if (existing.status === 'PENDING') {
      existing.status = transition('DEVICE_COMMAND', existing.status, normalizedResult);
      existing.payload = {
        ...(existing.payload || {}),
        ...(payload && typeof payload === 'object' ? payload : {}),
        ...(reason ? { reason } : {}),
      };
      existing.acked_at = clock.now().toISOString();
    }
    pendingRealCreatedAt.delete(existing.id);
    deviceCommandEvents.emit(`settled:${existing.id}`, existing);
    deviceCommandEvents.emit('settled', existing);
    return existing;
  }

  const updated = await withTransaction(async (tx) => {
    const existing = await repo.findDeviceCommandById(commandId, { forUpdate: true }, tx);
    if (!existing) {
      throw notFound(
        'DEVICE_COMMAND_NOT_FOUND',
        'Khong tim thay lenh thiet bi.',
        'Kiem tra lai ma device_command.'
      );
    }

    if (existing.status === normalizedResult) {
      return existing;
    }

    const nextStatus = transition('DEVICE_COMMAND', existing.status, normalizedResult);
    const mergedPayload = {
      ...(existing.payload && typeof existing.payload === 'object' ? existing.payload : {}),
      ...(payload && typeof payload === 'object' ? payload : {}),
      ...(reason ? { reason } : {}),
    };

    return repo.updateDeviceCommandStatus(
      {
        id: existing.id,
        status: nextStatus,
        payload: mergedPayload,
        ackedAt: clock.now(),
      },
      tx
    );
  });

  pendingRealCreatedAt.delete(updated.id);
  deviceCommandEvents.emit(`settled:${updated.id}`, updated);
  deviceCommandEvents.emit('settled', updated);
  return updated;
}

/**
 * Danh dau lenh PENDING qua han sang TIMEOUT (§5.4).
 * Neu lenh vua duoc ACK/FAILED truoc khi khoa dong, giu nguyen ket qua do (idempotent).
 */
export async function timeoutDeviceCommand(commandId, { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
  if (isDemoMode()) {
    const existing = demoStore.deviceCommands.find((item) => item.id === commandId);
    if (!existing) throw notFound('DEVICE_COMMAND_NOT_FOUND', 'Không tìm thấy lệnh thiết bị.');
    if (existing.status === 'PENDING') {
      existing.status = transition('DEVICE_COMMAND', existing.status, 'TIMEOUT');
      existing.payload = { ...(existing.payload || {}), reason: 'DEVICE_ACK_TIMEOUT', timeout_ms: timeoutMs };
      existing.acked_at = clock.now().toISOString();
    }
    pendingRealCreatedAt.delete(existing.id);
    deviceCommandEvents.emit(`settled:${existing.id}`, existing);
    return existing;
  }

  const updated = await withTransaction(async (tx) => {
    const existing = await repo.findDeviceCommandById(commandId, { forUpdate: true }, tx);
    if (!existing) {
      throw notFound(
        'DEVICE_COMMAND_NOT_FOUND',
        'Khong tim thay lenh thiet bi.',
        'Kiem tra lai ma device_command.'
      );
    }

    if (existing.status !== 'PENDING') {
      return existing;
    }

    const nextStatus = transition('DEVICE_COMMAND', existing.status, 'TIMEOUT');
    const mergedPayload = {
      ...(existing.payload && typeof existing.payload === 'object' ? existing.payload : {}),
      reason: 'DEVICE_ACK_TIMEOUT',
      timeout_ms: timeoutMs,
    };

    return repo.updateDeviceCommandStatus(
      {
        id: existing.id,
        status: nextStatus,
        payload: mergedPayload,
        ackedAt: clock.now(),
      },
      tx
    );
  });

  pendingRealCreatedAt.delete(updated.id);
  deviceCommandEvents.emit(`settled:${updated.id}`, updated);
  deviceCommandEvents.emit('settled', updated);
  return updated;
}

export async function getDeviceCommand(commandId) {
  if (isDemoMode()) {
    const item = demoStore.deviceCommands.find((command) => command.id === commandId);
    if (!item) throw notFound('DEVICE_COMMAND_NOT_FOUND', 'Không tìm thấy lệnh thiết bị.');
    return item;
  }
  const cmd = await repo.findDeviceCommandById(commandId);
  if (!cmd) {
    throw notFound(
      'DEVICE_COMMAND_NOT_FOUND',
      'Khong tim thay lenh thiet bi.',
      'Kiem tra lai ma lenh.'
    );
  }
  return cmd;
}

export async function listDeviceCommands({ limit = 30 } = {}) {
  if (isDemoMode()) return demoStore.deviceCommands.slice(0, Math.min(Math.max(Number(limit) || 30, 1), 200));
  return repo.listRecentDeviceCommands(limit);
}

export async function listPendingDeviceCommands({ limit = 50 } = {}) {
  if (isDemoMode()) return demoStore.deviceCommands.filter((item) => item.status === 'PENDING').slice(0, limit);
  return repo.listPendingDeviceCommands(limit);
}

function parseNullableBoolean(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return Boolean(value);
  if (typeof value === 'string') {
    if (['true', '1'].includes(value.toLowerCase())) return true;
    if (['false', '0'].includes(value.toLowerCase())) return false;
  }
  throw badRequest('INVALID_TELEMETRY_VALUE', `Giá trị ${fieldName} không hợp lệ.`);
}

function optionalNumber(value, fieldName, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw badRequest('INVALID_TELEMETRY_VALUE', `Giá trị ${fieldName} không hợp lệ.`);
  }
  return parsed;
}

function severityRank(value) {
  return ALERT_SEVERITY_RANK[String(value || '').toUpperCase()] || 0;
}

export function getTelemetryIgnoreReason(
  existing,
  { sensorTs, seq, hasSequence = false, sourcePriority = 1 }
) {
  if (!existing) return null;
  const incomingTs = sensorTs instanceof Date ? sensorTs.getTime() : new Date(sensorTs).getTime();
  const currentTs = new Date(existing.sensor_ts).getTime();
  if (incomingTs < currentTs) return 'STALE_TIMESTAMP';

  const currentSeq = Number(existing.seq || 0);
  if (hasSequence && Number(seq) > 0 && currentSeq > 0 && Number(seq) <= currentSeq) {
    return 'STALE_SEQUENCE';
  }
  if (Number(sourcePriority) < Number(existing.source_priority || 0)) {
    return 'LOWER_SOURCE_PRIORITY';
  }
  return null;
}

export function isTelemetryOutdated(sensorTs, now, freshMinutes) {
  const sensorMs = sensorTs instanceof Date ? sensorTs.getTime() : new Date(sensorTs).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  return !Number.isFinite(sensorMs) || !Number.isFinite(nowMs)
    || nowMs - sensorMs > Number(freshMinutes) * 60_000;
}

async function recordTriggeredAlert({ rule, hub, resourceType, resourceId, valueLabel, tx, now }) {
  const dedupKey = `${rule.id}:${hub.hub_id}:${resourceId || hub.hub_id}`;
  const message = `${hub.hub_code}: ${valueLabel} (ngưỡng ${rule.threshold}, mức ${rule.severity}).`;
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [dedupKey]);
  const current = await repo.findAlertByDedupKey(dedupKey, tx);
  if (!current) {
    const recipientId = await repo.findAlertRecipient(tx);
    const created = await repo.insertAlert({
      ruleId: rule.id,
      hubId: hub.hub_id,
      resourceType,
      resourceId: resourceId || hub.hub_id,
      dedupKey,
      severity: rule.severity,
      recipientId,
      message,
      now,
    }, tx);
    if (recipientId) {
      await notify(recipientId, 'ALERT_NEW', 'Cảnh báo vận hành mới', message,
        { type: 'ALERT', id: created.id }, tx);
    }
    return created;
  }

  const escalated = severityRank(rule.severity) > severityRank(current.last_notified_severity || current.severity);
  const updated = await repo.updateAlertOccurrence({
    id: current.id,
    severity: severityRank(rule.severity) > severityRank(current.severity) ? rule.severity : current.severity,
    now,
    message,
    notifySeverity: escalated ? rule.severity : null,
  }, tx);
  if (escalated && updated.recipient_id) {
    await notify(updated.recipient_id, 'ALERT_ESCALATED', 'Cảnh báo tăng mức độ', message,
      { type: 'ALERT', id: updated.id }, tx);
  }
  return updated;
}

async function evaluateAlertRulesInTransaction(tx, { hubId = null, now = clock.now() } = {}) {
  const rules = await repo.listAlertRules(tx);
  const minBatteryPct = await getSetting('vehicle.min_battery_pct', 20, tx);
  const freshMinutes = await getSetting('telemetry.fresh_minutes', 5, tx);
  const chargers = await repo.listAlertChargerMeasurements({ hubId }, tx);
  const signalLostMinutes = await getSetting('alert.charger_signal_lost_minutes', 3, tx);
  const hubs = await repo.listAlertHubMeasurements({
    hubId,
    minBatteryPct: Number(minBatteryPct),
    freshMinutes: Number(freshMinutes),
    now,
  }, tx);
  const triggered = [];

  for (const hub of hubs) {
    for (const rule of rules) {
      if (rule.hub_type && rule.hub_type !== hub.hub_type) continue;
      if (rule.metric === 'HUB_OCCUPANCY' && Number(hub.total_slots) > 0) {
        const occupancy = Number(hub.occupied_slots) / Number(hub.total_slots);
        if (occupancy >= Number(rule.threshold)) {
          triggered.push(await recordTriggeredAlert({
            rule, hub, resourceType: 'HUB', resourceId: hub.hub_id,
            valueLabel: `tỷ lệ lấp đầy ${(occupancy * 100).toFixed(0)}%`, tx, now,
          }));
        }
      }
      if (rule.metric === 'LOW_AVAILABLE_VEHICLES' && Number(hub.available_vehicles) <= Number(rule.threshold)) {
        triggered.push(await recordTriggeredAlert({
          rule, hub, resourceType: 'HUB', resourceId: hub.hub_id,
          valueLabel: `${hub.available_vehicles} xe khả dụng`, tx, now,
        }));
      }
    }
  }

  for (const charger of chargers) {
    const lastSignalMs = charger.last_signal_at ? new Date(charger.last_signal_at).getTime() : NaN;
    const ageMinutes = Number.isFinite(lastSignalMs)
      ? Math.max(0, (now.getTime() - lastSignalMs) / 60_000)
      : Number(signalLostMinutes);
    if (ageMinutes < Number(signalLostMinutes) && charger.operational !== false) continue;
    const hub = { hub_id: charger.hub_id, hub_code: charger.hub_code, hub_type: charger.hub_type };
    for (const rule of rules) {
      if (rule.metric !== 'CHARGER_SIGNAL_LOST_MINUTES') continue;
      if (rule.hub_type && rule.hub_type !== charger.hub_type) continue;
      if (ageMinutes >= Number(rule.threshold) || charger.operational === false) {
        triggered.push(await recordTriggeredAlert({
          rule, hub, resourceType: 'CHARGER', resourceId: charger.charger_id,
          valueLabel: charger.operational === false
            ? `cổng sạc ngừng hoạt động`
            : `mất tín hiệu ${ageMinutes.toFixed(1)} phút`, tx, now,
        }));
      }
    }
  }

  return { evaluated_hubs: hubs.length, evaluated_chargers: chargers.length, triggered };
}

export async function evaluateAlertRules({ hubId = null } = {}) {
  if (isDemoMode()) {
    const now = clock.now();
    for (const hub of demoStore.hubs) {
      if (hubId && hub.id !== hubId) continue;
      const stock = demoStore.vehicles.filter((vehicle) => vehicle.hub_id === hub.id
        && vehicle.ownership === 'SHARED' && vehicle.status === 'AVAILABLE'
        && vehicle.health === 'GOOD' && !vehicle.has_active_hold && Number(vehicle.battery_pct) >= 20).length;
      const occupancy = demoStore.vehicles.filter((vehicle) => vehicle.hub_id === hub.id).length / hub.slots;
      const candidate = occupancy >= 0.9
        ? { severity: 'CRITICAL', label: `Tỷ lệ lấp đầy ${Math.round(occupancy * 100)}%` }
        : occupancy >= 0.8
          ? { severity: 'WARNING', label: `Tỷ lệ lấp đầy ${Math.round(occupancy * 100)}%` }
          : hub.code === 'HUB_METRO' && stock <= 8
            ? { severity: 'CRITICAL', label: `Chỉ còn ${stock} xe khả dụng` }
            : null;
      if (!candidate) continue;
      const dedupKey = `DEMO:${hub.id}:${candidate.label.split(' ')[0]}`;
      const existing = demoStore.alerts.find((alert) => alert.dedup_key === dedupKey && alert.status !== 'RESOLVED');
      if (existing) {
        existing.occurrence_count += 1;
        existing.last_at = now.toISOString();
        if (severityRank(candidate.severity) > severityRank(existing.severity)) {
          existing.severity = candidate.severity;
          await notify('manager-1', 'ALERT_ESCALATED', 'Cảnh báo tăng mức độ', candidate.label,
            { type: 'ALERT', id: existing.id });
        }
      } else {
        const alert = { id: demoStore.id('alert'), dedup_key: dedupKey, hub_id: hub.id,
          hub_code: hub.code, message: `${hub.code}: ${candidate.label}`, severity: candidate.severity,
          status: 'NEW', occurrence_count: 1, first_at: now.toISOString(), last_at: now.toISOString() };
        demoStore.alerts.unshift(alert);
        await notify('manager-1', 'ALERT_NEW', 'Cảnh báo vận hành mới', alert.message,
          { type: 'ALERT', id: alert.id });
      }
    }
    return { evaluated_hubs: demoStore.hubs.length, evaluated_chargers: 0, triggered: demoStore.alerts };
  }
  return withTransaction((tx) => evaluateAlertRulesInTransaction(tx, { hubId }));
}

export async function listAlerts({ status = null, limit = 50 } = {}) {
  if (isDemoMode()) return demoStore.alerts.filter((alert) => !status || alert.status === status).slice(0, limit);
  return repo.listAlerts({ status, limit });
}

export async function updateAlertStatus(alertId, nextStatus) {
  const status = String(nextStatus || '').toUpperCase();
  if (!['SEEN', 'RESOLVED'].includes(status)) {
    throw badRequest('INVALID_ALERT_STATUS', 'Chỉ chấp nhận trạng thái SEEN hoặc RESOLVED.');
  }
  if (isDemoMode()) {
    const alert = demoStore.alerts.find((item) => item.id === alertId);
    if (!alert) throw notFound('ALERT_NOT_FOUND', 'Không tìm thấy cảnh báo.');
    alert.status = transition('ALERT', alert.status, status);
    return alert;
  }
  return withTransaction(async (tx) => {
    const current = await repo.findAlertForUpdate(alertId, tx);
    if (!current) throw notFound('ALERT_NOT_FOUND', 'Không tìm thấy cảnh báo.');
    const validNext = transition('ALERT', current.status, status);
    return repo.setAlertStatus(current.id, validNext, tx);
  });
}

let operationsWorker = null;

export function startOperationsWorker({ intervalMs = 30_000 } = {}) {
  if (operationsWorker) return operationsWorker;
  operationsWorker = setInterval(async () => {
    try {
      await evaluateAlertRules();
      const now = clock.now();
      const freshMinutes = Number(await getSetting('telemetry.fresh_minutes', 5));
      await repo.markTelemetryOutdated(new Date(now.getTime() - freshMinutes * 60_000));
      const retentionDays = 7;
      const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
      await repo.pruneTelemetryLog(cutoff);
    } catch (err) {
      console.error('[operations] Alert/telemetry tick failed:', err.message);
    }
  }, Math.max(5_000, Number(intervalMs) || 30_000));
  operationsWorker.unref?.();
  return operationsWorker;
}

export function stopOperationsWorker() {
  if (!operationsWorker) return;
  clearInterval(operationsWorker);
  operationsWorker = null;
}

/**
 * Ham dung chung awaitCommand(id, timeoutMs = 10000) theo §5.4:
 * Cho den khi lenh dat ACKED/FAILED, hoac het timeoutMs thi chuyen TIMEOUT va tra ket qua.
 */
export async function awaitCommand(commandId, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  const safeTimeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS, 500), 60_000);

  if (isDemoMode()) {
    const command = await getDeviceCommand(commandId);
    if (command.status !== 'PENDING') return command;
    const waitMs = Math.min(Number(demoStore.virtualDevice?.ack_delay_ms) || 0, safeTimeout);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const latest = await getDeviceCommand(commandId);
    if (latest.status !== 'PENDING') return latest;
    const config = demoStore.virtualDevice || {};
    const failed = Boolean(config.fail_commands?.[latest.command])
      || (latest.command === 'CHECK_DOCK' && Boolean(config.wrong_dock_position));
    return ackDeviceCommand(latest.id, {
      result: failed ? 'FAILED' : 'ACKED',
      reason: failed ? (latest.command === 'CHECK_DOCK' ? 'WRONG_DOCK_POSITION' : `SIMULATED_FAIL_${latest.command}`) : null,
      payload: { virtual_device: true, dock_ok: latest.command === 'CHECK_DOCK' ? !failed : undefined, safety_ok: latest.command === 'CHECK_SAFETY' ? true : undefined },
    });
  }

  const initial = await repo.findDeviceCommandById(commandId);
  if (!initial) {
    throw notFound('DEVICE_COMMAND_NOT_FOUND', 'Khong tim thay lenh thiet bi.');
  }
  if (initial.status !== 'PENDING') {
    return initial;
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let pollTimer = null;
    let deadlineTimer = null;
    const eventName = `settled:${commandId}`;

    const cleanup = () => {
      deviceCommandEvents.removeListener(eventName, onSettled);
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
    };

    const done = (value) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(value);
    };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    };

    const onSettled = (cmd) => {
      if (cmd && cmd.status !== 'PENDING') {
        done(cmd);
      }
    };

    deviceCommandEvents.on(eventName, onSettled);

    pollTimer = setInterval(async () => {
      try {
        const current = await repo.findDeviceCommandById(commandId);
        if (!current) {
          fail(notFound('DEVICE_COMMAND_NOT_FOUND', 'Khong tim thay lenh thiet bi.'));
          return;
        }
        if (current.status !== 'PENDING') {
          done(current);
        }
      } catch (err) {
        fail(err);
      }
    }, 300);

    deadlineTimer = setTimeout(async () => {
      try {
        const timedOut = await timeoutDeviceCommand(commandId, { timeoutMs: safeTimeout });
        done(timedOut);
      } catch (err) {
        fail(err);
      }
    }, safeTimeout);
  });
}

/** Validate, persist, merge and evaluate a telemetry event atomically (§8 UC14–15). */
export async function ingestTelemetry(input = {}) {
  const sourceType = String(input.source_type || '').toUpperCase();
  const sourceId = input.source_id;

  if (!VALID_TELEMETRY_SOURCES.includes(sourceType)) {
    throw badRequest(
      'INVALID_TELEMETRY_SOURCE',
      `source_type khong hop le: ${input.source_type}.`,
      'Chi chap nhan VEHICLE, SLOT hoac CHARGER.'
    );
  }
  if (!sourceId) {
    throw badRequest('MISSING_SOURCE_ID', 'Thieu source_id trong ban tin telemetry.');
  }

  const now = clock.now();
  const sensorTs = input.sensor_ts ? new Date(input.sensor_ts) : now;
  if (Number.isNaN(sensorTs.getTime())) {
    throw badRequest('INVALID_SENSOR_TS', 'Thoi diem sensor_ts khong hop le.');
  }

  if (sensorTs.getTime() > now.getTime()) {
    throw badRequest(
      'FUTURE_TELEMETRY_TIMESTAMP',
      'Thoi diem sensor_ts khong duoc nam trong tuong lai.',
      'Kiem tra lai dong bo thoi gian cua thiet bi.'
    );
  }

  const batteryPct = optionalNumber(input.battery_pct, 'battery_pct', { min: 0, max: 100 });

  const hasSequence = input.seq !== undefined && input.seq !== null;
  const seq = hasSequence ? Number(input.seq) : 0;
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw badRequest('INVALID_TELEMETRY_SEQ', 'So thu tu seq phai la so nguyen >= 0.');
  }

  const lat = optionalNumber(input.lat, 'lat', { min: -90, max: 90 });
  const lng = optionalNumber(input.lng, 'lng', { min: -180, max: 180 });
  const speedKmh = optionalNumber(input.speed_kmh, 'speed_kmh', { min: 0 });
  const temperatureC = optionalNumber(input.temperature_c, 'temperature_c');
  const occupied = parseNullableBoolean(input.occupied, 'occupied');
  const operational = parseNullableBoolean(input.operational, 'operational');
  const sourcePriority = optionalNumber(input.source_priority ?? 1, 'source_priority', { min: 0 });
  if (!Number.isSafeInteger(sourcePriority)) {
    throw badRequest('INVALID_SOURCE_PRIORITY', 'source_priority phải là số nguyên không âm.');
  }

  if (isDemoMode()) {
    const collection = sourceType === 'VEHICLE' ? demoStore.vehicles : sourceType === 'CHARGER' ? demoStore.chargers : null;
    const source = collection?.find((item) => item.id === sourceId);
    if (!source) throw notFound('TELEMETRY_SOURCE_NOT_FOUND', 'Không tìm thấy thiết bị nhận telemetry trong dữ liệu demo.');
    const current = demoStore.telemetry.find((item) => item.source_type === sourceType && item.source_id === sourceId);
    const latest = current ? { sensor_ts: current.sensor_ts, seq: current.seq, source_priority: current.source_priority } : null;
    const ignoredReason = getTelemetryIgnoreReason(latest, { sensorTs, seq, hasSequence, sourcePriority });
    const row = { source_type: sourceType, source_id: sourceId, seq, sensor_ts: sensorTs.toISOString(), received_at: now.toISOString(), battery_pct:batteryPct, lat, lng, speed_kmh:speedKmh, temperature_c:temperatureC, occupied, operational, source_priority:sourcePriority, is_outdated:isTelemetryOutdated(sensorTs, now, 5) };
    demoStore.telemetry.unshift(row);
    if (ignoredReason) return { accepted:false, ignored_reason:ignoredReason, latest:current, log_id:demoStore.id('telemetry-log') };
    demoStore.telemetry = demoStore.telemetry.filter((item) => item.source_type !== sourceType || item.source_id !== sourceId || item === row);
    if (batteryPct !== null) source.battery_pct = batteryPct;
    if (lat !== null) source.lat = lat;
    if (lng !== null) source.lng = lng;
    source.last_telemetry_at = sensorTs.toISOString();
    if(sourceType==='CHARGER'){
      source.last_signal_at=sensorTs.toISOString();
      if(operational!==null)source.operational=operational;
      if(temperatureC!==null)source.temperature_c=temperatureC;
      if(operational===false||temperatureC>=70){
        source.status='FAULTY';
        const hub=demoStore.hubs.find(item=>item.id===source.hub_id);
        const incident={id:demoStore.id('incident'),code:`INC-CH-${Date.now()}`,type:'CHARGER_FAULT',resource_type:'CHARGER',resource_id:source.id,hub_id:source.hub_id,priority:'HIGH',status:'NEW',description:`Cổng sạc quá nhiệt (${temperatureC??source.temperature_c}°C)`,detected_at:now.toISOString()};
        demoStore.incidents.unshift(incident);
        demoStore.alerts.unshift({id:demoStore.id('alert'),dedup_key:`charger:${source.id}`,hub_id:source.hub_id,hub_code:hub?.code,message:incident.description,severity:'CRITICAL',status:'NEW',occurrence_count:1,first_at:now.toISOString(),last_at:now.toISOString()});
      }
    }
    await evaluateAlertRules();
    return { accepted:true, ignored_reason:null, latest:row, log_id:demoStore.id('telemetry-log') };
  }

  return withTransaction(async (tx) => {
    const sourceContext = await repo.findTelemetrySourceContext(sourceType, sourceId, tx);
    if (!sourceContext) {
      throw notFound('TELEMETRY_SOURCE_NOT_FOUND', 'Không tìm thấy thiết bị nhận telemetry.');
    }
    const existing = await repo.findTelemetryLatest(sourceType, sourceId, { forUpdate: true }, tx);

    const logRow = await repo.insertTelemetryLog(
      {
        sourceType,
        sourceId,
        seq,
        sensorTs,
        payload: {
          battery_pct: batteryPct,
          lat,
          lng,
          speed_kmh: speedKmh,
          temperature_c: temperatureC,
          occupied,
          operational,
          source_priority: sourcePriority,
        },
      },
      tx
    );

    if (existing) {
      const ignoredReason = getTelemetryIgnoreReason(existing, {
        sensorTs,
        seq,
        hasSequence,
        sourcePriority,
      });
      if (ignoredReason) {
        return {
          accepted: false,
          ignored_reason: ignoredReason,
          latest: existing,
          log_id: logRow.id,
        };
      }
    }

    const freshMinutes = Number(await getSetting('telemetry.fresh_minutes', 5, tx));
    const isOutdated = isTelemetryOutdated(sensorTs, now, freshMinutes);

    const latest = await repo.upsertTelemetryLatest(
      {
        sourceType,
        sourceId,
        seq: seq > 0 ? seq : Number(existing?.seq || 0) + 1,
        sensorTs,
        receivedAt: now,
        batteryPct,
        lat,
        lng,
        speedKmh,
        temperatureC,
        occupied,
        operational,
        sourcePriority,
        isOutdated,
      },
      tx
    );

    if (sourceType === 'VEHICLE') {
      await fleetService.syncVehicleTelemetry({
        vehicleId: sourceId,
        batteryPct,
        lat,
        lng,
        sensorTs,
      }, tx);
    }

    const alertEvaluation = sourceContext.hub_id
      ? await evaluateAlertRulesInTransaction(tx, { hubId: sourceContext.hub_id, now })
      : null;

    return {
      accepted: true,
      ignored_reason: null,
      latest,
      log_id: logRow.id,
      alert_evaluation: alertEvaluation
        ? { evaluated_hubs: alertEvaluation.evaluated_hubs, evaluated_chargers: alertEvaluation.evaluated_chargers }
        : null,
    };
  });
}

/**
 * Tao su kien Camera AI theo dung nguong §6 va dedup UC08.
 */
export async function ingestCameraEvent(
  {
    hubId,
    slotId = null,
    violationType = 'WRONG_PARKING',
    confidence,
    evidenceRef = null,
    maskedRef = null,
    note = null,
  },
  actorId = null
) {
  if (!hubId) {
    throw badRequest('MISSING_HUB_ID', 'Vui long chon Hub cho su kien camera.');
  }
  const conf = Number(confidence);
  if (!Number.isFinite(conf) || conf < 0 || conf > 1) {
    throw badRequest(
      'INVALID_CONFIDENCE',
      `Do tin cay camera khong hop le: ${confidence}.`,
      'Gia tri confidence phai nam trong doan [0, 1].'
    );
  }

  const now = clock.now();
  const [lowThreshold, highThreshold, dedupSeconds] = await Promise.all([
    getSetting('camera.low_threshold', 0.6),
    getSetting('camera.high_threshold', 0.85),
    getSetting('camera.dedup_seconds', 300),
  ]);

  const cleanType = String(violationType || 'WRONG_PARKING').trim().toUpperCase();
  const dedupKey = `${hubId}:${slotId || 'HUB'}:${cleanType}`;

  if (isDemoMode()) {
    const sinceMs = now.getTime() - Number(dedupSeconds) * 1000;
    const duplicate = demoStore.cameraEvents.find((event) => event.dedup_key === dedupKey && new Date(event.created_at).getTime() >= sinceMs);
    if (duplicate) return { deduplicated:true, event:duplicate };
    const status = conf >= Number(lowThreshold) ? 'PENDING' : 'LOGGED_ONLY';
    const event = { id:demoStore.id('camera'), hub_id:hubId, slot_id:slotId, violation_type:cleanType,
      confidence:conf, evidence_ref:evidenceRef||`sim://evidence/${cleanType.toLowerCase()}.jpg`,
      masked_ref:maskedRef||`sim://masked/${cleanType.toLowerCase()}-blurred.jpg`, dedup_key:dedupKey,
      priority:conf>=Number(highThreshold)?'HIGH':'NORMAL', status, verified_by:null, verified_at:null,
      note:note||`Sự kiện demo confidence=${conf}`, created_at:now.toISOString() };
    demoStore.cameraEvents.unshift(event);
    await audit.write({actorId,action:'CAMERA_EVENT_INGESTED',entityType:'CAMERA_EVENT',entityId:event.id,after:{status,confidence:conf},note:event.note});
    return {deduplicated:false,event};
  }

  return withTransaction(async (tx) => {
    const sinceDate = new Date(now.getTime() - Number(dedupSeconds) * 1000);
    const duplicate = await repo.findRecentCameraEventByDedup(dedupKey, sinceDate, tx);
    if (duplicate) {
      return {
        deduplicated: true,
        event: duplicate,
      };
    }

    let status = 'LOGGED_ONLY';
    let priority = 'NORMAL';
    if (conf >= Number(highThreshold)) {
      status = 'PENDING';
      priority = 'HIGH';
    } else if (conf >= Number(lowThreshold)) {
      status = 'PENDING';
      priority = 'NORMAL';
    }

    const suffix = Math.random().toString(36).slice(2, 8);
    const created = await repo.insertCameraEvent(
      {
        hubId,
        slotId: slotId || null,
        violationType: cleanType,
        confidence: conf,
        evidenceRef: evidenceRef || `sim://evidence/${cleanType.toLowerCase()}-${suffix}.jpg`,
        maskedRef: maskedRef || `sim://masked/${cleanType.toLowerCase()}-${suffix}-blurred.jpg`,
        dedupKey,
        priority,
        status,
        note: note || `Su kien gia lap tu Simulator (confidence=${conf})`,
        createdAt: now,
      },
      tx
    );

    await audit.write(
      {
        actorId,
        action: 'CAMERA_EVENT_INGESTED',
        entityType: 'CAMERA_EVENT',
        entityId: created.id,
        after: {
          hub_id: created.hub_id,
          slot_id: created.slot_id,
          confidence: created.confidence,
          priority: created.priority,
          status: created.status,
        },
        note: created.note,
      },
      tx
    );

    return {
      deduplicated: false,
      event: created,
    };
  });
}

export async function listRecentCameraEvents({ limit = 20 } = {}) {
  if (isDemoMode()) return demoStore.cameraEvents.slice(0, Math.min(Number(limit)||20, 100));
  return repo.listRecentCameraEvents(limit);
}

/**
 * Bom loi ky thuat xe qua fleetService.setVehicleHealth (Quy tac 4: chi module fleet ghi bang vehicles).
 */
export async function injectVehicleFault({ vehicleId, health = 'FAULTY', note = null, actorId = null }) {
  return fleetService.setVehicleHealth({
    vehicleId,
    health,
    source: 'SIMULATOR',
    note,
    actorId,
  });
}