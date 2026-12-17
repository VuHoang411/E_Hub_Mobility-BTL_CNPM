import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, query, runMigrations, withTransaction } from '../../backend/src/core/db.js';

const requireFromBackend = createRequire(new URL('../../backend/package.json', import.meta.url));
const dotenv = requireFromBackend('dotenv');
const bcrypt = requireFromBackend('bcryptjs');

dotenv.config({
  path: fileURLToPath(new URL('../../backend/.env', import.meta.url)),
});

// Bo sinh so gia ngau nhien tat dinh (Mulberry32) de du lieu seed nhat quan moi lan chay
function createRng(seed = 20261214) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return Math.floor(rng() * (max - min + 1)) + min;
}

function randFloat(rng, min, max, decimals = 1) {
  const val = rng() * (max - min) + min;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function pickOne(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function batchInsert(client, tableName, columns, rows, chunkSize = 500) {
  if (!rows.length) return;
  const colList = columns.join(', ');

  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const values = [];
    const placeholders = chunk.map((row, rIdx) => {
      const rowPlaceholders = columns.map((_, cIdx) => {
        values.push(row[cIdx]);
        return `$${rIdx * columns.length + cIdx + 1}`;
      });
      return `(${rowPlaceholders.join(', ')})`;
    });

    const sql = `INSERT INTO ${tableName} (${colList}) VALUES ${placeholders.join(', ')}`;
    await client.query(sql, values);
  }
}

// Hub demo bao phu cac truong DHQG-HCM va cac cum ky tuc xa lan can.
const HUB_SPECS = [
  {
    code: 'HUB_METRO',
    name: 'Ga Metro ĐHQG',
    type: 'METRO',
    lat: 10.8798,
    lng: 106.8115,
    slots: 40,
    chargers: 10,
    minStock: 8,
    maxStock: 30,
    initialShared: 12,
    initialPersonal: 0,
  },
  {
    code: 'HUB_KTX_A',
    name: 'KTX Khu A',
    type: 'DORM',
    lat: 10.8782,
    lng: 106.8068,
    slots: 30,
    chargers: 8,
    minStock: 5,
    maxStock: 24,
    initialShared: 10,
    initialPersonal: 2,
  },
  {
    code: 'HUB_KTX_B',
    name: 'KTX Khu B',
    type: 'DORM',
    lat: 10.8824,
    lng: 106.7995,
    slots: 30,
    chargers: 8,
    minStock: 5,
    maxStock: 24,
    initialShared: 10,
    initialPersonal: 2,
  },
  {
    code: 'HUB_BK',
    name: 'ĐH Bách Khoa TP.HCM — CS2',
    type: 'CAMPUS',
    lat: 10.8805,
    lng: 106.8053,
    slots: 30,
    chargers: 8,
    minStock: 5,
    maxStock: 24,
    initialShared: 10,
    initialPersonal: 2,
  },
  {
    code: 'HUB_KHTN',
    name: 'ĐH KHTN',
    type: 'CAMPUS',
    lat: 10.8756,
    lng: 106.7992,
    slots: 30,
    chargers: 8,
    minStock: 5,
    maxStock: 24,
    initialShared: 9,
    initialPersonal: 1,
  },
  {
    code: 'HUB_LIB',
    name: 'Thư viện/Khu dịch vụ',
    type: 'SERVICE',
    lat: 10.8742,
    lng: 106.8045,
    slots: 20,
    chargers: 4,
    minStock: 3,
    maxStock: 16,
    initialShared: 9,
    initialPersonal: 1,
  },
  {
    code: 'HUB_UIT',
    name: 'ĐH Công nghệ Thông tin',
    type: 'CAMPUS',
    lat: 10.8708,
    lng: 106.8028,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
  {
    code: 'HUB_USSH',
    name: 'ĐH KHXH&NV — cơ sở Thủ Đức',
    type: 'CAMPUS',
    lat: 10.8754,
    lng: 106.8016,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
  {
    code: 'HUB_IU',
    name: 'ĐH Quốc tế — ĐHQG-HCM',
    type: 'CAMPUS',
    lat: 10.8772,
    lng: 106.8017,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
  {
    code: 'HUB_UEL',
    name: 'ĐH Kinh tế — Luật',
    type: 'CAMPUS',
    lat: 10.8701,
    lng: 106.8037,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
  {
    code: 'HUB_NLU',
    name: 'ĐH Nông Lâm TP.HCM',
    type: 'CAMPUS',
    lat: 10.8727,
    lng: 106.7917,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
  {
    code: 'HUB_UHS',
    name: 'ĐH Khoa học Sức khỏe — ĐHQG-HCM',
    type: 'CAMPUS',
    lat: 10.8720,
    lng: 106.7988,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
  {
    code: 'HUB_KTX_C',
    name: 'KTX Khu C — ĐHQG-HCM',
    type: 'DORM',
    lat: 10.8831,
    lng: 106.7982,
    slots: 20,
    chargers: 4,
    minStock: 2,
    maxStock: 14,
    initialShared: 6,
    initialPersonal: 0,
  },
];

// §3.1 Danh sach quyen & phan quyen theo vai tro
const PERMISSIONS = [
  'VIEW_HUB',
  'VIEW_EVIDENCE',
  'MANAGE_INCIDENT',
  'MANAGE_DISPATCH',
  'RUN_SIMULATION',
  'APPLY_SIMULATION',
  'MANAGE_CONFIG',
  'MANAGE_ACCOUNTS',
  'VIEW_REPORTS',
  'USE_SIMULATOR',
  'OVERRIDE_CHARGING_PRIORITY',
];

const ROLE_PERMISSION_MAP = {
  STUDENT: ['VIEW_HUB'],
  OPERATOR: [
    'VIEW_HUB',
    'VIEW_EVIDENCE',
    'MANAGE_INCIDENT',
    'MANAGE_DISPATCH',
    'VIEW_REPORTS',
    'USE_SIMULATOR',
  ],
  MANAGER: [
    'VIEW_HUB',
    'VIEW_EVIDENCE',
    'MANAGE_INCIDENT',
    'MANAGE_DISPATCH',
    'RUN_SIMULATION',
    'APPLY_SIMULATION',
    'MANAGE_CONFIG',
    'VIEW_REPORTS',
    'USE_SIMULATOR',
    'OVERRIDE_CHARGING_PRIORITY',
  ],
  ADMIN: [...PERMISSIONS],
};

// Tai khoan demo (mat khau Demo@123); doi mat khau rieng truoc khi dung ngoai demo.
const DEMO_USERS = [
  { username: 'student1', fullName: 'Đình Quang', email: 'student1@hcmut.edu.vn', studentCode: 'SV2026001', role: 'STUDENT' },
  { username: 'student2', fullName: 'Vũ Hải', email: 'student2@hcmut.edu.vn', studentCode: 'SV2026002', role: 'STUDENT' },
  { username: 'student3', fullName: 'Thành Đạt', email: 'student3@hcmut.edu.vn', studentCode: 'SV2026003', role: 'STUDENT' },
  { username: 'student4', fullName: 'Phạm Hoàng Nam', email: 'student4@hcmut.edu.vn', studentCode: 'SV2026004', role: 'STUDENT' },
  { username: 'student5', fullName: 'Võ Ngọc Hân', email: 'student5@hcmut.edu.vn', studentCode: 'SV2026005', role: 'STUDENT' },
  { username: 'operator1', fullName: 'Nguyễn Quang', email: 'operator1@emobility.vn', studentCode: null, role: 'OPERATOR' },
  { username: 'operator2', fullName: 'Bùi Thị Lan (Vận hành 2)', email: 'operator2@emobility.vn', studentCode: null, role: 'OPERATOR' },
  { username: 'manager1', fullName: 'Mạnh Huy', email: 'manager1@emobility.vn', studentCode: null, role: 'MANAGER' },
  { username: 'admin1', fullName: 'Hoàng Vũ', email: 'admin1@emobility.vn', studentCode: null, role: 'ADMIN' },
];

// §6 Nguong cau hinh mac dinh
function buildDefaultSettings(seedNow) {
  return [
    ['booking.hold_minutes', 15],
    ['booking.grace_minutes', 3],
    ['booking.manual_extend_minutes', 10],
    ['vehicle.min_battery_pct', 20],
    ['telemetry.fresh_minutes', 5],
    ['telemetry.track_label_seconds', 30],
    ['trip.parking_hold_minutes', 30],
    ['charging.urgent_pct', 15],
    ['charging.target_pct', 90],
    ['charging.max_wait_minutes', 45],
    ['charging.tick_minutes', 5],
    ['charging.checkin_early_minutes', 15],
    ['charging.noshow_grace_minutes', 15],
    ['charging.w_battery', 0.4],
    ['charging.w_usage', 0.25],
    ['charging.w_reserved', 0.25],
    ['charging.w_wait', 0.1],
    ['charging.charge_efficiency', 0.9],
    ['dispatch.min_battery_pct', 30],
    ['dispatch.auto_approve_max_vehicles', 3],
    ['dispatch.overdue_minutes', 60],
    ['alert.hub_util_warn', 0.8],
    ['alert.hub_util_crit', 0.9],
    ['alert.group_window_minutes', 15],
    ['alert.charger_signal_lost_minutes', 3],
    ['alert.vehicle_idle_hours', 6],
    ['camera.low_threshold', 0.6],
    ['camera.high_threshold', 0.85],
    ['camera.dedup_seconds', 300],
    ['camera.evidence_link_minutes', 5],
    ['incident.sla_minutes', { LOW: 240, MEDIUM: 120, HIGH: 30, CRITICAL: 15 }],
    ['sim.horizon_minutes', 60],
    ['sim.step_minutes', 5],
    ['sim.patience_minutes', 10],
    [
      'demo.clock',
      {
        anchor_sim: seedNow.toISOString(),
        anchor_real: new Date().toISOString(),
        speed: 1,
      },
    ],
  ];
}

// §3.8 Quy tac canh bao mac dinh khop §6
const DEFAULT_ALERT_RULES = [
  { metric: 'HUB_OCCUPANCY', hubType: null, threshold: 0.8, severity: 'WARNING' },
  { metric: 'HUB_OCCUPANCY', hubType: null, threshold: 0.9, severity: 'CRITICAL' },
  { metric: 'LOW_AVAILABLE_VEHICLES', hubType: 'METRO', threshold: 8, severity: 'CRITICAL' },
  { metric: 'LOW_AVAILABLE_VEHICLES', hubType: null, threshold: 4, severity: 'WARNING' },
  { metric: 'CHARGER_SIGNAL_LOST_MINUTES', hubType: null, threshold: 3, severity: 'WARNING' },
  { metric: 'VEHICLE_IDLE_HOURS', hubType: null, threshold: 6, severity: 'INFO' },
];

/**
 * Xoa sach du lieu cu va nap lai toan bo du lieu seed theo DESIGN_BASELINE.md §2.
 * Co the goi tu CLI (`npm run seed`) hoac tu Simulator Console ("Reset ve seed").
 */
export async function seedDatabase() {
  const rng = createRng(20261214);
  const seedNow = new Date();
  console.log('[seed] Dang bam mat khau demo va khoi tao transaction...');
  const demoPassword = process.env.DEMO_ACCOUNT_PASSWORD
    || (process.env.NODE_ENV === 'production' ? null : 'Demo@123');
  if (!demoPassword) {
    throw new Error('Can dat DEMO_ACCOUNT_PASSWORD truoc khi seed tai khoan tren production.');
  }
  const passwordHash = await bcrypt.hash(demoPassword, 10);

  return withTransaction(async (client) => {
    // 1. Xoa toan bo du lieu cu theo thu tu an toan khoa ngoai
    console.log('[seed] Dang xoa du lieu cu...');
    await client.query(`
      TRUNCATE TABLE
        evidence_access_logs,
        violations,
        camera_events,
        maintenance_requests,
        incident_affected,
        incident_events,
        incidents,
        alerts,
        alert_rules,
        hub_metrics,
        telemetry_log,
        telemetry_latest,
        device_commands,
        charging_sessions,
        charging_allocations,
        charging_requests,
        parking_bookings,
        vehicle_inspections,
        trips,
        reservations,
        resource_holds,
        sim_suggestions,
        sim_results,
        sim_scenarios,
        relocation_tasks,
        relocation_plans,
        unmet_demand_events,
        network_notices,
        notifications,
        audit_logs,
        settings,
        user_roles,
        role_permissions,
        permissions,
        roles,
        users,
        chargers,
        parking_slots,
        vehicles,
        hub_configs,
        hubs
      RESTART IDENTITY CASCADE
    `);

    // 2. Nap roles, permissions, role_permissions (§3.1)
    console.log('[seed] Dang nap roles, permissions va tai khoan demo...');
    const roleIdByCode = new Map();
    for (const roleCode of Object.keys(ROLE_PERMISSION_MAP)) {
      const { rows } = await client.query(
        'INSERT INTO roles (code) VALUES ($1) RETURNING id, code',
        [roleCode]
      );
      roleIdByCode.set(rows[0].code, rows[0].id);
    }

    for (const permCode of PERMISSIONS) {
      await client.query('INSERT INTO permissions (code) VALUES ($1)', [permCode]);
    }

    const rolePermRows = [];
    for (const [roleCode, permList] of Object.entries(ROLE_PERMISSION_MAP)) {
      const roleId = roleIdByCode.get(roleCode);
      for (const permCode of permList) {
        rolePermRows.push([roleId, permCode]);
      }
    }
    await batchInsert(client, 'role_permissions', ['role_id', 'permission_code'], rolePermRows);

    // 3. Nap tai khoan demo (§2.3)
    const userByUsername = new Map();
    const studentUsers = [];
    const userCreatedAt = new Date(seedNow.getTime() - 30 * 24 * 3600 * 1000);

    for (const u of DEMO_USERS) {
      const { rows } = await client.query(
        `INSERT INTO users (
          username, password_hash, full_name, email, student_code,
          status, token_version, no_show_strikes, booking_blocked_until, created_at
        ) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 0, 0, NULL, $6)
        RETURNING id, username`,
        [u.username, passwordHash, u.fullName, u.email, u.studentCode, userCreatedAt]
      );
      const inserted = { ...u, id: rows[0].id };
      userByUsername.set(u.username, inserted);
      if (u.role === 'STUDENT') {
        studentUsers.push(inserted);
      }
    }

    const adminId = userByUsername.get('admin1').id;
    const managerId = userByUsername.get('manager1').id;

    for (const u of userByUsername.values()) {
      await client.query(
        `INSERT INTO user_roles (user_id, role_id, granted_by, granted_at, revoked_at)
         VALUES ($1, $2, $3, $4, NULL)`,
        [u.id, roleIdByCode.get(u.role), adminId, userCreatedAt]
      );
    }

    // 4. Nap cac Hub + hub_configs active (§2.1, §3.2)
    console.log(`[seed] Dang nap ${HUB_SPECS.length} Hub, o do, cong sac va ${HUB_SPECS.reduce((sum, hub) => sum + hub.initialShared + hub.initialPersonal, 0)} xe...`);
    const hubs = [];
    const hubByCode = new Map();

    for (const spec of HUB_SPECS) {
      const { rows } = await client.query(
        `INSERT INTO hubs (code, name, type, lat, lng, is_active)
         VALUES ($1, $2, $3, $4, $5, true)
         RETURNING id, code, name, type, lat, lng`,
        [spec.code, spec.name, spec.type, spec.lat, spec.lng]
      );
      const hub = { ...spec, id: rows[0].id };
      hubs.push(hub);
      hubByCode.set(hub.code, hub);

      await client.query(
        `INSERT INTO hub_configs (
          hub_id, version, total_slots, min_stock, max_stock, max_vehicles,
          occupancy_warn, occupancy_crit, is_active, published_at, published_by
        ) VALUES ($1, 1, $2, $3, $4, $5, 0.80, 0.90, true, $6, $7)`,
        [hub.id, spec.slots, spec.minStock, spec.maxStock, spec.slots, userCreatedAt, managerId]
      );
    }

    // 5. Nap parking_slots va chargers (§2.1, §2.2)
    const slotsByHubId = new Map();
    const chargersByHubId = new Map();

    for (const hub of hubs) {
      const slotRows = [];
      for (let i = 1; i <= hub.slots; i += 1) {
        const slotCode = `${hub.code}-S${String(i).padStart(2, '0')}`;
        slotRows.push([hub.id, slotCode, 'FREE', null, true]);
      }
      await batchInsert(
        client,
        'parking_slots',
        ['hub_id', 'code', 'status', 'current_vehicle_id', 'is_active'],
        slotRows
      );

      const { rows: insertedSlots } = await client.query(
        'SELECT id, hub_id, code FROM parking_slots WHERE hub_id = $1 ORDER BY code ASC',
        [hub.id]
      );
      slotsByHubId.set(hub.id, insertedSlots);

      // 60% cong 0.5 kW TYPE_A, 40% cong 1.5 kW TYPE_B (§2.2)
      const typeACount = Math.round(hub.chargers * 0.6);
      const chargerRows = [];
      for (let i = 1; i <= hub.chargers; i += 1) {
        const isTypeA = i <= typeACount;
        const chargerCode = `${hub.code}-C${String(i).padStart(2, '0')}`;
        chargerRows.push([
          hub.id,
          chargerCode,
          isTypeA ? 0.5 : 1.5,
          isTypeA ? 'TYPE_A' : 'TYPE_B',
          'FREE',
          null,
          seedNow,
          randFloat(rng, 29.0, 34.5, 1),
        ]);
      }
      await batchInsert(
        client,
        'chargers',
        [
          'hub_id',
          'code',
          'power_kw',
          'connector_type',
          'status',
          'current_vehicle_id',
          'last_signal_at',
          'temperature_c',
        ],
        chargerRows
      );

      const { rows: insertedChargers } = await client.query(
        'SELECT id, hub_id, code, power_kw, connector_type FROM chargers WHERE hub_id = $1 ORDER BY code ASC',
        [hub.id]
      );
      chargersByHubId.set(hub.id, insertedChargers);
    }

    // 6. Tao 102 xe SHARED (68 BIKE + 34 MOTORCYCLE) va 8 xe PERSONAL
    const sharedPool = [];
    for (let i = 1; i <= 68; i += 1) {
      sharedPool.push({
        code: `BK-${String(i).padStart(3, '0')}`,
        ownership: 'SHARED',
        ownerId: null,
        type: 'BIKE',
        model: 'E-Bike Campus V1',
        batteryCapacityKwh: 0.5,
        consumptionKwhPerKm: 0.012,
        maxChargeKw: 0.25,
        connectorType: 'TYPE_A',
      });
    }
    for (let i = 1; i <= 34; i += 1) {
      sharedPool.push({
        code: `MC-${String(i).padStart(3, '0')}`,
        ownership: 'SHARED',
        ownerId: null,
        type: 'MOTORCYCLE',
        model: 'E-Moto VinFast Evo',
        batteryCapacityKwh: 2.0,
        consumptionKwhPerKm: 0.03,
        maxChargeKw: 1.0,
        connectorType: 'TYPE_B',
      });
    }

    // Tron nhe danh sach xe SHARED de moi Hub co ca BIKE lan MOTORCYCLE
    for (let i = sharedPool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [sharedPool[i], sharedPool[j]] = [sharedPool[j], sharedPool[i]];
    }

    const personalPool = [];
    for (let i = 1; i <= 8; i += 1) {
      const isBike = i <= 5;
      const owner = studentUsers[(i - 1) % studentUsers.length];
      personalPool.push({
        code: isBike
          ? `PBK-${String(i).padStart(3, '0')}`
          : `PMC-${String(i - 5).padStart(3, '0')}`,
        ownership: 'PERSONAL',
        ownerId: owner.id,
        type: isBike ? 'BIKE' : 'MOTORCYCLE',
        model: isBike ? 'Personal E-Bike S' : 'Personal E-Moto X',
        batteryCapacityKwh: isBike ? 0.5 : 2.0,
        consumptionKwhPerKm: isBike ? 0.012 : 0.03,
        maxChargeKw: isBike ? 0.25 : 1.0,
        connectorType: isBike ? 'TYPE_A' : 'TYPE_B',
      });
    }

    // Phan bo xe ban dau theo §2.2 va gan 1-1 voi parking_slots
    const allVehicles = [];
    let sharedCursor = 0;
    let personalCursor = 0;

    for (const hub of hubs) {
      const hubSlots = slotsByHubId.get(hub.id);
      let slotIndex = 0;

      const assignToSlot = (spec) => {
        const slot = hubSlots[slotIndex];
        slotIndex += 1;
        const batteryPct = randFloat(rng, 30, 100, 1);
        const lastChargedAt = new Date(
          seedNow.getTime() - randInt(rng, 2, 18) * 3600 * 1000
        );
        allVehicles.push({
          ...spec,
          batteryPct,
          status: 'AVAILABLE',
          health: 'GOOD',
          hubId: hub.id,
          hubCode: hub.code,
          slotId: slot.id,
          isLocked: true,
          lat: hub.lat,
          lng: hub.lng,
          lastTelemetryAt: seedNow,
          lastChargedAt,
        });
      };

      for (let k = 0; k < hub.initialShared; k += 1) {
        assignToSlot(sharedPool[sharedCursor]);
        sharedCursor += 1;
      }
      for (let k = 0; k < hub.initialPersonal; k += 1) {
        assignToSlot(personalPool[personalCursor]);
        personalCursor += 1;
      }
    }

    const vehicleInsertRows = allVehicles.map((v) => [
      v.code,
      v.ownership,
      v.ownerId,
      v.type,
      v.model,
      v.batteryPct,
      v.batteryCapacityKwh,
      v.consumptionKwhPerKm,
      v.maxChargeKw,
      v.connectorType,
      v.status,
      v.health,
      v.hubId,
      v.slotId,
      v.isLocked,
      v.lat,
      v.lng,
      v.lastTelemetryAt,
      v.lastChargedAt,
    ]);

    await batchInsert(
      client,
      'vehicles',
      [
        'code',
        'ownership',
        'owner_id',
        'type',
        'model',
        'battery_pct',
        'battery_capacity_kwh',
        'consumption_kwh_per_km',
        'max_charge_kw',
        'connector_type',
        'status',
        'health',
        'hub_id',
        'slot_id',
        'is_locked',
        'lat',
        'lng',
        'last_telemetry_at',
        'last_charged_at',
      ],
      vehicleInsertRows
    );

    const { rows: insertedVehicles } = await client.query(
      `SELECT id, code, ownership, type, battery_pct, battery_capacity_kwh,
              consumption_kwh_per_km, hub_id, slot_id, lat, lng
       FROM vehicles`
    );

    const sharedVehicles = insertedVehicles.filter((v) => v.ownership === 'SHARED');

    // Dong bo parking_slots.status = 'OCCUPIED' va current_vehicle_id = vehicle.id
    await client.query(`
      UPDATE parking_slots ps
      SET status = 'OCCUPIED',
          current_vehicle_id = v.id
      FROM vehicles v
      WHERE v.slot_id = ps.id
    `);

    // Nap telemetry_latest ban dau cho tat ca xe, o do va cong sac
    const telemetryRows = [];
    for (const v of insertedVehicles) {
      telemetryRows.push([
        'VEHICLE',
        v.id,
        1,
        seedNow,
        seedNow,
        v.battery_pct,
        v.lat,
        v.lng,
        0,
        null,
        null,
        true,
        1,
        false,
      ]);
    }
    for (const hub of hubs) {
      for (const s of slotsByHubId.get(hub.id)) {
        const hasVehicle = insertedVehicles.some((v) => v.slot_id === s.id);
        telemetryRows.push([
          'SLOT',
          s.id,
          1,
          seedNow,
          seedNow,
          null,
          hub.lat,
          hub.lng,
          null,
          null,
          hasVehicle,
          true,
          1,
          false,
        ]);
      }
      for (const c of chargersByHubId.get(hub.id)) {
        telemetryRows.push([
          'CHARGER',
          c.id,
          1,
          seedNow,
          seedNow,
          null,
          hub.lat,
          hub.lng,
          null,
          31.5,
          false,
          true,
          1,
          false,
        ]);
      }
    }

    await batchInsert(
      client,
      'telemetry_latest',
      [
        'source_type',
        'source_id',
        'seq',
        'sensor_ts',
        'received_at',
        'battery_pct',
        'lat',
        'lng',
        'speed_kmh',
        'temperature_c',
        'occupied',
        'operational',
        'source_priority',
        'is_outdated',
      ],
      telemetryRows
    );

    // 7. Nap alert_rules va settings (§3.8, §6)
    console.log('[seed] Dang nap alert_rules va settings...');
    const alertRuleRows = DEFAULT_ALERT_RULES.map((r) => [
      r.metric,
      r.hubType,
      r.threshold,
      r.severity,
      true,
    ]);
    await batchInsert(
      client,
      'alert_rules',
      ['metric', 'hub_type', 'threshold', 'severity', 'is_enabled'],
      alertRuleRows
    );

    const settingRows = buildDefaultSettings(seedNow).map(([key, value]) => [
      key,
      JSON.stringify(value),
      1,
      adminId,
      seedNow,
    ]);
    await batchInsert(
      client,
      'settings',
      ['key', 'value', 'version', 'updated_by', 'updated_at'],
      settingRows
    );

    // 8. Sinh lich su 14 ngay: ~2500 trips + hub_metrics (§2.4, §7.1)
    console.log('[seed] Dang sinh 14 ngay lich su trips va hub_metrics...');
    const metroHub = hubByCode.get('HUB_METRO');
    const nonMetroHubs = hubs.filter((h) => h.code !== 'HUB_METRO');
    const tripRows = [];

    const vietnamNow = new Date(seedNow.getTime() + 7 * 3600 * 1000);
    const dayStartMs = Date.UTC(
      vietnamNow.getUTCFullYear(),
      vietnamNow.getUTCMonth(),
      vietnamNow.getUTCDate()
    ) - 7 * 3600 * 1000;

    const addSyntheticTrip = (fromHub, toHub, startedAtMs) => {
      if (startedAtMs >= seedNow.getTime() - 15 * 60 * 1000) return;

      const vehicle = pickOne(rng, sharedVehicles);
      const student = pickOne(rng, studentUsers);
      const rawDist = haversineKm(fromHub.lat, fromHub.lng, toHub.lat, toHub.lng) * 1.3;
      const distanceKm = Math.round(Math.max(0.4, rawDist) * 100) / 100;
      const baseDurationMin = (distanceKm / 15) * 60;
      const durationMin = Math.max(3, Math.round(baseDurationMin + randFloat(rng, -1.5, 2.5, 1)));
      const endedAtMs = Math.min(seedNow.getTime() - 60 * 1000, startedAtMs + durationMin * 60 * 1000);

      const energyKwh =
        Math.round(distanceKm * Number(vehicle.consumption_kwh_per_km) * 10000) / 10000;
      const socStart = randFloat(rng, 45, 98, 1);
      const socDrop = (energyKwh / Number(vehicle.battery_capacity_kwh)) * 100;
      const socEnd = Math.max(15, Math.round((socStart - socDrop) * 10) / 10);

      tripRows.push([
        null,
        student.id,
        vehicle.id,
        fromHub.id,
        toHub.id,
        new Date(startedAtMs),
        new Date(endedAtMs),
        socStart,
        socEnd,
        energyKwh,
        distanceKm,
        'COMPLETED',
      ]);
    };

    for (let dayOffset = 14; dayOffset >= 0; dayOffset -= 1) {
      const currentDayStart = dayStartMs - dayOffset * 24 * 3600 * 1000;

      // Cao diem sang 06:30 - 08:30: HUB_METRO -> cac Hub truong/KTX (gap 5-8 lan binh thuong)
      const morningCount = randInt(rng, 66, 76);
      for (let i = 0; i < morningCount; i += 1) {
        const minuteFromMidnight = 6 * 60 + 30 + randInt(rng, 0, 119);
        const startedAtMs = currentDayStart + minuteFromMidnight * 60 * 1000 + randInt(rng, 0, 59) * 1000;
        const dstHub = pickOne(rng, nonMetroHubs);
        addSyntheticTrip(metroHub, dstHub, startedAtMs);
      }

      // Cao diem chieu 16:30 - 18:30: cac Hub -> HUB_METRO
      const eveningCount = randInt(rng, 60, 70);
      for (let i = 0; i < eveningCount; i += 1) {
        const minuteFromMidnight = 16 * 60 + 30 + randInt(rng, 0, 119);
        const startedAtMs = currentDayStart + minuteFromMidnight * 60 * 1000 + randInt(rng, 0, 59) * 1000;
        const srcHub = pickOne(rng, nonMetroHubs);
        addSyntheticTrip(srcHub, metroHub, startedAtMs);
      }

      // Nhu cau nen thap trong cac khung gio con lai (05:30 - 22:30)
      const offPeakWindows = [
        [5 * 60 + 30, 6 * 60 + 29],
        [8 * 60 + 31, 16 * 60 + 29],
        [18 * 60 + 31, 22 * 60 + 30],
      ];
      const offPeakCount = randInt(rng, 40, 48);
      for (let i = 0; i < offPeakCount; i += 1) {
        const [wStart, wEnd] = pickOne(rng, offPeakWindows);
        const minuteFromMidnight = randInt(rng, wStart, wEnd);
        const startedAtMs = currentDayStart + minuteFromMidnight * 60 * 1000 + randInt(rng, 0, 59) * 1000;
        const fromHub = pickOne(rng, hubs);
        const otherHubs = hubs.filter((h) => h.id !== fromHub.id);
        const toHub = pickOne(rng, otherHubs);
        addSyntheticTrip(fromHub, toHub, startedAtMs);
      }
    }

    await batchInsert(
      client,
      'trips',
      [
        'reservation_id',
        'student_id',
        'vehicle_id',
        'from_hub_id',
        'to_hub_id',
        'started_at',
        'ended_at',
        'soc_start',
        'soc_end',
        'energy_kwh',
        'distance_km',
        'status',
      ],
      tripRows
    );

    // Sinh hub_metrics moi 5 phut demo clock trong 14 ngay qua (§2.4, §3.7)
    const metricRows = [];
    const stepMs = 5 * 60 * 1000;
    const metricsStartMs = seedNow.getTime() - 14 * 24 * 3600 * 1000;

    for (let tsMs = metricsStartMs; tsMs <= seedNow.getTime(); tsMs += stepMs) {
      const localDate = new Date(tsMs + 7 * 3600 * 1000);
      const hourFloat = localDate.getUTCHours() + localDate.getUTCMinutes() / 60;

      const isMorningRush = hourFloat >= 6.5 && hourFloat <= 8.5;
      const isPostMorning = hourFloat > 8.5 && hourFloat <= 11.0;
      const isEveningRush = hourFloat >= 16.5 && hourFloat <= 18.5;
      const isPostEvening = hourFloat > 18.5 && hourFloat <= 21.0;

      for (const hub of hubs) {
        let avail = hub.initialShared;
        let loadKw = 0.5;

        if (hub.code === 'HUB_METRO') {
          if (isMorningRush) {
            avail = Math.max(1, Math.round(hub.initialShared - (hourFloat - 6.5) * 5));
            loadKw = randFloat(rng, 1.0, 2.5, 2);
          } else if (isPostMorning) {
            avail = randInt(rng, 3, 6);
            loadKw = randFloat(rng, 1.5, 3.0, 2);
          } else if (isEveningRush) {
            avail = Math.min(hub.maxStock, Math.round(8 + (hourFloat - 16.5) * 8));
            loadKw = randFloat(rng, 2.5, 4.5, 2);
          } else if (isPostEvening) {
            avail = randInt(rng, 14, 20);
            loadKw = randFloat(rng, 4.0, 7.0, 2);
          } else {
            avail = randInt(rng, 10, 14);
            loadKw = randFloat(rng, 1.0, 3.0, 2);
          }
        } else {
          if (isMorningRush) {
            avail = Math.min(hub.maxStock, Math.round(hub.initialShared + (hourFloat - 6.5) * 4));
            loadKw = randFloat(rng, 1.0, 2.5, 2);
          } else if (isPostMorning) {
            avail = randInt(rng, 13, 18);
            loadKw = randFloat(rng, 3.0, 5.5, 2);
          } else if (isEveningRush) {
            avail = Math.max(2, Math.round(hub.initialShared - (hourFloat - 16.5) * 3.5));
            loadKw = randFloat(rng, 1.0, 2.0, 2);
          } else {
            avail = Math.max(3, hub.initialShared + randInt(rng, -2, 2));
            loadKw = randFloat(rng, 0.8, 2.8, 2);
          }
        }

        const totalOccupied = Math.min(hub.slots, avail + hub.initialPersonal);
        const occupancy = Math.round((totalOccupied / hub.slots) * 1000) / 1000;

        metricRows.push([hub.id, new Date(tsMs), loadKw, occupancy, avail]);
      }
    }

    await batchInsert(
      client,
      'hub_metrics',
      ['hub_id', 'ts', 'load_kw', 'occupancy', 'available_vehicles'],
      metricRows,
      1000
    );

    console.log('[seed] Dang commit transaction...');
  });
}

async function printSummary() {
  const tablesToCount = [
    'hubs',
    'hub_configs',
    'parking_slots',
    'chargers',
    'users',
    'roles',
    'permissions',
    'role_permissions',
    'user_roles',
    'vehicles',
    'telemetry_latest',
    'alert_rules',
    'settings',
    'network_notices',
    'trips',
    'hub_metrics',
  ];

  console.log('\n=== TOM TAT SO BAN GHI TUNG BANG ===');
  for (const tbl of tablesToCount) {
    const { rows } = await query(`SELECT count(*)::int AS cnt FROM ${tbl}`);
    console.log(`  ${tbl.padEnd(22)} : ${rows[0].cnt}`);
  }

  console.log('\n=== PHAN BO XE THEO HUB ===');
  const { rows: distRows } = await query(`
    SELECT
      h.code,
      h.name,
      count(v.id)::int AS total_vehicles,
      count(v.id) FILTER (WHERE v.ownership = 'SHARED')::int AS shared_vehicles,
      count(v.id) FILTER (WHERE v.ownership = 'PERSONAL')::int AS personal_vehicles,
      count(v.id) FILTER (WHERE v.type = 'BIKE')::int AS bikes,
      count(v.id) FILTER (WHERE v.type = 'MOTORCYCLE')::int AS motorcycles,
      count(ps.id) FILTER (WHERE ps.status = 'OCCUPIED')::int AS occupied_slots,
      count(ps.id)::int AS total_slots
    FROM hubs h
    LEFT JOIN vehicles v ON v.hub_id = h.id
    LEFT JOIN parking_slots ps ON ps.hub_id = h.id
    GROUP BY h.id, h.code, h.name
    ORDER BY h.code
  `);

  for (const r of distRows) {
    console.log(
      `  ${r.code.padEnd(10)} (${r.name.padEnd(22)}) | Tong: ${String(r.total_vehicles).padStart(2)} ` +
        `(Shared: ${String(r.shared_vehicles).padStart(2)}, Personal: ${r.personal_vehicles} | ` +
        `Bike: ${String(r.bikes).padStart(2)}, Moto: ${r.motorcycles}) | ` +
        `Slot OCCUPIED: ${String(r.occupied_slots).padStart(2)}/${r.total_slots}`
    );
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const entryFile = path.resolve(process.argv[1]);
  if (process.platform === 'win32') {
    return currentFile.toLowerCase() === entryFile.toLowerCase();
  }
  return currentFile === entryFile;
}

if (isExecutedDirectly()) {
  runMigrations()
    .then(() => seedDatabase())
    .then(() => printSummary())
    .then(() => {
      console.log('\n[seed] Hoan tat nap du lieu seed thanh cong.');
    })
    .catch((err) => {
      console.error('[seed] Loi khi nap du lieu seed:', err);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}