import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';
import ErrorBanner from '../components/ErrorBanner.jsx';
import { computeDisplayDate, getDemoNow, useAuth, useClock } from '../context/AuthContext.jsx';

const COMMAND_TYPES = [
  { code: 'UNLOCK', label: 'UNLOCK (Mở khóa xe)', deviceType: 'LOCK' },
  { code: 'LOCK', label: 'LOCK (Khóa xe)', deviceType: 'LOCK' },
  { code: 'CHECK_DOCK', label: 'CHECK_DOCK (Cảm biến ô đỗ)', deviceType: 'SLOT_SENSOR' },
  { code: 'CHECK_SAFETY', label: 'CHECK_SAFETY (Kiểm tra an toàn sạc)', deviceType: 'CHARGER' },
  { code: 'ENABLE_POWER', label: 'ENABLE_POWER (Cấp nguồn sạc)', deviceType: 'CHARGER' },
  { code: 'DISABLE_POWER', label: 'DISABLE_POWER (Ngắt nguồn sạc)', deviceType: 'CHARGER' },
  { code: 'LOCK_PORT', label: 'LOCK_PORT (Khóa cổng sạc)', deviceType: 'CHARGER' },
];

const SCENARIO_PLACEHOLDERS = [
  {
    code: 'train-arrival-300',
    title: 'Tàu đến ga (300 SV)',
    phase: 'Local demo',
    desc: 'Sinh yêu cầu đặt xe hàng loạt từ sinh viên ảo vào HUB_METRO.',
  },
  {
    code: 'hub-metro-empty',
    title: 'Hub Metro cạn xe',
    phase: 'Local demo',
    desc: 'Đưa tồn kho xe khả dụng tại Ga Metro ĐHQG về sát ngưỡng cạn.',
  },
  {
    code: 'hub-ktx-full',
    title: 'Hub KTX đầy chỗ',
    phase: 'Local demo',
    desc: 'Đẩy tỷ lệ lấp đầy ô đỗ tại KTX vượt ngưỡng cảnh báo > 90%.',
  },
  {
    code: 'concurrent-20-same-vehicle',
    title: 'Tải đồng thời: 20 request cùng 1 xe',
    phase: 'P1.2',
    desc: 'Bắn đồng thời 20 yêu cầu đặt cùng 1 xe — kỳ vọng đúng 1 thành công, 19 trả 409.',
  },
];

