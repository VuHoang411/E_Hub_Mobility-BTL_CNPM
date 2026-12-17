import { seedDatabase } from '../../../../db/seed/seed.js';
import { audit } from '../../core/audit.js';
import { loadUserContext, signSessionToken } from '../../core/auth.js';
import { clock } from '../../core/clock.js';
import { badRequest, forbidden } from '../../core/errors.js';
import { getSetting, setSetting } from '../../core/settings.js';
import { demoStore, isDemoMode } from '../../core/demoStore.js';
import * as operationsService from '../operations/service.js';
import * as repo from './repo.js';

const VIRTUAL_DEVICE_SETTING_KEY = 'simulator.virtual_device';

export const DEFAULT_VIRTUAL_DEVICE_CONFIG = Object.freeze({
  enabled: true,
  ack_delay_ms: 400,
  timeout_ms: operationsService.DEFAULT_COMMAND_TIMEOUT_MS,
  wrong_dock_position: false,
  fail_commands: {
    LOCK: false,
    UNLOCK: false,
    CHECK_DOCK: false,
    CHECK_SAFETY: false,
    ENABLE_POWER: false,
    DISABLE_POWER: false,
    LOCK_PORT: false,
  },
  auto_telemetry_enabled: true,
  auto_telemetry_interval_ms: 120_000,
});

let vdConfig = cloneDefaultConfig();
let workerApiBaseUrl = null;
let workerRunning = false;
let sweepIntervalId = null;
let autoTelemetryIntervalId = null;
let cachedWorkerAuth = null;

// Theo doi cac lenh dang duoc len lich ACK de tranh gui trung
const scheduledCommands = new Map();

function cloneDefaultConfig() {
  return {
    ...DEFAULT_VIRTUAL_DEVICE_CONFIG,
    fail_commands: { ...DEFAULT_VIRTUAL_DEVICE_CONFIG.fail_commands },
  };
}

function normalizeConfig(raw) {
  const base = cloneDefaultConfig();
  if (!raw || typeof raw !== 'object') return base;

  const delay = Number(raw.ack_delay_ms);
  const timeout = Number(raw.timeout_ms);
  const autoTelemetryInterval = Number(raw.auto_telemetry_interval_ms);

  const failCommands = { ...base.fail_commands };
  if (raw.fail_commands && typeof raw.fail_commands === 'object') {
    for (const cmd of operationsService.VALID_COMMANDS) {
      if (cmd in raw.fail_commands) {
        failCommands[cmd] = Boolean(raw.fail_commands[cmd]);
      }
    }
  }

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    ack_delay_ms:
      Number.isFinite(delay) && delay >= 0 && delay <= 15_000 ? Math.round(delay) : base.ack_delay_ms,
    timeout_ms:
      Number.isFinite(timeout) && timeout >= 1000 && timeout <= 60_000
        ? Math.round(timeout)
        : base.timeout_ms,
    wrong_dock_position:
      raw.wrong_dock_position !== undefined
        ? Boolean(raw.wrong_dock_position)
        : base.wrong_dock_position,
    fail_commands: failCommands,
    auto_telemetry_enabled:
      raw.auto_telemetry_enabled !== undefined
        ? Boolean(raw.auto_telemetry_enabled)
        : base.auto_telemetry_enabled,
    auto_telemetry_interval_ms:
      Number.isFinite(autoTelemetryInterval) &&
      autoTelemetryInterval >= 5_000 &&
      autoTelemetryInterval <= 120_000
        ? Math.round(autoTelemetryInterval)
        : base.auto_telemetry_interval_ms,
  };
}

export function assertSimulatorEnabled() {
  if (process.env.DEMO_SIM_ENABLED === 'false') {
    throw forbidden(
      'SIMULATOR_DISABLED',
      'Simulator Console dang bi tat theo cau hinh moi truong (DEMO_SIM_ENABLED=false).',
      'Bat bien moi truong DEMO_SIM_ENABLED=true de su dung tinh nang mo phong.'
    );
  }
}

