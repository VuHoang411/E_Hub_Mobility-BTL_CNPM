import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

const DEFAULT_CENTER = [10.878, 106.806]; // Khu do thi DHQG-HCM

function escapeHtml(text) {
  const amp = '\u0026';
  return String(text ?? '')
    .replaceAll(amp, `${amp}amp;`)
    .replaceAll('<', `${amp}lt;`)
    .replaceAll('>', `${amp}gt;`)
    .replaceAll('"', `${amp}quot;`)
    .replaceAll("'", `${amp}#039;`);
}

function badgeToneFor(hub, isSuggestionMode) {
  if (hub.pinTone === 'crit') return 'is-crit';
  if (hub.pinTone === 'warn') return 'is-warn';
  if (hub.pinTone === 'ok') return 'is-ok';
  const count = Number(hub.bookable_vehicles ?? 0);
  if (count === 0) return 'is-empty';
  if (isSuggestionMode) return 'is-suggestion';
  return 'is-available';
}

function applySelection(markers, selectedId) {
  markers.forEach((marker, id) => {
    const pin = marker.getElement()?.querySelector('.leaflet-hub-pin');
    if (pin) pin.classList.toggle('is-selected', id === selectedId);
  });
}

export default function HubMap({
  center,
  hubs = [],
  selectedHubId = null,
  onSelectHub = null,
  onOpenHub = null,
  isSuggestionMode = false,
}) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const layerGroupRef = useRef(null);
  const markersByIdRef = useRef(new Map());
  const onSelectRef = useRef(onSelectHub);
  const onOpenRef = useRef(onOpenHub);
  const selectedIdRef = useRef(selectedHubId);
  const fittedKeyRef = useRef('');

  onSelectRef.current = onSelectHub;
  onOpenRef.current = onOpenHub;
  selectedIdRef.current = selectedHubId;

  const coordKey = `${center?.lat ?? ''},${center?.lng ?? ''}|${hubs
    .map((hub) => `${hub.id}:${hub.lat}:${hub.lng}`)
    .join(';')}`;
  const dataKey = `${isSuggestionMode ? 1 : 0}|${hubs
    .map(
      (hub) =>
        `${hub.id}|${hub.lat}|${hub.lng}|${hub.bookable_vehicles}|${hub.free_slots}|${hub.pinTone || ''}|${hub.distance_km ?? ''}|${hub.avg_battery_pct ?? ''}|${hub.name || ''}|${hub.code || ''}`
    )
    .join(';')}`;

  // Khoi tao ban do Leaflet 1 lan
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return undefined;

    const initialCenter =
      center && Number.isFinite(center.lat) && Number.isFinite(center.lng)
        ? [center.lat, center.lng]
        : DEFAULT_CENTER;

    const map = L.map(containerRef.current, {
      center: initialCenter,
      zoom: 15,
      zoomControl: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    const layerGroup = L.layerGroup().addTo(map);

    mapRef.current = map;
    layerGroupRef.current = layerGroup;

    const resizeTimer = setTimeout(() => {
      map.invalidateSize();
    }, 100);

    return () => {
      clearTimeout(resizeTimer);
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
      markersByIdRef.current.clear();
      fittedKeyRef.current = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ve lai marker chi khi du lieu hub that su doi, khong phu thuoc ham callback moi moi render
  useEffect(() => {
    const map = mapRef.current;
    const layerGroup = layerGroupRef.current;
    if (!map || !layerGroup) return;

    layerGroup.clearLayers();
    markersByIdRef.current.clear();

    const boundsPoints = [];

    if (center && Number.isFinite(center.lat) && Number.isFinite(center.lng)) {
      const userIcon = L.divIcon({
        className: 'leaflet-user-pin-wrapper',
        html: '<div class="leaflet-user-pin" title="Vị trí tìm kiếm"><span>Bạn</span></div>',
        iconSize: [38, 38],
        iconAnchor: [19, 19],
      });

      L.marker([center.lat, center.lng], { icon: userIcon })
        .bindPopup(
          `<div class="map-popup"><strong>Vị trí tìm kiếm của bạn</strong><div>(${center.lat.toFixed(4)}, ${center.lng.toFixed(4)})</div></div>`
        )
        .addTo(layerGroup);

      boundsPoints.push([center.lat, center.lng]);
    }

    hubs.forEach((hub) => {
      if (!Number.isFinite(hub.lat) || !Number.isFinite(hub.lng)) return;

      const count = Number(hub.bookable_vehicles ?? 0);
      const badgeTone = badgeToneFor(hub, isSuggestionMode);

      const hubIcon = L.divIcon({
        className: 'leaflet-hub-pin-wrapper',
        html: `<div class="leaflet-hub-pin ${badgeTone}">
          <span class="pin-code">${escapeHtml(hub.code)}</span>
          <span class="pin-count">${count} xe</span>
        </div>`,
        iconSize: [86, 42],
        iconAnchor: [43, 42],
      });

      const popupEl = document.createElement('div');
      popupEl.className = 'map-popup';
      popupEl.innerHTML = `
        <div class="map-popup-title">${escapeHtml(hub.name)}</div>
        <div class="map-popup-meta">Mã: <code>${escapeHtml(hub.code)}</code> • Cách ${Number(hub.distance_km ?? 0).toFixed(2)} km</div>
        <div class="map-popup-stats">
          <span>Xe sẵn sàng: <strong>${count}</strong></span>
          <span>Pin TB: <strong>${hub.avg_battery_pct !== null && hub.avg_battery_pct !== undefined ? `${hub.avg_battery_pct}%` : '—'}</strong></span>
          <span>Ô trống: <strong>${hub.free_slots ?? '—'}</strong></span>
        </div>
      `;

      if (typeof onOpenRef.current === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-primary btn-xs map-popup-btn';
        btn.textContent = 'Xem danh sách xe tại Hub →';
        btn.addEventListener('click', () => onOpenRef.current?.(hub.id));
        popupEl.appendChild(btn);
      }

      const marker = L.marker([hub.lat, hub.lng], { icon: hubIcon })
        .bindPopup(popupEl)
        .addTo(layerGroup);

      marker.on('click', () => {
        onSelectRef.current?.(hub.id);
      });

      markersByIdRef.current.set(hub.id, marker);
      boundsPoints.push([hub.lat, hub.lng]);
    });

    applySelection(markersByIdRef.current, selectedIdRef.current);

    if (fittedKeyRef.current !== coordKey) {
      fittedKeyRef.current = coordKey;
      if (boundsPoints.length > 1) {
        map.fitBounds(boundsPoints, { padding: [42, 42], maxZoom: 16 });
      } else if (boundsPoints.length === 1) {
        map.setView(boundsPoints[0], 15);
      }
    }
  }, [dataKey, coordKey]);

  // Khi click chon 1 Hub tu danh sach ben canh -> pan ban do va mo popup, khong ve lai marker
  useEffect(() => {
    const map = mapRef.current;
    applySelection(markersByIdRef.current, selectedHubId);
    if (!map || !selectedHubId) return;
    const marker = markersByIdRef.current.get(selectedHubId);
    if (marker) {
      map.panTo(marker.getLatLng());
      marker.openPopup();
    }
  }, [selectedHubId]);

  return (
    <div className="map-card">
      <div ref={containerRef} className="leaflet-map-box" aria-label="Bản đồ các Hub xe điện" />
      <div className="map-legend">
        <span className="legend-item">
          <span className="legend-dot dot-user" /> Vị trí của bạn
        </span>
        <span className="legend-item">
          <span className="legend-dot dot-ok" /> Hub có xe sẵn sàng
        </span>
        <span className="legend-item">
          <span className="legend-dot dot-warn" /> Hub gợi ý mở rộng
        </span>
        <span className="legend-item">
          <span className="legend-dot dot-empty" /> Hết xe phù hợp
        </span>
      </div>
    </div>
  );
}
