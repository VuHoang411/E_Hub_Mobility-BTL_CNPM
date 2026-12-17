import { audit } from '../../core/audit.js';
import { clock } from '../../core/clock.js';
import { withTransaction } from '../../core/db.js';
import { badRequest, notFound } from '../../core/errors.js';
import { getSettingsMap } from '../../core/settings.js';
import { transition } from '../../core/stateMachine.js';
import * as repo from './repo.js';
import { isDemoMode, demoStore } from '../../core/demoStore.js';
import { notify } from '../../core/notify.js';

export const DEFAULT_MIN_BATTERY_PCT = 20;
export const DEFAULT_TELEMETRY_FRESH_MINUTES = 5;

const VALID_VEHICLE_TYPES = new Set(['ALL', 'BIKE', 'MOTORCYCLE']);
const VALID_HUB_SORTS = new Set(['distance', 'available', 'battery']);
const VALID_VEHICLE_SORTS = new Set(['battery_desc', 'battery_asc', 'code']);

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function getFleetThresholds(tx = null) {
  const settings = await getSettingsMap(
    ['vehicle.min_battery_pct', 'telemetry.fresh_minutes'],
    tx
  );
  const minBatteryPct = Number(settings['vehicle.min_battery_pct'] ?? DEFAULT_MIN_BATTERY_PCT);
  const freshMinutes = Number(settings['telemetry.fresh_minutes'] ?? DEFAULT_TELEMETRY_FRESH_MINUTES);
  return {
    minBatteryPct: Number.isFinite(minBatteryPct) ? minBatteryPct : DEFAULT_MIN_BATTERY_PCT,
    freshMinutes: Number.isFinite(freshMinutes) ? freshMinutes : DEFAULT_TELEMETRY_FRESH_MINUTES,
  };
}

export function isTelemetryFresh(vehicle, now, freshMinutes = DEFAULT_TELEMETRY_FRESH_MINUTES) {
  if (!vehicle || !vehicle.last_telemetry_at) return false;
  const nowDate = now instanceof Date ? now : new Date(now);
  const telDate =
    vehicle.last_telemetry_at instanceof Date
      ? vehicle.last_telemetry_at
      : new Date(vehicle.last_telemetry_at);

  if (Number.isNaN(nowDate.getTime()) || Number.isNaN(telDate.getTime())) {
    return false;
  }

  const maxAgeMs = Number(freshMinutes) * 60 * 1000;
  return nowDate.getTime() - telDate.getTime() <= maxAgeMs;
}

/**
 * Mot ham kha dung duy nhat fleet.isBookable(vehicle, now) theo §5.1.
 */
export function isBookable(
  vehicle,
  now = clock.now(),
  {
    minBatteryPct = DEFAULT_MIN_BATTERY_PCT,
    freshMinutes = DEFAULT_TELEMETRY_FRESH_MINUTES,
  } = {}
) {
  if (!vehicle) return false;
  if (vehicle.status !== 'AVAILABLE') return false;
  if (vehicle.health !== 'GOOD') return false;

  if (vehicle.battery_pct === null || vehicle.battery_pct === undefined) {
    return false;
  }
  const battery = Number(vehicle.battery_pct);
  if (!Number.isFinite(battery) || battery < Number(minBatteryPct)) {
    return false;
  }

  if (!isTelemetryFresh(vehicle, now, freshMinutes)) {
    return false;
  }

  if (Boolean(vehicle.has_active_hold)) {
    return false;
  }

  if (Boolean(vehicle.has_open_incident)) {
    return false;
  }

  const hubActive =
    vehicle.hub_is_active !== undefined ? Boolean(vehicle.hub_is_active) : Boolean(vehicle.hub_id);
  if (!vehicle.hub_id || !hubActive) {
    return false;
  }

  return true;
}

export function estimateRangeKm(batteryPct, batteryCapacityKwh, consumptionKwhPerKm) {
  if (batteryPct === null || batteryPct === undefined) return null;
  const pct = Number(batteryPct);
  const cap = Number(batteryCapacityKwh);
  const cons = Number(consumptionKwhPerKm);
  if (!Number.isFinite(pct) || !Number.isFinite(cap) || !Number.isFinite(cons) || cons <= 0) {
    return null;
  }
  const km = ((pct / 100) * cap) / cons;
  return Math.round(km * 10) / 10;
}