export async function loadVirtualDeviceConfig() {
  const saved = await getSetting(VIRTUAL_DEVICE_SETTING_KEY, null);
  vdConfig = normalizeConfig(saved);
  return getVirtualDeviceConfig();
}

export function getVirtualDeviceConfig() {
  return {
    ...vdConfig,
    fail_commands: { ...vdConfig.fail_commands },
  };
}

export async function updateVirtualDeviceConfig(patch = {}, actorId = null) {
  assertSimulatorEnabled();
  const before = getVirtualDeviceConfig();
  const merged = normalizeConfig({
    ...before,
    ...patch,
    fail_commands: {
      ...before.fail_commands,
      ...(patch.fail_commands && typeof patch.fail_commands === 'object' ? patch.fail_commands : {}),
    },
  });

  await setSetting(VIRTUAL_DEVICE_SETTING_KEY, merged, {
    actorId,
    updatedAt: clock.now(),
  });
  vdConfig = merged;
  if(isDemoMode())demoStore.virtualDevice={...merged,fail_commands:{...merged.fail_commands}};

  await audit.write({
    actorId,
    action: 'SIMULATOR_UPDATE_VIRTUAL_DEVICE',
    entityType: 'SETTING',
    entityId: VIRTUAL_DEVICE_SETTING_KEY,
    before,
    after: merged,
    note: 'Cap nhat cau hinh Virtual Device',
  });

  restartAutoTelemetryTimer();
  return getVirtualDeviceConfig();
}

async function getWorkerBearerToken(forceRefresh = false) {
  if (!forceRefresh && cachedWorkerAuth && cachedWorkerAuth.expiresAt > Date.now()) {
    return cachedWorkerAuth.token;
  }
  const actor = await repo.findActiveSimulatorActor();
  if (!actor) return null;
  const token = signSessionToken({
    userId: actor.id,
    tokenVersion: actor.token_version,
  });
  cachedWorkerAuth = {
    token,
    expiresAt: Date.now() + 5 * 60 * 1000,
  };
  return token;
}

/**
 * Virtual Device goi dung API thiet bi that (POST /api/device-commands/:id/ack) khi server dang chay;
 * trong moi truong unit test khong mo cong HTTP, goi truc tiep operationsService.ackDeviceCommand.
 */
async function sendVirtualDeviceAck(commandId, body) {
  if (workerApiBaseUrl) {
    try {
      let token = await getWorkerBearerToken(false);
      if (token) {
        let res = await fetch(`${workerApiBaseUrl}/api/device-commands/${commandId}/ack`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        });

        if (res.status === 401) {
          token = await getWorkerBearerToken(true);
          if (token) {
            res = await fetch(`${workerApiBaseUrl}/api/device-commands/${commandId}/ack`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(body),
            });
          }
        }

        if (res.ok) {
          return res.json();
        }
      }
    } catch (err) {
      console.warn('[virtual-device] Goi HTTP /ack that bai, fallback qua operationsService:', err.message);
    }
  }

  return operationsService.ackDeviceCommand(commandId, body);
}

/**
 * Virtual Device goi dung API POST /api/telemetry/ingest nhu thiet bi that (§9).
 */
async function sendVirtualDeviceTelemetry(payload) {
  if (workerApiBaseUrl) {
    try {
      let token = await getWorkerBearerToken(false);
      if (token) {
        let res = await fetch(`${workerApiBaseUrl}/api/telemetry/ingest`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });

        if (res.status === 401) {
          token = await getWorkerBearerToken(true);
          if (token) {
            res = await fetch(`${workerApiBaseUrl}/api/telemetry/ingest`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(payload),
            });
          }
        }

        if (res.ok) {
          return res.json();
        }
      }
    } catch (err) {
      console.warn('[virtual-device] Goi HTTP /telemetry/ingest that bai, fallback qua operationsService:', err.message);
    }
  }

  return operationsService.ingestTelemetry(payload);
}

