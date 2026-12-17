import { invalidTransition } from './errors.js';

/**
 * Bang chuyen trang thai duy nhat theo DESIGN_BASELINE.md §4.
 * Moi thay doi trang thai nghiep vu PHAI di qua ham transition(entity, from, to).
 */
export const TRANSITIONS = Object.freeze({
  // §4.1 Vehicle.status (* -> MAINTENANCE tru IN_USE theo §5.7)
  VEHICLE: Object.freeze({
    AVAILABLE: Object.freeze(['RESERVED', 'IN_TRANSIT', 'MAINTENANCE']),
    RESERVED: Object.freeze(['AVAILABLE', 'IN_USE', 'MAINTENANCE']),
    IN_USE: Object.freeze(['PENDING_INSPECTION', 'NEEDS_CHARGE', 'AVAILABLE']),
    NEEDS_CHARGE: Object.freeze(['CHARGING', 'MAINTENANCE']),
    CHARGING: Object.freeze(['AVAILABLE', 'NEEDS_CHARGE', 'PENDING_INSPECTION', 'MAINTENANCE']),
    PENDING_INSPECTION: Object.freeze(['AVAILABLE', 'MAINTENANCE']),
    IN_TRANSIT: Object.freeze(['AVAILABLE', 'NEEDS_CHARGE', 'PENDING_INSPECTION', 'MAINTENANCE']),
    MAINTENANCE: Object.freeze(['AVAILABLE', 'NEEDS_CHARGE']),
  }),

  // §4.2 Slot.status
  SLOT: Object.freeze({
    FREE: Object.freeze(['OCCUPIED', 'FAULTY', 'MAINTENANCE']),
    OCCUPIED: Object.freeze(['FREE', 'FAULTY', 'MAINTENANCE']),
    FAULTY: Object.freeze(['FREE']),
    MAINTENANCE: Object.freeze(['FREE']),
  }),

  // §4.3 Charger.status (* -> FAULTY | MAINTENANCE; FAULTY|MAINTENANCE -> FREE)
  CHARGER: Object.freeze({
    FREE: Object.freeze(['CHARGING', 'FAULTY', 'MAINTENANCE']),
    CHARGING: Object.freeze(['IDLE_OCCUPIED', 'FAULTY', 'MAINTENANCE']),
    IDLE_OCCUPIED: Object.freeze(['FREE', 'FAULTY', 'MAINTENANCE']),
    FAULTY: Object.freeze(['FREE', 'MAINTENANCE']),
    MAINTENANCE: Object.freeze(['FREE', 'FAULTY']),
  }),

  // §4.4 Reservation
  RESERVATION: Object.freeze({
    PENDING: Object.freeze(['ACTIVE', 'CANCELLED', 'EXPIRED']),
    ACTIVE: Object.freeze(['COMPLETED', 'CANCELLED']),
    COMPLETED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
    EXPIRED: Object.freeze([]),
  }),

  // §4.4 ParkingBooking
  PARKING_BOOKING: Object.freeze({
    BOOKED: Object.freeze(['CHECKED_IN', 'CANCELLED', 'EXPIRED', 'NO_SHOW']),
    CHECKED_IN: Object.freeze(['COMPLETED']),
    COMPLETED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
    EXPIRED: Object.freeze([]),
    NO_SHOW: Object.freeze([]),
  }),

  // §4.4 ChargingRequest
  CHARGING_REQUEST: Object.freeze({
    WAITING: Object.freeze(['ALLOCATED', 'CANCELLED', 'EXPIRED']),
    ALLOCATED: Object.freeze(['FULFILLED', 'CANCELLED', 'EXPIRED']),
    FULFILLED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
    EXPIRED: Object.freeze([]),
  }),

  // §4.4 ChargingAllocation
  CHARGING_ALLOCATION: Object.freeze({
    ALLOCATED: Object.freeze(['ACTIVE', 'EXPIRED', 'RELEASED']),
    ACTIVE: Object.freeze(['RELEASED']),
    RELEASED: Object.freeze([]),
    EXPIRED: Object.freeze([]),
  }),

  // §4.4 ChargingSession
  CHARGING_SESSION: Object.freeze({
    CHARGING: Object.freeze(['POWER_STOPPED', 'INTERRUPTED']),
    POWER_STOPPED: Object.freeze(['COMPLETED']),
    COMPLETED: Object.freeze([]),
    INTERRUPTED: Object.freeze([]),
  }),

  // §4.4 Incident
  INCIDENT: Object.freeze({
    NEW: Object.freeze(['ACKNOWLEDGED', 'CANCELLED']),
    ACKNOWLEDGED: Object.freeze(['IN_PROGRESS']),
    IN_PROGRESS: Object.freeze(['CLOSED', 'AWAITING_MAINTENANCE', 'ESCALATED']),
    AWAITING_MAINTENANCE: Object.freeze(['CLOSED']),
    ESCALATED: Object.freeze(['IN_PROGRESS']),
    CLOSED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
  }),

  // §4.4 Alert
  ALERT: Object.freeze({
    NEW: Object.freeze(['SEEN']),
    SEEN: Object.freeze(['RESOLVED']),
    RESOLVED: Object.freeze([]),
  }),

  // §4.4 CameraEvent (PENDING -> PENDING la giu lai hang doi)
  CAMERA_EVENT: Object.freeze({
    LOGGED_ONLY: Object.freeze([]),
    PENDING: Object.freeze(['CONFIRMED', 'REJECTED', 'PENDING']),
    CONFIRMED: Object.freeze([]),
    REJECTED: Object.freeze([]),
  }),

  // §4.4 RelocationPlan
  RELOCATION_PLAN: Object.freeze({
    PROPOSED: Object.freeze(['APPROVED', 'CANCELLED']),
    APPROVED: Object.freeze(['IN_PROGRESS', 'CANCELLED']),
    IN_PROGRESS: Object.freeze(['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED']),
    COMPLETED: Object.freeze([]),
    PARTIALLY_COMPLETED: Object.freeze([]),
    FAILED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
  }),

  // §4.4 RelocationTask
  RELOCATION_TASK: Object.freeze({
    APPROVED: Object.freeze(['ACCEPTED', 'CANCELLED']),
    ACCEPTED: Object.freeze(['IN_TRANSIT', 'CANCELLED']),
    IN_TRANSIT: Object.freeze(['COMPLETED', 'FAILED']),
    COMPLETED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
    FAILED: Object.freeze([]),
  }),

  // §4.4 SimSuggestion
  SIM_SUGGESTION: Object.freeze({
    PROPOSED: Object.freeze(['APPLIED', 'REJECTED', 'STALE']),
    APPLIED: Object.freeze([]),
    REJECTED: Object.freeze([]),
    STALE: Object.freeze([]),
  }),

  // §4.4 Scenario
  SCENARIO: Object.freeze({
    DRAFT: Object.freeze(['RUNNING']),
    RUNNING: Object.freeze(['COMPLETED', 'REJECTED']),
    COMPLETED: Object.freeze([]),
    REJECTED: Object.freeze([]),
  }),

  // §3.4 ResourceHold
  RESOURCE_HOLD: Object.freeze({
    ACTIVE: Object.freeze(['RELEASED', 'CONSUMED', 'EXPIRED']),
    RELEASED: Object.freeze([]),
    CONSUMED: Object.freeze([]),
    EXPIRED: Object.freeze([]),
  }),

  // §3.3 Trip
  TRIP: Object.freeze({
    IN_PROGRESS: Object.freeze(['COMPLETED', 'ABORTED']),
    COMPLETED: Object.freeze([]),
    ABORTED: Object.freeze([]),
  }),

  // §3.7 DeviceCommand
  DEVICE_COMMAND: Object.freeze({
    PENDING: Object.freeze(['ACKED', 'FAILED', 'TIMEOUT']),
    ACKED: Object.freeze([]),
    FAILED: Object.freeze([]),
    TIMEOUT: Object.freeze([]),
  }),
});

