-- ============================================================================
-- Smart E-Mobility Hub — Initial Schema (DESIGN_BASELINE.md v1.0 §3)
-- PostgreSQL 15+ (gen_random_uuid() co san trong pg_catalog)
-- Khong dung DEFAULT now() cho cac cot thoi gian nghiep vu de ep truyen clock.now()
-- ============================================================================

-- ============================================================================
-- §3.1 Dinh danh & Phan quyen
-- ============================================================================

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  full_name text NOT NULL,
  email text,
  student_code text,
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'LOCKED')),
  token_version int NOT NULL DEFAULT 0 CHECK (token_version >= 0),
  no_show_strikes int NOT NULL DEFAULT 0 CHECK (no_show_strikes >= 0),
  booking_blocked_until timestamptz,
  created_at timestamptz NOT NULL
);

CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE
    CHECK (code IN ('STUDENT', 'OPERATOR', 'MANAGER', 'ADMIN'))
);

CREATE TABLE permissions (
  code text PRIMARY KEY
    CHECK (code IN (
      'VIEW_HUB',
      'VIEW_EVIDENCE',
      'MANAGE_INCIDENT',
      'MANAGE_DISPATCH',
      'RUN_SIMULATION',
      'APPLY_SIMULATION',
      'MANAGE_CONFIG',
      'MANAGE_ACCOUNTS',
      'VIEW_REPORTS',
      'USE_SIMULATOR',
      'OVERRIDE_CHARGING_PRIORITY'
    ))
);

CREATE TABLE role_permissions (
  role_id uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_code text NOT NULL REFERENCES permissions(code) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_code)
);

CREATE TABLE user_roles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  granted_by uuid REFERENCES users(id),
  granted_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (user_id, role_id, granted_at)
);

CREATE UNIQUE INDEX uq_user_roles_active
  ON user_roles (user_id, role_id)
  WHERE revoked_at IS NULL;

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ts timestamptz NOT NULL,
  actor_id uuid REFERENCES users(id),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  before jsonb,
  after jsonb,
  note text
);

CREATE INDEX idx_audit_logs_ts ON audit_logs (ts DESC);
CREATE INDEX idx_audit_logs_entity ON audit_logs (entity_type, entity_id);

-- ============================================================================
-- §3.2 Ha tang
-- ============================================================================

CREATE TABLE hubs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('METRO', 'CAMPUS', 'DORM', 'SERVICE')),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE hub_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  version int NOT NULL CHECK (version >= 1),
  total_slots int NOT NULL CHECK (total_slots >= 0),
  min_stock int NOT NULL CHECK (min_stock >= 0),
  max_stock int NOT NULL CHECK (max_stock >= min_stock),
  max_vehicles int NOT NULL CHECK (max_vehicles >= max_stock AND max_vehicles <= total_slots),
  occupancy_warn numeric NOT NULL CHECK (occupancy_warn > 0 AND occupancy_warn < 1),
  occupancy_crit numeric NOT NULL CHECK (occupancy_crit > occupancy_warn AND occupancy_crit <= 1),
  is_active boolean NOT NULL DEFAULT false,
  published_at timestamptz NOT NULL,
  published_by uuid REFERENCES users(id),
  UNIQUE (hub_id, version)
);

CREATE UNIQUE INDEX uq_hub_configs_active
  ON hub_configs (hub_id)
  WHERE is_active = true;

CREATE TABLE parking_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  code text NOT NULL,
  status text NOT NULL DEFAULT 'FREE'
    CHECK (status IN ('FREE', 'OCCUPIED', 'FAULTY', 'MAINTENANCE')),
  current_vehicle_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (hub_id, code)
);

CREATE INDEX idx_parking_slots_hub_status ON parking_slots (hub_id, status);

CREATE TABLE chargers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  code text NOT NULL,
  power_kw numeric NOT NULL CHECK (power_kw > 0),
  connector_type text NOT NULL CHECK (connector_type IN ('TYPE_A', 'TYPE_B')),
  status text NOT NULL DEFAULT 'FREE'
    CHECK (status IN ('FREE', 'CHARGING', 'IDLE_OCCUPIED', 'FAULTY', 'MAINTENANCE')),
  current_vehicle_id uuid,
  last_signal_at timestamptz,
  temperature_c numeric,
  UNIQUE (hub_id, code)
);