function buildVirtualDeviceResponse(cmd) {
  if (vdConfig.fail_commands[cmd.command]) {
    return {
      result: 'FAILED',
      reason: `SIMULATED_FAIL_${cmd.command}`,
      payload: {
        virtual_device: true,
        simulated_fault: true,
        command: cmd.command,
      },
    };
  }

  if (cmd.command === 'CHECK_DOCK' && vdConfig.wrong_dock_position) {
    return {
      result: 'FAILED',
      reason: 'WRONG_DOCK_POSITION',
      payload: {
        virtual_device: true,
        dock_ok: false,
        wrong_dock_position: true,
      },
    };
  }

  return {
    result: 'ACKED',
    reason: null,
    payload: {
      virtual_device: true,
      dock_ok: cmd.command === 'CHECK_DOCK' ? true : undefined,
      safety_ok: cmd.command === 'CHECK_SAFETY' ? true : undefined,
      ack_delay_ms: vdConfig.ack_delay_ms,
    },
  };
}

function scheduleCommandHandling(cmd) {
  if (!workerRunning || !cmd || cmd.status !== 'PENDING') return;
  if (!vdConfig.enabled) return;
  if (scheduledCommands.has(cmd.id)) return;

  const createdRealMs = operationsService.getCommandRealCreatedAt(cmd.id) || Date.now();
  const elapsedMs = Date.now() - createdRealMs;

  if (elapsedMs >= vdConfig.timeout_ms) {
    operationsService
      .timeoutDeviceCommand(cmd.id, { timeoutMs: vdConfig.timeout_ms })
      .catch((err) => console.error('[virtual-device] Loi timeout lenh:', err.message));
    return;
  }

  const remainingDelay = Math.max(0, vdConfig.ack_delay_ms - elapsedMs);
  const timerId = setTimeout(async () => {
    scheduledCommands.delete(cmd.id);
    if (!workerRunning || !vdConfig.enabled) return;

    try {
      const latest = await operationsService.getDeviceCommand(cmd.id);
      if (latest.status !== 'PENDING') return;

      const responseBody = buildVirtualDeviceResponse(latest);
      await sendVirtualDeviceAck(latest.id, responseBody);
    } catch (err) {
      console.error(`[virtual-device] Xu ly lenh ${cmd.id} that bai:`, err.message);
    }
  }, remainingDelay);

  scheduledCommands.set(cmd.id, timerId);
}

async function sweepPendingCommands() {
  if (!workerRunning) return;
  try {
    const pendingList = await operationsService.listPendingDeviceCommands({ limit: 50 });
    const nowRealMs = Date.now();

    for (const cmd of pendingList) {
      const createdRealMs = operationsService.getCommandRealCreatedAt(cmd.id);
      const elapsedRealMs = createdRealMs
        ? nowRealMs - createdRealMs
        : Math.max(0, clock.now().getTime() - new Date(cmd.requested_at).getTime());

      if (elapsedRealMs >= vdConfig.timeout_ms) {
        const timerId = scheduledCommands.get(cmd.id);
        if (timerId) {
          clearTimeout(timerId);
          scheduledCommands.delete(cmd.id);
        }
        await operationsService.timeoutDeviceCommand(cmd.id, { timeoutMs: vdConfig.timeout_ms });
        continue;
      }

      if (vdConfig.enabled && !scheduledCommands.has(cmd.id)) {
        scheduleCommandHandling(cmd);
      }
    }
  } catch (err) {
    console.error('[virtual-device] Loi vong quet lenh PENDING:', err.message);
  }
}

