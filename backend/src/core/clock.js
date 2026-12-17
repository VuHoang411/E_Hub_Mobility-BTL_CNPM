import { badRequest } from './errors.js';
import { getSetting, setSetting } from './settings.js';

const CLOCK_SETTING_KEY = 'demo.clock';
export const ALLOWED_SPEEDS = Object.freeze([1, 10, 60]);

// Trang thai anchor trong bo nho, duoc dong bo voi bang settings de song sot sau restart (§5.5)
let state = {
  anchorSimMs: Date.now(),
  anchorRealMs: Date.now(),
  speed: 1,
  initialized: false,
};

function parseAnchor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const simMs = Date.parse(raw.anchor_sim);
  const realMs = Date.parse(raw.anchor_real);
  const speed = Number(raw.speed);
  if (Number.isNaN(simMs) || Number.isNaN(realMs)) return null;
  if (!ALLOWED_SPEEDS.includes(speed)) return null;
  return {
    anchorSimMs: simMs,
    anchorRealMs: realMs,
    speed,
    initialized: true,
  };
}

function serializeState(s) {
  return {
    anchor_sim: new Date(s.anchorSimMs).toISOString(),
    anchor_real: new Date(s.anchorRealMs).toISOString(),
    speed: s.speed,
  };
}

/**
 * Nap anchor dong ho demo tu bang settings khi khoi dong hoac sau khi reset seed.
 */
export async function init(client = null) {
  const saved = await getSetting(CLOCK_SETTING_KEY, null, client);
  const parsed = parseAnchor(saved);
  if (parsed) {
    state = parsed;
    return getState();
  }

  const realNowMs = Date.now();
  const initialState = {
    anchorSimMs: realNowMs,
    anchorRealMs: realNowMs,
    speed: 1,
    initialized: true,
  };
  await setSetting(CLOCK_SETTING_KEY, serializeState(initialState), {
    actorId: null,
    updatedAt: new Date(realNowMs),
    tx: client,
  });
  state = initialState;
  return getState();
}

export async function reload(client = null) {
  return init(client);
}

/**
 * Tra ve moc thoi gian demo hien tai (Date) theo cong thuc §5.5:
 *   now = anchor_sim + (real_now - anchor_real) * speed
 * Day la noi DUY NHAT duoc doc thoi gian thuc (Date.now) de tinh delta.
 */
export function now() {
  const elapsedRealMs = Date.now() - state.anchorRealMs;
  return new Date(state.anchorSimMs + elapsedRealMs * state.speed);
}

export function nowIso() {
  return now().toISOString();
}

export function getState() {
  return {
    now: now().toISOString(),
    speed: state.speed,
    anchor_sim: new Date(state.anchorSimMs).toISOString(),
    anchor_real: new Date(state.anchorRealMs).toISOString(),
    initialized: state.initialized,
  };
}

/**
 * Doi toc do dong ho demo (chi nhan 1, 10 hoac 60) va luu anchor vao settings.
 */
export async function setSpeed(newSpeed, { actorId = null, tx = null } = {}) {
  const parsedSpeed = Number(newSpeed);
  if (!ALLOWED_SPEEDS.includes(parsedSpeed)) {
    throw badRequest(
      'INVALID_CLOCK_SPEED',
      `Toc do dong ho demo khong hop le: ${newSpeed}.`,
      'Chi chap nhan cac gia tri 1, 10 hoac 60.'
    );
  }

  const currentSim = now();
  const currentRealMs = Date.now();
  const nextState = {
    anchorSimMs: currentSim.getTime(),
    anchorRealMs: currentRealMs,
    speed: parsedSpeed,
    initialized: true,
  };

  await setSetting(CLOCK_SETTING_KEY, serializeState(nextState), {
    actorId,
    updatedAt: currentSim,
    tx,
  });

  state = nextState;
  return getState();
}

/**
 * Dat moc gio demo moi va luu anchor vao settings.
 */
export async function setTime(targetTime, { actorId = null, tx = null } = {}) {
  const targetDate = targetTime instanceof Date ? targetTime : new Date(targetTime);
  if (Number.isNaN(targetDate.getTime())) {
    throw badRequest(
      'INVALID_CLOCK_TIME',
      'Gia tri thoi gian dong ho demo khong hop le.',
      'Truyen thoi gian theo dinh dang ISO 8601 (vi du: 2026-12-14T07:30:00+07:00).'
    );
  }

  const nextState = {
    anchorSimMs: targetDate.getTime(),
    anchorRealMs: Date.now(),
    speed: state.speed,
    initialized: true,
  };

  await setSetting(CLOCK_SETTING_KEY, serializeState(nextState), {
    actorId,
    updatedAt: targetDate,
    tx,
  });

  state = nextState;
  return getState();
}

/**
 * Nhay dong ho demo them N phut (vi du +15 phut trong Simulator Console).
 */
export async function advanceMinutes(minutes, { actorId = null, tx = null } = {}) {
  const delta = Number(minutes);
  if (!Number.isFinite(delta)) {
    throw badRequest(
      'INVALID_CLOCK_DELTA',
      'So phut cong them khong hop le.',
      'Truyen mot so phut hop le (vi du: 15).'
    );
  }
  const target = new Date(now().getTime() + delta * 60_000);
  return setTime(target, { actorId, tx });
}

export const clock = {
  init,
  reload,
  now,
  nowIso,
  getState,
  setSpeed,
  setTime,
  advanceMinutes,
  ALLOWED_SPEEDS,
};

export default clock;