CREATE INDEX idx_chargers_hub_status ON chargers (hub_id, status);

-- ============================================================================
-- §3.3 Xe & Chuyen di  +  §3.4 Giu tai nguyen
-- ============================================================================

CREATE TABLE vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  ownership text NOT NULL CHECK (ownership IN ('SHARED', 'PERSONAL')),
  owner_id uuid REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('BIKE', 'MOTORCYCLE')),
  model text,
  battery_pct numeric CHECK (battery_pct IS NULL OR (battery_pct >= 0 AND battery_pct <= 100)),
  battery_capacity_kwh numeric NOT NULL CHECK (battery_capacity_kwh > 0),
  consumption_kwh_per_km numeric NOT NULL CHECK (consumption_kwh_per_km > 0),
  max_charge_kw numeric NOT NULL CHECK (max_charge_kw > 0),
  connector_type text NOT NULL CHECK (connector_type IN ('TYPE_A', 'TYPE_B')),
  status text NOT NULL DEFAULT 'AVAILABLE'
    CHECK (status IN (
      'AVAILABLE',
      'RESERVED',
      'IN_USE',
      'PENDING_INSPECTION',
      'NEEDS_CHARGE',
      'CHARGING',
      'IN_TRANSIT',
      'MAINTENANCE'
    )),
  health text NOT NULL DEFAULT 'GOOD'
    CHECK (health IN ('GOOD', 'NEEDS_CHECK', 'FAULTY')),
  hub_id uuid REFERENCES hubs(id),
  slot_id uuid REFERENCES parking_slots(id),
  is_locked boolean NOT NULL DEFAULT true,
  lat double precision,
  lng double precision,
  last_telemetry_at timestamptz,
  last_charged_at timestamptz
);

CREATE INDEX idx_vehicles_hub_status ON vehicles (hub_id, status);
CREATE INDEX idx_vehicles_owner ON vehicles (owner_id) WHERE owner_id IS NOT NULL;

ALTER TABLE parking_slots
  ADD CONSTRAINT fk_parking_slots_current_vehicle
  FOREIGN KEY (current_vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL;

ALTER TABLE chargers
  ADD CONSTRAINT fk_chargers_current_vehicle
  FOREIGN KEY (current_vehicle_id) REFERENCES vehicles(id) ON DELETE SET NULL;

CREATE TABLE resource_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_type text NOT NULL CHECK (resource_type IN ('VEHICLE', 'SLOT', 'CHARGER')),
  resource_id uuid NOT NULL,
  owner_type text NOT NULL
    CHECK (owner_type IN ('RESERVATION', 'PARKING_BOOKING', 'CHARGING_ALLOCATION', 'RELOCATION_TASK')),
  owner_id uuid NOT NULL,
  start_at timestamptz,
  end_at timestamptz,
  expires_at timestamptz,
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'RELEASED', 'CONSUMED', 'EXPIRED')),
  created_at timestamptz NOT NULL,
  CHECK (start_at IS NULL OR end_at IS NULL OR end_at > start_at)
);

-- Chot chan cap DB: moi xe chi co toi da 1 hold ACTIVE tai mot thoi diem (§3.4)
CREATE UNIQUE INDEX uq_resource_holds_vehicle_active
  ON resource_holds (resource_id)
  WHERE resource_type = 'VEHICLE' AND status = 'ACTIVE';

CREATE INDEX idx_resource_holds_lookup
  ON resource_holds (resource_type, resource_id, status);

CREATE INDEX idx_resource_holds_owner
  ON resource_holds (owner_type, owner_id);

