const STEP_MINUTES = 5;
const STEPS = 12;
const RETURN_DELAY_STEPS = 3;

function nonNegative(value) {
  return Math.max(0, Number(value) || 0);
}

function distanceKm(a,b){
  const radians=value=>Number(value)*Math.PI/180;
  const dLat=radians(Number(b.lat)-Number(a.lat));
  const dLng=radians(Number(b.lng)-Number(a.lng));
  const lat1=radians(a.lat),lat2=radians(b.lat);
  const haversine=Math.sin(dLat/2)**2+Math.cos(lat1)*Math.cos(lat2)*Math.sin(dLng/2)**2;
  return 6371*2*Math.atan2(Math.sqrt(haversine),Math.sqrt(1-haversine));
}

export function simulate(snapshot, scenario) {
  const hubs = snapshot.map((hub) => ({
    ...hub,
    vehicles: nonNegative(hub.vehicles),
    free_slots: nonNegative(hub.free_slots),
    min_stock: nonNegative(hub.min_stock),
    active_chargers: nonNegative(hub.active_chargers),
    low_battery_vehicles: nonNegative(hub.low_battery_vehicles),
    charging_queue: nonNegative(hub.charging_queue),
    average_charging_minutes: nonNegative(hub.average_charging_minutes),
    demanded: 0,
    unmet: 0,
    queue: 0,
    served: 0,
    queueSteps: 0,
    returns: Array(STEPS + RETURN_DELAY_STEPS + 1).fill(0),
  }));
  const target = hubs.find((hub) => hub.code === scenario.hub_code) || hubs[0];
  const returnHub = hubs.find((hub) => hub.code === scenario.return_hub_code) || target;
  const demandTotal = nonNegative(scenario.arrivals_total);
  const demandSteps = Math.max(1, Math.ceil(nonNegative(scenario.arrival_window_min) / STEP_MINUTES));
  const demandPerStep = demandTotal / demandSteps;
  const initialSurplus = hubs
    .filter((hub) => hub.id !== target?.id)
    .map((hub) => ({ hub, surplus: Math.max(0, hub.vehicles - hub.min_stock) }))
    .sort((a, b) => b.surplus - a.surplus);

  for (let step = 0; step < STEPS; step += 1) {
    for (const hub of hubs) {
      const returned = hub.returns[step];
      const acceptedReturns = Math.min(returned, hub.free_slots);
      hub.vehicles += acceptedReturns;
      hub.free_slots -= acceptedReturns;

      const arrivals = hub.id === target?.id && step < demandSteps ? demandPerStep : 0;
      if (arrivals === 0 && hub.queue === 0) continue;

      hub.demanded += arrivals;
      const demand = hub.queue + arrivals;
      const servedNow = Math.min(demand, hub.vehicles);
      const waiting = demand - servedNow;
      hub.vehicles -= servedNow;
      hub.free_slots += servedNow;
      hub.queue = waiting;
      hub.queueSteps += waiting;
      hub.served += servedNow;

      if (servedNow > 0) {
        returnHub.returns[Math.min(STEPS + RETURN_DELAY_STEPS, step + RETURN_DELAY_STEPS)] +=
          servedNow * nonNegative(scenario.return_rate ?? 0.8);
      }
    }
  }

  const totalServed = hubs.reduce((sum, hub) => sum + hub.served, 0);
  for (const hub of hubs) hub.unmet = Math.max(0, hub.demanded - hub.served);
  const totalUnmet = hubs.reduce((sum, hub) => sum + hub.unmet, 0);
  const totalQueueSteps = hubs.reduce((sum, hub) => sum + hub.queueSteps, 0);
  const overloadedHubs = hubs
    .filter((hub) => hub.unmet > 0 || hub.free_slots === 0)
    .map(({ id, code, name, unmet, free_slots }) => ({ id, code, name, unmet: Number(unmet.toFixed(2)), free_slots }));
  const source = initialSurplus[0];
  const relocationCount = Math.min(totalUnmet, source?.surplus || 0);
  const suggestions = [];

  if (relocationCount > 0 && target) {
    suggestions.push({
      action_type: 'RELOCATE_VEHICLE',
      from_hub_id: source.hub.id,
      to_hub_id: target.id,
      vehicle_count: Math.floor(relocationCount),
      expected_benefit: Math.floor(relocationCount),
      status: 'PROPOSED',
      note: `Điều chuyển tối đa ${Math.floor(relocationCount)} xe từ ${source.hub.code} sang ${target.code}.`,
    });
  }
  if (totalUnmet > relocationCount && target) {
    const remaining = Math.ceil(totalUnmet - relocationCount);
    suggestions.push({
      action_type: 'ALT_TRANSPORT',
      to_hub_id: target.id,
      vehicle_count: remaining,
      expected_benefit: remaining,
      status: 'PROPOSED',
      note: `Cần phương tiện thay thế cho khoảng ${remaining} lượt chưa được phục vụ.`,
    });
  }

  if(target?.unmet>0){
    const redirect=hubs.filter(hub=>hub.id!==target.id&&hub.vehicles>hub.min_stock&&Number.isFinite(Number(hub.lat))&&Number.isFinite(Number(hub.lng))&&Number.isFinite(Number(target.lat))&&Number.isFinite(Number(target.lng)))
      .sort((a,b)=>distanceKm(target,a)-distanceKm(target,b))[0];
    if(redirect)suggestions.push({action_type:'REDIRECT_USERS',from_hub_id:target.id,to_hub_id:redirect.id,vehicle_count:Math.floor(redirect.vehicles-redirect.min_stock),expected_benefit:Math.floor(redirect.vehicles-redirect.min_stock),status:'PROPOSED',note:`Chuyển hướng người dùng từ ${target.code} sang Hub gần nhất ${redirect.code} còn xe vượt min_stock.`});
  }

  const activeChargers=Math.max(0,nonNegative(target?.active_chargers)-nonNegative(scenario.charger_down));
  const chargingWaitMin=activeChargers>0?(nonNegative(target?.charging_queue)/activeChargers*nonNegative(target?.average_charging_minutes)):(nonNegative(target?.charging_queue)>0?Infinity:0);
  if(chargingWaitMin>10&&target){
    suggestions.push({action_type:'RESCHEDULE_CHARGING',from_hub_id:target.id,to_hub_id:target.id,vehicle_count:target.low_battery_vehicles,expected_benefit:`${Number.isFinite(chargingWaitMin)?chargingWaitMin.toFixed(1):'>'} phút chờ`,status:'PROPOSED',note:`Ưu tiên xếp sạc cho ${target.low_battery_vehicles} xe pin thấp tại ${target.code}.`});
  }

  return {
    metrics: {
      service_rate: demandTotal > 0 ? Math.min(1, totalServed / demandTotal) : 1,
      unmet_demand: Math.ceil(totalUnmet),
      avg_wait_min: demandTotal > 0 ? Number((totalQueueSteps * STEP_MINUTES / demandTotal).toFixed(2)) : 0,
      overloaded_hubs: overloadedHubs,
      charging_wait_min: Number.isFinite(chargingWaitMin)?Number(chargingWaitMin.toFixed(2)):null,
    },
    per_hub: hubs.map(({ id, code, name, vehicles, free_slots, min_stock, served, unmet, queue }) => ({
      hub_id: id,
      code,
      name,
      stock: Number(vehicles.toFixed(2)),
      free_slots,
      min_stock,
      served: Number(served.toFixed(2)),
      unmet: Number(unmet.toFixed(2)),
      queue: Number(queue.toFixed(2)),
    })),
    suggestions,
  };
}

