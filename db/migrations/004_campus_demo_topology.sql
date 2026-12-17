-- Expand the live demo network around ĐHQG-HCM without clearing existing data.
-- Coordinates are representative map points and require local verification before real operations.

UPDATE users SET full_name = CASE username
  WHEN 'student1' THEN 'Đình Quang'
  WHEN 'student2' THEN 'Vũ Hải'
  WHEN 'student3' THEN 'Thành Đạt'
  WHEN 'operator1' THEN 'Nguyễn Quang'
  WHEN 'manager1' THEN 'Mạnh Huy'
  WHEN 'admin1' THEN 'Hoàng Vũ'
  ELSE full_name
END
WHERE username IN ('student1', 'student2', 'student3', 'operator1', 'manager1', 'admin1');

UPDATE hubs SET name = 'ĐH Bách Khoa TP.HCM — CS2' WHERE code = 'HUB_BK';

WITH specs(code, name, type, lat, lng, slots, chargers, min_stock, max_stock) AS (
  VALUES
    ('HUB_UIT', 'ĐH Công nghệ Thông tin', 'CAMPUS', 10.8708, 106.8028, 20, 4, 2, 14),
    ('HUB_USSH', 'ĐH KHXH&NV — cơ sở Thủ Đức', 'CAMPUS', 10.8754, 106.8016, 20, 4, 2, 14),
    ('HUB_IU', 'ĐH Quốc tế — ĐHQG-HCM', 'CAMPUS', 10.8772, 106.8017, 20, 4, 2, 14),
    ('HUB_UEL', 'ĐH Kinh tế — Luật', 'CAMPUS', 10.8701, 106.8037, 20, 4, 2, 14),
    ('HUB_NLU', 'ĐH Nông Lâm TP.HCM', 'CAMPUS', 10.8727, 106.7917, 20, 4, 2, 14),
    ('HUB_UHS', 'ĐH Khoa học Sức khỏe — ĐHQG-HCM', 'CAMPUS', 10.8720, 106.7988, 20, 4, 2, 14),
    ('HUB_KTX_C', 'KTX Khu C — ĐHQG-HCM', 'DORM', 10.8831, 106.7982, 20, 4, 2, 14)
)
INSERT INTO hubs (code, name, type, lat, lng, is_active)
SELECT code, name, type, lat, lng, true FROM specs
ON CONFLICT (code) DO UPDATE
SET name = EXCLUDED.name, type = EXCLUDED.type, lat = EXCLUDED.lat,
    lng = EXCLUDED.lng, is_active = true;

WITH specs(code, slots, min_stock, max_stock) AS (
  VALUES
    ('HUB_UIT', 20, 2, 14), ('HUB_USSH', 20, 2, 14), ('HUB_IU', 20, 2, 14),
    ('HUB_UEL', 20, 2, 14), ('HUB_NLU', 20, 2, 14), ('HUB_UHS', 20, 2, 14),
    ('HUB_KTX_C', 20, 2, 14)
)
INSERT INTO hub_configs (
  hub_id, version, total_slots, min_stock, max_stock, max_vehicles,
  occupancy_warn, occupancy_crit, is_active, published_at, published_by
)
SELECT h.id, 1, s.slots, s.min_stock, s.max_stock, s.slots,
       0.80, 0.90, true, CURRENT_TIMESTAMP,
       (SELECT id FROM users WHERE username = 'manager1' LIMIT 1)
FROM specs s JOIN hubs h ON h.code = s.code
WHERE NOT EXISTS (
  SELECT 1 FROM hub_configs active_config
  WHERE active_config.hub_id = h.id AND active_config.is_active = true
);

WITH specs(code, slots, chargers) AS (
  VALUES
    ('HUB_UIT', 20, 4), ('HUB_USSH', 20, 4), ('HUB_IU', 20, 4),
    ('HUB_UEL', 20, 4), ('HUB_NLU', 20, 4), ('HUB_UHS', 20, 4),
    ('HUB_KTX_C', 20, 4)
)
INSERT INTO parking_slots (hub_id, code, status, current_vehicle_id, is_active)
SELECT h.id, h.code || '-S' || lpad(slot_no::text, 2, '0'), 'FREE', NULL, true
FROM specs s JOIN hubs h ON h.code = s.code
CROSS JOIN LATERAL generate_series(1, s.slots) AS series(slot_no)
ON CONFLICT (hub_id, code) DO NOTHING;

WITH specs(code, chargers) AS (
  VALUES
    ('HUB_UIT', 4), ('HUB_USSH', 4), ('HUB_IU', 4), ('HUB_UEL', 4),
    ('HUB_NLU', 4), ('HUB_UHS', 4), ('HUB_KTX_C', 4)
)
INSERT INTO chargers (hub_id, code, power_kw, connector_type, status, last_signal_at, temperature_c)
SELECT h.id, h.code || '-C' || lpad(charger_no::text, 2, '0'),
       CASE WHEN charger_no <= 2 THEN 0.5 ELSE 1.5 END,
       CASE WHEN charger_no <= 2 THEN 'TYPE_A' ELSE 'TYPE_B' END,
       'FREE', CURRENT_TIMESTAMP, 31.0
FROM specs s JOIN hubs h ON h.code = s.code
CROSS JOIN LATERAL generate_series(1, s.chargers) AS series(charger_no)
ON CONFLICT (hub_id, code) DO NOTHING;

