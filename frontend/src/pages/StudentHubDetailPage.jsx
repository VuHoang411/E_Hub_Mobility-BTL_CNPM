import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import ErrorBanner from '../components/ErrorBanner.jsx';

function formatVehicleType(type) {
  return type === 'BIKE' ? 'Xe đạp điện' : 'Xe máy điện';
}

function getBatteryTone(vehicle) {
  if (!vehicle.battery_is_known || vehicle.battery_pct === null) return 'badge-warn';
  if (vehicle.battery_pct >= 60) return 'badge-success';
  if (vehicle.battery_pct >= 20) return 'badge';
  return 'badge-danger';
}

export default function StudentHubDetailPage() {
  const { id } = useParams();

  const [readyOnly, setReadyOnly] = useState(true);
  const [vehicleType, setVehicleType] = useState('ALL');
  const [sortBy, setSortBy] = useState('battery_desc');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [hub, setHub] = useState(null);
  const [vehicles, setVehicles] = useState([]);

  const loadHubVehicles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getHubVehicles(id, {
        ready: readyOnly,
        sort: sortBy,
        type: vehicleType,
      });
      setHub(data.hub || null);
      setVehicles(Array.isArray(data.vehicles) ? data.vehicles : []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id, readyOnly, sortBy, vehicleType]);

  useEffect(() => {
    loadHubVehicles();
  }, [loadHubVehicles]);

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <div style={{ marginBottom: '0.35rem' }}>
            <Link to="/student/search" className="link-inline">
              ← Quay lại tìm Hub
            </Link>
          </div>
          {hub && (
            <>
              <span className="badge">{hub.code}</span>{' '}
              <span className={`badge ${hub.is_active ? 'badge-success' : 'badge-danger'}`}>
                {hub.is_active ? 'Đang hoạt động' : 'Tạm ngưng'}
              </span>
              <h1>{hub.name}</h1>
              <p className="muted">
                Tọa độ: {hub.lat.toFixed(4)}, {hub.lng.toFixed(4)} • Tổng sức chứa:{' '}
                {hub.total_slots ?? '—'} ô đỗ
              </p>
            </>
          )}
        </div>

        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={loadHubVehicles}
          >
            Làm mới
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {hub && (
        <div className="kpi-strip">
          <div className="card kpi-mini-card">
            <span className="muted">Xe sẵn sàng đặt</span>
            <strong className="kpi-big-num">
              {hub.bookable_vehicles} / {hub.total_shared_vehicles}
            </strong>
          </div>
          <div className="card kpi-mini-card">
            <span className="muted">Ô đỗ đang trống</span>
            <strong className="kpi-big-num">{hub.free_slots}</strong>
          </div>
        </div>
      )}

      {/* Thanh loc "San sang", loai xe, sap xep pin */}
      <div className="card hub-filter-bar">
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={readyOnly}
            onChange={(e) => setReadyOnly(e.target.checked)}
          />
          <span>Chỉ hiển thị xe sẵn sàng đặt (Sẵn sàng)</span>
        </label>

        <div className="hub-filter-controls">
          <div className="form-field">
            <label htmlFor="hub-veh-type">Loại xe</label>
            <select
              id="hub-veh-type"
              value={vehicleType}
              onChange={(e) => setVehicleType(e.target.value)}
            >
              <option value="ALL">Tất cả loại xe</option>
              <option value="BIKE">Xe đạp điện</option>
              <option value="MOTORCYCLE">Xe máy điện</option>
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="hub-veh-sort">Sắp xếp pin</label>
            <select
              id="hub-veh-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
            >
              <option value="battery_desc">Pin cao nhất trước</option>
              <option value="battery_asc">Pin thấp nhất trước</option>
              <option value="code">Theo mã xe (A–Z)</option>
            </select>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="card">Đang tải danh sách xe tại Hub...</div>
      ) : vehicles.length === 0 ? (
        <div className="card empty-state">
          <p>Không có xe nào khớp bộ lọc hiện tại.</p>
          {readyOnly && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setReadyOnly(false)}
            >
              Hiển thị cả xe chưa sẵn sàng
            </button>
          )}
        </div>
      ) : (
        <div className="vehicle-grid">
          {vehicles.map((veh) => (
            <article
              key={veh.id}
              className={`card vehicle-card ${!veh.can_reserve ? 'is-muted' : ''}`}
            >
              <div className="vehicle-card-top">
                <div>
                  <strong>{veh.code}</strong>
                  <div className="muted" style={{ fontSize: '0.82rem' }}>
                    {formatVehicleType(veh.type)} • {veh.model}
                  </div>
                </div>
                <span className={`badge ${getBatteryTone(veh)}`}>
                  Pin: {veh.battery_display}
                </span>
              </div>

              <div className="vehicle-card-meta">
                <div>
                  Quãng đường ước tính:{' '}
                  <strong>
                    {veh.estimated_range_km !== null ? `${veh.estimated_range_km} km` : '—'}
                  </strong>
                </div>
                <div>
                  Vị trí ô đỗ: <strong>{veh.slot_code || 'Khu vực chung Hub'}</strong>
                </div>
                <div>
                  Trạng thái:{' '}
                  {veh.can_reserve ? (
                    <span className="badge badge-success">Sẵn sàng đặt</span>
                  ) : (
                    <span className="badge badge-warn">Chưa sẵn sàng</span>
                  )}
                </div>
              </div>

              {!veh.can_reserve && veh.unavailable_reasons?.length > 0 && (
                <div className="vehicle-reason-note">{veh.unavailable_reasons[0]}</div>
              )}

              <div className="vehicle-card-actions">
                <Link
                  to={`/student/vehicles/${veh.id}`}
                  className={`btn btn-sm ${veh.can_reserve ? 'btn-primary' : 'btn-secondary'}`}
                >
                  {veh.can_reserve ? 'Chi tiết & Đặt xe' : 'Xem chi tiết'}
                </Link>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}