function formatDateTimeVn(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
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

function toVietnamLocalInput(date) {
  if (!date || Number.isNaN(date.getTime())) return '2026-12-14T07:15';
  const shifted = new Date(date.getTime() + 7 * 3600 * 1000);
  return shifted.toISOString().slice(0, 16);
}

function statusBadgeClass(status) {
  switch (status) {
    case 'ACKED':
    case 'GOOD':
    case 'ACTIVE':
    case 'FREE':
      return 'badge badge-success';
    case 'FAILED':
    case 'TIMEOUT':
    case 'FAULTY':
    case 'HIGH':
      return 'badge badge-danger';
    case 'PENDING':
    case 'NEEDS_CHECK':
    case 'NORMAL':
      return 'badge badge-warn';
    default:
      return 'badge';
  }
}


function businessNowIso() {
  const now = getDemoNow();
  return now ? now.toISOString() : undefined;
}

function businessNowMs() {
  const now = getDemoNow();
  return now ? now.getTime() : Date.now();
}

function BusinessClockText() {
  const { clockAnchor } = useClock();
  const [now, setNow] = useState(null);
  useEffect(() => {
    if (!clockAnchor) {
      setNow(null);
      return undefined;
    }
    const tick = () => setNow(computeDisplayDate(clockAnchor));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [clockAnchor]);
  return <strong>{formatDateTimeVn(now ? now.toISOString() : null)}</strong>;
}

export default function SimulatorPage() {
  const { syncClock, refreshSession, refreshNotifications } = useAuth();
  const { speed: clockSpeed } = useClock();

  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState(null);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const [vdConfig, setVdConfig] = useState(null);
  const [catalog, setCatalog] = useState({ hubs: [], slots: [], vehicles: [], chargers: [] });
  const [recentCommands, setRecentCommands] = useState([]);
  const [recentCameraEvents, setRecentCameraEvents] = useState([]);

  // --- Form states: Dong ho ---
  const [clockInput, setClockInput] = useState('2026-12-14T07:15');
  const [clockInputTouched, setClockInputTouched] = useState(false);

  // --- Form states: Virtual Device ---
  const [ackDelayInput, setAckDelayInput] = useState('400');
  const [timeoutInput, setTimeoutInput] = useState('10000');
  const [testCmdType, setTestCmdType] = useState('UNLOCK');
  const [testTargetId, setTestTargetId] = useState('');

  // --- Form states: Telemetry ---
  const [telSourceType, setTelSourceType] = useState('VEHICLE');
  const [telSourceId, setTelSourceId] = useState('');
  const [telBattery, setTelBattery] = useState('72');
  const [telLat, setTelLat] = useState('10.8798');
  const [telLng, setTelLng] = useState('106.8115');
  const [telSpeed, setTelSpeed] = useState('0');
  const [telTemp, setTelTemp] = useState('34');
  const [telOccupied, setTelOccupied] = useState(false);

  // --- Form states: Camera AI ---
  const [camHubId, setCamHubId] = useState('');
  const [camSlotId, setCamSlotId] = useState('');
  const [camViolationType, setCamViolationType] = useState('WRONG_PARKING');
  const [camConfidence, setCamConfidence] = useState('0.91');
  const [camNote, setCamNote] = useState('');

  // --- Form states: Su co ---
  const [faultVehicleId, setFaultVehicleId] = useState('');
  const [faultHealth, setFaultHealth] = useState('FAULTY');
  const [faultNote, setFaultNote] = useState('');
  const [overheatChargerId, setOverheatChargerId] = useState('');
  const [overheatTemp, setOverheatTemp] = useState('78');

  // --- Xac nhan Reset ve seed ---
  const [confirmReset, setConfirmReset] = useState(false);

  const loadState = useCallback(
    async ({ silent = false } = {}) => {
      if (!silent) setLoading(true);
      try {
        const data = await api.getSimulatorState();
        if (data.clock) {
          syncClock(data.clock);
          if (!clockInputTouched) {
            setClockInput(toVietnamLocalInput(new Date(data.clock.now)));
          }
        }
        if (data.virtual_device) {
          setVdConfig(data.virtual_device);
          setAckDelayInput(String(data.virtual_device.ack_delay_ms));
          setTimeoutInput(String(data.virtual_device.timeout_ms));
        }
        const nextCatalog = data.catalog || { hubs: [], slots: [], vehicles: [], chargers: [] };
        setCatalog(nextCatalog);
        setRecentCommands(Array.isArray(data.recent_commands) ? data.recent_commands : []);
        setRecentCameraEvents(Array.isArray(data.recent_camera_events) ? data.recent_camera_events : []);

        // Khoi tao gia tri mac dinh cho cac dropdown neu chua co hoac sau reset seed
        setCamHubId((prev) =>
          nextCatalog.hubs.some((h) => h.id === prev) ? prev : nextCatalog.hubs[0]?.id || ''
        );
        setFaultVehicleId((prev) =>
          nextCatalog.vehicles.some((v) => v.id === prev) ? prev : nextCatalog.vehicles[0]?.id || ''
        );
        setOverheatChargerId((prev) =>
          nextCatalog.chargers.some((c) => c.id === prev) ? prev : nextCatalog.chargers[0]?.id || ''
        );
      } catch (err) {
        setError(err);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [syncClock, clockInputTouched]
  );

  useEffect(() => {
    loadState();
  }, [loadState]);

  // Danh sach doi tuong phu hop voi loai lenh test trong khu Virtual Device
  const selectedCommandMeta = useMemo(
    () => COMMAND_TYPES.find((c) => c.code === testCmdType) || COMMAND_TYPES[0],
    [testCmdType]
  );

  const testTargets = useMemo(() => {
    if (selectedCommandMeta.deviceType === 'LOCK') return catalog.vehicles;
    if (selectedCommandMeta.deviceType === 'SLOT_SENSOR') return catalog.slots;
    return catalog.chargers;
  }, [selectedCommandMeta, catalog]);

  useEffect(() => {
    if (!testTargets.some((t) => t.id === testTargetId)) {
      setTestTargetId(testTargets[0]?.id || '');
    }
  }, [testTargets, testTargetId]);

  // Danh sach doi tuong phu hop voi loai nguon telemetry
  const telemetryTargets = useMemo(() => {
    if (telSourceType === 'VEHICLE') return catalog.vehicles;
    if (telSourceType === 'SLOT') return catalog.slots;
    return catalog.chargers;
  }, [telSourceType, catalog]);

  useEffect(() => {
    if (!telemetryTargets.some((t) => t.id === telSourceId)) {
      setTelSourceId(telemetryTargets[0]?.id || '');
    }
  }, [telemetryTargets, telSourceId]);

  // Danh sach o do loc theo Hub dang chon trong khu Camera AI
  const slotsOfSelectedHub = useMemo(
    () => catalog.slots.filter((s) => s.hub_id === camHubId),
    [catalog.slots, camHubId]
  );

  useEffect(() => {
    if (camSlotId && !slotsOfSelectedHub.some((s) => s.id === camSlotId)) {
      setCamSlotId('');
    }
  }, [slotsOfSelectedHub, camSlotId]);

  const runAction = async (key, fn, successMessageFn) => {
    setError(null);
    setFeedback(null);
    setBusyKey(key);
    try {
      const result = await fn();
      if (successMessageFn) {
        setFeedback(successMessageFn(result));
      }
      return result;
    } catch (err) {
      setError(err);
      return null;
    } finally {
      setBusyKey(null);
    }
  };

  // --- Handlers: Dong ho (§9) ---
  const handleSetSpeed = (speed) =>
    runAction(
      `clock-speed-${speed}`,
      async () => {
        const res = await api.setClockSpeed(speed);
        syncClock(res.clock);
        return res;
      },
      (res) => `Đã đổi tốc độ đồng hồ demo sang ${res.clock.speed}x.`
    );

  const handleAdvanceClock = (minutes) =>
    runAction(
      `clock-adv-${minutes}`,
      async () => {
        const res = await api.advanceClock(minutes);
        syncClock(res.clock);
        setClockInput(toVietnamLocalInput(new Date(res.clock.now)));
        return res;
      },
      (res) => `Đã nhảy đồng hồ +${minutes} phút → ${formatDateTimeVn(res.clock.now)}.`
    );

  const handleSetClockTime = (e) => {
    e.preventDefault();
    const isoVn = `${clockInput}:00+07:00`;
    runAction(
      'clock-time',
      async () => {
        const res = await api.setClockTime(isoVn);
        syncClock(res.clock);
        setClockInputTouched(false);
        return res;
      },
      (res) => `Đã đặt đồng hồ demo về ${formatDateTimeVn(res.clock.now)}.`
    );
  };

  // --- Handlers: Virtual Device (§9) ---
  const handlePatchVirtualDevice = (patch, label) =>
    runAction(
      `vd-${label}`,
      async () => {
        const res = await api.updateVirtualDevice(patch);
        setVdConfig(res.virtual_device);
        setAckDelayInput(String(res.virtual_device.ack_delay_ms));
        setTimeoutInput(String(res.virtual_device.timeout_ms));
        return res;
      },
      () => `Đã cập nhật cấu hình Virtual Device (${label}).`
    );

  const handleSaveDelayAndTimeout = (e) => {
    e.preventDefault();
    handlePatchVirtualDevice(
      {
        ack_delay_ms: Number(ackDelayInput),
        timeout_ms: Number(timeoutInput),
      },
      'độ trễ ACK & timeout'
    );
  };

  const handleToggleCommandFail = (cmdCode) => {
    if (!vdConfig) return;
    const nextVal = !vdConfig.fail_commands?.[cmdCode];
    handlePatchVirtualDevice(
      { fail_commands: { [cmdCode]: nextVal } },
      `giả lập lỗi ${cmdCode}: ${nextVal ? 'BẬT' : 'TẮT'}`
    );
  };

  const handleTestCommand = (e) => {
    e.preventDefault();
    runAction(
      'vd-test-cmd',
      async () => {
        const res = await api.testDeviceCommand({
          device_type: selectedCommandMeta.deviceType,
          target_id: testTargetId,
          command: testCmdType,
        });
        await loadState({ silent: true });
        return res;
      },
      (res) =>
        `Lệnh ${res.command.command} kết thúc với trạng thái ${res.command.status}` +
        (res.command.payload?.reason ? ` (${res.command.payload.reason})` : '.')
    );
  };

  const handleManualAck = (commandId, result) =>
    runAction(
      `ack-${commandId}-${result}`,
      async () => {
        const res = await api.ackDeviceCommand(commandId, {
          result,
          reason: result === 'FAILED' ? 'MANUAL_SIMULATOR_FAIL' : null,
          payload: { manual_ack: true },
        });
        await loadState({ silent: true });
        return res;
      },
      (res) => `Đã gửi ${res.command.status} qua POST /api/device-commands/${commandId}/ack.`
    );

  // --- Handlers: Telemetry (§9 — goi thang POST /api/telemetry/ingest) ---
  const handleSendManualTelemetry = (e) => {
    e.preventDefault();
    const payload = {
      source_type: telSourceType,
      source_id: telSourceId,
      sensor_ts: businessNowIso(),
      operational: true,
      source_priority: 1,
    };
    if (telSourceType === 'VEHICLE') {
      payload.battery_pct = Number(telBattery);
      payload.lat = Number(telLat);
      payload.lng = Number(telLng);
      payload.speed_kmh = Number(telSpeed);
    } else if (telSourceType === 'CHARGER') {
      payload.temperature_c = Number(telTemp);
      payload.occupied = Boolean(telOccupied);
    } else {
      payload.occupied = Boolean(telOccupied);
    }

    runAction(
      'tel-manual',
      () => api.ingestTelemetry(payload),
      (res) =>
        res.accepted
          ? `POST /api/telemetry/ingest thành công (seq=${res.latest?.seq}, log=${res.log_id}).`
          : `Bản tin bị bỏ qua (${res.ignored_reason}), vẫn ghi log=${res.log_id}.`
    );
  };

  const handleSignalLost = () =>
    runAction(
      'tel-lost',
      () =>
        api.ingestTelemetry({
          source_type: telSourceType,
          source_id: telSourceId,
          sensor_ts: businessNowIso(),
          operational: false,
          speed_kmh: telSourceType === 'VEHICLE' ? 0 : undefined,
          source_priority: 2,
        }),
      (res) =>
        `Đã bơm mất tín hiệu (operational=false) cho ${telSourceType} qua POST /api/telemetry/ingest (accepted=${res.accepted}).`
    );

  const handleTelemetryAnomaly = (mode) => {
    const baseNowMs = businessNowMs();
    let payload;
    let desc;
    if (mode === 'STALE') {
      payload = {
        source_type: telSourceType,
        source_id: telSourceId,
        sensor_ts: new Date(baseNowMs - 10 * 60 * 1000).toISOString(),
        battery_pct: telSourceType === 'VEHICLE' ? 55 : undefined,
        operational: true,
      };
      desc = 'bản tin cũ (sensor_ts lùi 10 phút)';
    } else if (mode === 'DUPLICATE') {
      payload = {
        source_type: telSourceType,
        source_id: telSourceId,
        seq: 1,
        sensor_ts: new Date(baseNowMs).toISOString(),
        battery_pct: telSourceType === 'VEHICLE' ? 60 : undefined,
        operational: true,
      };
      desc = 'bản tin trùng seq=1';
    } else {
      payload = {
        source_type: 'VEHICLE',
        source_id: catalog.vehicles[0]?.id || telSourceId,
        sensor_ts: new Date(baseNowMs).toISOString(),
        battery_pct: 150,
      };
      desc = 'bản tin sai giá trị (battery_pct=150)';
    }

    runAction(
      `tel-${mode}`,
      () => api.ingestTelemetry(payload),
      (res) =>
        res.accepted
          ? `Đã gửi ${desc}: hệ thống chấp nhận (seq=${res.latest?.seq}).`
          : `Đã gửi ${desc}: hệ thống tự chặn ghi đè (${res.ignored_reason}).`
    );
  };

  // --- Handlers: Camera AI (§9 — goi thang POST /api/camera-events/ingest) ---
  const handleCreateCameraEvent = (e) => {
    e.preventDefault();
    runAction(
      'cam-create',
      async () => {
        const res = await api.ingestCameraEvent({
          hub_id: camHubId,
          slot_id: camSlotId || null,
          violation_type: camViolationType,
          confidence: Number(camConfidence),
          note: camNote.trim() || null,
        });
        await loadState({ silent: true });
        return res;
      },
      (res) =>
        res.deduplicated
          ? `Sự kiện trùng trong cửa sổ dedup (giữ nguyên event #${res.event.id.slice(0, 8)}).`
          : `Đã tạo sự kiện Camera AI (status=${res.event.status}, priority=${res.event.priority}, confidence=${res.event.confidence}).`
    );
  };

  // --- Handlers: Su co (§9) ---
  const handleInjectVehicleFault = (e) => {
    e.preventDefault();
    runAction(
      'fault-vehicle',
      async () => {
        const res = await api.injectVehicleFault({
          vehicle_id: faultVehicleId,
          health: faultHealth,
          note: faultNote.trim() || null,
        });
        await loadState({ silent: true });
        return res;
      },
      (res) =>
        `Đã cập nhật xe ${res.vehicle.code}: health=${res.vehicle.health}, status=${res.vehicle.status}` +
        (res.in_use_preserved ? ' (đang IN_USE nên giữ nguyên status).' : '.')
    );
  };

  const handleInjectChargerOverheat = (e) => {
    e.preventDefault();
    runAction(
      'fault-charger',
      async () => {
        const res = await api.injectChargerOverheat({
          charger_id: overheatChargerId,
          temperature_c: Number(overheatTemp),
        });
        await loadState({ silent: true });
        return res;
      },
      (res) =>
        `Đã bơm sự cố cổng sạc quá nhiệt (${overheatTemp}°C) qua POST /api/telemetry/ingest (accepted=${res.accepted}).`
    );
  };

  // --- Handlers: Kịch bản demo local ---
  const handleScenarioClick = (scenarioCode) =>
    runAction(`scenario-${scenarioCode}`, () => api.runSimulatorScenario(scenarioCode));

  // --- Handlers: Reset ve seed (§9) ---
  const handleResetSeed = () =>
    runAction(
      'reset-seed',
      async () => {
        const res = await api.resetToSeed();
        setConfirmReset(false);
        setClockInputTouched(false);
        if (res.clock) {
          syncClock(res.clock);
        }
        await refreshSession();
        await refreshNotifications();
        await loadState({ silent: true });
        return res;
      },
      (res) =>
        `Đã reset toàn bộ dữ liệu về trạng thái seed gốc (6 Hub, 68 xe, 14 ngày lịch sử). Giờ demo: ${formatDateTimeVn(res.clock?.now)}.`
    );

  if (loading && !vdConfig) {
    return (
      <section className="page-section">
        <div className="card">Đang tải bảng điều khiển Simulator Console...</div>
      </section>
    );
  }

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <span className="badge">§9 Simulator Console</span>{' '}
          <span className="badge">Quyền USE_SIMULATOR</span>
          <h1>Simulator Console</h1>
          <p className="muted">
            Điều khiển đồng hồ demo, Virtual Device, Telemetry, Camera AI, bơm sự cố và dữ liệu seed. Mọi tác vụ đều gọi đúng API thật.
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={Boolean(busyKey)}
            onClick={() => loadState({ silent: false })}
          >
            Làm mới dữ liệu
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {feedback && (
        <div className="success-banner" role="status">
          <span>{feedback}</span>
          <button
            type="button"
            className="banner-dismiss-btn"
            onClick={() => setFeedback(null)}
            aria-label="Đóng thông báo"
          >
            ×
          </button>
        </div>
      )}

      <div className="sim-grid">
        {/* 1. KHU DONG HO */}
        <article className="card sim-card">
          <div className="sim-card-header">
            <h2>1. Đồng hồ Demo</h2>
            <span className="badge">{clockSpeed}x</span>
          </div>
          <p className="muted">
            Giờ nghiệp vụ hiện tại: <BusinessClockText />
          </p>

          <div className="sim-row">
            <span className="sim-label">Tốc độ:</span>
            <div className="btn-group">
              {[1, 10, 60].map((sp) => (
                <button
                  key={sp}
                  type="button"
                  className={`btn btn-sm ${clockSpeed === sp ? 'btn-primary' : 'btn-secondary'}`}
                  disabled={Boolean(busyKey)}
                  onClick={() => handleSetSpeed(sp)}
                >
                  {sp}x
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={Boolean(busyKey)}
              onClick={() => handleAdvanceClock(15)}
            >
              Nhảy +15 phút
            </button>
          </div>

          <form onSubmit={handleSetClockTime} className="sim-inline-form">
            <div className="form-field">
              <label htmlFor="clock-time-input">Đặt giờ demo (GMT+7)</label>
              <input
                id="clock-time-input"
                type="datetime-local"
                value={clockInput}
                onChange={(e) => {
                  setClockInput(e.target.value);
                  setClockInputTouched(true);
                }}
                required
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={busyKey === 'clock-time'}
            >
              Đặt giờ
            </button>
          </form>
        </article>

        {/* 2. KHU VIRTUAL DEVICE */}
        <article className="card sim-card sim-card-wide">
          <div className="sim-card-header">
            <h2>2. Virtual Device (ACK/FAIL/TIMEOUT)</h2>
            <span className={statusBadgeClass(vdConfig?.enabled ? 'ACTIVE' : 'FAULTY')}>
              {vdConfig?.enabled ? 'Đang bật' : 'Đang tắt (sẽ TIMEOUT)'}
            </span>
          </div>

          <div className="sim-switch-row">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={Boolean(vdConfig?.enabled)}
                disabled={Boolean(busyKey)}
                onChange={(e) =>
                  handlePatchVirtualDevice({ enabled: e.target.checked }, 'bật/tắt Virtual Device')
                }
              />
              <span>Tự động phản hồi lệnh PENDING (tắt để kiểm thử TIMEOUT 10s)</span>
            </label>

            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={Boolean(vdConfig?.wrong_dock_position)}
                disabled={Boolean(busyKey)}
                onChange={(e) =>
                  handlePatchVirtualDevice(
                    { wrong_dock_position: e.target.checked },
                    'ô đỗ báo sai vị trí'
                  )
                }
              />
              <span>Ô đỗ báo sai vị trí (CHECK_DOCK → FAILED)</span>
            </label>
          </div>

          <form onSubmit={handleSaveDelayAndTimeout} className="sim-inline-form">
            <div className="form-field">
              <label htmlFor="ack-delay">Độ trễ ACK (ms)</label>
              <input
                id="ack-delay"
                type="number"
                min="0"
                max="15000"
                step="50"
                value={ackDelayInput}
                onChange={(e) => setAckDelayInput(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label htmlFor="timeout-ms">Timeout lệnh (ms)</label>
              <input
                id="timeout-ms"
                type="number"
                min="1000"
                max="60000"
                step="500"
                value={timeoutInput}
                onChange={(e) => setTimeoutInput(e.target.value)}
                required
              />
            </div>
            <button type="submit" className="btn btn-secondary btn-sm" disabled={Boolean(busyKey)}>
              Lưu độ trễ
            </button>
          </form>

          <div className="sim-subblock">
            <div className="sim-label">Giả lập lỗi thiết bị theo từng loại lệnh:</div>
            <div className="sim-toggle-grid">
              {COMMAND_TYPES.map((item) => {
                const isFail = Boolean(vdConfig?.fail_commands?.[item.code]);
                return (
                  <label
                    key={item.code}
                    className={`toggle-chip ${isFail ? 'is-danger' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={isFail}
                      disabled={Boolean(busyKey)}
                      onChange={() => handleToggleCommandFail(item.code)}
                    />
                    <span>{item.code}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <form onSubmit={handleTestCommand} className="sim-subblock sim-inline-form">
            <div className="form-field">
              <label htmlFor="test-cmd-type">Thử gửi lệnh thật (awaitCommand)</label>
              <select
                id="test-cmd-type"
                value={testCmdType}
                onChange={(e) => setTestCmdType(e.target.value)}
              >
                {COMMAND_TYPES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label htmlFor="test-target">Đối tượng ({selectedCommandMeta.deviceType})</label>
              <select
                id="test-target"
                value={testTargetId}
                onChange={(e) => setTestTargetId(e.target.value)}
              >
                {testTargets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.code}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={Boolean(busyKey) || !testTargetId}
            >
              {busyKey === 'vd-test-cmd' ? 'Đang chờ ACK...' : 'Gửi lệnh thử'}
            </button>
          </form>
        </article>

        {/* 3. KHU TELEMETRY */}
        <article className="card sim-card">
          <div className="sim-card-header">
            <h2>3. Telemetry (POST /api/telemetry/ingest)</h2>
            <span className={statusBadgeClass(vdConfig?.auto_telemetry_enabled ? 'ACTIVE' : 'NORMAL')}>
              Auto: {vdConfig?.auto_telemetry_enabled ? 'BẬT' : 'TẮT'}
            </span>
          </div>

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={Boolean(vdConfig?.auto_telemetry_enabled)}
              disabled={Boolean(busyKey)}
              onChange={(e) =>
                handlePatchVirtualDevice(
                  { auto_telemetry_enabled: e.target.checked },
                  'tự động phát telemetry'
                )
              }
            />
            <span>Tự động phát telemetry định kỳ (mỗi 15 giây)</span>
          </label>

          <form onSubmit={handleSendManualTelemetry} className="sim-form-stack">
            <div className="sim-two-col">
              <div className="form-field">
                <label htmlFor="tel-source-type">Loại nguồn</label>
                <select
                  id="tel-source-type"
                  value={telSourceType}
                  onChange={(e) => setTelSourceType(e.target.value)}
                >
                  <option value="VEHICLE">VEHICLE (Xe)</option>
                  <option value="CHARGER">CHARGER (Cổng sạc)</option>
                  <option value="SLOT">SLOT (Ô đỗ)</option>
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="tel-source-id">Mã thiết bị</label>
                <select
                  id="tel-source-id"
                  value={telSourceId}
                  onChange={(e) => setTelSourceId(e.target.value)}
                >
                  {telemetryTargets.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.code}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {telSourceType === 'VEHICLE' && (
              <div className="sim-two-col">
                <div className="form-field">
                  <label htmlFor="tel-battery">Pin (%)</label>
                  <input
                    id="tel-battery"
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    value={telBattery}
                    onChange={(e) => setTelBattery(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="tel-speed">Tốc độ (km/h)</label>
                  <input
                    id="tel-speed"
                    type="number"
                    min="0"
                    max="80"
                    step="1"
                    value={telSpeed}
                    onChange={(e) => setTelSpeed(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="tel-lat">Vĩ độ (lat)</label>
                  <input
                    id="tel-lat"
                    type="number"
                    step="0.0001"
                    value={telLat}
                    onChange={(e) => setTelLat(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="tel-lng">Kinh độ (lng)</label>
                  <input
                    id="tel-lng"
                    type="number"
                    step="0.0001"
                    value={telLng}
                    onChange={(e) => setTelLng(e.target.value)}
                  />
                </div>
              </div>
            )}

            {telSourceType === 'CHARGER' && (
              <div className="sim-two-col">
                <div className="form-field">
                  <label htmlFor="tel-temp">Nhiệt độ (°C)</label>
                  <input
                    id="tel-temp"
                    type="number"
                    step="0.5"
                    value={telTemp}
                    onChange={(e) => setTelTemp(e.target.value)}
                  />
                </div>
                <label className="checkbox-label" style={{ alignSelf: 'end', paddingBottom: '0.45rem' }}>
                  <input
                    type="checkbox"
                    checked={telOccupied}
                    onChange={(e) => setTelOccupied(e.target.checked)}
                  />
                  <span>Đang có xe cắm sạc</span>
                </label>
              </div>
            )}

            {telSourceType === 'SLOT' && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={telOccupied}
                  onChange={(e) => setTelOccupied(e.target.checked)}
                />
                <span>Cảm biến báo ô đỗ đang có xe (occupied=true)</span>
              </label>
            )}

            <div className="btn-group-wrap">
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={Boolean(busyKey) || !telSourceId}
              >
                Bơm bản tin tay
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={Boolean(busyKey) || !telSourceId}
                onClick={handleSignalLost}
              >
                Mất tín hiệu đối tượng này
              </button>
            </div>
          </form>

          <div className="sim-subblock">
            <div className="sim-label">Kiểm thử lọc bản tin bất thường:</div>
            <div className="btn-group-wrap">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={Boolean(busyKey) || !telSourceId}
                onClick={() => handleTelemetryAnomaly('STALE')}
              >
                Gửi bản tin cũ (-10p)
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={Boolean(busyKey) || !telSourceId}
                onClick={() => handleTelemetryAnomaly('DUPLICATE')}
              >
                Gửi bản tin trùng (seq=1)
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={Boolean(busyKey)}
                onClick={() => handleTelemetryAnomaly('INVALID')}
              >
                Gửi giá trị sai (pin=150%)
              </button>
            </div>
          </div>
        </article>

        {/* 4. KHU CAMERA AI */}
        <article className="card sim-card">
          <div className="sim-card-header">
            <h2>4. Camera AI (POST /api/camera-events/ingest)</h2>
          </div>
          <p className="muted">
            Ngưỡng §6: {'<0.60'}chỉ ghi log; 0.60–0.84 hàng đợi thường; ≥0.85 hàng đợi ưu tiên cao.
          </p>

          <form onSubmit={handleCreateCameraEvent} className="sim-form-stack">
            <div className="sim-two-col">
              <div className="form-field">
                <label htmlFor="cam-hub">Hub</label>
                <select
                  id="cam-hub"
                  value={camHubId}
                  onChange={(e) => setCamHubId(e.target.value)}
                >
                  {catalog.hubs.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.code} — {h.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="cam-slot">Ô đỗ (tùy chọn)</label>
                <select
                  id="cam-slot"
                  value={camSlotId}
                  onChange={(e) => setCamSlotId(e.target.value)}
                >
                  <option value="">Toàn khu Hub</option>
                  {slotsOfSelectedHub.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} ({s.status})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="sim-two-col">
              <div className="form-field">
                <label htmlFor="cam-type">Loại vi phạm</label>
                <select
                  id="cam-type"
                  value={camViolationType}
                  onChange={(e) => setCamViolationType(e.target.value)}
                >
                  <option value="WRONG_PARKING">WRONG_PARKING (Đỗ sai ô)</option>
                  <option value="OUT_OF_BAY">OUT_OF_BAY (Đỗ lấn vạch)</option>
                  <option value="BLOCKING_CHARGER">BLOCKING_CHARGER (Chắn cổng sạc)</option>
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="cam-conf">Độ tin cậy (0.00 – 1.00)</label>
                <input
                  id="cam-conf"
                  type="number"
                  min="0"
                  max="1"
                  step="0.01"
                  value={camConfidence}
                  onChange={(e) => setCamConfidence(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="btn-group-wrap">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setCamConfidence('0.45')}
              >
                Thấp (0.45)
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setCamConfidence('0.74')}
              >
                Trung bình (0.74)
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setCamConfidence('0.92')}
              >
                Cao (0.92)
              </button>
            </div>

            <div className="form-field">
              <label htmlFor="cam-note">Ghi chú</label>
              <input
                id="cam-note"
                type="text"
                value={camNote}
                onChange={(e) => setCamNote(e.target.value)}
                placeholder="Ví dụ: Xe đỗ lệch vạch 40cm"
              />
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={Boolean(busyKey) || !camHubId}
            >
              Tạo sự kiện nghi vấn Camera AI
            </button>
          </form>
        </article>

        {/* 5. KHU SU CO */}
        <article className="card sim-card">
          <div className="sim-card-header">
            <h2>5. Bơm sự cố xe & cổng sạc</h2>
          </div>

          <form onSubmit={handleInjectVehicleFault} className="sim-form-stack">
            <div className="sim-label">Bơm lỗi kỹ thuật xe (chỉ đổi health, giữ nguyên status nếu IN_USE):</div>
            <div className="sim-two-col">
              <div className="form-field">
                <label htmlFor="fault-veh">Chọn xe</label>
                <select
                  id="fault-veh"
                  value={faultVehicleId}
                  onChange={(e) => setFaultVehicleId(e.target.value)}
                >
                  {catalog.vehicles.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.code} ({v.status} / {v.health})
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="fault-health">Tình trạng kỹ thuật</label>
                <select
                  id="fault-health"
                  value={faultHealth}
                  onChange={(e) => setFaultHealth(e.target.value)}
                >
                  <option value="FAULTY">FAULTY (Hỏng)</option>
                  <option value="NEEDS_CHECK">NEEDS_CHECK (Cần kiểm tra)</option>
                  <option value="GOOD">GOOD (Khôi phục tốt)</option>
                </select>
              </div>
            </div>
            <div className="form-field">
              <label htmlFor="fault-note">Mô tả lỗi</label>
              <input
                id="fault-note"
                type="text"
                value={faultNote}
                onChange={(e) => setFaultNote(e.target.value)}
                placeholder="Ví dụ: Phanh sau kẹt / hỏng khóa điện tử"
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={Boolean(busyKey) || !faultVehicleId}
            >
              Cập nhật tình trạng xe
            </button>
          </form>

          <hr className="divider" />

          <form onSubmit={handleInjectChargerOverheat} className="sim-form-stack">
            <div className="sim-label">Cổng sạc quá nhiệt (gửi qua telemetry ingest):</div>
            <div className="sim-two-col">
              <div className="form-field">
                <label htmlFor="overheat-charger">Chọn cổng sạc</label>
                <select
                  id="overheat-charger"
                  value={overheatChargerId}
                  onChange={(e) => setOverheatChargerId(e.target.value)}
                >
                  {catalog.chargers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} ({c.power_kw} kW, {c.status})
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="overheat-temp">Nhiệt độ (°C)</label>
                <input
                  id="overheat-temp"
                  type="number"
                  min="40"
                  max="150"
                  value={overheatTemp}
                  onChange={(e) => setOverheatTemp(e.target.value)}
                  required
                />
              </div>
            </div>
            <button
              type="submit"
              className="btn btn-secondary btn-sm"
              disabled={Boolean(busyKey) || !overheatChargerId}
            >
              Bơm sự cố quá nhiệt cổng sạc
            </button>
          </form>
        </article>

        {/* 6. KHU KICH BAN DEMO */}
        <article className="card sim-card">
          <div className="sim-card-header">
            <h2>6. Kịch bản tải & cao điểm</h2>
            <span className="badge">Local demo</span>
          </div>
          <p className="muted">
            Kịch bản chạy trên dữ liệu demo trong bộ nhớ: đặt xe đồng thời, nhu cầu tàu đến, Metro cạn xe và KTX gần đầy.
          </p>

          <div className="scenario-list">
            {SCENARIO_PLACEHOLDERS.map((sc) => (
              <div key={sc.code} className="scenario-item">
                <div>
                  <strong>{sc.title}</strong>{' '}
                  <span className="badge">{sc.phase}</span>
                  <div className="muted" style={{ fontSize: '0.82rem' }}>
                    {sc.desc}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={Boolean(busyKey)}
                  onClick={() => handleScenarioClick(sc.code)}
                >
                  Chạy thử
                </button>
              </div>
            ))}
          </div>
        </article>

        {/* 7. KHU DU LIEU: RESET VE SEED */}
        <article className="card sim-card sim-card-danger">
          <div className="sim-card-header">
            <h2>7. Dữ liệu Demo</h2>
            <span className="badge badge-danger">Thao tác mạnh</span>
          </div>
          <p className="muted">
            Khôi phục dữ liệu local demo về trạng thái seed (6 Hub, xe chia sẻ/cá nhân) và cấp lại phiên đăng nhập hiện tại.
          </p>

          {!confirmReset ? (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={Boolean(busyKey)}
              onClick={() => setConfirmReset(true)}
            >
              Reset về seed
            </button>
          ) : (
            <div className="confirm-box">
              <strong>Xác nhận xóa dữ liệu đang chạy và nạp lại seed gốc?</strong>
              <div className="btn-group">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busyKey === 'reset-seed'}
                  onClick={handleResetSeed}
                >
                  {busyKey === 'reset-seed' ? 'Đang reset seed...' : 'Xác nhận Reset'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyKey === 'reset-seed'}
                  onClick={() => setConfirmReset(false)}
                >
                  Hủy
                </button>
              </div>
            </div>
          )}
        </article>
      </div>

      {/* BANG THEO DOI LENH THIET BI & CAMERA GAN DAY */}
      <div className="sim-tables-grid">
        <article className="card">
          <div className="sim-card-header">
            <h2>Lệnh thiết bị gần đây (device_commands)</h2>
            <span className="muted">{recentCommands.length} bản ghi</span>
          </div>

          {recentCommands.length === 0 ? (
            <div className="empty-state">Chưa có lệnh thiết bị nào. Hãy bấm “Gửi lệnh thử” ở Khu 2.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Lệnh</th>
                    <th>Thiết bị</th>
                    <th>Trạng thái</th>
                    <th>Thời gian gửi</th>
                    <th>Chi tiết / Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {recentCommands.map((cmd) => (
                    <tr key={cmd.id}>
                      <td>
                        <strong>{cmd.command}</strong>
                      </td>
                      <td>
                        <code>{cmd.device_type}</code>
                      </td>
                      <td>
                        <span className={statusBadgeClass(cmd.status)}>{cmd.status}</span>
                      </td>
                      <td>{formatDateTimeVn(cmd.requested_at)}</td>
                      <td>
                        {cmd.status === 'PENDING' ? (
                          <div className="btn-group">
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              disabled={Boolean(busyKey)}
                              onClick={() => handleManualAck(cmd.id, 'ACKED')}
                            >
                              ACK tay
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={Boolean(busyKey)}
                              onClick={() => handleManualAck(cmd.id, 'FAILED')}
                            >
                              FAIL tay
                            </button>
                          </div>
                        ) : (
                          <span className="muted" style={{ fontSize: '0.8rem' }}>
                            {cmd.payload?.reason || (cmd.payload?.virtual_device ? 'Virtual Device' : 'Đã phản hồi')}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>

        <article className="card">
          <div className="sim-card-header">
            <h2>Sự kiện Camera AI gần đây (camera_events)</h2>
            <span className="muted">{recentCameraEvents.length} bản ghi</span>
          </div>

          {recentCameraEvents.length === 0 ? (
            <div className="empty-state">Chưa có sự kiện Camera AI nào.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Hub / Ô</th>
                    <th>Vi phạm</th>
                    <th>Tin cậy</th>
                    <th>Ưu tiên / Trạng thái</th>
                    <th>Thời gian</th>
                  </tr>
                </thead>
                <tbody>
                  {recentCameraEvents.map((ev) => (
                    <tr key={ev.id}>
                      <td>
                        <strong>{ev.hub_code}</strong>
                        {ev.slot_code ? ` / ${ev.slot_code}` : ''}
                      </td>
                      <td>
                        <code>{ev.violation_type}</code>
                      </td>
                      <td>{Number(ev.confidence).toFixed(2)}</td>
                      <td>
                        <span className={statusBadgeClass(ev.priority)}>{ev.priority}</span>{' '}
                        <span className={statusBadgeClass(ev.status)}>{ev.status}</span>
                      </td>
                      <td>{formatDateTimeVn(ev.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>
      </div>
    </section>
  );
}