CREATE INDEX idx_resource_holds_expiring
  ON resource_holds (expires_at)
  WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  student_id uuid NOT NULL REFERENCES users(id),
  vehicle_id uuid NOT NULL REFERENCES vehicles(id),
  hub_id uuid NOT NULL REFERENCES hubs(id),
  slot_id uuid REFERENCES parking_slots(id),
  hold_id uuid REFERENCES resource_holds(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'EXPIRED')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  check_in_started_at timestamptz,
  grace_extended boolean NOT NULL DEFAULT false,
  manual_extended boolean NOT NULL DEFAULT false,
  activated_at timestamptz,
  completed_at timestamptz,
  cancel_reason text
);

-- Chot chan cap DB: moi sinh vien toi da 1 don/chuyen dang hieu luc (§3.3)
CREATE UNIQUE INDEX uq_reservations_student_active
  ON reservations (student_id)
  WHERE status IN ('PENDING', 'ACTIVE');

CREATE INDEX idx_reservations_status_expires
  ON reservations (status, expires_at)
  WHERE status = 'PENDING';

CREATE INDEX idx_reservations_vehicle ON reservations (vehicle_id);

CREATE TABLE trips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid REFERENCES reservations(id),
  student_id uuid NOT NULL REFERENCES users(id),
  vehicle_id uuid NOT NULL REFERENCES vehicles(id),
  from_hub_id uuid NOT NULL REFERENCES hubs(id),
  to_hub_id uuid REFERENCES hubs(id),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  soc_start numeric,
  soc_end numeric,
  energy_kwh numeric,
  distance_km numeric,
  status text NOT NULL DEFAULT 'IN_PROGRESS'
    CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'ABORTED'))
);

CREATE INDEX idx_trips_from_hub_started ON trips (from_hub_id, started_at);
CREATE INDEX idx_trips_student_status ON trips (student_id, status);
CREATE INDEX idx_trips_vehicle ON trips (vehicle_id);

CREATE TABLE vehicle_inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id uuid NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  trip_id uuid REFERENCES trips(id),
  inspector_id uuid REFERENCES users(id),
  source text NOT NULL
    CHECK (source IN ('STUDENT_REPORT', 'OPERATOR', 'INCIDENT', 'SIMULATOR')),
  result text NOT NULL CHECK (result IN ('OK', 'NEEDS_REPAIR')),
  note text,
  created_at timestamptz NOT NULL
);

CREATE INDEX idx_vehicle_inspections_vehicle ON vehicle_inspections (vehicle_id, created_at DESC);

-- ============================================================================
-- §3.5 Do xe
-- ============================================================================

CREATE TABLE parking_bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  vehicle_id uuid NOT NULL REFERENCES vehicles(id),
  hub_id uuid NOT NULL REFERENCES hubs(id),
  slot_id uuid NOT NULL REFERENCES parking_slots(id),
  hold_id uuid REFERENCES resource_holds(id),
  mode text NOT NULL CHECK (mode IN ('TRIP', 'PERSONAL')),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'BOOKED'
    CHECK (status IN ('BOOKED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'NO_SHOW')),
  CHECK (end_at > start_at)
);

CREATE INDEX idx_parking_bookings_user_status ON parking_bookings (user_id, status);
CREATE INDEX idx_parking_bookings_slot_time ON parking_bookings (slot_id, start_at, end_at);

-- ============================================================================
-- §3.6 Sac (vong doi chung UC07 + UC12)
-- ============================================================================

CREATE TABLE charging_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id uuid NOT NULL REFERENCES vehicles(id),
  hub_id uuid NOT NULL REFERENCES hubs(id),
  requester_id uuid REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('URGENT', 'NORMAL', 'PRE_BOOKED')),
  battery_at_request numeric CHECK (battery_at_request IS NULL OR (battery_at_request >= 0 AND battery_at_request <= 100)),
  target_pct numeric NOT NULL DEFAULT 90 CHECK (target_pct > 0 AND target_pct <= 100),
  requested_at timestamptz NOT NULL,
  reserved_start timestamptz,
  reserved_end timestamptz,
  status text NOT NULL DEFAULT 'WAITING'
    CHECK (status IN ('WAITING', 'ALLOCATED', 'FULFILLED', 'CANCELLED', 'EXPIRED')),
  priority_score numeric,
  CHECK (reserved_start IS NULL OR reserved_end IS NULL OR reserved_end > reserved_start)
);