export function collectUnavailableReasons(vehicle, now, thresholds) {
  const reasons = [];
  if (vehicle.ownership !== 'SHARED') {
    reasons.push('Xe cá nhân (không thuộc đội xe cho thuê)');
  }
  if (vehicle.status !== 'AVAILABLE') {
    reasons.push(`Trạng thái xe hiện là ${vehicle.status}`);
  }
  if (vehicle.health !== 'GOOD') {
    reasons.push(`Tình trạng kỹ thuật: ${vehicle.health}`);
  }
  if (!isTelemetryFresh(vehicle, now, thresholds.freshMinutes) || vehicle.battery_pct === null) {
    reasons.push('Dữ liệu pin/telemetry cũ (> 5 phút) hoặc chưa xác định');
  } else if (Number(vehicle.battery_pct) < thresholds.minBatteryPct) {
    reasons.push(`Pin thấp (${Number(vehicle.battery_pct).toFixed(0)}% < ${thresholds.minBatteryPct}%)`);
  }
  if (vehicle.has_active_hold) {
    reasons.push('Xe đang được giữ chỗ');
  }
  if (vehicle.has_open_incident) {
    reasons.push('Xe đang có sự cố kỹ thuật mở');
  }
  if (!vehicle.hub_id || !vehicle.hub_is_active) {
    reasons.push('Hub hiện đang tạm ngưng hoạt động');
  }
  return reasons;
}

function serializeVehicleForStudent(vehicle, now, thresholds) {
  const telemetryFresh = isTelemetryFresh(vehicle, now, thresholds.freshMinutes);
  const hasBattery =
    vehicle.battery_pct !== null &&
    vehicle.battery_pct !== undefined &&
    Number.isFinite(Number(vehicle.battery_pct));

  const batteryKnown = telemetryFresh && hasBattery;
  const batteryPct = batteryKnown ? Number(vehicle.battery_pct) : null;
  const bookable = isBookable(vehicle, now, thresholds);
  const canReserve = bookable && vehicle.ownership === 'SHARED';

  return {
    id: vehicle.id,
    code: vehicle.code,
    ownership: vehicle.ownership,
    type: vehicle.type,
    model: vehicle.model,
    status: vehicle.status,
    health: vehicle.health,
    hub_id: vehicle.hub_id,
    hub_code: vehicle.hub_code,
    hub_name: vehicle.hub_name,
    hub_lat: vehicle.hub_lat !== null ? Number(vehicle.hub_lat) : null,
    hub_lng: vehicle.hub_lng !== null ? Number(vehicle.hub_lng) : null,
    slot_id: vehicle.slot_id,
    slot_code: vehicle.slot_code,
    connector_type: vehicle.connector_type,
    battery_pct: batteryPct,
    battery_is_known: batteryKnown,
    battery_display: batteryKnown ? `${Math.round(batteryPct)}%` : 'Không xác định',
    battery_capacity_kwh: Number(vehicle.battery_capacity_kwh),
    consumption_kwh_per_km: Number(vehicle.consumption_kwh_per_km),
    max_charge_kw: Number(vehicle.max_charge_kw),
    estimated_range_km: batteryKnown
      ? estimateRangeKm(
          batteryPct,
          vehicle.battery_capacity_kwh,
          vehicle.consumption_kwh_per_km
        )
      : null,
    last_telemetry_at: vehicle.last_telemetry_at,
    telemetry_fresh: telemetryFresh,
    is_bookable: bookable,
    can_reserve: canReserve,
    unavailable_reasons: canReserve ? [] : collectUnavailableReasons(vehicle, now, thresholds),
  };
}