export function canTransition(entity, from, to) {
  const key = String(entity || '').toUpperCase();
  const table = TRANSITIONS[key];
  if (!table) return false;
  const allowed = table[from];
  if (!allowed) return false;
  return allowed.includes(to);
}

/**
 * Kiem tra tinh hop le cua buoc chuyen trang thai va tra ve trang thai dich.
 * Chuyen khong hop le se nem AppError(409, INVALID_STATE_TRANSITION).
 */
export function transition(entity, from, to) {
  const key = String(entity || '').toUpperCase();
  if (!TRANSITIONS[key]) {
    throw invalidTransition(entity, from, to);
  }
  if (!canTransition(key, from, to)) {
    throw invalidTransition(key, from, to);
  }
  return to;
}

/**
 * Tong hop trang thai RelocationPlan tu danh sach task theo §4.4:
 * - Tat ca COMPLETED -> COMPLETED
 * - Co COMPLETED va co CANCELLED/FAILED -> PARTIALLY_COMPLETED
 * - Khong task nao COMPLETED -> FAILED (neu co task da bat dau/FAILED) hoac CANCELLED
 * - Con task dang mo (APPROVED/ACCEPTED/IN_TRANSIT) -> null (chua ket thuc plan)
 */
export function aggregatePlanStatus(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 'CANCELLED';

  const terminal = new Set(['COMPLETED', 'CANCELLED', 'FAILED']);
  const allTerminal = tasks.every((t) => terminal.has(t.status));
  if (!allTerminal) return null;

  const completedCount = tasks.filter((t) => t.status === 'COMPLETED').length;
  if (completedCount === tasks.length) return 'COMPLETED';
  if (completedCount > 0) return 'PARTIALLY_COMPLETED';

  const anyStartedOrFailed = tasks.some(
    (t) => t.status === 'FAILED' || Boolean(t.departed_at)
  );
  return anyStartedOrFailed ? 'FAILED' : 'CANCELLED';
}