export function prepareScenario(snapshot, scenario) {
  const adjusted = snapshot.map((hub) => ({ ...hub }));
  const target = adjusted.find((hub) => hub.code === scenario.hub_code) || adjusted[0];
  if (!target) return adjusted;

  if (scenario.type === 'HUB_FULL') {
    target.free_slots = 0;
  } else if (scenario.type === 'CHARGER_FAILURE') {
    scenario.return_rate = Math.max(0, Math.min(1, Number(scenario.return_rate ?? 0.2)));
    target.charging_queue+=nonNegative(scenario.extra_charge_requests);
  } else if (scenario.type === 'CONCENTRATION') {
    const ratio = Math.max(0, Math.min(1, Number(scenario.concentration_pct ?? 50) / 100));
    const capacity = target.free_slots;
    let remaining = Math.min(capacity, Math.floor(adjusted.reduce((sum, hub) => sum + hub.vehicles, 0) * ratio));
    for (const source of adjusted
      .filter((hub) => hub.id !== target.id)
      .sort((a, b) => (b.vehicles - b.min_stock) - (a.vehicles - a.min_stock))) {
      const movable = Math.min(remaining, Math.max(0, source.vehicles - source.min_stock));
      source.vehicles -= movable;
      source.free_slots += movable;
      target.vehicles += movable;
      target.free_slots = Math.max(0, target.free_slots - movable);
      remaining -= movable;
      if (remaining <= 0) break;
    }
  }
  return adjusted;
}