export async function searchHubs({ lat, lng, type = 'ALL', sort = 'distance', studentId = null }) {
  if (lat === undefined || lat === null || lat === '' || lng === undefined || lng === null || lng === '') {
    throw badRequest(
      'INVALID_COORDINATES',
      'Thiếu tọa độ tìm kiếm (lat, lng).',
      'Truyền đầy đủ vĩ độ lat (-90..90) và kinh độ lng (-180..180).'
    );
  }

  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (
    !Number.isFinite(parsedLat) ||
    !Number.isFinite(parsedLng) ||
    parsedLat < -90 ||
    parsedLat > 90 ||
    parsedLng < -180 ||
    parsedLng > 180
  ) {
    throw badRequest(
      'INVALID_COORDINATES',
      `Tọa độ không hợp lệ: lat=${lat}, lng=${lng}.`,
      'Vĩ độ (lat) phải nằm trong [-90, 90] và kinh độ (lng) phải nằm trong [-180, 180].'
    );
  }

  const cleanType = String(type || 'ALL').trim().toUpperCase();
  if (!VALID_VEHICLE_TYPES.has(cleanType)) {
    throw badRequest(
      'INVALID_VEHICLE_TYPE',
      `Loại xe lọc không hợp lệ: ${type}.`,
      'Chỉ chấp nhận ALL, BIKE hoặc MOTORCYCLE.'
    );
  }

  const cleanSort = String(sort || 'distance').trim().toLowerCase();
  if (!VALID_HUB_SORTS.has(cleanSort)) {
    throw badRequest(
      'INVALID_SORT_OPTION',
      `Tiêu chí sắp xếp không hợp lệ: ${sort}.`,
      'Chỉ chấp nhận distance, available hoặc battery.'
    );
  }

  const now = clock.now();
  const thresholds = await getFleetThresholds();

  if (isDemoMode()) {
    const rawHubs=demoStore.hubs.map(h=>{
      const vehicles=demoStore.vehicles.filter(v=>v.hub_id===h.id&&v.ownership==='SHARED');
      const bike=vehicles.filter(v=>v.type==='BIKE'&&v.status==='AVAILABLE'&&v.health==='GOOD'&&Number(v.battery_pct)>=thresholds.minBatteryPct&&!v.has_active_hold&&!v.has_open_incident);
      const moto=vehicles.filter(v=>v.type==='MOTORCYCLE'&&v.status==='AVAILABLE'&&v.health==='GOOD'&&Number(v.battery_pct)>=thresholds.minBatteryPct&&!v.has_active_hold&&!v.has_open_incident);
      const bookable=[...bike,...moto];
      return { id:h.id,code:h.code,name:h.name,type:h.type,lat:h.lat,lng:h.lng,bookable_vehicles:bookable.length,total_bookable_any_type:bookable.length,bookable_bikes:bike.length,bookable_motorcycles:moto.length,avg_battery_pct:bookable.length?bookable.reduce((a,v)=>a+Number(v.battery_pct),0)/bookable.length:null,free_slots:h.slots,total_slots:h.slots };
    });
    const enrichedHubs=rawHubs.map(h=>({...h,distance_km:Math.round(haversineKm(parsedLat,parsedLng,Number(h.lat),Number(h.lng))*100)/100}))
      .filter(h=>cleanType==='ALL'||(cleanType==='BIKE'?h.bookable_bikes>0:h.bookable_motorcycles>0));
    enrichedHubs.sort((a,b)=>{
      if(cleanSort==='available') return b.bookable_vehicles-a.bookable_vehicles||a.distance_km-b.distance_km;
      if(cleanSort==='battery') return (b.avg_battery_pct??-1)-(a.avg_battery_pct??-1)||a.distance_km-b.distance_km;
      return a.distance_km-b.distance_km||b.bookable_vehicles-a.bookable_vehicles;
    });
    if(enrichedHubs.every(h=>h.bookable_vehicles===0)) {
      await recordUnmetDemand({ts:now,studentId,hubId:enrichedHubs[0]?.id||null,lat:parsedLat,lng:parsedLng,vehicleType:cleanType==='ALL'?null:cleanType,reason:'NO_VEHICLE'});
      const suggestions=[...rawHubs].sort((a,b)=>haversineKm(parsedLat,parsedLng,a.lat,a.lng)-haversineKm(parsedLat,parsedLng,b.lat,b.lng)).slice(0,6).map(h=>({...h,distance_km:Math.round(haversineKm(parsedLat,parsedLng,h.lat,h.lng)*100)/100}));
      return {query:{lat:parsedLat,lng:parsedLng,type:cleanType,sort:cleanSort},hubs:[],no_vehicles_available:true,expanded_suggestions:{message:'Toàn mạng hiện chưa có xe sẵn sàng đặt.',hubs:suggestions},network_notices:[{id:'notice-alt',kind:'ALT_TRANSPORT',message:'Nên sử dụng xe buýt/shuttle khi Hub cạn xe.'}]};
    }
    return {query:{lat:parsedLat,lng:parsedLng,type:cleanType,sort:cleanSort},hubs:enrichedHubs.filter(h=>h.bookable_vehicles>0),no_vehicles_available:false,expanded_suggestions:null,network_notices:[]};
  }

  const rawHubs = await repo.aggregateHubsForSearch({
    now,
    minBatteryPct: thresholds.minBatteryPct,
    freshMinutes: thresholds.freshMinutes,
    vehicleType: cleanType,
  });

  const enrichedHubs = rawHubs.map((h) => {
    const distanceKm =
      Math.round(haversineKm(parsedLat, parsedLng, Number(h.lat), Number(h.lng)) * 100) / 100;
    return {
      id: h.id,
      code: h.code,
      name: h.name,
      type: h.type,
      lat: Number(h.lat),
      lng: Number(h.lng),
      distance_km: distanceKm,
      bookable_vehicles: Number(h.bookable_vehicles),
      total_bookable_any_type: Number(h.total_bookable_any_type),
      bookable_bikes: Number(h.bookable_bikes),
      bookable_motorcycles: Number(h.bookable_motorcycles),
      avg_battery_pct: h.avg_battery_pct !== null ? Number(h.avg_battery_pct) : null,
      free_slots: Number(h.free_slots),
      total_slots: h.total_slots !== null ? Number(h.total_slots) : null,
    };
  });

  const sortHubs = (list) => {
    const copy = [...list];
    copy.sort((a, b) => {
      if (cleanSort === 'available') {
        if (b.bookable_vehicles !== a.bookable_vehicles) {
          return b.bookable_vehicles - a.bookable_vehicles;
        }
        return a.distance_km - b.distance_km;
      }
      if (cleanSort === 'battery') {
        const batA = a.avg_battery_pct ?? -1;
        const batB = b.avg_battery_pct ?? -1;
        if (batB !== batA) {
          return batB - batA;
        }
        return a.distance_km - b.distance_km;
      }
      if (a.distance_km !== b.distance_km) {
        return a.distance_km - b.distance_km;
      }
      return b.bookable_vehicles - a.bookable_vehicles;
    });
    return copy;
  };

  const hubsWithVehicles = sortHubs(enrichedHubs.filter((h) => h.bookable_vehicles > 0));
  const allHubsByDistance = [...enrichedHubs].sort((a, b) => a.distance_km - b.distance_km);
  const networkNotices = await repo.listActiveNetworkNotices(now);

  if (hubsWithVehicles.length === 0) {
    const nearestHub = allHubsByDistance[0] || null;
    await repo.insertUnmetDemandEvent({
      ts: now,
      studentId,
      hubId: nearestHub ? nearestHub.id : null,
      lat: parsedLat,
      lng: parsedLng,
      vehicleType: cleanType === 'ALL' ? null : cleanType,
      reason: 'NO_VEHICLE',
    });

    const otherTypeHubs =
      cleanType !== 'ALL'
        ? allHubsByDistance.filter((h) => h.total_bookable_any_type > 0)
        : [];

    const fallbackHubs = otherTypeHubs.length > 0 ? otherTypeHubs : allHubsByDistance;

    return {
      query:
        isDemoMode() && demoStore.hubSearchQuery.lat === parsedLat && demoStore.hubSearchQuery.lng === parsedLng
          ? demoStore.hubSearchQuery
          : {
              lat: parsedLat,
              lng: parsedLng,
              type: cleanType,
              sort: cleanSort,
            },
      hubs: [],
      no_vehicles_available: true,
      expanded_suggestions: {
        message:
          otherTypeHubs.length > 0
            ? `Hiện không có xe ${cleanType === 'BIKE' ? 'xe đạp điện' : 'xe máy điện'} sẵn sàng. Gợi ý các Hub gần nhất có loại xe điện khác:`
            : 'Toàn mạng hiện chưa có xe sẵn sàng đặt. Danh sách các Hub gần nhất (có thể sắp có xe trả về):',
        alternative_type_available: otherTypeHubs.length > 0,
        hubs: fallbackHubs.slice(0, 6),
      },
      network_notices: networkNotices,
    };
  }

  return {
    query:
      isDemoMode() && demoStore.hubSearchQuery.lat === parsedLat && demoStore.hubSearchQuery.lng === parsedLng
        ? demoStore.hubSearchQuery
        : {
            lat: parsedLat,
            lng: parsedLng,
            type: cleanType,
            sort: cleanSort,
          },
    hubs: hubsWithVehicles,
    no_vehicles_available: false,
    expanded_suggestions: null,
    network_notices: networkNotices,
  };
}