async function runAutoTelemetryBatch() {
  if (!workerRunning || !vdConfig.auto_telemetry_enabled) return;
  try {
    const catalog = await repo.listCatalogForSimulator();
    const hubById = new Map(catalog.hubs.map((h) => [h.id, h]));
    const nowIso = clock.nowIso();

    // Lam moi xe SHARED kha dung o moi Hub (toi da 2 loai xe/Hub), giu tai DB thap tren Render free.
    const sampleVehicles = [];
    for (const hub of catalog.hubs) {
      const availableAtHub = catalog.vehicles.filter((vehicle) =>
        vehicle.ownership === 'SHARED'
        && vehicle.hub_id === hub.id
        && vehicle.status === 'AVAILABLE'
        && vehicle.health === 'GOOD'
      );
      const representedTypes = new Set();
      for (const vehicle of availableAtHub) {
        if (representedTypes.has(vehicle.type)) continue;
        sampleVehicles.push(vehicle);
        representedTypes.add(vehicle.type);
      }
      if (representedTypes.size === 0 && availableAtHub[0]) sampleVehicles.push(availableAtHub[0]);
    }

    for (const v of sampleVehicles) {
      const hub = hubById.get(v.hub_id);
      await sendVirtualDeviceTelemetry({
        source_type: 'VEHICLE',
        source_id: v.id,
        sensor_ts: nowIso,
        battery_pct: v.battery_pct !== null ? Number(v.battery_pct) : 80,
        lat: hub ? Number(hub.lat) : 10.8798,
        lng: hub ? Number(hub.lng) : 106.8115,
        speed_kmh: v.status === 'IN_USE' ? 15 : 0,
        operational: v.health === 'GOOD',
        source_priority: 1,
      });
    }
  } catch (err) {
    console.error('[virtual-device] Loi phat telemetry tu dong:', err.message);
  }
}

function restartAutoTelemetryTimer() {
  if (autoTelemetryIntervalId) {
    clearInterval(autoTelemetryIntervalId);
    autoTelemetryIntervalId = null;
  }
  if (workerRunning && vdConfig.auto_telemetry_enabled) {
    autoTelemetryIntervalId = setInterval(
      runAutoTelemetryBatch,
      vdConfig.auto_telemetry_interval_ms
    );
  }
}

const onDeviceCommandCreated = (cmd) => {
  scheduleCommandHandling(cmd);
};

export async function startVirtualDeviceWorker({ apiBaseUrl = null } = {}) {
  if (workerRunning) return;
  workerApiBaseUrl = apiBaseUrl;
  await loadVirtualDeviceConfig();
  workerRunning = true;

  operationsService.deviceCommandEvents.on('created', onDeviceCommandCreated);

  // Quet nen moi 2 giay khi app dang thuc de xu ly TIMEOUT 10s hoac lenh bi sot
  sweepIntervalId = setInterval(sweepPendingCommands, 2000);
  restartAutoTelemetryTimer();
  if (vdConfig.auto_telemetry_enabled) void runAutoTelemetryBatch();

  console.log(
    `[virtual-device] Worker san sang (enabled=${vdConfig.enabled}, ackDelay=${vdConfig.ack_delay_ms}ms, timeout=${vdConfig.timeout_ms}ms)`
  );
}

export function stopVirtualDeviceWorker() {
  workerRunning = false;
  operationsService.deviceCommandEvents.removeListener('created', onDeviceCommandCreated);

  if (sweepIntervalId) {
    clearInterval(sweepIntervalId);
    sweepIntervalId = null;
  }
  if (autoTelemetryIntervalId) {
    clearInterval(autoTelemetryIntervalId);
    autoTelemetryIntervalId = null;
  }
  for (const timerId of scheduledCommands.values()) {
    clearTimeout(timerId);
  }
  scheduledCommands.clear();
  cachedWorkerAuth = null;
}

