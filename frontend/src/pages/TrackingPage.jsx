import React,{useCallback,useEffect,useState}from'react';
import {api}from'../api/client.js';
import ErrorBanner from'../components/ErrorBanner.jsx';

const HOT_TEMPERATURE_C=70;
const isStale=(value,now)=>!value||new Date(now).getTime()-new Date(value).getTime()>30_000;

export default function TrackingPage(){
  const[data,setData]=useState(null);
  const[hubId,setHubId]=useState('');
  const[error,setError]=useState(null);
  const[busyId,setBusyId]=useState(null);
  const load=useCallback(async()=>{
    try{setError(null);setData(await api.getTracking(hubId));}
    catch(err){setError(err);}
  },[hubId]);
  useEffect(()=>{load();const timer=setInterval(()=>{if(!document.hidden)load();},15000);return()=>clearInterval(timer);},[load]);
  const lockPort=async charger=>{
    setBusyId(charger.id);setError(null);
    try{
      const result=await api.lockTrackingPort(charger.id);
      if(result.acked)await api.createIncident({type:'CHARGER_FAULT',priority:'HIGH',resource_type:'CHARGER',resource_id:charger.id,hub_id:charger.hub_id,description:`Khóa cổng ${charger.code} theo yêu cầu vận hành sau ACK LOCK_PORT.`});
      await load();
    }catch(err){setError(err);}
    finally{setBusyId(null);}
  };
  const vehicles=data?.vehicles||[];
  const chargers=data?.chargers||[];
  const hubs=data?.hubs||[];
  return <section className="page-section">
    <div className="page-header"><div><span className="badge">UC09, UC14</span><h1>Theo dõi xe & trạm</h1></div><button className="btn btn-secondary" onClick={load}>Làm mới</button></div>
    <ErrorBanner error={error} onDismiss={()=>setError(null)}/>
    <div className="card form-grid"><label>Hub<select value={hubId} onChange={event=>setHubId(event.target.value)}><option value="">Tất cả Hub</option>{hubs.map(hub=><option key={hub.id} value={hub.id}>{hub.code} — {hub.name}</option>)}</select></label></div>
    <h2>Xe</h2><div className="table-wrap"><table><thead><tr><th>Hub</th><th>Mã xe</th><th>Loại</th><th>Pin</th><th>Trạng thái</th><th>Sức khỏe</th><th>Telemetry</th><th>Gợi ý sạc</th></tr></thead><tbody>{vehicles.length===0?<tr><td colSpan="8">Không có xe trong Hub đã chọn.</td></tr>:vehicles.map(vehicle=><tr key={vehicle.id}><td>{vehicle.hub_code}</td><td>{vehicle.code}</td><td>{vehicle.type}</td><td>{vehicle.battery_pct??'—'}%</td><td>{vehicle.status}</td><td>{vehicle.health}</td><td>{isStale(vehicle.last_telemetry_at,data?.now)&&<span className="badge">Dữ liệu có thể chưa cập nhật</span>}{vehicle.last_telemetry_at?new Date(vehicle.last_telemetry_at).toLocaleString('vi-VN'):'—'}</td><td>{Number(vehicle.battery_pct)<20?(vehicle.recommended_hub?`Hub gần nhất có cổng phù hợp: ${vehicle.recommended_hub.code}`:'Không có Hub gần nhất còn cổng FREE phù hợp'):'—'}</td></tr>)}</tbody></table></div>
    <h2>Cổng sạc</h2><div className="table-wrap"><table><thead><tr><th>Hub</th><th>Mã cổng</th><th>Trạng thái</th><th>Công suất (kW)</th><th>Nhiệt độ (°C)</th><th>Tín hiệu</th><th>Thao tác</th></tr></thead><tbody>{chargers.length===0?<tr><td colSpan="7">Không có cổng sạc trong Hub đã chọn.</td></tr>:chargers.map(charger=>{const hot=Number(charger.temperature_c)>=HOT_TEMPERATURE_C;const canLock=charger.status==='FAULTY'||hot;return <tr key={charger.id}><td>{charger.hub_code}</td><td>{charger.code}</td><td>{charger.status}{hot?' — Quá nhiệt':''}</td><td>{charger.power_kw??'—'}</td><td>{charger.temperature_c??'—'}</td><td>{isStale(charger.last_signal_at,data?.now)&&<span className="badge">Dữ liệu có thể chưa cập nhật</span>}{charger.last_signal_at?new Date(charger.last_signal_at).toLocaleString('vi-VN'):'—'}</td><td>{canLock&&<button className="btn btn-xs btn-primary" disabled={busyId===charger.id} onClick={()=>lockPort(charger)}>{busyId===charger.id?'Đang chờ ACK...':'Khóa cổng'}</button>}</td></tr>})}</tbody></table></div>
  </section>;
}