export async function getHubDetail(hubId) {
  if (isDemoMode()) {
    const h=demoStore.hubs.find(x=>x.id===hubId);
    if(!h) throw notFound('HUB_NOT_FOUND','Không tìm thấy trạm Hub.','Kiểm tra lại mã Hub.');
    const vehicles=demoStore.vehicles.filter(v=>v.hub_id===hubId&&v.ownership==='SHARED');
    const threshold={minBatteryPct:20,freshMinutes:5};
    const serialized=vehicles.map(v=>serializeVehicleForStudent(v,clock.now(),threshold));
    const bookable=serialized.filter(v=>v.can_reserve);
    const occupied=demoStore.vehicles.filter((vehicle)=>vehicle.hub_id===hubId&&vehicle.slot_id).length;
    return {hub:{id:h.id,code:h.code,name:h.name,type:h.type,lat:h.lat,lng:h.lng,is_active:h.is_active,total_slots:h.slots,min_stock:h.min_stock,max_stock:h.max_stock,free_slots:Math.max(0,h.slots-occupied),vehicles:serialized,total_shared_vehicles:vehicles.length,bookable_vehicles:bookable.length,avg_battery_pct:bookable.length?bookable.reduce((a,v)=>a+Number(v.battery_pct||0),0)/bookable.length:null}};
  }
  const now = clock.now();
  const thresholds = await getFleetThresholds();
  const hub = await repo.findHubById(hubId);
  if (!hub) {
    throw notFound('HUB_NOT_FOUND', 'Không tìm thấy trạm Hub.', 'Kiểm tra lại mã Hub.');
  }

  const [rows, freeSlots] = await Promise.all([
    repo.listVehiclesWithBookableContext({ hubId: hub.id, ownership: 'SHARED', now }),
    repo.countFreeSlotsAtHub(hub.id, now),
  ]);

  const vehicles = rows.map((r) => serializeVehicleForStudent(r, now, thresholds));
  const bookableVehicles = vehicles.filter((v) => v.can_reserve);
  const knownBatteries = bookableVehicles
    .map((v) => v.battery_pct)
    .filter((b) => b !== null && b !== undefined);

  const avgBattery =
    knownBatteries.length > 0
      ? Math.round((knownBatteries.reduce((acc, b) => acc + b, 0) / knownBatteries.length) * 10) / 10
      : null;

  return {
    hub: {
      id: hub.id,
      code: hub.code,
      name: hub.name,
      type: hub.type,
      lat: Number(hub.lat),
      lng: Number(hub.lng),
      is_active: Boolean(hub.is_active),
      total_slots: hub.total_slots !== null ? Number(hub.total_slots) : null,
      min_stock: hub.min_stock !== null ? Number(hub.min_stock) : null,
      max_stock: hub.max_stock !== null ? Number(hub.max_stock) : null,
      free_slots: freeSlots,
      total_shared_vehicles: vehicles.length,
      bookable_vehicles: bookableVehicles.length,
      avg_battery_pct: avgBattery,
    },
  };
}

