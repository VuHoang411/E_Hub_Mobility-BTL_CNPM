import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/client.js';
import ErrorBanner from '../components/ErrorBanner.jsx';
import HubMap from '../components/HubMap.jsx';

const CAMPUS_PRESETS = [
  { label: 'Ga Metro ĐHQG', lat: '10.8798', lng: '106.8115' },
  { label: 'ĐH Bách Khoa TP.HCM — CS2', lat: '10.8805', lng: '106.8053' },
  { label: 'ĐH KHTN', lat: '10.8756', lng: '106.7992' },
  { label: 'ĐH CNTT (UIT)', lat: '10.8708', lng: '106.8028' },
  { label: 'ĐH KHXH&NV', lat: '10.8754', lng: '106.8016' },
  { label: 'ĐH Quốc tế', lat: '10.8772', lng: '106.8017' },
  { label: 'ĐH Kinh tế — Luật', lat: '10.8701', lng: '106.8037' },
  { label: 'ĐH Nông Lâm', lat: '10.8727', lng: '106.7917' },
  { label: 'ĐH Khoa học Sức khỏe', lat: '10.8720', lng: '106.7988' },
  { label: 'KTX Khu A', lat: '10.8782', lng: '106.8068' },
  { label: 'KTX Khu B', lat: '10.8824', lng: '106.7995' },
  { label: 'KTX Khu C', lat: '10.8831', lng: '106.7982' },
  { label: 'Thư viện/Khu dịch vụ', lat: '10.8742', lng: '106.8045' },
];

