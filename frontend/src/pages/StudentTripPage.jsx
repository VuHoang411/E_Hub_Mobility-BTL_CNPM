import React,{useCallback,useEffect,useState} from 'react';
import {Link,useNavigate} from 'react-router-dom';
import {api} from '../api/client.js';
import ErrorBanner from '../components/ErrorBanner.jsx';

function formatTime(s){if(!s)return '—';const d=new Date(s);return Number.isNaN(d.getTime())?'—':d.toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'});}
export default function StudentTripPage(){
 const navigate=useNavigate();const [data,setData]=useState(null);const [loading,setLoading]=useState(true);const [working,setWorking]=useState(false);const [error,setError]=useState(null);
 const load=useCallback(async()=>{setError(null);try{setData(await api.getMyReservations())}catch(e){setError(e)}finally{setLoading(false)}},[]);
 useEffect(()=>{load();const t=setInterval(()=>{if(!document.hidden)load();},10000);return()=>clearInterval(t)},[load]);
 const act=async(fn)=>{setWorking(true);setError(null);try{await fn();await load()}catch(e){setError(e)}finally{setWorking(false)}};
 if(loading&&!data)return <section className="page-section"><div className="card">Đang tải chuyến của bạn...</div></section>;
 const r=data?.current;
 return <section className="page-section"><div className="page-header"><div><span className="badge">UC03–UC04</span><h1>Chuyến của tôi</h1><p className="muted">Theo dõi đơn giữ xe, gia hạn và mở khóa nhận xe.</p></div></div><ErrorBanner error={error} onDismiss={()=>setError(null)}/>
 {!r?<div className="card empty-state"><p>Bạn chưa có chuyến hoặc đơn đặt xe đang hiệu lực.</p><Link className="btn btn-primary" to="/student/search">Tìm xe để đặt</Link></div>:<>
 <article className="card"><div className="page-header"><div><span className="badge">{r.status}</span><h2>{r.code}</h2><p className="muted">Xe: <strong>{r.vehicle?.code||r.vehicle_id}</strong> • Hub: {r.hub?.name||r.hub_id}</p></div></div>
 <dl className="spec-list"><div className="spec-row"><dt>Trạng thái</dt><dd><code>{r.status}</code></dd></div><div className="spec-row"><dt>Tạo lúc</dt><dd>{formatTime(r.created_at)}</dd></div><div className="spec-row"><dt>Hết hạn giữ chỗ</dt><dd><strong>{formatTime(r.expires_at)}</strong></dd></div><div className="spec-row"><dt>Gia hạn thủ công</dt><dd>{r.manual_extended?'Đã dùng 1 lần':'Còn 1 lần (+10 phút)'}</dd></div></dl>
 <div className="btn-row">{r.status==='PENDING'&&<><button className="btn btn-secondary" disabled={working||r.manual_extended} onClick={()=>act(()=>api.extendReservation(r.id))}>Gia hạn 10 phút</button><button className="btn btn-danger" disabled={working} onClick={()=>act(()=>api.cancelReservation(r.id))}>Hủy đơn</button><button className="btn btn-primary" disabled={working} onClick={()=>act(()=>api.unlockReservation(r.id))}>Bắt đầu check-in & Mở khóa</button></>} {r.status==='ACTIVE'&&<button className="btn btn-primary" onClick={()=>navigate('/student/return')}>Đi tới màn hình Trả xe</button>}</div>
 </article>
 {r.status==='ACTIVE'&&<div className="success-banner">Xe đang trong trạng thái IN_USE. Hãy chọn Hub đích và hoàn tất LOCK/CHECK_DOCK tại màn hình Trả xe.</div>}
 </>}
 {data?.history?.length>0&&<article className="card"><h2>Lịch sử gần đây</h2><div className="table-wrap"><table><thead><tr><th>Mã đơn</th><th>Xe</th><th>Trạng thái</th><th>Hoàn tất</th></tr></thead><tbody>{data.history.map(h=><tr key={h.id}><td>{h.code}</td><td>{h.vehicle?.code||h.vehicle_id}</td><td><code>{h.status}</code></td><td>{formatTime(h.completed_at)}</td></tr>)}</tbody></table></div></article>}
 </section>
}