CREATE INDEX idx_charging_requests_hub_status ON charging_requests (hub_id, status);
CREATE INDEX idx_charging_requests_vehicle ON charging_requests (vehicle_id, status);

CREATE TABLE charging_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES charging_requests(id) ON DELETE CASCADE,
  charger_id uuid NOT NULL REFERENCES chargers(id),
  hold_id uuid REFERENCES resource_holds(id),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'ALLOCATED'
    CHECK (status IN ('ALLOCATED', 'ACTIVE', 'RELEASED', 'EXPIRED')),
  CHECK (end_at > start_at)
);

CREATE INDEX idx_charging_allocations_charger_status ON charging_allocations (charger_id, status);
CREATE INDEX idx_charging_allocations_request ON charging_allocations (request_id);

CREATE TABLE charging_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  allocation_id uuid NOT NULL REFERENCES charging_allocations(id),
  started_at timestamptz NOT NULL,
  power_stopped_at timestamptz,
  completed_at timestamptz,
  soc_start numeric,
  soc_end numeric,
  energy_kwh numeric,
  status text NOT NULL DEFAULT 'CHARGING'
    CHECK (status IN ('CHARGING', 'POWER_STOPPED', 'COMPLETED', 'INTERRUPTED'))
);

CREATE INDEX idx_charging_sessions_allocation ON charging_sessions (allocation_id);
CREATE INDEX idx_charging_sessions_status ON charging_sessions (status);

-- ============================================================================
-- §3.7 Thiet bi va Telemetry
-- ============================================================================

CREATE TABLE device_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_type text NOT NULL CHECK (device_type IN ('LOCK', 'CHARGER', 'SLOT_SENSOR')),
  target_id uuid NOT NULL,
  command text NOT NULL CHECK (command IN (
    'LOCK',
    'UNLOCK',
    'CHECK_DOCK',
    'CHECK_SAFETY',
    'ENABLE_POWER',
    'DISABLE_POWER',
    'LOCK_PORT'
  )),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACKED', 'FAILED', 'TIMEOUT')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  requested_by uuid REFERENCES users(id),
  requested_at timestamptz NOT NULL,
  acked_at timestamptz
);

CREATE INDEX idx_device_commands_target_status ON device_commands (device_type, target_id, status);

CREATE TABLE telemetry_latest (
  source_type text NOT NULL CHECK (source_type IN ('VEHICLE', 'SLOT', 'CHARGER')),
  source_id uuid NOT NULL,
  seq bigint NOT NULL DEFAULT 0,
  sensor_ts timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  battery_pct numeric CHECK (battery_pct IS NULL OR (battery_pct >= 0 AND battery_pct <= 100)),
  lat double precision,
  lng double precision,
  speed_kmh numeric,
  temperature_c numeric,
  occupied boolean,
  operational boolean,
  source_priority int NOT NULL DEFAULT 0,
  is_outdated boolean NOT NULL DEFAULT false,
  PRIMARY KEY (source_type, source_id)
);

CREATE TABLE telemetry_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type text NOT NULL CHECK (source_type IN ('VEHICLE', 'SLOT', 'CHARGER')),
  source_id uuid NOT NULL,
  seq bigint NOT NULL DEFAULT 0,
  sensor_ts timestamptz NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_telemetry_log_source_ts ON telemetry_log (source_type, source_id, sensor_ts DESC);
CREATE INDEX idx_telemetry_log_ts ON telemetry_log (sensor_ts);

CREATE TABLE hub_metrics (
  hub_id uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  ts timestamptz NOT NULL,
  load_kw numeric NOT NULL DEFAULT 0,
  occupancy numeric NOT NULL DEFAULT 0,
  available_vehicles int NOT NULL DEFAULT 0,
  PRIMARY KEY (hub_id, ts)
);

-- ============================================================================
-- §3.8 Van hanh (Alerts, Incidents, Camera)
-- ============================================================================

