import express from 'express';
import { requireAuth, requirePermission, setSessionCookie } from '../../core/auth.js';
import { serviceUnavailable } from '../../core/errors.js';
import * as operationsService from '../operations/service.js';
import * as simulatorService from './service.js';
import { runConcurrent20SameVehicle } from './scenarios.js';
import { demoStore, isDemoMode } from '../../core/demoStore.js';
import * as reservationService from '../reservation/service.js';
import { clock } from '../../core/clock.js';
import { notify } from '../../core/notify.js';
import { audit } from '../../core/audit.js';

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export function createSimulatorRouter() {
  const router = express.Router();

  // Tat ca route Simulator yeu cau xac thuc + quyen USE_SIMULATOR (§9, Quy tac 7)
  router.use(requireAuth, requirePermission('USE_SIMULATOR'));

  router.get(
    '/state',
    asyncHandler(async (_req, res) => {
      const state = await simulatorService.getSimulatorState();
      res.status(200).json(state);
    })
  );

  // --- Khu Dong ho (§9) ---
  router.post(
    '/clock/speed',
    asyncHandler(async (req, res) => {
      const clockState = await simulatorService.updateClockSpeed(req.body?.speed, req.user.id);
      res.status(200).json({ clock: clockState });
    })
  );

  router.post(
    '/clock/time',
    asyncHandler(async (req, res) => {
      const clockState = await simulatorService.updateClockTime(req.body?.time, req.user.id);
      res.status(200).json({ clock: clockState });
    })
  );

  router.post(
    '/clock/advance',
    asyncHandler(async (req, res) => {
      const minutes = req.body?.minutes ?? 15;
      const clockState = await simulatorService.advanceClockMinutes(minutes, req.user.id);
      res.status(200).json({ clock: clockState });
    })
  );

  // --- Khu Virtual Device (§9) ---
  router.patch(
    '/virtual-device',
    asyncHandler(async (req, res) => {
      const config = await simulatorService.updateVirtualDeviceConfig(req.body || {}, req.user.id);
      res.status(200).json({ virtual_device: config });
    })
  );

  router.post(
    '/virtual-device/test-command',
    asyncHandler(async (req, res) => {
      const { device_type, target_id, command, payload, timeout_ms } = req.body || {};
      const result = await simulatorService.testDeviceCommand(
        {
          deviceType: device_type,
          targetId: target_id,
          command,
          payload,
          timeoutMs: timeout_ms,
        },
        req.user.id
      );
      res.status(200).json({ command: result });
    })
  );

  // --- Khu Su co: bom loi xe & cong sac qua nhiet (§9) ---
  router.post(
    '/inject/vehicle-fault',
    asyncHandler(async (req, res) => {
      simulatorService.assertSimulatorEnabled();
      const { vehicle_id, health = 'FAULTY', note = null } = req.body || {};
      const result = await operationsService.injectVehicleFault({
        vehicleId: vehicle_id,
        health,
        note,
        actorId: req.user.id,
      });
      res.status(200).json(result);
    })
  );

  router.post(
    '/inject/charger-overheat',
    asyncHandler(async (req, res) => {
      const { charger_id, temperature_c = 78 } = req.body || {};
      const result = await simulatorService.injectChargerOverheat(
        { chargerId: charger_id, temperatureC: temperature_c },
        req.user.id
      );
      res.status(200).json(result);
    })
  );

  // --- Khu Kich ban (P1.2 da noi 20-request, P4 noi cac kich ban con lai) ---
  router.post(
    '/scenarios/:scenarioCode',
    requireAuth,
    requirePermission('USE_SIMULATOR'),
    asyncHandler(async (req, res) => {
      simulatorService.assertSimulatorEnabled();

      const code = String(req.params.scenarioCode || '')
        .trim()
        .toLowerCase()
        .replaceAll('_', '-');

      if (code === 'concurrent-20-same-vehicle') {
        if(isDemoMode()){
          const target=demoStore.vehicles.find(vehicle=>vehicle.ownership==='SHARED'&&vehicle.status==='AVAILABLE'&&vehicle.health==='GOOD'&&!vehicle.has_active_hold);
          if(!target)throw serviceUnavailable('NO_BOOKABLE_VEHICLE_FOR_SCENARIO','Không còn xe khả dụng trong demo.','Dùng Reset về seed rồi chạy lại.');
          const settled=await Promise.allSettled(Array.from({length:20},(_,index)=>reservationService.createReservation({studentId:`sim-student-${index+1}`,vehicleId:target.id})));
          const succeeded=settled.filter(item=>item.status==='fulfilled').length;
          const report={scenario:'concurrent-20-same-vehicle',passed:succeeded===1,total_requests:20,succeeded,conflicts_409:20-succeeded,other_errors:settled.filter(item=>item.status==='rejected'&&item.reason?.status!==409).length,target_vehicle:{id:target.id,code:target.code}};
          await audit.write({actorId:req.user.id,action:'SIMULATOR_SCENARIO_RUN',entityType:'SIM_SCENARIO',entityId:code,after:report});return res.json(report);
        }
        const report = await runConcurrent20SameVehicle({
          vehicleId: req.body?.vehicle_id || req.body?.vehicleId || null,
        });
        return res.status(200).json(report);
      }

      if(isDemoMode()&&code==='train-arrival-300'){
        const metro=demoStore.hubs.find(hub=>hub.code==='HUB_METRO');
        const candidates=demoStore.vehicles.filter(vehicle=>vehicle.hub_id===metro.id&&vehicle.ownership==='SHARED'&&vehicle.status==='AVAILABLE'&&vehicle.health==='GOOD'&&!vehicle.has_active_hold&&Number(vehicle.battery_pct)>=20);
        const requests=Array.from({length:300},(_,index)=>reservationService.createReservation({studentId:`virtual-arrival-${Date.now()}-${index}`,vehicleId:candidates[index%candidates.length]?.id}).catch(error=>({error})));
        const results=await Promise.all(requests);const served=results.filter(item=>!item.error).length;const unmet=300-served;const now=clock.now();
        demoStore.unmet.push(...Array.from({length:unmet},()=>({hub_id:metro.id,reason:'NO_VEHICLE',ts:now.toISOString()})));
        const alert={id:demoStore.id('alert'),dedup_key:`train-arrival:${metro.id}`,hub_id:metro.id,hub_code:metro.code,message:`Tàu đến ga: ${served}/300 lượt được giữ xe; còn ${unmet} lượt chưa đáp ứng.`,severity:'CRITICAL',status:'NEW',occurrence_count:1,first_at:now.toISOString(),last_at:now.toISOString()};demoStore.alerts.unshift(alert);
        await notify('manager-1','ALERT_NEW','Nhu cầu vượt cung tại Ga Metro',alert.message,{type:'ALERT',id:alert.id});
        await audit.write({actorId:req.user.id,action:'SIMULATOR_TRAIN_ARRIVAL',entityType:'SIM_SCENARIO',entityId:code,after:{arrivals:300,served,unmet}});
        return res.json({scenario:code,arrivals:300,served,unmet_demand:unmet,alert});
      }

      if(isDemoMode()&&code==='hub-metro-empty'){
        const metro=demoStore.hubs.find(hub=>hub.code==='HUB_METRO');
        for(const vehicle of demoStore.vehicles.filter(item=>item.hub_id===metro.id&&item.ownership==='SHARED'&&item.status==='AVAILABLE'))vehicle.status='NEEDS_CHARGE';
        const now=clock.now();const alert={id:demoStore.id('alert'),dedup_key:`metro-empty:${metro.id}`,hub_id:metro.id,hub_code:metro.code,message:'Ga Metro đã cạn xe khả dụng. Điều phối xe hoặc dùng shuttle.',severity:'CRITICAL',status:'NEW',occurrence_count:1,first_at:now.toISOString(),last_at:now.toISOString()};demoStore.alerts.unshift(alert);
        await notify('manager-1','ALERT_NEW','Ga Metro cạn xe',alert.message,{type:'ALERT',id:alert.id});return res.json({scenario:code,available_vehicles:0,alert});
      }

      if(isDemoMode()&&code==='hub-ktx-full'){
        const hub=demoStore.hubs.find(item=>item.code==='HUB_KTX_A');hub.demo_occupied_slots=Math.ceil(hub.slots*0.93);
        const now=clock.now();const alert={id:demoStore.id('alert'),dedup_key:`ktx-full:${hub.id}`,hub_id:hub.id,hub_code:hub.code,message:`${hub.code} đã đạt ${Math.round(hub.demo_occupied_slots/hub.slots*100)}% sức chứa ô đỗ.`,severity:'CRITICAL',status:'NEW',occurrence_count:1,first_at:now.toISOString(),last_at:now.toISOString()};demoStore.alerts.unshift(alert);
        await notify('manager-1','ALERT_NEW','Hub KTX gần đầy',alert.message,{type:'ALERT',id:alert.id});return res.json({scenario:code,occupancy:hub.demo_occupied_slots/hub.slots,alert});
      }

      throw serviceUnavailable(
        'SCENARIO_NOT_WIRED_YET',
        `Kich ban "${req.params.scenarioCode}" se duoc noi trong giai doan P4.`,
        'Hien tai co the su dung dong ho demo, Virtual Device, Telemetry, Camera AI, bom loi xe, 20 request cung 1 xe va Reset ve seed.'
      );
    })
  );

  // --- Khu Du lieu: Reset ve seed (§9) ---
  router.post(
    '/reset-seed',
    asyncHandler(async (req, res) => {
      const result = await simulatorService.resetToSeed(req.user);
      if (result.refreshedSession) {
        setSessionCookie(res, result.refreshedSession.token);
      }
      res.status(200).json({
        ok: true,
        clock: result.clock,
        virtual_device: result.virtual_device,
        user: result.refreshedSession?.user || null,
      });
    })
  );

  return router;
}