export async function listHubVehicles(
  hubId,
  { readyOnly = false, sort = 'battery_desc', type = 'ALL' } = {}
) {
  const cleanSort = String(sort || 'battery_desc').trim().toLowerCase();
  if (!VALID_VEHICLE_SORTS.has(cleanSort)) {
    throw badRequest(
      'INVALID_SORT_OPTION',
      `Tiêu chí sắp xếp xe không hợp lệ: ${sort}.`,
      'Chỉ chấp nhận battery_desc, battery_asc hoặc code.'
    );
  }

  const cleanType = String(type || 'ALL').trim().toUpperCase();
  if (!VALID_VEHICLE_TYPES.has(cleanType)) {
    throw badRequest(
      'INVALID_VEHICLE_TYPE',
      `Loại xe lọc không hợp lệ: ${type}.`,
      'Chỉ chấp nhận ALL, BIKE hoặc MOTORCYCLE.'
    );
  }

  const now = clock.now();
  const thresholds = await getFleetThresholds();
  if (isDemoMode()) {
    const hub=demoStore.hubs.find((item)=>item.id===hubId);
    if(!hub)throw notFound('HUB_NOT_FOUND','Không tìm thấy trạm Hub.');
    const rows=demoStore.vehicles.filter((item)=>item.hub_id===hubId&&item.ownership==='SHARED');
    let vehicles=rows.map((row)=>serializeVehicleForStudent(row,now,thresholds));
    if(cleanType!=='ALL')vehicles=vehicles.filter((item)=>item.type===cleanType);
    if(readyOnly)vehicles=vehicles.filter((item)=>item.can_reserve);
    vehicles.sort((a,b)=>cleanSort==='battery_asc'?(a.battery_pct??999)-(b.battery_pct??999)||a.code.localeCompare(b.code):cleanSort==='code'?a.code.localeCompare(b.code):(b.battery_pct??-1)-(a.battery_pct??-1)||a.code.localeCompare(b.code));
    const availableCount=rows.filter((row)=>isBookable(row,now,thresholds)).length;
    const occupied=demoStore.vehicles.filter((vehicle)=>vehicle.hub_id===hubId&&vehicle.slot_id).length;
    return {hub:{id:hub.id,code:hub.code,name:hub.name,type:hub.type,lat:hub.lat,lng:hub.lng,is_active:hub.is_active,total_slots:hub.slots,free_slots:Math.max(0,hub.slots-occupied),total_shared_vehicles:rows.length,bookable_vehicles:availableCount},vehicles};
  }
  const hub = await repo.findHubById(hubId);
  if (!hub) {
    throw notFound('HUB_NOT_FOUND', 'Không tìm thấy trạm Hub.', 'Kiểm tra lại mã Hub.');
  }

  const [rows, freeSlots] = await Promise.all([
    repo.listVehiclesWithBookableContext({ hubId: hub.id, ownership: 'SHARED', now }),
    repo.countFreeSlotsAtHub(hub.id, now),
  ]);

  let vehicles = rows.map((r) => serializeVehicleForStudent(r, now, thresholds));

  if (cleanType !== 'ALL') {
    vehicles = vehicles.filter((v) => v.type === cleanType);
  }

  if (readyOnly) {
    vehicles = vehicles.filter((v) => v.can_reserve);
  }

  vehicles.sort((a, b) => {
    if (cleanSort === 'battery_asc') {
      const batA = a.battery_pct ?? 999;
      const batB = b.battery_pct ?? 999;
      if (batA !== batB) return batA - batB;
      return a.code.localeCompare(b.code);
    }
    if (cleanSort === 'code') {
      return a.code.localeCompare(b.code);
    }
    const batA = a.battery_pct ?? -1;
    const batB = b.battery_pct ?? -1;
    if (batB !== batA) return batB - batA;
    return a.code.localeCompare(b.code);
  });

  const allSerialized = rows.map((r) => serializeVehicleForStudent(r, now, thresholds));
  const bookableCount = allSerialized.filter((v) => v.can_reserve).length;

  return {
    hub: {
      id: hub.id,
      code: hub.code,
      name: hub.name,
      type: hub.type,
      lat: Number(hub.lat),
      lng: Number(hub.lng),
      is_active: Boolean(hub.is_active),
      total_slots: hub.total_slots !== null ? Number(hub.total_slots) : null,
      free_slots: freeSlots,
      total_shared_vehicles: allSerialized.length,
      bookable_vehicles: bookableCount,
    },
    vehicles,
  };
}