CREATE TABLE alert_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  metric text NOT NULL,
  hub_type text CHECK (hub_type IS NULL OR hub_type IN ('METRO', 'CAMPUS', 'DORM', 'SERVICE')),
  threshold numeric NOT NULL,
  severity text NOT NULL CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
  is_enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id uuid REFERENCES alert_rules(id),
  hub_id uuid REFERENCES hubs(id),
  resource_type text CHECK (resource_type IS NULL OR resource_type IN ('HUB', 'VEHICLE', 'SLOT', 'CHARGER')),
  resource_id uuid,
  dedup_key text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
  status text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'SEEN', 'RESOLVED')),
  occurrence_count int NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  first_at timestamptz NOT NULL,
  last_at timestamptz NOT NULL,
  last_notified_severity text CHECK (last_notified_severity IS NULL OR last_notified_severity IN ('INFO', 'WARNING', 'CRITICAL')),
  recipient_id uuid REFERENCES users(id),
  message text NOT NULL
);

CREATE INDEX idx_alerts_dedup_status ON alerts (dedup_key, status);
CREATE INDEX idx_alerts_hub_status ON alerts (hub_id, status);

CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  type text NOT NULL CHECK (type IN ('VEHICLE_FAULT', 'CHARGER_FAULT', 'SLOT_MISUSE', 'OTHER')),
  resource_type text NOT NULL CHECK (resource_type IN ('HUB', 'VEHICLE', 'SLOT', 'CHARGER')),
  resource_id uuid NOT NULL,
  hub_id uuid REFERENCES hubs(id),
  source text NOT NULL CHECK (source IN ('AUTO', 'MANUAL')),
  priority text NOT NULL CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  status text NOT NULL DEFAULT 'NEW'
    CHECK (status IN (
      'NEW',
      'ACKNOWLEDGED',
      'IN_PROGRESS',
      'CLOSED',
      'AWAITING_MAINTENANCE',
      'ESCALATED',
      'CANCELLED'
    )),
  reporter_id uuid REFERENCES users(id),
  assigned_staff_id uuid REFERENCES users(id),
  detected_at timestamptz NOT NULL,
  acked_at timestamptz,
  closed_at timestamptz,
  outcome text,
  description text
);

CREATE INDEX idx_incidents_resource_status ON incidents (resource_type, resource_id, status);
CREATE INDEX idx_incidents_hub_status ON incidents (hub_id, status);

CREATE TABLE incident_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  ts timestamptz NOT NULL,
  event text NOT NULL,
  actor_id uuid REFERENCES users(id),
  note text
);

CREATE INDEX idx_incident_events_incident ON incident_events (incident_id, ts);

CREATE TABLE incident_affected (
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  reservation_id uuid NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'AFFECTED'
    CHECK (state IN ('AFFECTED', 'REASSIGNED', 'CANCELLED', 'COMPENSATED')),
  PRIMARY KEY (incident_id, reservation_id)
);

CREATE TABLE maintenance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  resource_type text NOT NULL CHECK (resource_type IN ('HUB', 'VEHICLE', 'SLOT', 'CHARGER')),
  resource_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'DONE')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL,
  done_at timestamptz
);

CREATE INDEX idx_maintenance_requests_resource ON maintenance_requests (resource_type, resource_id, status);

CREATE TABLE camera_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid NOT NULL REFERENCES hubs(id),
  slot_id uuid REFERENCES parking_slots(id),
  violation_type text NOT NULL,
  confidence numeric NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence_ref text,
  masked_ref text,
  dedup_key text NOT NULL,
  priority text NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('NORMAL', 'HIGH')),
  status text NOT NULL
    CHECK (status IN ('LOGGED_ONLY', 'PENDING', 'CONFIRMED', 'REJECTED')),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  note text,
  created_at timestamptz NOT NULL
);

CREATE INDEX idx_camera_events_dedup ON camera_events (dedup_key, created_at DESC);
CREATE INDEX idx_camera_events_hub_status ON camera_events (hub_id, status);

CREATE TABLE violations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  camera_event_id uuid NOT NULL REFERENCES camera_events(id),
  hub_id uuid NOT NULL REFERENCES hubs(id),
  slot_id uuid REFERENCES parking_slots(id),
  verified_by uuid REFERENCES users(id),
  announced boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL
);