WITH new_hubs(code) AS (
  VALUES ('HUB_UIT'), ('HUB_USSH'), ('HUB_IU'), ('HUB_UEL'),
         ('HUB_NLU'), ('HUB_UHS'), ('HUB_KTX_C')
), vehicle_specs AS (
    SELECT h.id AS hub_id, h.code, h.lat, h.lng, series.vehicle_no,
         ps.id AS slot_id,
      CASE WHEN series.vehicle_no <= 4 THEN 'BIKE' ELSE 'MOTORCYCLE' END AS vehicle_type,
      CASE WHEN series.vehicle_no <= 4 THEN 'TYPE_A' ELSE 'TYPE_B' END AS connector_type,
      CASE WHEN series.vehicle_no <= 4 THEN 0.5 ELSE 2.0 END AS battery_capacity_kwh,
      CASE WHEN series.vehicle_no <= 4 THEN 0.012 ELSE 0.03 END AS consumption_kwh_per_km,
      CASE WHEN series.vehicle_no <= 4 THEN 0.25 ELSE 1.0 END AS max_charge_kw
  FROM new_hubs nh
  JOIN hubs h ON h.code = nh.code
  CROSS JOIN generate_series(1, 6) AS series(vehicle_no)
  JOIN parking_slots ps
    ON ps.hub_id = h.id
   AND ps.code = h.code || '-S' || lpad(series.vehicle_no::text, 2, '0')
)
INSERT INTO vehicles (
  code, ownership, owner_id, type, model, battery_pct,
  battery_capacity_kwh, consumption_kwh_per_km, max_charge_kw,
  connector_type, status, health, hub_id, slot_id, is_locked,
  lat, lng, last_telemetry_at, last_charged_at
)
SELECT 'DEMO-' || code || '-' || CASE WHEN vehicle_no <= 4 THEN 'B' ELSE 'M' END || '-' || lpad(vehicle_no::text, 2, '0'),
       'SHARED', NULL, vehicle_type,
       CASE WHEN vehicle_type = 'BIKE' THEN 'E-Bike Campus V1' ELSE 'E-Moto Campus V1' END,
       65 + vehicle_no * 4, battery_capacity_kwh, consumption_kwh_per_km, max_charge_kw,
       connector_type, 'AVAILABLE', 'GOOD', hub_id, slot_id, true,
       lat, lng, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM vehicle_specs
ON CONFLICT (code) DO NOTHING;

UPDATE parking_slots ps
SET status = 'OCCUPIED', current_vehicle_id = v.id
FROM vehicles v
WHERE v.slot_id = ps.id
  AND v.hub_id IN (
    SELECT id FROM hubs
    WHERE code IN ('HUB_UIT', 'HUB_USSH', 'HUB_IU', 'HUB_UEL', 'HUB_NLU', 'HUB_UHS', 'HUB_KTX_C')
  )
  AND v.code LIKE 'DEMO-%';

-- Refresh the seeded fleet once and install fresh telemetry rows for immediate student demos.
UPDATE vehicles
SET last_telemetry_at = CURRENT_TIMESTAMP
WHERE ownership = 'SHARED' AND status = 'AVAILABLE' AND health = 'GOOD';

INSERT INTO telemetry_latest (
  source_type, source_id, seq, sensor_ts, received_at, battery_pct,
  lat, lng, speed_kmh, temperature_c, occupied, operational, source_priority, is_outdated
)
SELECT 'VEHICLE', id, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, battery_pct,
       lat, lng, 0, NULL, NULL, true, 1, false
FROM vehicles
WHERE ownership = 'SHARED' AND status = 'AVAILABLE' AND health = 'GOOD'
ON CONFLICT (source_type, source_id) DO UPDATE
SET sensor_ts = EXCLUDED.sensor_ts,
    received_at = EXCLUDED.received_at,
    battery_pct = EXCLUDED.battery_pct,
    lat = EXCLUDED.lat,
    lng = EXCLUDED.lng,
    speed_kmh = 0,
    operational = true,
    source_priority = GREATEST(telemetry_latest.source_priority, EXCLUDED.source_priority),
    is_outdated = false;

UPDATE chargers SET last_signal_at = CURRENT_TIMESTAMP WHERE status = 'FREE';

INSERT INTO settings (key, value, version, updated_at)
VALUES (
  'simulator.virtual_device',
  '{"enabled":true,"ack_delay_ms":400,"timeout_ms":10000,"wrong_dock_position":false,"fail_commands":{"LOCK":false,"UNLOCK":false,"CHECK_DOCK":false,"CHECK_SAFETY":false,"ENABLE_POWER":false,"DISABLE_POWER":false,"LOCK_PORT":false},"auto_telemetry_enabled":true,"auto_telemetry_interval_ms":30000}'::jsonb,
  1,
  CURRENT_TIMESTAMP
)
ON CONFLICT (key) DO UPDATE
SET value = settings.value || '{"auto_telemetry_enabled":true,"auto_telemetry_interval_ms":30000}'::jsonb,
    version = settings.version + 1,
    updated_at = CURRENT_TIMESTAMP;

INSERT INTO settings (key, value, version, updated_at)
VALUES (
  'demo.clock',
  jsonb_build_object(
    'anchor_sim', CURRENT_TIMESTAMP,
    'anchor_real', CURRENT_TIMESTAMP,
    'speed', 1
  ),
  1,
  CURRENT_TIMESTAMP
)
ON CONFLICT (key) DO UPDATE
SET value = EXCLUDED.value,
    version = settings.version + 1,
    updated_at = CURRENT_TIMESTAMP;
