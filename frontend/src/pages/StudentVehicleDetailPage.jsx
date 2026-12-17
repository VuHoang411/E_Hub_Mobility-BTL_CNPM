import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import ErrorBanner from '../components/ErrorBanner.jsx';

function formatDateTimeVn(iso) {
  if (!iso) return 'Chưa có dữ liệu';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Chưa có dữ liệu';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
}

export default function StudentVehicleDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [reserving, setReserving] = useState(false);
  const [error, setError] = useState(null);
  const [vehicle, setVehicle] = useState(null);
  const [thresholds, setThresholds] = useState(null);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getVehicleDetail(id);
      setVehicle(data.vehicle || null);
      setThresholds(data.thresholds || null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  const handleReserve = async () => {
    if (!vehicle || !vehicle.can_reserve) return;
    setReserving(true);
    setError(null);
    try {
      await api.createReservation({
        vehicle_id: vehicle.id,
        hub_id: vehicle.hub_id,
      });
      navigate('/student/my-trip');
    } catch (err) {
      setError(err);
    } finally {
      setReserving(false);
    }
  };

  if (loading && !vehicle) {
    return (
      <section className="page-section">
        <div className="card">Đang tải thông tin phương tiện...</div>
      </section>
    );
  }

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <div style={{ marginBottom: '0.35rem' }}>
            {vehicle?.hub_id ? (
              <Link to={`/student/hubs/${vehicle.hub_id}`} className="link-inline">
                ← Quay lại {vehicle.hub_name || 'Hub'}
              </Link>
            ) : (
              <Link to="/student/search" className="link-inline">
                ← Quay lại tìm Hub
              </Link>
            )}
          </div>
          {vehicle && (
            <>
              <span className="badge">{vehicle.code}</span>{' '}
              <span className="badge">
                {vehicle.type === 'BIKE' ? 'Xe đạp điện' : 'Xe máy điện'}
              </span>{' '}
              <span className={`badge ${vehicle.can_reserve ? 'badge-success' : 'badge-warn'}`}>
                {vehicle.can_reserve ? 'Sẵn sàng đặt giữ chỗ' : 'Chế độ xem giới hạn'}
              </span>
              <h1>{vehicle.model}</h1>
            </>
          )}
        </div>

        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={loadDetail}
          >
            Làm mới trạng thái
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {vehicle && (
        <>
          {/* Canh bao khi xe khong bookable — an nut dat theo UC02 */}
          {!vehicle.can_reserve && (
            <div className="warn-banner" role="status">
              <strong>Xe hiện không khả dụng để đặt (chỉ xem giới hạn):</strong>
              <ul className="reason-list">
                {(vehicle.unavailable_reasons || []).map((reason, i) => (
                  <li key={i}>{reason}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="detail-grid">
            <article className="card">
              <h2>Trạng thái năng lượng & vận hành</h2>
              <dl className="spec-list">
                <div className="spec-row">
                  <dt>Mức pin hiện tại</dt>
                  <dd>
                    <strong className={!vehicle.battery_is_known ? 'text-warn' : ''}>
                      {vehicle.battery_display}
                    </strong>
                    {!vehicle.telemetry_fresh && (
                      <span className="badge badge-warn" style={{ marginLeft: '0.5rem' }}>
                        Telemetry cũ ({'>'} {thresholds?.telemetry_fresh_minutes ?? 5} phút)
                      </span>
                    )}
                  </dd>
                </div>

                <div className="spec-row">
                  <dt>Quãng đường ước tính</dt>
                  <dd>
                    <strong>
                      {vehicle.estimated_range_km !== null
                        ? `${vehicle.estimated_range_km} km`
                        : 'Không xác định'}
                    </strong>
                  </dd>
                </div>

                <div className="spec-row">
                  <dt>Trạng thái xe / Kỹ thuật</dt>
                  <dd>
                    <code>{vehicle.status}</code> / <code>{vehicle.health}</code>
                  </dd>
                </div>

                <div className="spec-row">
                  <dt>Cập nhật telemetry lần cuối</dt>
                  <dd>{formatDateTimeVn(vehicle.last_telemetry_at)}</dd>
                </div>
              </dl>
            </article>

            <article className="card">
              <h2>Thông số kỹ thuật & Vị trí</h2>
              <dl className="spec-list">
                <div className="spec-row">
                  <dt>Trạm Hub hiện tại</dt>
                  <dd>
                    {vehicle.hub_name ? (
                      <Link to={`/student/hubs/${vehicle.hub_id}`} className="link-inline">
                        {vehicle.hub_code} — {vehicle.hub_name}
                      </Link>
                    ) : (
                      'Không nằm tại Hub'
                    )}
                  </dd>
                </div>

                <div className="spec-row">
                  <dt>Ô đỗ</dt>
                  <dd>{vehicle.slot_code || 'Chưa gán ô cụ thể'}</dd>
                </div>

                <div className="spec-row">
                  <dt>Dung lượng pin / Tiêu hao</dt>
                  <dd>
                    {vehicle.battery_capacity_kwh} kWh • {vehicle.consumption_kwh_per_km} kWh/km
                  </dd>
                </div>

                <div className="spec-row">
                  <dt>Chuẩn sạc / Công suất tối đa</dt>
                  <dd>
                    <code>{vehicle.connector_type}</code> • {vehicle.max_charge_kw} kW
                  </dd>
                </div>
              </dl>
            </article>
          </div>

          {/* Nut Dat xe: CHI hien khi can_reserve === true, an hoan toan khi khong bookable (UC02) */}
          {vehicle.can_reserve && (
            <div className="card reserve-cta-card">
              <div>
                <strong>Sẵn sàng khởi hành?</strong>
                <p className="muted" style={{ margin: '0.2rem 0 0' }}>
                  Giữ xe miễn phí trong 15 phút tại {vehicle.hub_name} để bạn di chuyển tới trạm nhận xe.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={reserving}
                onClick={handleReserve}
              >
                {reserving ? 'Đang giữ xe...' : 'Đặt giữ xe 15 phút'}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}