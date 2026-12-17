import express from 'express';
import crypto from 'node:crypto';
import { requireAuth, requirePermission } from '../../core/auth.js';
import { query, withTransaction } from '../../core/db.js';
import { clock } from '../../core/clock.js';
import { badRequest, conflict, notFound } from '../../core/errors.js';
import { audit } from '../../core/audit.js';
import { notify } from '../../core/notify.js';
import { holds } from '../../core/holds.js';
import { transition } from '../../core/stateMachine.js';
import { demoStore, isDemoMode } from '../../core/demoStore.js';
import * as operationsService from '../operations/service.js';
import * as parkingService from './parking.js';
import { prepareScenario, simulate } from './whatif.js';
import * as dispatchService from './dispatch.js';
import * as chargingService from './charging.js';
import { createAdminRouter } from './admin.js';
import { getReport } from './reports.js';

const asyncHandler=(fn)=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);

export function createBaselineRouter(){
 const router=express.Router();
 router.use('/workspace',createAdminRouter());

 router.get('/workspace/dashboard', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{
   const now=clock.now();
   if(isDemoMode()){
    const hubs=demoStore.hubs.map(h=>{const vehicles=demoStore.vehicles.filter(v=>v.hub_id===h.id);const occupied=Math.max(vehicles.filter(v=>v.slot_id).length,Number(h.demo_occupied_slots)||0);return {...h,total_slots:h.slots,available_vehicles:vehicles.filter(v=>v.status==='AVAILABLE'&&v.health==='GOOD'&&!v.has_active_hold&&v.ownership==='SHARED').length,free_slots:Math.max(0,h.slots-occupied),occupancy:occupied/h.slots,active_chargers:demoStore.chargers.filter(c=>c.hub_id===h.id&&!['FAULTY','MAINTENANCE'].includes(c.status)).length,open_alert_count:demoStore.alerts.filter(a=>a.hub_id===h.id&&['NEW','SEEN'].includes(a.status)).length};});
     return res.json({now:now.toISOString(),hubs,vehicle_summary:[],alerts:demoStore.alerts.filter(a=>a.status!=='RESOLVED').slice(0,20),incidents:demoStore.incidents.filter(i=>!['CLOSED','CANCELLED'].includes(i.status)).slice(0,20),unmet_24h:demoStore.unmet.length});
   }
   const [hubs,vehicles,alerts,incidents,unmet] = await Promise.all([
     query(`SELECT h.*, hc.total_slots, hc.min_stock, hc.max_stock, hc.occupancy_warn, hc.occupancy_crit,
       (SELECT count(*) FROM vehicles v WHERE v.hub_id=h.id AND v.status='AVAILABLE' AND v.health='GOOD' AND v.ownership='SHARED' AND NOT EXISTS (SELECT 1 FROM resource_holds rh WHERE rh.resource_type='VEHICLE' AND rh.resource_id=v.id AND rh.status='ACTIVE'))::int available_vehicles,
       (SELECT count(*) FROM parking_slots s WHERE s.hub_id=h.id AND s.status='FREE')::int free_slots,
       (SELECT count(*) FROM chargers c WHERE c.hub_id=h.id AND c.status NOT IN ('FAULTY','MAINTENANCE'))::int active_chargers,
       (SELECT count(*) FROM alerts a WHERE a.hub_id=h.id AND a.status IN ('NEW','SEEN'))::int open_alert_count
       FROM hubs h LEFT JOIN hub_configs hc ON hc.hub_id=h.id AND hc.is_active=true ORDER BY h.code`),
     query(`SELECT status,health,count(*)::int count FROM vehicles GROUP BY status,health ORDER BY status,health`),
     query(`SELECT * FROM alerts WHERE status IN ('NEW','SEEN') ORDER BY last_at DESC LIMIT 20`),
     query(`SELECT * FROM incidents WHERE status!='CLOSED' AND status!='CANCELLED' ORDER BY detected_at DESC LIMIT 20`),
     query(`SELECT count(*)::int count FROM unmet_demand_events WHERE ts >= $1`,[new Date(now.getTime()-24*60*60*1000)])
   ]);
   res.json({now:now.toISOString(),hubs:hubs.rows,vehicle_summary:vehicles.rows,alerts:alerts.rows,incidents:incidents.rows,unmet_24h:unmet.rows[0].count});
 }));

 router.get('/workspace/camera-events', requireAuth, requirePermission('VIEW_EVIDENCE'), asyncHandler(async(req,res)=>{
   if(isDemoMode())return res.json({items:demoStore.cameraEvents.map(event=>({...event,hub_code:demoStore.hubs.find(h=>h.id===event.hub_id)?.code,hub_name:demoStore.hubs.find(h=>h.id===event.hub_id)?.name,slot_code:event.slot_id||null}))});
   const {rows}=await query(`SELECT ce.*,h.code hub_code,h.name hub_name,s.code slot_code
     FROM camera_events ce JOIN hubs h ON h.id=ce.hub_id LEFT JOIN parking_slots s ON s.id=ce.slot_id
     ORDER BY ce.created_at DESC LIMIT 50`);res.json({items:rows});
 }));
 router.get('/workspace/camera-events/:id/evidence', requireAuth, requirePermission('VIEW_EVIDENCE'), asyncHandler(async(req,res)=>{
   if(isDemoMode()){
     const event=demoStore.cameraEvents.find(item=>item.id===req.params.id);if(!event)throw notFound('CAMERA_EVENT_NOT_FOUND','Không tìm thấy sự kiện camera.');
     await audit.write({actorId:req.user.id,action:'CAMERA_EVIDENCE_VIEWED',entityType:'CAMERA_EVENT',entityId:event.id,after:{status:event.status},note:'Đã xem bằng chứng camera đã làm mờ'});
     return res.json({camera_event_id:event.id,evidence_ref:event.masked_ref});
   }
   const result=await withTransaction(async tx=>{
     const {rows}=await tx.query(`SELECT id,masked_ref,status FROM camera_events WHERE id=$1 FOR UPDATE`,[req.params.id]);
     if(!rows[0])throw notFound('CAMERA_EVENT_NOT_FOUND','Không tìm thấy sự kiện camera.');
     const now=clock.now();
     await tx.query(`INSERT INTO evidence_access_logs(camera_event_id,user_id,ts) VALUES($1,$2,$3)`,[rows[0].id,req.user.id,now]);
     await audit.write({actorId:req.user.id,action:'CAMERA_EVIDENCE_VIEWED',entityType:'CAMERA_EVENT',entityId:rows[0].id,before:null,after:{status:rows[0].status},note:'Đã xem bằng chứng camera đã làm mờ'},tx);
     return {camera_event_id:rows[0].id,evidence_ref:rows[0].masked_ref};
   });res.json(result);
 }));
 router.post('/workspace/camera-events/:id/verify', requireAuth, requirePermission('VIEW_EVIDENCE'), asyncHandler(async(req,res)=>{
   const decision=String(req.body?.decision||'REJECTED').toUpperCase();
   if(!['CONFIRMED','REJECTED','PENDING'].includes(decision)) throw badRequest('INVALID_CAMERA_DECISION','Chỉ chấp nhận CONFIRMED, REJECTED hoặc PENDING.');
   if(isDemoMode()){
     const event=demoStore.cameraEvents.find(item=>item.id===req.params.id);if(!event)throw notFound('CAMERA_EVENT_NOT_FOUND','Không tìm thấy sự kiện camera.');
     const before=event.status;event.status=transition('CAMERA_EVENT',before,decision);event.verified_by=req.user.id;event.verified_at=clock.now().toISOString();
     if(decision==='CONFIRMED')demoStore.incidents.unshift({id:demoStore.id('incident'),code:`INC-CAM-${Date.now()}`,type:'SLOT_MISUSE',resource_type:'SLOT',resource_id:event.slot_id||event.hub_id,hub_id:event.hub_id,priority:event.priority==='HIGH'?'HIGH':'MEDIUM',status:'NEW',description:event.violation_type,detected_at:event.verified_at});
     await audit.write({actorId:req.user.id,action:'CAMERA_EVENT_VERIFIED',entityType:'CAMERA_EVENT',entityId:event.id,before:{status:before},after:{status:decision}});
     return res.json({event,violation:decision==='CONFIRMED'?{camera_event_id:event.id}:null});
   }
   const result=await withTransaction(async tx=>{
     const {rows}=await tx.query(`SELECT * FROM camera_events WHERE id=$1 FOR UPDATE`,[req.params.id]); if(!rows[0])throw notFound('CAMERA_EVENT_NOT_FOUND','Không tìm thấy sự kiện camera.');
     const ce=rows[0]; const now=clock.now();
    const nextStatus=transition('CAMERA_EVENT',ce.status,decision);
    await tx.query(`UPDATE camera_events SET status=$2,verified_by=$3,verified_at=$4,note=COALESCE(note,'')||$5 WHERE id=$1`,[ce.id,nextStatus,req.user.id,now,` | verified:${decision}`]);
     let violation=null;
     if(decision==='CONFIRMED'){const ins=await tx.query(`INSERT INTO violations(camera_event_id,hub_id,slot_id,verified_by,announced,created_at) VALUES($1,$2,$3,$4,false,$5) RETURNING *`,[ce.id,ce.hub_id,ce.slot_id,req.user.id,now]);violation=ins.rows[0];}
     await audit.write({actorId:req.user.id,action:'CAMERA_EVENT_VERIFIED',entityType:'CAMERA_EVENT',entityId:ce.id,before:{status:ce.status},after:{status:decision},note:`Kết quả xác minh camera: ${decision}`},tx);
    return {event:{...ce,status:nextStatus,verified_by:req.user.id,verified_at:now},violation};
   });res.json(result);
 }));

 router.get('/workspace/incidents', requireAuth, requirePermission('MANAGE_INCIDENT'), asyncHandler(async(req,res)=>{if(isDemoMode())return res.json({items:demoStore.incidents});const {rows}=await query(`SELECT i.*,h.code hub_code,h.name hub_name,u.full_name assigned_name FROM incidents i LEFT JOIN hubs h ON h.id=i.hub_id LEFT JOIN users u ON u.id=i.assigned_staff_id ORDER BY i.detected_at DESC LIMIT 100`);res.json({items:rows});}));
 router.get('/workspace/chargers', requireAuth, requirePermission('MANAGE_INCIDENT'), asyncHandler(async(req,res)=>{if(isDemoMode())return res.json({hubs:demoStore.hubs.map(({id,code,name})=>({id,code,name})),items:demoStore.chargers.map(({id,hub_id,code,status})=>({id,hub_id,code,status}))});const [hubs,chargers]=await Promise.all([query(`SELECT id,code,name FROM hubs WHERE is_active=true ORDER BY code`),query(`SELECT id,hub_id,code,status FROM chargers ORDER BY hub_id,code`)]);res.json({hubs:hubs.rows,items:chargers.rows});}));
 router.get('/workspace/tracking', requireAuth, requirePermission('MANAGE_INCIDENT'), asyncHandler(async(req,res)=>{
   const hubId=req.query.hub_id||null;
   if(isDemoMode()){
     const hubs=demoStore.hubs.map(({id,code,name})=>({id,code,name}));
    const vehicles=demoStore.vehicles.filter(v=>!hubId||v.hub_id===hubId).map(v=>{const nearest=Number(v.battery_pct)<20?demoStore.hubs.filter(h=>h.id!==v.hub_id&&demoStore.chargers.some(c=>c.hub_id===h.id&&c.status==='FREE'&&c.connector_type===v.connector_type)).map(h=>{const rad=value=>Number(value)*Math.PI/180;const dLat=rad(h.lat-v.lat),dLng=rad(h.lng-v.lng);const a=Math.sin(dLat/2)**2+Math.cos(rad(v.lat))*Math.cos(rad(h.lat))*Math.sin(dLng/2)**2;return {hub:h,distance:6371*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a))};}).sort((a,b)=>a.distance-b.distance)[0]:null;return {id:v.id,hub_id:v.hub_id,code:v.code,type:v.type,battery_pct:v.battery_pct,status:v.status,health:v.health,last_telemetry_at:v.last_telemetry_at,connector_type:v.connector_type,recommended_hub:nearest?{id:nearest.hub.id,code:nearest.hub.code}:null};});
     const chargers=demoStore.chargers.filter(c=>!hubId||c.hub_id===hubId).map(c=>({...c,temperature_c:c.temperature_c??null,last_signal_at:c.last_signal_at??null}));
     return res.json({hubs,vehicles,chargers,now:clock.now().toISOString()});
   }
   const [hubs,vehicles,chargers,freePorts]=await Promise.all([
     query(`SELECT id,code,name,lat,lng FROM hubs WHERE is_active=true ORDER BY code`),
     query(`SELECT v.id,v.hub_id,h.code hub_code,h.lat hub_lat,h.lng hub_lng,v.code,v.type,v.battery_pct,v.status,v.health,v.last_telemetry_at,v.connector_type
       FROM vehicles v JOIN hubs h ON h.id=v.hub_id WHERE ($1::uuid IS NULL OR v.hub_id=$1) ORDER BY h.code,v.code`,[hubId]),
     query(`SELECT c.id,c.hub_id,h.code hub_code,c.code,c.status,c.power_kw,c.temperature_c,c.last_signal_at,c.connector_type FROM chargers c JOIN hubs h ON h.id=c.hub_id WHERE ($1::uuid IS NULL OR c.hub_id=$1) ORDER BY h.code,c.code`,[hubId]),
     query(`SELECT c.hub_id,h.code,h.lat,h.lng,c.connector_type FROM chargers c JOIN hubs h ON h.id=c.hub_id WHERE h.is_active=true AND c.status='FREE'`),
   ]);
   const rad=(value)=>Number(value)*Math.PI/180;
   const distanceKm=(aLat,aLng,bLat,bLng)=>{const dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);const a=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;return 6371*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));};
   const vehiclesOut=vehicles.rows.map((vehicle)=>{
     if(vehicle.battery_pct==null||Number(vehicle.battery_pct)>=20) return {...vehicle,recommended_hub:null};
     let best=null;
     for(const port of freePorts.rows){
       if(port.hub_id===vehicle.hub_id||port.connector_type!==vehicle.connector_type) continue;
       const distance=distanceKm(vehicle.hub_lat,vehicle.hub_lng,port.lat,port.lng);
       if(!best||distance<best.distance) best={id:port.hub_id,code:port.code,distance};
     }
     return {...vehicle,recommended_hub:best?{id:best.id,code:best.code}:null};
   });
   res.json({hubs:hubs.rows,vehicles:vehiclesOut,chargers:chargers.rows,now:clock.now().toISOString()});
 }));
 router.post('/workspace/tracking/:id/lock-port', requireAuth, requirePermission('MANAGE_INCIDENT'), asyncHandler(async(req,res)=>{
   const {rows}=await query(`SELECT id,hub_id,status,temperature_c,code FROM chargers WHERE id=$1`,[req.params.id]);
   const charger=rows[0];if(!charger)throw notFound('CHARGER_NOT_FOUND','Không tìm thấy cổng sạc.');
   const command=await operationsService.createDeviceCommand({deviceType:'CHARGER',targetId:charger.id,command:'LOCK_PORT',payload:{reason:'MANUAL_CHARGER_LOCK'},requestedBy:req.user.id});
   const ack=await operationsService.awaitCommand(command.id);
   if(ack.status!=='ACKED')throw conflict('LOCK_PORT_NOT_ACKED','Cổng sạc chưa xác nhận khóa.');
   res.json({acked:true,charger:{id:charger.id,hub_id:charger.hub_id,code:charger.code,status:charger.status,temperature_c:charger.temperature_c}});
 }));
 router.post('/workspace/incidents', requireAuth, requirePermission('MANAGE_INCIDENT'), asyncHandler(async(req,res)=>{
   const type=String(req.body?.type||'OTHER').toUpperCase();
   const priority=String(req.body?.priority||'MEDIUM').toUpperCase();
   if(!['VEHICLE_FAULT','CHARGER_FAULT','SLOT_MISUSE','OTHER'].includes(type))throw badRequest('INVALID_INCIDENT_TYPE','Loại sự cố không hợp lệ.');
   if(isDemoMode()){
     const now=clock.now();const hub=demoStore.hubs.find(item=>item.id===req.body?.hub_id)||demoStore.hubs[0];
     const incident={id:demoStore.id('incident'),code:`INC-${now.toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,type,resource_type:req.body?.resource_type||'HUB',resource_id:req.body?.resource_id||hub.id,hub_id:hub.id,source:'MANUAL',priority,status:'NEW',reporter_id:req.user.id,assigned_staff_id:null,detected_at:now.toISOString(),description:req.body?.description||'Sự cố demo'};
     demoStore.incidents.unshift(incident);await audit.write({actorId:req.user.id,action:'INCIDENT_CREATED',entityType:'INCIDENT',entityId:incident.id,after:{status:'NEW',priority,type}});return res.status(201).json({incident});
   }
   const result=await withTransaction(async tx=>{
     const now=clock.now(); const code=`INC-${now.toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
     let resourceType=String(req.body?.resource_type||'HUB').toUpperCase();
     let resourceId=req.body?.resource_id||req.body?.hub_id;
     if(!resourceId){const {rows}=await tx.query(`SELECT id FROM hubs WHERE is_active=true ORDER BY code LIMIT 1`);resourceId=rows[0]?.id;}
     if(!resourceId)throw badRequest('MISSING_RESOURCE','Thiếu tài nguyên của sự cố.');
     let incidentHubId=req.body?.hub_id||null;
     if(type==='CHARGER_FAULT'&&resourceType==='CHARGER'){
       const chargerResult=await tx.query(`SELECT id,hub_id,status FROM chargers WHERE id=$1 FOR UPDATE`,[resourceId]);
       const charger=chargerResult.rows[0];if(!charger)throw notFound('CHARGER_NOT_FOUND','Không tìm thấy cổng sạc.');
       if(charger.status!=='FAULTY'){
         const faultyStatus=transition('CHARGER',charger.status,'FAULTY');
         await tx.query(`UPDATE chargers SET status=$2 WHERE id=$1`,[charger.id,faultyStatus]);
       }
       incidentHubId=charger.hub_id;
     }
     const ins=await tx.query(`INSERT INTO incidents(code,type,resource_type,resource_id,hub_id,source,priority,status,reporter_id,assigned_staff_id,detected_at,description)
       VALUES($1,$2,$3,$4,$5,'MANUAL',$6,'NEW',$7,$8,$9,$10) RETURNING *`,[code,type,resourceType,resourceId,incidentHubId,priority,req.user.id,req.body?.assigned_staff_id||null,now,req.body?.description||'Sự cố được tạo từ giao diện vận hành']);
     const inc=ins.rows[0]; await tx.query(`INSERT INTO incident_events(incident_id,ts,event,actor_id,note) VALUES($1,$2,'CREATED',$3,$4)`,[inc.id,now,req.user.id,'Tạo sự cố thủ công']);
     await audit.write({actorId:req.user.id,action:'INCIDENT_CREATED',entityType:'INCIDENT',entityId:inc.id,before:null,after:{status:'NEW',priority,type},note:req.body?.description||null},tx);
     return {incident:inc,hubId:incidentHubId};
   });
   if(type==='CHARGER_FAULT'&&result.hubId)await chargingService.assignChargers(result.hubId);
   res.status(201).json({incident:result.incident});
 }));
 router.patch('/workspace/incidents/:id', requireAuth, requirePermission('MANAGE_INCIDENT'), asyncHandler(async(req,res)=>{
   const status=String(req.body?.status||'IN_PROGRESS').toUpperCase();
   const allowed=new Set(['ACKNOWLEDGED','IN_PROGRESS','AWAITING_MAINTENANCE','ESCALATED','CLOSED','CANCELLED']);
   if(!allowed.has(status))throw badRequest('INVALID_INCIDENT_STATUS','Trạng thái sự cố không hợp lệ.');
   if(isDemoMode()){
     const incident=demoStore.incidents.find(item=>item.id===req.params.id);if(!incident)throw notFound('INCIDENT_NOT_FOUND','Không tìm thấy sự cố.');
     if(status==='CLOSED'&&req.body?.verify_safe!==true)throw conflict('SAFETY_VERIFICATION_REQUIRED','Xác nhận an toàn trước khi đóng sự cố.');
     const before=incident.status;incident.status=transition('INCIDENT',before,status);incident.assigned_staff_id=req.body?.assigned_staff_id||incident.assigned_staff_id;
     if(status==='CLOSED')incident.closed_at=clock.now().toISOString();
     await audit.write({actorId:req.user.id,action:status==='CLOSED'?'INCIDENT_CLOSED':'INCIDENT_UPDATED',entityType:'INCIDENT',entityId:incident.id,before:{status:before},after:{status},note:req.body?.note||null});
     return res.json({incident});
   }
   const result=await withTransaction(async tx=>{const now=clock.now();const {rows}=await tx.query(`SELECT * FROM incidents WHERE id=$1 FOR UPDATE`,[req.params.id]);if(!rows[0])throw notFound('INCIDENT_NOT_FOUND','Không tìm thấy sự cố.');const before=rows[0];
     transition('INCIDENT',before.status,status);
     if(status==='CLOSED'){
       if(req.body?.verify_safe!==true)throw conflict('SAFETY_VERIFICATION_REQUIRED','Chỉ được đóng sự cố sau khi xác nhận tài nguyên đã an toàn.','Gửi verify_safe=true sau khi kiểm tra thực tế.');
       const resourceTables={VEHICLE:'vehicles',CHARGER:'chargers',SLOT:'parking_slots',HUB:'hubs'};
       const table=resourceTables[before.resource_type];
       if(!table)throw badRequest('INVALID_INCIDENT_RESOURCE','Loại tài nguyên sự cố không hợp lệ.');
       const resource=await tx.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`,[before.resource_id]);
       if(!resource.rows[0])throw conflict('RESOURCE_NOT_FOUND','Tài nguyên sự cố không còn tồn tại.');
       const item=resource.rows[0];
       const safe=before.resource_type==='VEHICLE'
         ? item.health==='GOOD'&&item.status!=='IN_USE'
         : before.resource_type==='CHARGER'
           ? item.status==='FREE'
           : before.resource_type==='SLOT'
             ? item.status==='FREE'
             : item.is_active===true;
       if(!safe)throw conflict('RESOURCE_NOT_SAFE','Tài nguyên chưa ở trạng thái an toàn để đóng sự cố.');
       const [otherIncidents,activeHolds]=await Promise.all([
         tx.query(`SELECT 1 FROM incidents WHERE resource_type=$1 AND resource_id=$2 AND id<>$3 AND status NOT IN ('CLOSED','CANCELLED') LIMIT 1`,[before.resource_type,before.resource_id,before.id]),
         tx.query(`SELECT 1 FROM resource_holds WHERE resource_type=$1 AND resource_id=$2 AND status='ACTIVE' LIMIT 1`,[before.resource_type,before.resource_id])
       ]);
       if(otherIncidents.rows.length||activeHolds.rows.length)throw conflict('RESOURCE_HAS_OPEN_WORK','Còn sự cố hoặc giữ tài nguyên khác chưa xử lý.');
     }
     await tx.query(`UPDATE incidents SET status=$2,assigned_staff_id=COALESCE($3,assigned_staff_id),acked_at=CASE WHEN $2='ACKNOWLEDGED' THEN $4 ELSE acked_at END,closed_at=CASE WHEN $2='CLOSED' THEN $4 ELSE closed_at END,outcome=COALESCE($5,outcome) WHERE id=$1`,[before.id,status,req.body?.assigned_staff_id||null,now,req.body?.outcome||null]);
     await tx.query(`INSERT INTO incident_events(incident_id,ts,event,actor_id,note) VALUES($1,$2,$3,$4,$5)`,[before.id,now,status,req.user.id,req.body?.note||`Chuyển trạng thái sang ${status}`]);
    await audit.write({actorId:req.user.id,action:status==='CLOSED'?'INCIDENT_CLOSED':'INCIDENT_UPDATED',entityType:'INCIDENT',entityId:before.id,before:{status:before.status},after:{status},note:req.body?.note||null},tx);
     return {...before,status,assigned_staff_id:req.body?.assigned_staff_id||before.assigned_staff_id};});res.json({incident:result});
 }));

 router.get('/workspace/parking', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>res.json(await parkingService.listParkingWorkspace(req.user.id))));
 router.post('/workspace/parking', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{
   const result=await parkingService.createParkingBooking({userId:req.user.id,mode:req.body?.mode,vehicleId:req.body?.vehicle_id,tripId:req.body?.trip_id,hubId:req.body?.hub_id,startAt:req.body?.start_at,endAt:req.body?.end_at});res.status(201).json(result);
 }));
 router.post('/workspace/parking/:id/cancel', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>res.json(await parkingService.cancelParkingBooking({userId:req.user.id,bookingId:req.params.id}))));
 router.post('/workspace/parking/:id/check-in', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>res.json(await parkingService.checkInParkingBooking({userId:req.user.id,bookingId:req.params.id}))));
 router.post('/workspace/parking/:id/complete', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>res.json(await parkingService.completeParkingBooking({userId:req.user.id,bookingId:req.params.id}))));

 router.get('/workspace/charging', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{const {rows}=await query(`SELECT cr.*,v.code vehicle_code,h.code hub_code,ca.id allocation_id,ca.charger_id,c.code charger_code,ca.status allocation_status,ca.start_at allocation_start,ca.end_at allocation_end,cs.id session_id,cs.status session_status FROM charging_requests cr LEFT JOIN vehicles v ON v.id=cr.vehicle_id LEFT JOIN hubs h ON h.id=cr.hub_id LEFT JOIN LATERAL (SELECT a.* FROM charging_allocations a WHERE a.request_id=cr.id ORDER BY a.start_at DESC,a.id DESC LIMIT 1) ca ON true LEFT JOIN chargers c ON c.id=ca.charger_id LEFT JOIN LATERAL (SELECT s.* FROM charging_sessions s WHERE s.allocation_id=ca.id ORDER BY s.started_at DESC LIMIT 1) cs ON true WHERE ($1::uuid IS NULL OR cr.requester_id=$1) ORDER BY cr.requested_at DESC LIMIT 100`,[req.query.personal==='1'?req.user.id:null]);res.json({items:rows});}));
 router.post('/workspace/charging/request', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{
   const start=req.body.reserved_start?new Date(req.body.reserved_start):clock.now();const end=req.body.reserved_end?new Date(req.body.reserved_end):new Date(start.getTime()+60*60000);
   if(Number.isNaN(start.getTime())||Number.isNaN(end.getTime())||end<=start)throw badRequest('INVALID_CHARGING_WINDOW','Khung giờ sạc không hợp lệ.');
  const vehicleId=req.body.vehicle_id;const hubId=req.body.hub_id;if(!vehicleId)throw badRequest('MISSING_VEHICLE_ID','Thiếu xe cần sạc.');if(!hubId)throw badRequest('MISSING_HUB_ID','Thiếu Hub cần sạc.');
  const created=await withTransaction(async tx=>{const vr=await tx.query(`SELECT v.*,h.id hub_id FROM vehicles v JOIN hubs h ON h.id=v.hub_id WHERE v.id=$1 FOR UPDATE`,[vehicleId]);if(!vr.rows[0])throw notFound('VEHICLE_NOT_FOUND','Không tìm thấy xe.');const v=vr.rows[0];if(v.ownership!=='PERSONAL'||v.owner_id!==req.user.id)throw badRequest('VEHICLE_NOT_OWNED','Chỉ có thể đăng ký sạc xe cá nhân thuộc tài khoản của bạn.');if(v.hub_id!==hubId)throw badRequest('VEHICLE_NOT_AT_HUB','Xe cần có mặt tại Hub đã chọn.');
      const activeRequest=await tx.query(`SELECT id FROM charging_requests WHERE vehicle_id=$1 AND status IN ('WAITING','ALLOCATED') LIMIT 1 FOR UPDATE`,[v.id]);if(activeRequest.rows[0])throw conflict('CHARGING_REQUEST_EXISTS','Xe này đã có yêu cầu sạc đang chờ hoặc đã được xếp cổng.');
     const now=clock.now();const reqRow=await tx.query(`INSERT INTO charging_requests(vehicle_id,hub_id,requester_id,type,battery_at_request,target_pct,requested_at,reserved_start,reserved_end,status,priority_score) VALUES($1,$2,$3,'PRE_BOOKED',$4,$5,$6,$7,$8,'WAITING',0) RETURNING *`,[v.id,v.hub_id,req.user.id,v.battery_pct,90,now,start,end]);
     await notify(req.user.id,'CHARGING_REQUESTED','Đã ghi nhận yêu cầu sạc',`Yêu cầu sạc xe ${v.code} đã vào hàng chờ ưu tiên.`,{type:'CHARGING_REQUEST',id:reqRow.rows[0].id},tx);
     return {request:reqRow.rows[0],hub_id:v.hub_id};
   });
   await chargingService.assignChargers(created.hub_id);
   const {rows}=await query(`SELECT cr.*,v.code vehicle_code,c.code charger_code,ca.charger_id,ca.status allocation_status,ca.start_at allocation_start,ca.end_at allocation_end FROM charging_requests cr JOIN vehicles v ON v.id=cr.vehicle_id LEFT JOIN LATERAL (SELECT a.* FROM charging_allocations a WHERE a.request_id=cr.id ORDER BY a.start_at DESC,a.id DESC LIMIT 1) ca ON true LEFT JOIN chargers c ON c.id=ca.charger_id WHERE cr.id=$1`,[created.request.id]);
   res.status(201).json({request:rows[0]});
 }));

 router.post('/workspace/charging/:id/check-in', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{
   const command=await withTransaction(async tx=>{
     const {rows}=await tx.query(`SELECT cr.id request_id,cr.status request_status,ca.id allocation_id,ca.charger_id,ca.status allocation_status FROM charging_requests cr JOIN charging_allocations ca ON ca.request_id=cr.id WHERE cr.id=$1 AND cr.requester_id=$2 ORDER BY ca.start_at DESC LIMIT 1 FOR UPDATE OF cr,ca`,[req.params.id,req.user.id]);
     const allocation=rows[0];if(!allocation)throw notFound('CHARGING_REQUEST_NOT_FOUND','Không tìm thấy lịch sạc của bạn.');
     if(allocation.request_status!=='ALLOCATED'||allocation.allocation_status!=='ALLOCATED')throw conflict('CHARGING_NOT_ALLOCATED','Lịch sạc chưa được xếp cổng hoặc đã check-in.');
     return operationsService.createDeviceCommand({deviceType:'CHARGER',targetId:allocation.charger_id,command:'ENABLE_POWER',payload:{request_id:allocation.request_id,allocation_id:allocation.allocation_id},requestedBy:req.user.id},tx);
   });
   const ack=await operationsService.awaitCommand(command.id);
   if(ack.status!=='ACKED')throw conflict('CHARGING_ENABLE_NOT_ACKED','Cổng sạc chưa xác nhận bật nguồn.');
   const session=await withTransaction(async tx=>{
     const {rows}=await tx.query(`SELECT cr.id request_id,cr.status request_status,ca.id allocation_id,ca.charger_id,ca.status allocation_status FROM charging_requests cr JOIN charging_allocations ca ON ca.request_id=cr.id WHERE cr.id=$1 AND cr.requester_id=$2 FOR UPDATE OF cr,ca`,[req.params.id,req.user.id]);
     const allocation=rows[0];if(!allocation)throw notFound('CHARGING_REQUEST_NOT_FOUND','Không tìm thấy lịch sạc của bạn.');
     if(allocation.request_status!=='ALLOCATED'||allocation.allocation_status!=='ALLOCATED')throw conflict('CHARGING_NOT_ALLOCATED','Lịch sạc đã được xử lý.');
     const now=clock.now();const activeStatus=transition('CHARGING_ALLOCATION',allocation.allocation_status,'ACTIVE');
     await tx.query(`UPDATE charging_allocations SET status=$2 WHERE id=$1`,[allocation.allocation_id,activeStatus]);
     await tx.query(`UPDATE chargers SET status='CHARGING',current_vehicle_id=(SELECT vehicle_id FROM charging_requests WHERE id=$1),last_signal_at=$2 WHERE id=$3`,[allocation.request_id,now,allocation.charger_id]);
     const inserted=await tx.query(`INSERT INTO charging_sessions(allocation_id,started_at,soc_start,status) SELECT $1,$2,v.battery_pct,'CHARGING' FROM charging_requests cr JOIN vehicles v ON v.id=cr.vehicle_id WHERE cr.id=$3 RETURNING *`,[allocation.allocation_id,now,allocation.request_id]);
     return inserted.rows[0];
   });
   res.json({session});
 }));

 router.post('/workspace/charging/:id/end', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{
   const command=await withTransaction(async tx=>{
     const {rows}=await tx.query(`SELECT cr.id request_id,cs.id session_id,cs.status session_status,ca.id allocation_id,ca.charger_id FROM charging_requests cr JOIN charging_allocations ca ON ca.request_id=cr.id JOIN charging_sessions cs ON cs.allocation_id=ca.id WHERE cr.id=$1 AND cr.requester_id=$2 AND cs.status='CHARGING' ORDER BY cs.started_at DESC LIMIT 1 FOR UPDATE OF cr,ca,cs`,[req.params.id,req.user.id]);
     const session=rows[0];if(!session)throw notFound('ACTIVE_CHARGING_SESSION_NOT_FOUND','Không tìm thấy phiên sạc đang hoạt động.');
     return operationsService.createDeviceCommand({deviceType:'CHARGER',targetId:session.charger_id,command:'DISABLE_POWER',payload:{request_id:session.request_id,allocation_id:session.allocation_id,session_id:session.session_id},requestedBy:req.user.id},tx);
   });
   const ack=await operationsService.awaitCommand(command.id);
   if(ack.status!=='ACKED')throw conflict('CHARGING_DISABLE_NOT_ACKED','Cổng sạc chưa xác nhận tắt nguồn.');
   const result=await withTransaction(async tx=>{
    const {rows}=await tx.query(`SELECT cr.id request_id,cs.id session_id,cs.status session_status,ca.id allocation_id,ca.hold_id,ca.status allocation_status,ca.charger_id,cr.vehicle_id FROM charging_requests cr JOIN charging_allocations ca ON ca.request_id=cr.id JOIN charging_sessions cs ON cs.allocation_id=ca.id WHERE cr.id=$1 AND cr.requester_id=$2 AND cs.status='CHARGING' ORDER BY cs.started_at DESC LIMIT 1 FOR UPDATE OF cr,ca,cs`,[req.params.id,req.user.id]);
     const session=rows[0];if(!session)throw conflict('CHARGING_SESSION_ALREADY_ENDED','Phiên sạc đã được kết thúc.');
     const now=clock.now();const stopped=transition('CHARGING_SESSION',session.session_status,'POWER_STOPPED');const released=transition('CHARGING_ALLOCATION',session.allocation_status,'RELEASED');
     await tx.query(`UPDATE charging_sessions SET status=$2,power_stopped_at=$3 WHERE id=$1`,[session.session_id,stopped,now]);
     await tx.query(`UPDATE charging_allocations SET status=$2 WHERE id=$1`,[session.allocation_id,released]);
     await tx.query(`UPDATE charging_requests SET status='FULFILLED' WHERE id=$1 AND status='ALLOCATED'`,[session.request_id]);
     await tx.query(`UPDATE chargers SET status='IDLE_OCCUPIED',current_vehicle_id=$2,last_signal_at=$3 WHERE id=$1`,[session.charger_id,session.vehicle_id,now]);
    if(session.hold_id)await holds.release(session.hold_id,{ownerType:'CHARGING_ALLOCATION',ownerId:session.allocation_id},tx);
     return {session_id:session.session_id,status:stopped};
   });
   res.json(result);
 }));

 router.get('/workspace/dispatch/tasks', requireAuth, requirePermission('MANAGE_DISPATCH'), asyncHandler(async(req,res)=>{if(isDemoMode())return res.json({items:demoStore.relocationTasks.map(task=>({...task,plan_status:demoStore.relocationPlans.find(plan=>plan.id===task.plan_id)?.status,vehicle_code:demoStore.vehicles.find(v=>v.id===task.vehicle_id)?.code,src_code:demoStore.hubs.find(h=>h.id===task.src_hub_id)?.code,dst_code:demoStore.hubs.find(h=>h.id===task.dst_hub_id)?.code}))});const {rows}=await query(`SELECT rt.*,p.status plan_status,v.code vehicle_code,sh.code src_code,dh.code dst_code,s.code dst_slot_code,u.full_name staff_name FROM relocation_tasks rt JOIN relocation_plans p ON p.id=rt.plan_id JOIN vehicles v ON v.id=rt.vehicle_id JOIN hubs sh ON sh.id=rt.src_hub_id JOIN hubs dh ON dh.id=rt.dst_hub_id LEFT JOIN parking_slots s ON s.id=rt.dst_slot_id LEFT JOIN users u ON u.id=rt.staff_id ORDER BY rt.approved_at DESC NULLS LAST LIMIT 100`);res.json({items:rows});}));
 router.post('/workspace/dispatch/plans', requireAuth, requirePermission('MANAGE_DISPATCH'), asyncHandler(async(req,res)=>{
   if(isDemoMode()){
     const now=clock.now();const src=demoStore.hubs.find(h=>h.code===(req.body?.from_hub_code||'HUB_METRO'));const dst=demoStore.hubs.find(h=>h.code===(req.body?.to_hub_code||'HUB_KTX_A'));
     if(!src||!dst||src.id===dst.id)throw badRequest('INVALID_DISPATCH_HUBS','Chọn Hub nguồn và Hub đích khác nhau.');
     const sourceStock=demoStore.vehicles.filter(v=>v.hub_id===src.id&&v.ownership==='SHARED'&&v.status==='AVAILABLE'&&v.health==='GOOD'&&!v.has_active_hold&&Number(v.battery_pct)>=30);
     if(sourceStock.length-1<src.min_stock)throw conflict('SOURCE_MIN_STOCK','Không thể điều phối vì Hub nguồn sẽ xuống dưới ngưỡng tồn tối thiểu.');
     const occupied=demoStore.vehicles.filter(v=>v.hub_id===dst.id&&v.slot_id).length;
     if(occupied>=dst.slots)throw conflict('HUB_FULL','Hub đích đã hết ô đỗ.');
     const vehicle=sourceStock.sort((a,b)=>Number(b.battery_pct)-Number(a.battery_pct))[0];
     const plan={id:demoStore.id('plan'),status:'APPROVED',created_by:req.user.id,approved_by:req.user.id,created_at:now.toISOString(),approved_at:now.toISOString(),auto_approved:false,reason:req.body?.reason||'Điều phối phục vụ nhu cầu dự báo'};
     const taskId=demoStore.id('task');const vehicleHoldId=demoStore.id('hold');const slotHoldId=demoStore.id('hold');
     demoStore.holds.set(vehicleHoldId,{id:vehicleHoldId,resource_type:'VEHICLE',resource_id:vehicle.id,owner_type:'RELOCATION_TASK',owner_id:taskId,status:'ACTIVE'});
     demoStore.holds.set(slotHoldId,{id:slotHoldId,resource_type:'SLOT',resource_id:`slot-${dst.id}-${occupied+1}`,owner_type:'RELOCATION_TASK',owner_id:taskId,status:'ACTIVE'});
     vehicle.has_active_hold=true;
     const task={id:taskId,plan_id:plan.id,vehicle_id:vehicle.id,src_hub_id:src.id,dst_hub_id:dst.id,dst_slot_id:`slot-${dst.id}-${occupied+1}`,vehicle_hold_id:vehicleHoldId,slot_hold_id:slotHoldId,staff_id:req.user.id,status:'APPROVED',approved_at:now.toISOString(),departed_at:null,arrived_at:null,fail_reason:null};
     demoStore.relocationPlans.unshift(plan);demoStore.relocationTasks.unshift(task);
     await audit.write({actorId:req.user.id,action:'RELOCATION_PLAN_APPROVED',entityType:'RELOCATION_PLAN',entityId:plan.id,after:{status:'APPROVED',task_id:task.id},note:plan.reason});
     return res.status(201).json({plan,task});
   }
   const result=await withTransaction(async tx=>{const now=clock.now();const plan=await tx.query(`INSERT INTO relocation_plans(status,created_by,approved_by,created_at,approved_at,auto_approved,reason) VALUES('APPROVED',$1,$1,$2,$2,false,$3) RETURNING *`,[req.user.id,now,req.body?.reason||'Điều phối xe theo gap cung-cầu 60 phút']);
     const src=await tx.query(`SELECT h.*,count(v.id)::int available FROM hubs h LEFT JOIN vehicles v ON v.hub_id=h.id AND v.status='AVAILABLE' AND v.health='GOOD' WHERE h.code=$1 GROUP BY h.id`,[req.body?.from_hub_code||'HUB_METRO']);
     const dst=await tx.query(`SELECT h.*,count(v.id)::int available FROM hubs h LEFT JOIN vehicles v ON v.hub_id=h.id AND v.status='AVAILABLE' AND v.health='GOOD' WHERE h.code=$1 GROUP BY h.id`,[req.body?.to_hub_code||'HUB_KTX_A']);
     const vehicle=await tx.query(`SELECT * FROM vehicles WHERE hub_id=$1 AND status='AVAILABLE' AND health='GOOD' AND battery_pct>=30 LIMIT 1`,[src.rows[0]?.id]);
     if(!src.rows[0]||!dst.rows[0]||!vehicle.rows[0])throw conflict('NO_DISPATCH_RESOURCE','Không đủ xe/Hub để tạo kế hoạch điều phối.','Thử reset seed hoặc chọn Hub khác.');
     const slot=await tx.query(`SELECT * FROM parking_slots WHERE hub_id=$1 AND status='FREE' ORDER BY code LIMIT 1`,[dst.rows[0].id]);
     const task=await tx.query(`INSERT INTO relocation_tasks(plan_id,vehicle_id,src_hub_id,dst_hub_id,dst_slot_id,staff_id,status,approved_at) VALUES($1,$2,$3,$4,$5,$6,'APPROVED',$7) RETURNING *`,[plan.rows[0].id,vehicle.rows[0].id,src.rows[0].id,dst.rows[0].id,slot.rows[0]?.id||null,req.user.id,now]);
     await audit.write({actorId:req.user.id,action:'RELOCATION_PLAN_APPROVED',entityType:'RELOCATION_PLAN',entityId:plan.rows[0].id,before:null,after:{status:'APPROVED'},note:`Điều phối ${vehicle.rows[0].code}`},tx);return {plan:plan.rows[0],task:task.rows[0]};});res.status(201).json(result);
 }));

 router.post('/workspace/dispatch/tasks/:id/action',requireAuth,requirePermission('MANAGE_DISPATCH'),asyncHandler(async(req,res)=>{
   if(!isDemoMode())return res.json(await dispatchService.performTaskAction(req.params.id,req.body?.action,req.user.id));
   const task=demoStore.relocationTasks.find(item=>item.id===req.params.id);if(!task)throw notFound('TASK_NOT_FOUND','Không tìm thấy nhiệm vụ điều chuyển.');
   const action=String(req.body?.action||'').toLowerCase();const now=clock.now();const vehicle=demoStore.vehicles.find(item=>item.id===task.vehicle_id);
   if(action==='accept')task.status=transition('RELOCATION_TASK',task.status,'ACCEPTED');
   else if(action==='depart'){
     task.status=transition('RELOCATION_TASK',task.status,'IN_TRANSIT');task.departed_at=now.toISOString();
     transition('VEHICLE',vehicle.status,'IN_TRANSIT');vehicle.status='IN_TRANSIT';vehicle.hub_id=null;vehicle.slot_id=null;vehicle.is_locked=true;
     const plan=demoStore.relocationPlans.find(item=>item.id===task.plan_id);if(plan)plan.status='IN_PROGRESS';
   }else if(action==='arrive'){
     if(task.status!=='IN_TRANSIT')throw conflict('TASK_NOT_IN_TRANSIT','Xe phải rời Hub nguồn trước khi xác nhận đến.');
     const dst=demoStore.hubs.find(item=>item.id===task.dst_hub_id);const occupied=demoStore.vehicles.filter(item=>item.hub_id===dst.id&&item.slot_id).length;
     if(occupied>=dst.slots)throw conflict('HUB_FULL','Hub đích vừa đầy. Chọn Hub đích khác rồi thử lại.');
     const slotId=`slot-${dst.id}-${occupied+1}`;const targetStatus=vehicle.health!=='GOOD'?'PENDING_INSPECTION':Number(vehicle.battery_pct)<20?'NEEDS_CHARGE':'AVAILABLE';
     transition('VEHICLE','IN_TRANSIT',targetStatus);Object.assign(vehicle,{status:targetStatus,hub_id:dst.id,slot_id:slotId,hub_code:dst.code,hub_name:dst.name,hub_lat:dst.lat,hub_lng:dst.lng,lat:dst.lat,lng:dst.lng,has_active_hold:false,last_telemetry_at:now.toISOString()});
     task.dst_slot_id=slotId;task.status=transition('RELOCATION_TASK',task.status,'COMPLETED');task.arrived_at=now.toISOString();
     for(const holdId of [task.vehicle_hold_id,task.slot_hold_id]){const hold=demoStore.holds.get(holdId);if(hold&&hold.owner_id===task.id)hold.status='CONSUMED';}
     const plan=demoStore.relocationPlans.find(item=>item.id===task.plan_id);if(plan)plan.status=demoStore.relocationTasks.filter(item=>item.plan_id===plan.id).every(item=>item.status==='COMPLETED')?'COMPLETED':'IN_PROGRESS';
   }else throw badRequest('INVALID_TASK_ACTION','Chỉ hỗ trợ accept, depart hoặc arrive.');
   await audit.write({actorId:req.user.id,action:`RELOCATION_TASK_${action.toUpperCase()}`,entityType:'RELOCATION_TASK',entityId:task.id,after:{status:task.status}});
   res.json({task});
 }));

 router.post('/workspace/simulation/suggestions/:id/apply',requireAuth,requirePermission('APPLY_SIMULATION'),asyncHandler(async(req,res)=>{
   const result=await dispatchService.applySuggestion(req.params.id,req.user.id);res.status(201).json(result);
 }));

 router.post('/workspace/simulation/run', requireAuth, requirePermission('RUN_SIMULATION'), asyncHandler(async(req,res)=>{
   if(isDemoMode()){
     const arrivals=Math.max(0,Number(req.body?.arrivals_total??300));const windowMin=Math.max(1,Number(req.body?.arrival_window_min??20));
     if(!Number.isFinite(arrivals)||!Number.isFinite(windowMin))throw badRequest('INVALID_SCENARIO_PARAMS','Thông số mô phỏng không hợp lệ.');
     const metro=demoStore.hubs.find(h=>h.code==='HUB_METRO');const metroStock=demoStore.vehicles.filter(v=>v.hub_id===metro.id&&v.ownership==='SHARED'&&v.status==='AVAILABLE'&&v.health==='GOOD'&&!v.has_active_hold&&Number(v.battery_pct)>=20).length;
     const demand=arrivals;const served=Math.min(demand,metroStock);const unmet=demand-served;const now=clock.now();
     const snapshot=JSON.parse(JSON.stringify(demoStore.hubs.map(h=>({hub_id:h.id,code:h.code,stock:demoStore.vehicles.filter(v=>v.hub_id===h.id&&v.status==='AVAILABLE'&&v.ownership==='SHARED').length,slots:h.slots}))));
     const result={id:demoStore.id('sim-result'),scenario_id:demoStore.id('scenario'),name:req.body?.name||'Tàu đến ga demo',type:'DEMAND_SURGE',params:{hub:'HUB_METRO',arrivals_total:arrivals,arrival_window_min:windowMin},run_at:now.toISOString(),snapshot,metrics:{service_rate:demand?served/demand:1,unmet_demand:unmet,avg_wait_min:unmet?Math.round(windowMin/2):0,overloaded_hubs:unmet?['HUB_METRO']:[]},per_hub:[{hub_id:metro.id,code:metro.code,stock:metroStock,demand,served,unmet}],suggestions:[]};
     const sources=demoStore.hubs.filter(h=>h.id!==metro.id).map(h=>({hub:h,stock:demoStore.vehicles.filter(v=>v.hub_id===h.id&&v.status==='AVAILABLE'&&v.ownership==='SHARED'&&!v.has_active_hold).length})).sort((a,b)=>b.stock-a.stock);
     const source=sources.find(item=>item.stock-item.hub.min_stock>0);const movable=source?Math.min(unmet,source.stock-source.hub.min_stock,3):0;
     if(movable>0)result.suggestions.push({id:demoStore.id('suggestion'),action_type:'RELOCATE_VEHICLE',from_hub_id:source.hub.id,to_hub_id:metro.id,vehicle_count:movable,expected_benefit:movable,status:'PROPOSED',note:`Điều chuyển tối đa ${movable} xe về Ga Metro.`});
     const remaining=Math.max(0,unmet-movable);if(remaining>0)result.suggestions.push({id:demoStore.id('suggestion'),action_type:'ALT_TRANSPORT',to_hub_id:metro.id,vehicle_count:remaining,expected_benefit:remaining,status:'PROPOSED',note:`Cần shuttle thay thế cho ${remaining} lượt không được phục vụ.`});
    demoStore.simulationResults.unshift(result);demoStore.unmet.push(...Array.from({length:Math.min(unmet,500)},()=>({hub_id:metro.id,reason:'NO_VEHICLE',ts:now.toISOString()})));
    if(unmet>0){const alert={id:demoStore.id('alert'),dedup_key:`simulation-shortage:${metro.id}`,hub_id:metro.id,hub_code:metro.code,message:`What-if: ${unmet} lượt nhu cầu không được phục vụ tại Ga Metro.`,severity:'CRITICAL',status:'NEW',occurrence_count:1,first_at:now.toISOString(),last_at:now.toISOString()};demoStore.alerts.unshift(alert);await notify('manager-1','ALERT_NEW','Dự báo thiếu xe tại Ga Metro',alert.message,{type:'ALERT',id:alert.id});}
     await operationsService.evaluateAlertRules();await audit.write({actorId:req.user.id,action:'SIMULATION_RUN',entityType:'SIM_SCENARIO',entityId:result.scenario_id,after:{unmet_demand:unmet},note:'What-if local demo'});
     return res.status(201).json({scenario:{id:result.scenario_id,name:result.name,type:result.type,params:result.params,status:'COMPLETED'},result});
   }
   const type=String(req.body?.type||'DEMAND_SURGE').toUpperCase();
   if(!['DEMAND_SURGE','HUB_FULL','CHARGER_FAILURE','CONCENTRATION'].includes(type))throw badRequest('INVALID_SCENARIO_TYPE','Kịch bản What-if không hợp lệ.');
  const arrivals=Number(req.body?.arrivals_total??300),windowMin=Number(req.body?.arrival_window_min??20);
  const chargerDown=Number(req.body?.charger_down??0),extraChargeRequests=Number(req.body?.extra_charge_requests??0);
  if(!Number.isFinite(arrivals)||arrivals<0||!Number.isFinite(windowMin)||windowMin<=0||!Number.isInteger(chargerDown)||chargerDown<0||!Number.isInteger(extraChargeRequests)||extraChargeRequests<0)throw badRequest('INVALID_SCENARIO_PARAMS','Số lượt đến và cổng hỏng/xe cần sạc phải không âm; cửa sổ đến phải lớn hơn 0.');
   const hubCode=String(req.body?.hub_code||'HUB_METRO').trim();
  const now=clock.now();
  const {rows:snapshotRows}=await query(`SELECT h.id,h.code,h.name,h.lat,h.lng,COALESCE(hc.min_stock,0)::int min_stock,
      count(DISTINCT v.id) FILTER(WHERE v.ownership='SHARED' AND v.status='AVAILABLE' AND v.health='GOOD' AND v.battery_pct>=20)::int vehicles,
    count(DISTINCT ps.id) FILTER(WHERE ps.status='FREE' AND ps.is_active=true)::int free_slots,
    (SELECT count(*)::int FROM chargers c WHERE c.hub_id=h.id AND c.status NOT IN ('FAULTY','MAINTENANCE')) active_chargers,
    (SELECT count(*)::int FROM vehicles low WHERE low.hub_id=h.id AND low.ownership='SHARED' AND low.battery_pct<=20 AND low.status IN ('AVAILABLE','NEEDS_CHARGE')) low_battery_vehicles,
    (SELECT count(*)::int FROM charging_requests cr WHERE cr.hub_id=h.id AND cr.status='WAITING') charging_queue,
    COALESCE((SELECT avg(EXTRACT(EPOCH FROM (COALESCE(cs.completed_at,cs.power_stopped_at,$1)-cs.started_at))/60) FROM charging_sessions cs JOIN charging_allocations ca ON ca.id=cs.allocation_id JOIN chargers c ON c.id=ca.charger_id WHERE c.hub_id=h.id AND cs.status IN ('CHARGING','POWER_STOPPED','COMPLETED') AND cs.started_at<=$1),0)::numeric average_charging_minutes
     FROM hubs h LEFT JOIN hub_configs hc ON hc.hub_id=h.id AND hc.is_active=true
     LEFT JOIN vehicles v ON v.hub_id=h.id
     LEFT JOIN parking_slots ps ON ps.hub_id=h.id
    WHERE h.is_active=true GROUP BY h.id,h.code,h.name,h.lat,h.lng,hc.min_stock ORDER BY h.code`,[now]);
  const snapshot=snapshotRows.map(h=>({...h,vehicles:Number(h.vehicles),free_slots:Number(h.free_slots),min_stock:Number(h.min_stock),active_chargers:Number(h.active_chargers),low_battery_vehicles:Number(h.low_battery_vehicles),charging_queue:Number(h.charging_queue),average_charging_minutes:Number(h.average_charging_minutes)}));
   if(!snapshot.some(h=>h.code===hubCode))throw badRequest('INVALID_SCENARIO_HUB','Hub được chọn không tồn tại hoặc đang ngừng hoạt động.');
  const scenario={type,hub_code:hubCode,return_hub_code:String(req.body?.return_hub_code||hubCode),arrivals_total:arrivals,arrival_window_min:windowMin,return_rate:req.body?.return_rate,concentration_pct:req.body?.concentration_pct,charger_down:chargerDown,extra_charge_requests:extraChargeRequests};
   const adjustedSnapshot=prepareScenario(snapshot,scenario);
   const calculated=simulate(adjustedSnapshot,scenario);
   const saved=await withTransaction(async tx=>{const now=clock.now();const params={...scenario};
     const sc=await tx.query(`INSERT INTO sim_scenarios(name,type,params,status,created_by,created_at) VALUES($1,$2,$3,'COMPLETED',$4,$5) RETURNING *`,[req.body?.name||type.replaceAll('_',' '),type,JSON.stringify(params),req.user.id,now]);
     const rs=await tx.query(`INSERT INTO sim_results(scenario_id,run_at,snapshot,metrics,per_hub) VALUES($1,$2,$3,$4,$5) RETURNING *`,[sc.rows[0].id,now,JSON.stringify({hubs:adjustedSnapshot,steps:12,step_minutes:5}),JSON.stringify(calculated.metrics),JSON.stringify(calculated.per_hub)]);
     for(const suggestion of calculated.suggestions){await tx.query(`INSERT INTO sim_suggestions(result_id,action_type,from_hub_id,to_hub_id,vehicle_count,expected_benefit,status,note) VALUES($1,$2,$3,$4,$5,$6,'PROPOSED',$7)`,[rs.rows[0].id,suggestion.action_type,suggestion.from_hub_id||null,suggestion.to_hub_id||null,suggestion.vehicle_count,suggestion.expected_benefit,suggestion.note]);}
     await audit.write({actorId:req.user.id,action:'SIMULATION_RUN',entityType:'SIM_SCENARIO',entityId:sc.rows[0].id,before:null,after:{status:'COMPLETED',type,metrics:calculated.metrics},note:'Chạy mô phỏng What-if'},tx);
     return {scenario:sc.rows[0],result:{...rs.rows[0],suggestions:calculated.suggestions}};});res.status(201).json(saved);
 }));
 router.get('/workspace/simulation/results', requireAuth, requirePermission('RUN_SIMULATION'), asyncHandler(async(req,res)=>{if(isDemoMode())return res.json({items:demoStore.simulationResults});const {rows}=await query(`SELECT r.*,s.name,s.type,s.params,(SELECT jsonb_agg(sg.*) FROM sim_suggestions sg WHERE sg.result_id=r.id) suggestions FROM sim_results r JOIN sim_scenarios s ON s.id=r.scenario_id ORDER BY r.run_at DESC LIMIT 30`);res.json({items:rows});}));

 router.get('/workspace/config', requireAuth, requirePermission('MANAGE_CONFIG'), asyncHandler(async(req,res)=>{const {rows}=await query(`SELECT h.*,hc.id config_id,hc.version,hc.total_slots,hc.min_stock,hc.max_stock,hc.occupancy_warn,hc.occupancy_crit,hc.is_active FROM hubs h LEFT JOIN hub_configs hc ON hc.hub_id=h.id AND hc.is_active=true ORDER BY h.code`);const settings=await query(`SELECT * FROM settings ORDER BY key`);res.json({hubs:rows,settings:settings.rows});}));
 router.post('/workspace/config/hubs/:id/publish', requireAuth, requirePermission('MANAGE_CONFIG'), asyncHandler(async(req,res)=>{
   const result=await withTransaction(async tx=>{const now=clock.now();const {rows}=await tx.query(`SELECT * FROM hubs WHERE id=$1 FOR UPDATE`,[req.params.id]);if(!rows[0])throw notFound('HUB_NOT_FOUND','Không tìm thấy Hub.');const hub=rows[0];const active=await tx.query(`SELECT * FROM hub_configs WHERE hub_id=$1 AND is_active=true`,[hub.id]);const old=active.rows[0];const total=Number(req.body?.total_slots??old?.total_slots??20),min=Number(req.body?.min_stock??old?.min_stock??3),max=Number(req.body?.max_stock??old?.max_stock??16),warn=Number(req.body?.occupancy_warn??old?.occupancy_warn??0.8),crit=Number(req.body?.occupancy_crit??old?.occupancy_crit??0.9);
     if(min<0||max<min||max>total||!(warn>0&&warn<crit&&crit<=1))throw badRequest('INVALID_HUB_CONFIG','Cấu hình không hợp lệ: cần 0≤min≤max≤total_slots và 0<warn<crit≤1.');
     const [capacity,vehicles]=await Promise.all([
       tx.query(`SELECT (SELECT count(*) FROM parking_slots WHERE hub_id=$1 AND status='OCCUPIED')::int occupied,(SELECT count(*) FROM resource_holds rh JOIN parking_slots ps ON rh.resource_type='SLOT' AND rh.resource_id=ps.id WHERE ps.hub_id=$1 AND rh.status='ACTIVE' AND (rh.expires_at IS NULL OR rh.expires_at>$2))::int held`,[hub.id,now]),
       tx.query(`SELECT count(*)::int count FROM vehicles WHERE hub_id=$1`,[hub.id]),
     ]);
     const occupiedAndHeld=capacity.rows[0].occupied+capacity.rows[0].held;
     if(total<occupiedAndHeld||max<vehicles.rows[0].count)throw conflict('HUB_CAPACITY_IN_USE','Không thể giảm cấu hình xuống thấp hơn ô đang sử dụng/được giữ hoặc số xe hiện có.',`Hiện có ${capacity.rows[0].occupied} ô đang sử dụng, ${capacity.rows[0].held} ô đang giữ và ${vehicles.rows[0].count} xe tại Hub.`);
     await tx.query(`UPDATE hub_configs SET is_active=false WHERE hub_id=$1`,[hub.id]);const version=(Number(old?.version)||0)+1;const ins=await tx.query(`INSERT INTO hub_configs(hub_id,version,total_slots,min_stock,max_stock,max_vehicles,occupancy_warn,occupancy_crit,is_active,published_at,published_by) VALUES($1,$2,$3,$4,$5,$5,$6,$7,true,$8,$9) RETURNING *`,[hub.id,version,total,min,max,warn,crit,now,req.user.id]);await audit.write({actorId:req.user.id,action:'HUB_CONFIG_PUBLISHED',entityType:'HUB_CONFIG',entityId:ins.rows[0].id,before:old||null,after:ins.rows[0],note:`Publish version ${version}`},tx);return ins.rows[0];});res.json({config:result});
 }));

 router.get('/workspace/accounts', requireAuth, requirePermission('MANAGE_ACCOUNTS'), asyncHandler(async(req,res)=>{const {rows}=await query(`SELECT u.id,u.username,u.full_name,u.email,u.student_code,u.status,u.token_version,u.no_show_strikes,u.booking_blocked_until,u.created_at,COALESCE(json_agg(DISTINCT r.code) FILTER(WHERE r.code IS NOT NULL),'[]') roles FROM users u LEFT JOIN user_roles ur ON ur.user_id=u.id AND ur.revoked_at IS NULL LEFT JOIN roles r ON r.id=ur.role_id GROUP BY u.id ORDER BY u.username`);res.json({items:rows});}));
 router.patch('/workspace/accounts/:id', requireAuth, requirePermission('MANAGE_ACCOUNTS'), asyncHandler(async(req,res)=>{const result=await withTransaction(async tx=>{const {rows}=await tx.query(`SELECT id,username,full_name,email,student_code,status,token_version,no_show_strikes,booking_blocked_until,created_at FROM users WHERE id=$1 FOR UPDATE`,[req.params.id]);if(!rows[0])throw notFound('USER_NOT_FOUND','Không tìm thấy tài khoản.');if(rows[0].id===req.user.id)throw badRequest('SELF_ACTION_FORBIDDEN','Không cho phép tự khóa hoặc tự hạ quyền tài khoản đang đăng nhập.');const status=req.body.status==='LOCKED'?'LOCKED':'ACTIVE';await tx.query(`UPDATE users SET status=$2,token_version=token_version+1 WHERE id=$1`,[rows[0].id,status]);await audit.write({actorId:req.user.id,action:'USER_STATUS_CHANGED',entityType:'USER',entityId:rows[0].id,before:{status:rows[0].status},after:{status},note:req.body.note||null},tx);return {...rows[0],status,token_version:rows[0].token_version+1};});res.json({user:result});}));

 router.get('/workspace/reports', requireAuth, requirePermission('VIEW_REPORTS'), asyncHandler(async(req,res)=>res.json(await getReport({from:req.query.from,to:req.query.to,hubId:req.query.hub_id||null}))));
 router.get('/workspace/audit', requireAuth, requirePermission('MANAGE_ACCOUNTS'), asyncHandler(async(req,res)=>{const {rows}=await query(`SELECT al.*,u.username actor_username,u.full_name actor_name FROM audit_logs al LEFT JOIN users u ON u.id=al.actor_id ORDER BY al.ts DESC LIMIT 100`);res.json({items:rows});}));

 router.post('/workspace/charging/:id/cancel', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{
   await withTransaction(async tx=>{
     const {rows}=await tx.query(`SELECT id,status FROM charging_requests WHERE id=$1 AND requester_id=$2 FOR UPDATE`,[req.params.id,req.user.id]);
     if(!rows[0])throw notFound('CHARGING_REQUEST_NOT_FOUND','Không tìm thấy lịch sạc của bạn.');
     if(!['WAITING','ALLOCATED'].includes(rows[0].status))throw conflict('CHARGING_REQUEST_NOT_CANCELLABLE','Lịch sạc này không còn ở trạng thái có thể hủy.');
     await tx.query(`UPDATE charging_requests SET status='CANCELLED' WHERE id=$1`,[rows[0].id]);
     await tx.query(`UPDATE charging_allocations SET status='RELEASED' WHERE request_id=$1 AND status IN ('ALLOCATED','ACTIVE')`,[rows[0].id]);
     await tx.query(`UPDATE resource_holds rh SET status='RELEASED' FROM charging_allocations ca WHERE ca.request_id=$1 AND ca.hold_id=rh.id AND ca.status='RELEASED' AND rh.owner_type='CHARGING_ALLOCATION' AND rh.owner_id=ca.id AND rh.status='ACTIVE'`,[rows[0].id]);
   });res.json({ok:true});
 }));

 router.get('/workspace/personal-assets', requireAuth, requirePermission('VIEW_HUB'), asyncHandler(async(req,res)=>{const {rows}=await query(`SELECT v.*,h.code hub_code,h.name hub_name,s.code slot_code FROM vehicles v LEFT JOIN hubs h ON h.id=v.hub_id LEFT JOIN parking_slots s ON s.id=v.slot_id WHERE v.owner_id=$1 OR v.ownership='PERSONAL' ORDER BY v.code LIMIT 50`,[req.user.id]);res.json({items:rows});}));

 return router;
}
