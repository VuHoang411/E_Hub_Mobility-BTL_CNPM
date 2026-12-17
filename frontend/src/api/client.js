export class ApiError extends Error {
  constructor({ status = 0, code = 'UNKNOWN_ERROR', message = 'Da xay ra loi.', hint = null }) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
}

/**
 * Ham goi API dung chung: gui cookie httpOnly, phan tich loi chuan { code, message, hint }.
 */
export async function apiRequest(path, { method = 'GET', body = undefined, skipAuthHandler = false } = {}) {
  const options = {
    method,
    credentials: 'include',
    headers: {},
  };

  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(path, options);
  } catch (networkErr) {
    throw new ApiError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: `Khong the ket noi may chu (${networkErr.message}).`,
      hint: 'Kiem tra ket noi mang hoac trang thai backend.',
    });
  }

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;

  if (!response.ok) {
    const err = new ApiError({
      status: response.status,
      code: data?.code || `HTTP_${response.status}`,
      message: data?.message || `Yeu cau that bai (HTTP ${response.status}).`,
      hint: data?.hint || null,
    });

    if (response.status === 401 && !skipAuthHandler && unauthorizedHandler) {
      unauthorizedHandler(err);
    }

    throw err;
  }

  return data;
}

export const api = {
  // --- Auth & Session (P0.3) ---
  login: (username, password) =>
    apiRequest('/api/auth/login', {
      method: 'POST',
      body: { username, password },
      skipAuthHandler: true,
    }),

  logout: () =>
    apiRequest('/api/auth/logout', {
      method: 'POST',
      skipAuthHandler: true,
    }),

  getMe: () => apiRequest('/api/me', { skipAuthHandler: true }),

  getClock: () => apiRequest('/api/clock'),

  getNotifications: ({ unreadOnly = false, limit = 50 } = {}) => {
    const qs = new URLSearchParams();
    if (unreadOnly) qs.set('unread', 'true');
    if (limit) qs.set('limit', String(limit));
    return apiRequest(`/api/notifications?${qs.toString()}`);
  },

  markNotificationRead: (id) =>
    apiRequest(`/api/notifications/${encodeURIComponent(id)}/read`, {
      method: 'POST',
    }),

  // --- Fleet & Hubs Read APIs (P1.1 — UC01 & UC02) ---
  searchHubs: ({ lat, lng, type = 'ALL', sort = 'distance' } = {}) => {
    const qs = new URLSearchParams();
    if (lat !== undefined && lat !== null) qs.set('lat', String(lat));
    if (lng !== undefined && lng !== null) qs.set('lng', String(lng));
    if (type) qs.set('type', String(type));
    if (sort) qs.set('sort', String(sort));
    return apiRequest(`/api/hubs/search?${qs.toString()}`);
  },

  getHubDetail: (hubId) =>
    apiRequest(`/api/hubs/${encodeURIComponent(hubId)}`),

  getHubVehicles: (hubId, { ready = false, sort = 'battery_desc', type = 'ALL' } = {}) => {
    const qs = new URLSearchParams();
    if (ready) qs.set('ready', 'true');
    if (sort) qs.set('sort', String(sort));
    if (type) qs.set('type', String(type));
    return apiRequest(`/api/hubs/${encodeURIComponent(hubId)}/vehicles?${qs.toString()}`);
  },

  getVehicleDetail: (vehicleId) =>
    apiRequest(`/api/vehicles/${encodeURIComponent(vehicleId)}`),

  // --- Reservations (se noi day du o P1.2 UC03) ---
  createReservation: (payload) =>
    apiRequest('/api/reservations', {
      method: 'POST',
      body: payload,
    }),
  getMyReservations: () => apiRequest('/api/reservations/current'),
  cancelReservation: (id, reason='STUDENT_CANCELLED') => apiRequest(`/api/reservations/${encodeURIComponent(id)}/cancel`,{method:'POST',body:{reason}}),
  extendReservation: (id) => apiRequest(`/api/reservations/${encodeURIComponent(id)}/extend`,{method:'POST'}),
  startCheckIn: (id) => apiRequest(`/api/reservations/${encodeURIComponent(id)}/start-checkin`,{method:'POST'}),
  unlockReservation: (id) => apiRequest(`/api/reservations/${encodeURIComponent(id)}/unlock`,{method:'POST'}),
  returnReservation: (id, payload={}) => apiRequest(`/api/reservations/${encodeURIComponent(id)}/return`,{method:'POST',body:payload}),

  // --- Workspace UC06–18 ---
  getDashboard: () => apiRequest('/api/workspace/dashboard'),
  getTracking: (hubId='') => apiRequest(`/api/workspace/tracking${hubId?`?hub_id=${encodeURIComponent(hubId)}`:''}`),
  lockTrackingPort: (chargerId) => apiRequest(`/api/workspace/tracking/${encodeURIComponent(chargerId)}/lock-port`,{method:'POST'}),
  getActiveHubs: () => apiRequest('/api/hubs'),
  getCameraEvents: () => apiRequest('/api/workspace/camera-events'),
  verifyCameraEvent: (id, decision) => apiRequest(`/api/workspace/camera-events/${encodeURIComponent(id)}/verify`,{method:'POST',body:{decision}}),
  getIncidents: () => apiRequest('/api/workspace/incidents'),
  getIncidentChargers: () => apiRequest('/api/workspace/chargers'),
  createIncident: (payload) => apiRequest('/api/workspace/incidents',{method:'POST',body:payload}),
  updateIncident: (id,payload) => apiRequest(`/api/workspace/incidents/${encodeURIComponent(id)}`,{method:'PATCH',body:payload}),
  getParking: () => apiRequest('/api/workspace/parking'),
  createParking: (payload) => apiRequest('/api/workspace/parking',{method:'POST',body:payload}),
  cancelParking: (id) => apiRequest(`/api/workspace/parking/${encodeURIComponent(id)}/cancel`,{method:'POST'}),
  checkInParking: (id) => apiRequest(`/api/workspace/parking/${encodeURIComponent(id)}/check-in`,{method:'POST'}),
  completeParking: (id) => apiRequest(`/api/workspace/parking/${encodeURIComponent(id)}/complete`,{method:'POST'}),
  getCharging: () => apiRequest('/api/workspace/charging?personal=1'),
  getChargingQueue: () => apiRequest('/api/workspace/charging'),
  createCharging: (payload) => apiRequest('/api/workspace/charging/request',{method:'POST',body:payload}),
  cancelCharging: (id) => apiRequest(`/api/workspace/charging/${encodeURIComponent(id)}/cancel`,{method:'POST'}),
  checkInCharging: (id) => apiRequest(`/api/workspace/charging/${encodeURIComponent(id)}/check-in`,{method:'POST'}),
  endCharging: (id) => apiRequest(`/api/workspace/charging/${encodeURIComponent(id)}/end`,{method:'POST'}),
  getDispatchTasks: () => apiRequest('/api/workspace/dispatch/tasks'),
  createDispatchPlan: (payload) => apiRequest('/api/workspace/dispatch/plans',{method:'POST',body:payload}),
  runSimulation: (payload) => apiRequest('/api/workspace/simulation/run',{method:'POST',body:{type:payload.type,hub_code:payload.hub_code,return_hub_code:payload.return_hub_code,arrivals_total:payload.arrivals_total,arrival_window_min:payload.arrival_window_min,return_rate:payload.return_rate,concentration_pct:payload.concentration_pct,charger_down:payload.charger_down,extra_charge_requests:payload.extra_charge_requests,name:payload.name}}),
  getSimulationResults: () => apiRequest('/api/workspace/simulation/results'),
  applySimulationSuggestion: (id) => apiRequest(`/api/workspace/simulation/suggestions/${encodeURIComponent(id)}/apply`,{method:'POST'}),
  getConfig: () => apiRequest('/api/workspace/config'),
  publishHubConfig: (id,payload) => apiRequest(`/api/workspace/config/hubs/${encodeURIComponent(id)}/publish`,{method:'POST',body:payload}),
  getAccounts: () => apiRequest('/api/workspace/accounts'),
  createAccount: (payload) => apiRequest('/api/workspace/accounts',{method:'POST',body:payload}),
  changeAccountRole: (id,role) => apiRequest(`/api/workspace/accounts/${encodeURIComponent(id)}/role`,{method:'POST',body:{role}}),
  updateAccount: (id,payload) => apiRequest(`/api/workspace/accounts/${encodeURIComponent(id)}`,{method:'PATCH',body:payload}),
  getReports: (filters={}) => {const params=new URLSearchParams(Object.entries(filters).filter(([,value])=>value));return apiRequest(`/api/workspace/reports?${params.toString()}`)},
  getAudit: () => apiRequest('/api/workspace/audit'),

  // --- Simulator & Device/Telemetry/Camera APIs (P0.4) ---
  getSimulatorState: () => apiRequest('/api/simulator/state'),

  setClockSpeed: (speed) =>
    apiRequest('/api/simulator/clock/speed', {
      method: 'POST',
      body: { speed },
    }),

  setClockTime: (time) =>
    apiRequest('/api/simulator/clock/time', {
      method: 'POST',
      body: { time },
    }),

  advanceClock: (minutes = 15) =>
    apiRequest('/api/simulator/clock/advance', {
      method: 'POST',
      body: { minutes },
    }),

  updateVirtualDevice: (patch) =>
    apiRequest('/api/simulator/virtual-device', {
      method: 'PATCH',
      body: patch,
    }),

  testDeviceCommand: (payload) =>
    apiRequest('/api/simulator/virtual-device/test-command', {
      method: 'POST',
      body: payload,
    }),

  ackDeviceCommand: (commandId, body) =>
    apiRequest(`/api/device-commands/${encodeURIComponent(commandId)}/ack`, {
      method: 'POST',
      body,
    }),

  ingestTelemetry: (payload) =>
    apiRequest('/api/telemetry/ingest', {
      method: 'POST',
      body: payload,
    }),

  ingestCameraEvent: (payload) =>
    apiRequest('/api/camera-events/ingest', {
      method: 'POST',
      body: payload,
    }),

  injectVehicleFault: (payload) =>
    apiRequest('/api/simulator/inject/vehicle-fault', {
      method: 'POST',
      body: payload,
    }),

  injectChargerOverheat: (payload) =>
    apiRequest('/api/simulator/inject/charger-overheat', {
      method: 'POST',
      body: payload,
    }),

  runSimulatorScenario: (scenarioCode, payload = {}) =>
    apiRequest(`/api/simulator/scenarios/${encodeURIComponent(scenarioCode)}`, {
      method: 'POST',
      body: payload,
    }),

  resetToSeed: () =>
    apiRequest('/api/simulator/reset-seed', {
      method: 'POST',
    }),

  // --- Alerts & Lifecycle Actions (P1.3) ---
  getAlerts: ({ status, limit = 50 } = {}) => {
    const qs = new URLSearchParams();
    if (status) qs.set('status', status);
    qs.set('limit', String(limit));
    return apiRequest(`/api/alerts?${qs.toString()}`);
  },
  updateAlert: (id, status) =>
    apiRequest(`/api/alerts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { status },
    }),
  getCameraEvidence: (id) => apiRequest(`/api/workspace/camera-events/${encodeURIComponent(id)}/evidence`),
  dispatchTaskAction: (id, action, payload = {}) => apiRequest(`/api/workspace/dispatch/tasks/${encodeURIComponent(id)}/action`, { method: 'POST', body: { action, ...payload } }),
};