export async function getSimulatorState() {
  assertSimulatorEnabled();
  if(isDemoMode()){
    const slots=demoStore.hubs.flatMap(hub=>Array.from({length:hub.slots},(_,index)=>({id:`slot-${hub.id}-${index+1}`,hub_id:hub.id,code:`${hub.code}-${String(index+1).padStart(2,'0')}`,status:demoStore.vehicles.some(v=>v.hub_id===hub.id&&v.slot_id===`slot-${hub.id}-${index+1}`)?'OCCUPIED':'FREE'})));
    return {clock:clock.getState(),virtual_device:getVirtualDeviceConfig(),catalog:{hubs:demoStore.hubs.map(({id,code,name})=>({id,code,name})),slots,vehicles:demoStore.vehicles.map(({id,code,hub_id,status})=>({id,code,hub_id,status})),chargers:demoStore.chargers.map(({id,code,hub_id,status})=>({id,code,hub_id,status}))},recent_commands:await operationsService.listDeviceCommands({limit:25}),recent_camera_events:await operationsService.listRecentCameraEvents({limit:15})};
  }
  const [catalog, recentCommands, recentCameraEvents] = await Promise.all([
    repo.listCatalogForSimulator(),
    operationsService.listDeviceCommands({ limit: 25 }),
    operationsService.listRecentCameraEvents({ limit: 15 }),
  ]);

  return {
    clock: clock.getState(),
    virtual_device: getVirtualDeviceConfig(),
    catalog,
    recent_commands: recentCommands,
    recent_camera_events: recentCameraEvents,
  };
}

export async function updateClockSpeed(speed, actorId) {
  assertSimulatorEnabled();
  const before = clock.getState();
  const after = await clock.setSpeed(speed, { actorId });
  await audit.write({
    actorId,
    action: 'SIMULATOR_SET_CLOCK_SPEED',
    entityType: 'SETTING',
    entityId: 'demo.clock',
    before,
    after,
    note: `Dat toc do dong ho demo thanh ${after.speed}x`,
  });
  return after;
}

export async function updateClockTime(targetIso, actorId) {
  assertSimulatorEnabled();
  const before = clock.getState();
  const after = await clock.setTime(targetIso, { actorId });
  await audit.write({
    actorId,
    action: 'SIMULATOR_SET_CLOCK_TIME',
    entityType: 'SETTING',
    entityId: 'demo.clock',
    before,
    after,
    note: `Dat gio dong ho demo thanh ${after.now}`,
  });
  return after;
}

export async function advanceClockMinutes(minutes, actorId) {
  assertSimulatorEnabled();
  const before = clock.getState();
  const after = await clock.advanceMinutes(minutes, { actorId });
  await audit.write({
    actorId,
    action: 'SIMULATOR_ADVANCE_CLOCK',
    entityType: 'SETTING',
    entityId: 'demo.clock',
    before,
    after,
    note: `Nhay dong ho demo +${minutes} phut`,
  });
  return after;
}

/**
 * Thu nghiem quy trinh gui lenh vat ly -> cho Virtual Device ACK/FAIL/TIMEOUT qua awaitCommand().
 */
export async function testDeviceCommand(
  { deviceType, targetId, command, payload = {}, timeoutMs = null },
  actorId
) {
  assertSimulatorEnabled();
  const created = await operationsService.createDeviceCommand({
    deviceType,
    targetId,
    command,
    payload: { ...payload, test_from_simulator: true },
    requestedBy: actorId,
  });

  const effectiveTimeout = timeoutMs ? Number(timeoutMs) : vdConfig.timeout_ms;
  const finalCommand = await operationsService.awaitCommand(created.id, effectiveTimeout);
  return finalCommand;
}

/**
 * Bom su kien cong sac qua nhiet bang cach gui telemetry that qua POST /api/telemetry/ingest (§9).
 */
