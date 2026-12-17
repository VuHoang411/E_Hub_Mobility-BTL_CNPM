import crypto from 'node:crypto';

export function isDemoMode() {
  if (process.env.DEMO_MODE === 'memory') return true;
  return !process.env.DATABASE_URL;
}

const hubs = [
  { id:'hub-metro', code:'HUB_METRO', name:'Ga Metro ĐHQG', type:'METRO', lat:10.8798, lng:106.8115, is_active:true, slots:40, min_stock:8, max_stock:30 },
  { id:'hub-ktxa', code:'HUB_KTX_A', name:'KTX Khu A', type:'DORM', lat:10.8782, lng:106.8068, is_active:true, slots:30, min_stock:5, max_stock:24 },
  { id:'hub-ktxb', code:'HUB_KTX_B', name:'KTX Khu B', type:'DORM', lat:10.8824, lng:106.7995, is_active:true, slots:30, min_stock:5, max_stock:24 },
  { id:'hub-bk', code:'HUB_BK', name:'ĐH Bách Khoa TP.HCM — CS2', type:'CAMPUS', lat:10.8805, lng:106.8053, is_active:true, slots:30, min_stock:5, max_stock:24 },
  { id:'hub-khtn', code:'HUB_KHTN', name:'ĐH KHTN', type:'CAMPUS', lat:10.8756, lng:106.7992, is_active:true, slots:30, min_stock:5, max_stock:24 },
  { id:'hub-lib', code:'HUB_LIB', name:'Thư viện/Khu dịch vụ', type:'SERVICE', lat:10.8742, lng:106.8045, is_active:true, slots:20, min_stock:3, max_stock:16 },
  { id:'hub-uit', code:'HUB_UIT', name:'ĐH Công nghệ Thông tin', type:'CAMPUS', lat:10.8708, lng:106.8028, is_active:true, slots:20, min_stock:2, max_stock:14 },
  { id:'hub-ussh', code:'HUB_USSH', name:'ĐH KHXH&NV — cơ sở Thủ Đức', type:'CAMPUS', lat:10.8754, lng:106.8016, is_active:true, slots:20, min_stock:2, max_stock:14 },
  { id:'hub-iu', code:'HUB_IU', name:'ĐH Quốc tế — ĐHQG-HCM', type:'CAMPUS', lat:10.8772, lng:106.8017, is_active:true, slots:20, min_stock:2, max_stock:14 },
  { id:'hub-uel', code:'HUB_UEL', name:'ĐH Kinh tế — Luật', type:'CAMPUS', lat:10.8701, lng:106.8037, is_active:true, slots:20, min_stock:2, max_stock:14 },
  { id:'hub-nlu', code:'HUB_NLU', name:'ĐH Nông Lâm TP.HCM', type:'CAMPUS', lat:10.8727, lng:106.7917, is_active:true, slots:20, min_stock:2, max_stock:14 },
  { id:'hub-uhs', code:'HUB_UHS', name:'ĐH Khoa học Sức khỏe — ĐHQG-HCM', type:'CAMPUS', lat:10.8720, lng:106.7988, is_active:true, slots:20, min_stock:2, max_stock:14 },
  { id:'hub-ktxc', code:'HUB_KTX_C', name:'KTX Khu C — ĐHQG-HCM', type:'DORM', lat:10.8831, lng:106.7982, is_active:true, slots:20, min_stock:2, max_stock:14 },
];