export async function getVehicleDetail(vehicleId) {
  if (isDemoMode()) {
    const v=demoStore.vehicles.find(x=>x.id===vehicleId);
    if(!v) throw notFound('VEHICLE_NOT_FOUND','Không tìm thấy phương tiện.','Kiểm tra lại mã xe.');
    const thresholds=await getFleetThresholds();
    const serialized=serializeVehicleForStudent(v,clock.now(),thresholds);
    return {vehicle:serialized,thresholds:{min_battery_pct:thresholds.minBatteryPct,telemetry_fresh_minutes:thresholds.freshMinutes}};
  }
  const now = clock.now();
  const thresholds = await getFleetThresholds();
  const rows = await repo.listVehiclesWithBookableContext({ vehicleId, now });

  if (rows.length === 0) {
    throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy phương tiện.', 'Kiểm tra lại mã xe.');
  }

  const serialized = serializeVehicleForStudent(rows[0], now, thresholds);
  return {
    vehicle: serialized,
    thresholds: {
      min_battery_pct: thresholds.minBatteryPct,
      telemetry_fresh_minutes: thresholds.freshMinutes,
    },
  };
}

/**
 * §5.2 khoa vehicle -> slot trong transaction (sau khi caller da khoa user).
 * Tra ve vehicle day du ngu canh de kiem tra isBookable().
 */
export async function lockVehicleAndSlotForBooking(vehicleId, now, tx) {
  const lockedVehicle = await repo.findVehicleForUpdate(vehicleId, tx);
  if (!lockedVehicle) {
    throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy phương tiện.', 'Kiểm tra lại mã xe.');
  }

  const lockedSlot = lockedVehicle.slot_id
    ? await repo.findSlotForUpdate(lockedVehicle.slot_id, tx)
    : null;

  const ctxRows = await repo.listVehiclesWithBookableContext({ vehicleId: lockedVehicle.id, now }, tx);
  return {
    vehicle: ctxRows[0],
    slot: lockedSlot,
  };
}

/**
 * Chuyen trang thai vehicles.status qua stateMachine.transition() (chi module fleet ghi bang vehicles).
 */
export async function transitionVehicleStatus(vehicleId, toStatus, tx, { lockFirst = false } = {}) {
  const current = lockFirst
    ? await repo.findVehicleForUpdate(vehicleId, tx)
    : (await repo.listVehiclesWithBookableContext({ vehicleId, now: clock.now() }, tx))[0];

  if (!current) {
    throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy phương tiện.');
  }

  const nextStatus = transition('VEHICLE', current.status, toStatus);
  return repo.updateVehicleStatus(vehicleId, nextStatus, tx);
}

export async function getHubMinStockAndBookableCount(hubId, now, tx = null) {
  const thresholds = await getFleetThresholds(tx);
  let hub;
  let bookableCount;
  if (tx) {
    hub = await repo.findHubById(hubId, tx);
    bookableCount = await repo.countBookableSharedVehiclesAtHub({
      hubId,
      now,
      minBatteryPct: thresholds.minBatteryPct,
      freshMinutes: thresholds.freshMinutes,
    }, tx);
  } else {
    [hub, bookableCount] = await Promise.all([
      repo.findHubById(hubId),
      repo.countBookableSharedVehiclesAtHub({
        hubId,
        now,
        minBatteryPct: thresholds.minBatteryPct,
        freshMinutes: thresholds.freshMinutes,
      }),
    ]);
  }
  return {
    hub,
    minStock: Number(hub?.min_stock ?? 0),
    bookableCount,
  };
}

export async function listAlternativeBookableVehicles({ hubId, excludeVehicleId, now, limit = 5 }, tx = null) {
  if (!hubId) return [];
  const thresholds = await getFleetThresholds(tx);
  const rows = await repo.listAlternativeBookableVehicles(
    {
      hubId,
      excludeVehicleId,
      now,
      minBatteryPct: thresholds.minBatteryPct,
      freshMinutes: thresholds.freshMinutes,
      limit,
    },
    tx
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    type: r.type,
    model: r.model,
    battery_pct: Number(r.battery_pct),
    estimated_range_km: estimateRangeKm(
      r.battery_pct,
      r.battery_capacity_kwh,
      r.consumption_kwh_per_km
    ),
    hub_id: r.hub_id,
    slot_code: r.slot_code,
  }));
}

