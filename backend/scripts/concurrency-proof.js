import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { clock } from '../src/core/clock.js';
import { closePool, query, withTransaction } from '../src/core/db.js';
import * as reservationService from '../src/modules/reservation/service.js';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const REQUEST_COUNT=20;
const runId=crypto.randomUUID().replaceAll('-','').slice(0,12);
const userIds=[];
let vehicleSnapshot=null;

function loadBackendEnv(){
  if(process.env.DATABASE_URL)return;
  const envPath=path.resolve(__dirname,'../.env');
  if(!fs.existsSync(envPath))return;
  for(const line of fs.readFileSync(envPath,'utf8').split(/\r?\n/)){
    const match=line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if(!match||match[1] in process.env)continue;
    let value=match[2];
    if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);
    else value=value.replace(/\s+#.*$/,'');
    process.env[match[1]]=value;
  }
}

async function createTemporaryStudents(){
  const {rows:roleRows}=await query(`SELECT id FROM roles WHERE code='STUDENT' LIMIT 1`);
  if(!roleRows[0])throw new Error('Role STUDENT chưa có trong DB; cần khởi tạo dữ liệu ứng dụng trước.');
  const passwordHash=await bcrypt.hash('Proof@123',4);
  const now=clock.now();
  return withTransaction(async tx=>{
    const students=[];
    for(let index=1;index<=REQUEST_COUNT;index+=1){
      const username=`proof_${runId}_${String(index).padStart(2,'0')}`;
      const {rows}=await tx.query(`INSERT INTO users(username,password_hash,full_name,status,token_version,no_show_strikes,created_at) VALUES($1,$2,$3,'ACTIVE',0,0,$4) RETURNING id,username`,[username,passwordHash,`Concurrency Proof Student ${index}`,now]);
      const student=rows[0];
      userIds.push(student.id);
      await tx.query(`INSERT INTO user_roles(user_id,role_id,granted_by,granted_at,revoked_at) VALUES($1,$2,NULL,$3,NULL)`,[student.id,roleRows[0].id,now]);
      students.push(student);
    }
    return students;
  });
}

async function prepareAvailableVehicle(){
  const {rows}=await query(`SELECT id,code,status,health,battery_pct,last_telemetry_at FROM vehicles v
    WHERE ownership='SHARED' AND status='AVAILABLE' AND health='GOOD' AND hub_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM resource_holds rh WHERE rh.resource_type='VEHICLE' AND rh.resource_id=v.id AND rh.status='ACTIVE')
    ORDER BY code LIMIT 1`);
  if(!rows[0])throw new Error('Không tìm thấy xe SHARED đang khả dụng và chưa có hold ACTIVE.');
  vehicleSnapshot=rows[0];
  await query(`UPDATE vehicles SET battery_pct=85,last_telemetry_at=$2 WHERE id=$1`,[vehicleSnapshot.id,clock.now()]);
  return vehicleSnapshot;
}

async function cleanup(){
  if(userIds.length){
    const {rows:reservations}=await query(`SELECT id,hold_id FROM reservations WHERE student_id=ANY($1::uuid[])`,[userIds]);
    const reservationIds=reservations.map(row=>row.id);
    const holdIds=reservations.map(row=>row.hold_id).filter(Boolean);
    if(reservationIds.length){
      await query(`DELETE FROM audit_logs WHERE entity_id=ANY($1::uuid[])`,[reservationIds]).catch(()=>{});
      await query(`DELETE FROM reservations WHERE id=ANY($1::uuid[])`,[reservationIds]);
    }
    await query(`DELETE FROM notifications WHERE user_id=ANY($1::uuid[])`,[userIds]).catch(()=>{});
    await query(`DELETE FROM audit_logs WHERE actor_id=ANY($1::uuid[])`,[userIds]).catch(()=>{});
    await query(`DELETE FROM unmet_demand_events WHERE user_id=ANY($1::uuid[])`,[userIds]).catch(()=>{});
    if(holdIds.length)await query(`DELETE FROM resource_holds WHERE id=ANY($1::uuid[])`,[holdIds]);
    await query(`DELETE FROM user_roles WHERE user_id=ANY($1::uuid[])`,[userIds]);
    await query(`DELETE FROM users WHERE id=ANY($1::uuid[])`,[userIds]);
  }
  if(vehicleSnapshot){
    await query(`UPDATE vehicles SET battery_pct=$2,last_telemetry_at=$3,
      status=CASE WHEN NOT EXISTS(SELECT 1 FROM resource_holds rh WHERE rh.resource_type='VEHICLE' AND rh.resource_id=$1 AND rh.status='ACTIVE') THEN $4 ELSE status END
      WHERE id=$1`,[vehicleSnapshot.id,vehicleSnapshot.battery_pct,vehicleSnapshot.last_telemetry_at,vehicleSnapshot.status]);
  }
}

async function main(){
  loadBackendEnv();
  if(!process.env.DATABASE_URL)throw new Error('Thiếu DATABASE_URL; hãy kiểm tra backend/.env.');
  await clock.init();
  const students=await createTemporaryStudents();
  const vehicle=await prepareAvailableVehicle();
  const results=await Promise.allSettled(students.map(student=>reservationService.createReservation({studentId:student.id,vehicleId:vehicle.id})));
  const successes=results.filter(result=>result.status==='fulfilled').length;
  const rejected409=results.filter(result=>result.status==='rejected'&&result.reason?.status===409).length;
  const otherFailures=results.length-successes-rejected409;
  const {rows:holds}=await query(`SELECT id FROM resource_holds WHERE resource_type='VEHICLE' AND resource_id=$1 AND status='ACTIVE'`,[vehicle.id]);
  const doubleBooking=Math.max(0,successes-1,holds.length-1);
  console.log(`Số request: ${REQUEST_COUNT} | Thành công: ${successes} | Bị từ chối (409): ${rejected409} | Số hold ACTIVE trên xe: ${holds.length} | Double-booking = ${doubleBooking===0?'0':'KHÁC 0'}`);
  if(otherFailures)console.log(`Lỗi khác (không phải 409): ${otherFailures}`);
}

try{
  await main();
}catch(error){
  console.error('Không chạy được concurrency proof:',error.message);
  process.exitCode=1;
}finally{
  try{await cleanup();}
  catch(error){console.error('Dọn dữ liệu proof không hoàn tất:',error.message);process.exitCode=1;}
  await closePool();
}