const hubInitialCounts = [12,10,10,10,9,9,6,6,6,6,6,6,6];
const hubChargerCounts = [10,8,8,8,8,4,4,4,4,4,4,4,4];
const hubPersonalCounts = [0,2,2,2,1,1,0,0,0,0,0,0,0];
const chargers=[];
for(let hi=0;hi<hubs.length;hi++)for(let n=0;n<hubChargerCounts[hi];n++)chargers.push({
  id:`charger-${hubs[hi].id}-${n+1}`,code:`${hubs[hi].code}-CH-${String(n+1).padStart(2,'0')}`,
  hub_id:hubs[hi].id,power_kw:n%5===0?1.5:0.5,connector_type:n%5===0?'TYPE_B':'TYPE_A',
  status:'FREE',temperature_c:30,last_signal_at:new Date().toISOString(),operational:true,
});
const vehicles = [];
let index = 1;
for (let hi=0; hi<hubs.length; hi++) {
  for (let n=0; n<hubInitialCounts[hi]; n++) {
    const isBike = (index % 3) !== 0;
    vehicles.push({
      id:`vehicle-${String(index).padStart(3,'0')}`,
      code:`EV-${String(index).padStart(3,'0')}`,
      ownership:'SHARED', owner_id:null,
      type:isBike?'BIKE':'MOTORCYCLE', model:isBike?'VoltBike S2':'Voltrider M1',
      battery_pct:45 + ((index * 17) % 56), battery_capacity_kwh:isBike?0.5:2,
      consumption_kwh_per_km:isBike?0.012:0.03, max_charge_kw:isBike?0.25:1,
      connector_type:isBike?'TYPE_A':'TYPE_B', status:'AVAILABLE', health:'GOOD',
      hub_id:hubs[hi].id, slot_id:`slot-${hubs[hi].id}-${n+1}`, is_locked:true,
      lat:hubs[hi].lat, lng:hubs[hi].lng, last_telemetry_at:new Date().toISOString(),
      hub_is_active:true, hub_code:hubs[hi].code, hub_name:hubs[hi].name,
      hub_lat:hubs[hi].lat, hub_lng:hubs[hi].lng, slot_code:`${hubs[hi].code}-${String(n+1).padStart(2,'0')}`,
      has_active_hold:false, has_open_incident:false,
    });
    index++;
  }
}

let personalIndex=1;
for(let hi=0;hi<hubs.length;hi++)for(let n=0;n<hubPersonalCounts[hi];n++){
  const hub=hubs[hi];
  const i=personalIndex++;
  const isBike=i<=5;
  vehicles.push({ id:`personal-${i}`, code:`PERS-${i}`, ownership:'PERSONAL', owner_id:`student-${((i-1)%5)+1}`, type:isBike?'BIKE':'MOTORCYCLE', model:isBike?'MyBike E1':'MyMoto E2', battery_pct:55+(i*5)%40, battery_capacity_kwh:isBike?0.5:2, consumption_kwh_per_km:isBike?0.012:0.03, max_charge_kw:isBike?0.25:1, connector_type:isBike?'TYPE_A':'TYPE_B', status:'AVAILABLE', health:'GOOD', hub_id:hub.id, slot_id:`slot-personal-${i}`, is_locked:true, lat:hub.lat,lng:hub.lng,last_telemetry_at:new Date().toISOString(), hub_is_active:true,hub_code:hub.code,hub_name:hub.name,hub_lat:hub.lat,hub_lng:hub.lng,slot_code:`P-${i}`,has_active_hold:false,has_open_incident:false });
}

const permissionsByRole = {
  STUDENT:['VIEW_HUB'],
  OPERATOR:['VIEW_HUB','VIEW_EVIDENCE','MANAGE_INCIDENT','MANAGE_DISPATCH','VIEW_REPORTS','USE_SIMULATOR'],
  MANAGER:['VIEW_HUB','VIEW_EVIDENCE','MANAGE_INCIDENT','MANAGE_DISPATCH','RUN_SIMULATION','APPLY_SIMULATION','MANAGE_CONFIG','VIEW_REPORTS','USE_SIMULATOR','OVERRIDE_CHARGING_PRIORITY'],
  ADMIN:['VIEW_HUB','VIEW_EVIDENCE','MANAGE_INCIDENT','MANAGE_DISPATCH','RUN_SIMULATION','APPLY_SIMULATION','MANAGE_CONFIG','MANAGE_ACCOUNTS','VIEW_REPORTS','USE_SIMULATOR','OVERRIDE_CHARGING_PRIORITY'],
};