export async function recordUnmetDemand(payload, tx = null) {
  if (isDemoMode()) {
    demoStore.unmet.push({ id:demoStore.id('unmet'), ...payload, ts:payload.ts?.toISOString?.() || payload.ts });
    return demoStore.unmet.at(-1);
  }
  return repo.insertUnmetDemandEvent(payload, tx);
}

export async function syncVehicleTelemetry({ vehicleId, batteryPct, lat, lng, sensorTs }, tx) {
  if (!tx) throw new Error('syncVehicleTelemetry requires the active transaction.');
  return repo.updateVehicleTelemetry({ vehicleId, batteryPct, lat, lng, sensorTs }, tx);
}

export async function setVehicleHealth({
  vehicleId,
  health = 'FAULTY',
  source = 'SIMULATOR',
  note = null,
  actorId = null,
}) {
  if (!vehicleId) {
    throw badRequest('MISSING_VEHICLE_ID', 'Vui lòng chọn xe cần cập nhật tình trạng.');
  }
  const normalizedHealth = String(health || 'FAULTY').toUpperCase();
  if (!['GOOD', 'NEEDS_CHECK', 'FAULTY'].includes(normalizedHealth)) {
    throw badRequest('INVALID_VEHICLE_HEALTH', `Trạng thái sức khỏe xe không hợp lệ: ${health}.`);
  }

  if(isDemoMode()){
    const vehicle=demoStore.vehicles.find((item)=>item.id===vehicleId);if(!vehicle)throw notFound('VEHICLE_NOT_FOUND','Không tìm thấy xe.');
    const before={status:vehicle.status,health:vehicle.health};vehicle.health=normalizedHealth;
    const incident=normalizedHealth==='FAULTY'?{id:demoStore.id('incident'),code:`INC-VEH-${Date.now()}`,type:'VEHICLE_FAULT',resource_type:'VEHICLE',resource_id:vehicle.id,hub_id:vehicle.hub_id,priority:'HIGH',status:'NEW',description:note||'Simulator bơm lỗi kỹ thuật xe',detected_at:clock.now().toISOString()}:null;
    if(incident)demoStore.incidents.unshift(incident);
    await audit.write({actorId,action:'FLEET_UPDATE_VEHICLE_HEALTH',entityType:'VEHICLE',entityId:vehicle.id,before,after:{status:vehicle.status,health:vehicle.health},note});
    return {vehicle,inspection:{source,result:normalizedHealth==='GOOD'?'OK':'NEEDS_REPAIR',note},in_use_preserved:vehicle.status==='IN_USE'};
  }

  return withTransaction(async (tx) => {
    const vehicle = await repo.findVehicleForUpdate(vehicleId, tx);
    if (!vehicle) {
      throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy xe.', 'Kiểm tra lại mã xe.');
    }

    const before = { status: vehicle.status, health: vehicle.health };
    const updated = await repo.updateVehicleHealth(vehicle.id, normalizedHealth, tx);

    const inspection = await repo.insertVehicleInspection(
      {
        vehicleId: vehicle.id,
        inspectorId: actorId,
        source,
        result: normalizedHealth === 'GOOD' ? 'OK' : 'NEEDS_REPAIR',
        note:
          note ||
          (normalizedHealth === 'GOOD'
            ? 'Khôi phục tình trạng kỹ thuật xe về GOOD'
            : `Ghi nhận lỗi kỹ thuật (${normalizedHealth})`),
        createdAt: clock.now(),
      },
      tx
    );

    await audit.write(
      {
        actorId,
        action: 'FLEET_UPDATE_VEHICLE_HEALTH',
        entityType: 'VEHICLE',
        entityId: vehicle.id,
        before,
        after: { status: updated.status, health: updated.health },
        note: inspection.note,
      },
      tx
    );

    return {
      vehicle: updated,
      inspection,
      in_use_preserved: vehicle.status === 'IN_USE',
    };
  });
}

export async function unlockVehicleForTrip(vehicleId, tx) {
  const vehicle = await repo.findVehicleForUpdate(vehicleId, tx);
  if (!vehicle) {
    throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy phương tiện.');
  }
  transition('VEHICLE', vehicle.status, 'IN_USE');

  let freedSlot = null;
  if (vehicle.slot_id) {
    const slot = await repo.findSlotForUpdate(vehicle.slot_id, tx);
    if (slot && slot.status === 'OCCUPIED') {
      transition('SLOT', slot.status, 'FREE');
      freedSlot = await repo.updateSlotStatusAndVehicle(slot.id, { status: 'FREE', currentVehicleId: null }, tx);
    }
  }

  const updatedVehicle = await repo.updateVehicleOnUnlock(vehicle.id, tx);
  return { vehicle: updatedVehicle, freed_slot: freedSlot };
}