export default function StudentSearchPage() {
  const navigate = useNavigate();

  const [latInput, setLatInput] = useState(CAMPUS_PRESETS[1].lat);
  const [lngInput, setLngInput] = useState(CAMPUS_PRESETS[1].lng);
  const [vehicleType, setVehicleType] = useState('ALL');
  const [sortBy, setSortBy] = useState('distance');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [selectedHubId, setSelectedHubId] = useState(null);

  const executeSearch = useCallback(
    async ({ lat = latInput, lng = lngInput, type = vehicleType, sort = sortBy } = {}) => {
      setLoading(true);
      setError(null);
      try {
        const data = await api.searchHubs({ lat, lng, type, sort });
        setResult(data);
        const primaryList =
          data.hubs && data.hubs.length > 0
            ? data.hubs
            : data.expanded_suggestions?.hubs || [];
        setSelectedHubId(primaryList[0]?.id || null);
      } catch (err) {
        setError(err);
      } finally {
        setLoading(false);
      }
    },
    [latInput, lngInput, vehicleType, sortBy]
  );

  useEffect(() => {
    executeSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSubmit = (e) => {
    e.preventDefault();
    executeSearch({ lat: latInput, lng: lngInput, type: vehicleType, sort: sortBy });
  };

  const handlePresetClick = (preset) => {
    setLatInput(preset.lat);
    setLngInput(preset.lng);
    executeSearch({ lat: preset.lat, lng: preset.lng, type: vehicleType, sort: sortBy });
  };

  const handleTypeChange = (nextType) => {
    setVehicleType(nextType);
    executeSearch({ lat: latInput, lng: lngInput, type: nextType, sort: sortBy });
  };

  const handleSortChange = (nextSort) => {
    setSortBy(nextSort);
    executeSearch({ lat: latInput, lng: lngInput, type: vehicleType, sort: nextSort });
  };

  const handleSelectHub = useCallback((id) => setSelectedHubId(id), []);
  const handleOpenHub = useCallback((id) => navigate(`/student/hubs/${id}`), [navigate]);

  const displayedHubs = useMemo(() => {
    if (!result) return [];
    if (result.hubs && result.hubs.length > 0) return result.hubs;
    return result.expanded_suggestions?.hubs || [];
  }, [result]);

  const mapCenter = useMemo(() => {
    if (result?.query && Number.isFinite(result.query.lat) && Number.isFinite(result.query.lng)) {
      return { lat: result.query.lat, lng: result.query.lng };
    }
    const pLat = Number(latInput);
    const pLng = Number(lngInput);
    if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
      return { lat: pLat, lng: pLng };
    }
    return { lat: 10.8798, lng: 106.8115 };
  }, [result, latInput, lngInput]);

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <span className="badge">UC01</span>{' '}
          <span className="badge">Tìm kiếm Haversine</span>
          <h1>Tìm xe & Hub gần nhất</h1>
          <p className="muted">
            Chọn vị trí xuất phát trong ĐHQG-HCM hoặc nhập tọa độ để tìm các Hub có xe sẵn sàng đặt.
          </p>
        </div>
      </div>

      {/* Thong bao mang luoi dang bat (network_notices) */}
      {Array.isArray(result?.network_notices) && result.network_notices.length > 0 && (
        <div className="notices-stack">
          {result.network_notices.map((notice, idx) => (
            <div key={notice.id || idx} className="notice-banner">
              <strong>{notice.title || 'Thông báo mạng lưới'}:</strong>{' '}
              <span>{notice.message || notice.content || notice.body || ''}</span>
            </div>
          ))}
        </div>
      )}

      {/* Thanh bo loc tim kiem */}
      <div className="card">
        <div className="preset-bar">
          <span className="sim-label">Điểm xuất phát nhanh:</span>
          <div className="btn-group-wrap">
            {CAMPUS_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                className={`btn btn-xs ${
                  latInput === p.lat && lngInput === p.lng ? 'btn-primary' : 'btn-secondary'
                }`}
                onClick={() => handlePresetClick(p)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <form onSubmit={handleSubmit} className="search-filter-grid">
          <div className="form-field">
            <label htmlFor="search-lat">Vĩ độ (lat)</label>
            <input
              id="search-lat"
              type="text"
              value={latInput}
              onChange={(e) => setLatInput(e.target.value)}
              placeholder="10.8798"
            />
          </div>

          <div className="form-field">
            <label htmlFor="search-lng">Kinh độ (lng)</label>
            <input
              id="search-lng"
              type="text"
              value={lngInput}
              onChange={(e) => setLngInput(e.target.value)}
              placeholder="106.8115"
            />
          </div>

          <div className="form-field">
            <label htmlFor="search-type">Loại phương tiện</label>
            <select
              id="search-type"
              value={vehicleType}
              onChange={(e) => handleTypeChange(e.target.value)}
            >
              <option value="ALL">Tất cả xe điện</option>
              <option value="BIKE">Xe đạp điện (BIKE)</option>
              <option value="MOTORCYCLE">Xe máy điện (MOTORCYCLE)</option>
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="search-sort">Sắp xếp theo</label>
            <select
              id="search-sort"
              value={sortBy}
              onChange={(e) => handleSortChange(e.target.value)}
            >
              <option value="distance">Gần nhất → nhiều xe nhất</option>
              <option value="available">Nhiều xe sẵn sàng nhất</option>
              <option value="battery">Pin trung bình cao nhất</option>
            </select>
          </div>

          <div className="form-field search-submit-cell">
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? 'Đang tìm...' : 'Tìm Hub'}
            </button>
          </div>
        </form>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {/* Canh bao ngoai le UC01 khi khong co xe phu hop */}
      {result?.no_vehicles_available && (
        <div className="warn-banner" role="status">
          <div>
            <strong>Không tìm thấy xe phù hợp tại các Hub!</strong>
            <div style={{ marginTop: '0.2rem' }}>
              {result.expanded_suggestions?.message ||
                'Hệ thống đã ghi nhận nhu cầu chưa được đáp ứng và hiển thị các Hub gợi ý bên dưới.'}
            </div>
          </div>
        </div>
      )}

      {/* Khung ket qua: Ban do Leaflet + Danh sach Hub */}
      <div className="search-workspace">
        <HubMap
          center={mapCenter}
          hubs={displayedHubs}
          selectedHubId={selectedHubId}
          onSelectHub={handleSelectHub}
          onOpenHub={handleOpenHub}
          isSuggestionMode={Boolean(result?.no_vehicles_available)}
        />

        <div className="hub-results-column">
          <div className="hub-results-header">
            <h2>
              {result?.no_vehicles_available
                ? `Hub gợi ý mở rộng (${displayedHubs.length})`
                : `Hub có xe sẵn sàng (${displayedHubs.length})`}
            </h2>
          </div>

          {loading && !result ? (
            <div className="card">Đang tải danh sách Hub...</div>
          ) : displayedHubs.length === 0 ? (
            <div className="card empty-state">Chưa có dữ liệu Hub phù hợp.</div>
          ) : (
            <div className="hub-card-list">
              {displayedHubs.map((hub) => {
                const isSelected = hub.id === selectedHubId;
                return (
                  <article
                    key={hub.id}
                    className={`card hub-item-card ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => setSelectedHubId(hub.id)}
                  >
                    <div className="hub-item-top">
                      <div>
                        <span className="badge">{hub.code}</span>{' '}
                        <span className="hub-distance">{hub.distance_km.toFixed(2)} km</span>
                        <h3>{hub.name}</h3>
                      </div>
                      <span
                        className={`badge ${
                          hub.bookable_vehicles > 0 ? 'badge-success' : 'badge-warn'
                        }`}
                      >
                        {hub.bookable_vehicles} xe sẵn sàng
                      </span>
                    </div>

                    <div className="hub-metrics-row">
                      <span>
                        Xe đạp điện: <strong>{hub.bookable_bikes}</strong>
                      </span>
                      <span>
                        Xe máy điện: <strong>{hub.bookable_motorcycles}</strong>
                      </span>
                      <span>
                        Pin TB:{' '}
                        <strong>
                          {hub.avg_battery_pct !== null && hub.avg_battery_pct !== undefined
                            ? `${hub.avg_battery_pct}%`
                            : '—'}
                        </strong>
                      </span>
                      <span>
                        Ô đỗ trống: <strong>{hub.free_slots}</strong>
                      </span>
                    </div>

                    <div className="hub-item-actions" onClick={(e) => e.stopPropagation()}>
                      <Link to={`/student/hubs/${hub.id}`} className="btn btn-primary btn-sm">
                        Xem xe tại Hub
                      </Link>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}