const studentNames=['Đình Quang','Vũ Hải','Thành Đạt','Phạm Hoàng Nam','Võ Ngọc Hân'];
const users=[];
for(let i=1;i<=5;i++) users.push({id:`student-${i}`,username:`student${i}`,password_hash:'',full_name:studentNames[i-1],email:`student${i}@hcmut.edu.vn`,student_code:`SV2026${String(i).padStart(3,'0')}`,status:'ACTIVE',token_version:0,no_show_strikes:0,roles:['STUDENT']});
users.push({id:'operator-1',username:'operator1',full_name:'Nguyễn Quang',status:'ACTIVE',token_version:0,no_show_strikes:0,roles:['OPERATOR']});
users.push({id:'operator-2',username:'operator2',full_name:'Nhân viên vận hành 2',status:'ACTIVE',token_version:0,no_show_strikes:0,roles:['OPERATOR']});
users.push({id:'manager-1',username:'manager1',full_name:'Mạnh Huy',status:'ACTIVE',token_version:0,no_show_strikes:0,roles:['MANAGER']});
users.push({id:'admin-1',username:'admin1',full_name:'Hoàng Vũ',status:'ACTIVE',token_version:0,no_show_strikes:0,roles:['ADMIN']});

const initialVehicleState = new Map(vehicles.map((vehicle) => [vehicle.id, {
  battery_pct: vehicle.battery_pct,
  hub_id: vehicle.hub_id,
  slot_id: vehicle.slot_id,
  lat: vehicle.lat,
  lng: vehicle.lng,
}]));

export const demoStore = {
  hubs, vehicles, chargers, users,
  reservations:new Map(), holds:new Map(), notifications:new Map(), unmet:[],
  cameraEvents:[], deviceCommands:[], telemetry:[], auditLogs:[], trips:[],
  alerts:[], incidents:[], relocationPlans:[], relocationTasks:[], simulationResults:[],
  networkNotices:[{id:'notice-shuttle',kind:'ALT_TRANSPORT',hub_id:'hub-metro',message:'Khi Ga Metro cạn xe, vui lòng sử dụng xe buýt/shuttle.',is_active:true}],
  virtualDevice:{ack_delay_ms:350,fail_commands:{},wrong_dock_position:false},
  reset() {
    this.reservations.clear(); this.holds.clear(); this.notifications.clear();
    this.unmet=[]; this.cameraEvents=[]; this.deviceCommands=[]; this.telemetry=[]; this.auditLogs=[];
    this.trips=[]; this.alerts=[]; this.incidents=[]; this.relocationPlans=[]; this.relocationTasks=[]; this.simulationResults=[];
    for(const hub of this.hubs)delete hub.demo_occupied_slots;
    this.networkNotices=[{id:'notice-shuttle',kind:'ALT_TRANSPORT',hub_id:'hub-metro',message:'Khi Ga Metro cạn xe, vui lòng sử dụng xe buýt/shuttle.',is_active:true}];
    this.virtualDevice={ack_delay_ms:350,fail_commands:{},wrong_dock_position:false};
    for(const v of this.vehicles){const initial=initialVehicleState.get(v.id);v.status='AVAILABLE';v.health='GOOD';v.is_locked=true;v.has_active_hold=false;v.has_open_incident=false;v.battery_pct=initial.battery_pct;v.hub_id=initial.hub_id;v.slot_id=initial.slot_id;v.lat=initial.lat;v.lng=initial.lng;v.hub_is_active=true;v.last_telemetry_at=new Date().toISOString();}
    for(const charger of this.chargers){charger.status='FREE';charger.temperature_c=30;charger.operational=true;charger.last_signal_at=new Date().toISOString();}
  },
  id(prefix='id'){return `${prefix}-${crypto.randomUUID()}`;},
};

export function getDemoPermissions(user){
  const set=new Set();
  for(const role of user.roles||[]) for(const p of permissionsByRole[role]||[]) set.add(p);
  return [...set];
}

export function getDemoUserByUsername(username){return users.find(u=>u.username===String(username).toLowerCase())||null;}
export function getDemoUserById(id){return users.find(u=>u.id===id)||null;}
export function withDemoContext(user){
  if(!user)return null;
  return {...user, roles:[...(user.roles||[])], permissions:getDemoPermissions(user)};
}