export async function injectChargerOverheat({ chargerId, temperatureC = 78 }, actorId) {
  assertSimulatorEnabled();
  if (!chargerId) {
    throw badRequest('MISSING_CHARGER_ID', 'Vui long chon cong sac can bom su co qua nhiet.');
  }
  const temp = Number(temperatureC);
  if (!Number.isFinite(temp) || temp < 40 || temp > 150) {
    throw badRequest(
      'INVALID_TEMPERATURE',
      `Nhiet do qua nhiet khong hop le: ${temperatureC}.`,
      'Nhap nhiet do trong khoang 40 - 150 do C.'
    );
  }

  if(isDemoMode()){
    const charger=demoStore.chargers.find(item=>item.id===chargerId);if(!charger)throw badRequest('CHARGER_NOT_FOUND','Không tìm thấy cổng sạc demo.');
    const telemetryResult=await sendVirtualDeviceTelemetry({source_type:'CHARGER',source_id:chargerId,sensor_ts:clock.nowIso(),temperature_c:temp,operational:false,source_priority:2});
    await audit.write({actorId,action:'SIMULATOR_INJECT_CHARGER_OVERHEAT',entityType:'CHARGER',entityId:chargerId,after:{temperature_c:temp,operational:false}});
    return telemetryResult;
  }

  const telemetryResult = await sendVirtualDeviceTelemetry({
    source_type: 'CHARGER',
    source_id: chargerId,
    sensor_ts: clock.nowIso(),
    temperature_c: temp,
    operational: false,
    source_priority: 2,
  });

  await audit.write({
    actorId,
    action: 'SIMULATOR_INJECT_CHARGER_OVERHEAT',
    entityType: 'CHARGER',
    entityId: chargerId,
    after: { temperature_c: temp, operational: false },
    note: `Bom su co cong sac qua nhiet (${temp}C) qua telemetry ingest`,
  });

  return telemetryResult;
}

/**
 * Reset toan bo DB ve trang thai seed goc, nap lai demo clock va cap lai phien cho nguoi thao tac (§9).
 */
export async function resetToSeed(currentUser) {
  assertSimulatorEnabled();

  for (const timerId of scheduledCommands.values()) {
    clearTimeout(timerId);
  }
  scheduledCommands.clear();
  cachedWorkerAuth = null;

  if(isDemoMode()){
    demoStore.reset();vdConfig=cloneDefaultConfig();demoStore.virtualDevice={...vdConfig,fail_commands:{...vdConfig.fail_commands}};
    const clockState=await clock.setTime(new Date(),{actorId:currentUser?.id});
    const freshUser=demoStore.users.find(user=>user.username===currentUser?.username)||null;
    let refreshedSession=null;
    if(freshUser){const user=await loadUserContext(freshUser.id);refreshedSession={user,token:signSessionToken({userId:user.id,tokenVersion:user.token_version})};}
    await audit.write({actorId:freshUser?.id,action:'SIMULATOR_RESET_SEED',entityType:'SYSTEM',entityId:'SEED',after:{clock:clockState.now},note:`Reset local demo by ${currentUser?.username||'system'}`});
    return {ok:true,clock:clockState,virtual_device:getVirtualDeviceConfig(),refreshedSession};
  }

  await seedDatabase();
  const clockState = await clock.reload();

  // Tim lai tai khoan vua duoc tao moi theo username de cap lai cookie phien hop le
  const freshUserRow =
    (currentUser?.username && (await repo.findUserByUsername(currentUser.username))) ||
    (await repo.findActiveSimulatorActor());

  vdConfig = cloneDefaultConfig();
  await setSetting(VIRTUAL_DEVICE_SETTING_KEY, vdConfig, {
    actorId: freshUserRow ? freshUserRow.id : null,
    updatedAt: clock.now(),
  });
  restartAutoTelemetryTimer();

  await audit.write({
    actorId: freshUserRow ? freshUserRow.id : null,
    action: 'SIMULATOR_RESET_SEED',
    entityType: 'SYSTEM',
    entityId: 'SEED',
    after: { clock: clockState.now },
    note: `Reset toan bo du lieu ve trang thai seed boi ${currentUser?.username || 'system'}`,
  });

  let refreshedSession = null;
  if (freshUserRow) {
    const userContext = await loadUserContext(freshUserRow.id);
    const token = signSessionToken({
      userId: userContext.id,
      tokenVersion: userContext.token_version,
    });
    refreshedSession = { user: userContext, token };
  }

  return {
    ok: true,
    clock: clockState,
    virtual_device: getVirtualDeviceConfig(),
    refreshedSession,
  };
}