export async function findSlotForVehicleReturn({ hubId, studentId = null, now }, tx) {
  const hub = await repo.findHubById(hubId, tx);
  if (!hub || !hub.is_active) {
    throw notFound('HUB_NOT_FOUND', 'Không tìm thấy Hub đích hoặc Hub đang tạm ngưng.');
  }

  if (studentId) {
    const booking = await repo.findStudentTripParkingBooking({ studentId, hubId, now }, tx);
    if (booking && booking.slot_status === 'FREE') {
      const slot = await repo.findSlotForUpdate(booking.slot_id, tx);
      if (slot && slot.status === 'FREE') {
        return { hub, slot, parkingBooking: booking };
      }
    }
  }

  const slot = await repo.findFreeSlotForReturn({ hubId, now }, tx);
  if (!slot) {
    return { hub, slot: null, parkingBooking: null };
  }
  return { hub, slot, parkingBooking: null };
}

export async function listAlternativeHubsForReturn({ excludeHubId, fromLat, fromLng, now }, tx = null) {
  const list = await repo.listAlternativeHubsWithFreeSlots({ excludeHubId, now }, tx);
  return list
    .map((h) => ({
      ...h,
      distance_km:
        fromLat != null && fromLng != null
          ? Math.round(haversineKm(Number(fromLat), Number(fromLng), Number(h.lat), Number(h.lng)) * 100) / 100
          : null,
    }))
    .sort((a, b) => (a.distance_km ?? 999) - (b.distance_km ?? 999));
}

export async function completeVehicleReturn(
  { vehicleId, toHub, slotId, nextStatus, nextHealth, batteryPct, tripId = null, studentId = null, reportedFault = false, faultNote = null, now },
  tx
) {
  const vehicle = await repo.findVehicleForUpdate(vehicleId, tx);
  if (!vehicle) {
    throw notFound('VEHICLE_NOT_FOUND', 'Không tìm thấy phương tiện.');
  }
  const slot = await repo.findSlotForUpdate(slotId, tx);
  if (!slot || slot.status !== 'FREE') {
    throw notFound('SLOT_NOT_FREE', 'Ô đỗ được chọn không còn trống.');
  }

  transition('VEHICLE', vehicle.status, nextStatus);
  transition('SLOT', slot.status, 'OCCUPIED');

  const updatedVehicle = await repo.updateVehicleOnReturn(
    {
      vehicleId: vehicle.id,
      status: nextStatus,
      health: nextHealth,
      hubId: toHub.id,
      slotId: slot.id,
      batteryPct,
      lat: Number(toHub.lat),
      lng: Number(toHub.lng),
      now,
    },
    tx
  );

  const updatedSlot = await repo.updateSlotStatusAndVehicle(
    slot.id,
    { status: 'OCCUPIED', currentVehicleId: vehicle.id },
    tx
  );

  if (reportedFault) {
    await repo.insertVehicleInspection(
      {
        vehicleId: vehicle.id,
        tripId,
        inspectorId: studentId,
        source: 'STUDENT_REPORT',
        result: 'NEEDS_REPAIR',
        note: faultNote || 'Sinh viên báo lỗi xe khi trả tại Hub.',
        createdAt: now,
      },
      tx
    );
  }

  return { vehicle: updatedVehicle, slot: updatedSlot };
}

export async function listActiveHubsSummary() {
  const now = clock.now();
  const thresholds = await getFleetThresholds();
  const rawHubs = await repo.aggregateHubsForSearch({
    now,
    minBatteryPct: thresholds.minBatteryPct,
    freshMinutes: thresholds.freshMinutes,
    vehicleType: 'ALL',
  });
  return rawHubs.map((h) => ({
    id: h.id,
    code: h.code,
    name: h.name,
    type: h.type,
    lat: Number(h.lat),
    lng: Number(h.lng),
    is_active: Boolean(h.is_active),
    total_slots: h.total_slots !== null ? Number(h.total_slots) : null,
    free_slots: Number(h.free_slots),
    bookable_vehicles: Number(h.bookable_vehicles),
  }));
}

export const fleet = {
  haversineKm,
  getFleetThresholds,
  isTelemetryFresh,
  isBookable,
  estimateRangeKm,
  collectUnavailableReasons,
  searchHubs,
  getHubDetail,
  listHubVehicles,
  getVehicleDetail,
  lockVehicleAndSlotForBooking,
  transitionVehicleStatus,
  getHubMinStockAndBookableCount,
  listAlternativeBookableVehicles,
  recordUnmetDemand,
  setVehicleHealth,
  unlockVehicleForTrip,
  findSlotForVehicleReturn,
  listAlternativeHubsForReturn,
  completeVehicleReturn,
  listActiveHubsSummary,
};

export default fleet;