CREATE TABLE evidence_access_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  camera_event_id uuid NOT NULL REFERENCES camera_events(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  ts timestamptz NOT NULL
);

-- ============================================================================
-- §3.9 Dieu phoi & Mo phong What-if
-- ============================================================================

CREATE TABLE relocation_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'PROPOSED'
    CHECK (status IN (
      'PROPOSED',
      'APPROVED',
      'IN_PROGRESS',
      'COMPLETED',
      'PARTIALLY_COMPLETED',
      'FAILED',
      'CANCELLED'
    )),
  created_by uuid REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL,
  approved_at timestamptz,
  auto_approved boolean NOT NULL DEFAULT false,
  reason text
);

CREATE TABLE relocation_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES relocation_plans(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES vehicles(id),
  src_hub_id uuid NOT NULL REFERENCES hubs(id),
  dst_hub_id uuid NOT NULL REFERENCES hubs(id),
  dst_slot_id uuid REFERENCES parking_slots(id),
  vehicle_hold_id uuid REFERENCES resource_holds(id),
  slot_hold_id uuid REFERENCES resource_holds(id),
  staff_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'APPROVED'
    CHECK (status IN ('APPROVED', 'ACCEPTED', 'IN_TRANSIT', 'COMPLETED', 'CANCELLED', 'FAILED')),
  approved_at timestamptz,
  departed_at timestamptz,
  arrived_at timestamptz,
  fail_reason text
);

CREATE INDEX idx_relocation_tasks_plan ON relocation_tasks (plan_id);
CREATE INDEX idx_relocation_tasks_staff_status ON relocation_tasks (staff_id, status);

CREATE TABLE sim_scenarios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  type text NOT NULL
    CHECK (type IN ('DEMAND_SURGE', 'HUB_FULL', 'CHARGER_FAILURE', 'CONCENTRATION')),
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'RUNNING', 'COMPLETED', 'REJECTED')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL
);

CREATE TABLE sim_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario_id uuid NOT NULL REFERENCES sim_scenarios(id) ON DELETE CASCADE,
  run_at timestamptz NOT NULL,
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  per_hub jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX idx_sim_results_scenario ON sim_results (scenario_id, run_at DESC);

CREATE TABLE sim_suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  result_id uuid NOT NULL REFERENCES sim_results(id) ON DELETE CASCADE,
  action_type text NOT NULL
    CHECK (action_type IN ('RELOCATE_VEHICLE', 'RESCHEDULE_CHARGING', 'REDIRECT_USERS', 'ALT_TRANSPORT')),
  from_hub_id uuid REFERENCES hubs(id),
  to_hub_id uuid REFERENCES hubs(id),
  vehicle_count int,
  expected_benefit text,
  status text NOT NULL DEFAULT 'PROPOSED'
    CHECK (status IN ('PROPOSED', 'APPLIED', 'REJECTED', 'STALE')),
  applied_by uuid REFERENCES users(id),
  applied_at timestamptz,
  note text
);

CREATE INDEX idx_sim_suggestions_result ON sim_suggestions (result_id);

-- ============================================================================
-- §3.10 Khac
-- ============================================================================

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  ref_type text,
  ref_id text,
  created_at timestamptz NOT NULL,
  read_at timestamptz
);

CREATE INDEX idx_notifications_user_unread
  ON notifications (user_id, created_at DESC)
  WHERE read_at IS NULL;

CREATE TABLE network_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid REFERENCES hubs(id),
  kind text NOT NULL CHECK (kind IN ('INFO', 'REDIRECT', 'ALT_TRANSPORT')),
  message text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL
);

CREATE INDEX idx_network_notices_active ON network_notices (is_active, hub_id);

CREATE TABLE unmet_demand_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid NOT NULL REFERENCES hubs(id),
  user_id uuid REFERENCES users(id),
  reason text NOT NULL CHECK (reason IN ('NO_VEHICLE', 'BOOKING_FAILED', 'HUB_FULL')),
  ts timestamptz NOT NULL
);

CREATE INDEX idx_unmet_demand_hub_ts ON unmet_demand_events (hub_id, ts);

CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL
);