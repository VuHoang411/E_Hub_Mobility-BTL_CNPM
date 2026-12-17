# DESIGN BASELINE v1.0 — Smart E-Mobility Hub (MVP web demo)

> Đây là **nguồn sự thật duy nhất**. Code, ERD, Class Diagram và báo cáo đều suy ra từ file này.
> Mỗi prompt gửi cho Gemini chỉ đính kèm các § liên quan. Nếu cần đổi thiết kế: sửa file này trước, rồi mới sửa code.

---

## §0. Phạm vi, giả định, hạn chế

### 0.1 Bài toán
Khu đô thị ĐHQG-HCM có 1 Hub chính ở **ga Metro** và các Hub ở ký túc xá/trường/khu dịch vụ. Sinh viên **thuê xe một chiều**: nhận ở Hub A, trả ở Hub B bất kỳ. Giờ cao điểm sáng, hàng trăm sinh viên xuống ga cùng lúc, xe đổ về các trường, Hub Metro cạn xe. Hệ thống quản lý trạng thái, đặt chỗ, sạc, sự cố, điều phối và mô phỏng What-if.

### 0.2 Giả định (ghi vào báo cáo mục "Giả định và hạn chế")
| # | Giả định |
|---|---|
| A1 | Không có thanh toán/tiền cọc. Thay bằng giữ chỗ có hạn + chính sách no-show (§5.8). |
| A2 | Không SMS/email. Thông báo nằm trong bảng `notifications` (chuông trong app). |
| A3 | Không AI thật. "Camera AI" = sự kiện giả lập có độ tin cậy; dự báo = thống kê từ lịch sử. |
| A4 | Không IoT thật. Mọi thiết bị là **Virtual Device** do Simulator điều khiển, nhưng đi qua đúng API/bảng như thiết bị thật. |
| A5 | **Tình trạng kỹ thuật xe** là trường `vehicles.health` (GOOD/NEEDS_CHECK/FAULTY), không suy ra từ pin. Mặc định mọi xe GOOD; chỉ đổi khi (a) sinh viên báo lỗi, (b) nhân viên kiểm tra, (c) Simulator bơm lỗi, (d) Incident. |
| A6 | Dữ liệu lịch sử 14 ngày (`trips`) là dữ liệu **sinh bằng seed**, theo mẫu giờ cao điểm. |
| A7 | Thời gian chạy bằng **demo clock** có thể tăng tốc (1x/10x/60x). |
| A8 | Khoảng cách đường đi = Haversine × 1.3; tốc độ trung bình 15 km/h. |

### 0.3 Trường hợp xấu nhất (nêu trong thuyết trình và báo cáo, có hỗ trợ tối thiểu trong app)
Nếu cầu vượt cung (ví dụ 300 sinh viên, 40 xe), **không thể phục vụ hết**. Hệ thống không hứa điều đó. Thay vào đó:
1. Ghi nhận **nhu cầu không đáp ứng** (`unmet_demand_events`) để báo cáo và dự báo.
2. Khi Hub hết xe, UI hiển thị **phương án thay thế**: Hub gần nhất còn xe, hoặc banner "Dùng xe buýt/shuttle" (`network_notices` loại `ALT_TRANSPORT`, do Manager bật).
3. What-if xuất ra `unmet_demand` và đề xuất `ALT_TRANSPORT` khi không đủ xe dù đã điều phối tối đa.
4. Giải pháp phòng ngừa: **điều phối trước giờ cao điểm** (pre-positioning) bằng UC10, dựa trên dự báo.

### 0.4 Ngoài phạm vi
Thanh toán; SMS/email; phần cứng; bản đồ 3D; sửa chữa vật lý; AI/ML thật; đăng nhập bên thứ ba; đa ngôn ngữ.

---

## §1. Kiến trúc và triển khai

**Modular monolith, 1 service.** Backend phục vụ luôn frontend đã build.

| Thành phần | Chọn | Ghi chú |
|---|---|---|
| Runtime | Node.js 20, JavaScript (ESM) | Không TypeScript, không bước biên dịch lúc chạy |
| Web | Express | Ít phụ thuộc |
| DB driver | `pg` + SQL thuần | **Không ORM**. Migration là file `.sql` đánh số |
| Auth | Cookie session hoặc JWT, `bcryptjs` (thuần JS) | Không native module |
| Validation | `zod` hoặc tự viết | Tùy |
| Frontend | React 18 + Vite, CSS viết tay, `react-router-dom` | Không UI library nặng |
| Bản đồ | Leaflet + OpenStreetMap | Qua `react-leaflet` hoặc Leaflet thuần |
| Biểu đồ | Chart.js (hoặc SVG tay) | |
| Realtime | Polling 3–5 giây | Không WebSocket/MQTT |
| DB | **Neon Postgres (free)** | Tự thức dậy khi có kết nối |
| Host | **Render free web service** | Ngủ sau 15 phút; 512 MB RAM |

**Lý do không dùng:** Redis (DB đã đủ khóa, xem §5.2), MQTT (Simulator gọi API trực tiếp), TimeSeries DB (bảng `telemetry_log` có dọn dữ liệu cũ), Next.js (build dễ hết RAM), Prisma (nặng).

### 1.1 Cấu trúc thư mục
```
/backend
  /src
    /core        db.js  clock.js  holds.js  notify.js  audit.js  errors.js  auth.js  settings.js  stateMachine.js
    /modules
      /identity  /hubs  /fleet  /reservation  /parking  /charging
      /operations (telemetry, alerts, incidents, camera)
      /dispatch  /simulation  /reporting  /simulator
    app.js  server.js
  /tests        (concurrency.test.js, flows)
/db
  /migrations   001_init.sql ...
  /seed         seed.js
/frontend       (Vite app, build -> /frontend/dist, backend serve static)
/docs           DESIGN_BASELINE.md  ai-usage-log.md
```
Mỗi module: `routes.js` → `service.js` → `repo.js`. **Module chỉ gọi nhau qua `service`, không đọc bảng của module khác.**

### 1.2 Quy tắc cho gói free (Render 512 MB, CPU yếu)
- Pool `pg` tối đa 5 kết nối. Bắt lỗi kết nối và thử lại (DB có thể đang thức dậy, mất vài trăm ms).
- Vòng nền (tick) mỗi 30 giây, chỉ chạy khi app đang thức. **Mọi logic hết hạn đều có phiên bản "lười"** (kiểm tra khi truy cập tài nguyên đó) để không phụ thuộc tick.
- Không lưu file trên đĩa (đĩa của Render mất khi khởi động lại).
- Biến môi trường: `DATABASE_URL`, `SESSION_SECRET`, `NODE_ENV`, `DEMO_SIM_ENABLED`.
- Health check: `GET /healthz` (không chạm DB).

---

## §2. Dữ liệu seed

### 2.1 Hub (tọa độ gần đúng, chỉ để demo)
| code | Tên | type | slots | chargers | min/max stock |
|---|---|---|---|---|---|
| HUB_METRO | Ga Metro ĐHQG | METRO | 40 | 10 | 8 / 30 |
| HUB_KTX_A | KTX Khu A | DORM | 30 | 8 | 5 / 24 |
| HUB_KTX_B | KTX Khu B | DORM | 30 | 8 | 5 / 24 |
| HUB_BK | ĐH Bách Khoa | CAMPUS | 30 | 8 | 5 / 24 |
| HUB_KHTN | ĐH KHTN | CAMPUS | 30 | 8 | 5 / 24 |
| HUB_LIB | Thư viện/Khu dịch vụ | SERVICE | 20 | 4 | 3 / 16 |

Tọa độ quanh (10.87–10.88, 106.80–106.81); các Hub cách nhau 0.5–3 km.

### 2.2 Xe
- 60 xe **SHARED**: 40 xe đạp điện (BIKE), 20 xe máy điện (MOTORCYCLE).
- 8 xe **PERSONAL** gắn với tài khoản sinh viên demo.
- Phân bố ban đầu: Metro ~12 xe, mỗi Hub khác 8–10 xe. Pin ngẫu nhiên 30–100%.

| Loại | Dung lượng | Tiêu hao | Sạc tối đa | Đầu nối |
|---|---|---|---|---|
| BIKE | 0.5 kWh | 0.012 kWh/km | 0.25 kW | TYPE_A |
| MOTORCYCLE | 2.0 kWh | 0.030 kWh/km | 1.0 kW | TYPE_B |

Cổng sạc: 60% cổng 0.5 kW TYPE_A, 40% cổng 1.5 kW TYPE_B.

### 2.3 Tài khoản demo (mật khẩu `Demo@123`)
`student1..student5`, `operator1`, `operator2`, `manager1`, `admin1`.

### 2.4 Lịch sử 14 ngày
Sinh ~2500 `trips` + `hub_metrics` theo mẫu:
- **Sáng 6:30–8:30:** luồng mạnh từ HUB_METRO → các Hub trường/KTX (gấp 5–8 lần bình thường).
- **Chiều 16:30–18:30:** luồng ngược về HUB_METRO.
- Còn lại: nhu cầu nền thấp, ngẫu nhiên.
- Dùng để tính `base_h(hour)` cho §7.

---

## §3. Mô hình dữ liệu

Quy ước: khóa chính `id uuid default gen_random_uuid()`; mọi thời điểm là `timestamptz`; xe, ô đỗ, cổng sạc có thêm `code` dễ đọc. Giá trị liệt kê lưu dạng `text` kèm `CHECK`.

### 3.1 Định danh
- `users(id, username unique, password_hash, full_name, email, student_code, status ACTIVE|LOCKED, token_version int default 0, no_show_strikes int default 0, booking_blocked_until, created_at)`
- `roles(id, code)`: STUDENT, OPERATOR, MANAGER, ADMIN
- `permissions(code)`; `role_permissions(role_id, permission_code)`
- `user_roles(user_id, role_id, granted_by, granted_at, revoked_at)`
- `audit_logs(id, ts, actor_id, action, entity_type, entity_id, before jsonb, after jsonb, note)`

Permissions: `VIEW_HUB, VIEW_EVIDENCE, MANAGE_INCIDENT, MANAGE_DISPATCH, RUN_SIMULATION, APPLY_SIMULATION, MANAGE_CONFIG, MANAGE_ACCOUNTS, VIEW_REPORTS, USE_SIMULATOR, OVERRIDE_CHARGING_PRIORITY`.

### 3.2 Hạ tầng
- `hubs(id, code unique, name, type METRO|CAMPUS|DORM|SERVICE, lat, lng, is_active)`
- `hub_configs(id, hub_id, version int, total_slots, min_stock, max_stock, max_vehicles, occupancy_warn numeric, occupancy_crit numeric, is_active bool, published_at, published_by)`; chỉ 1 dòng `is_active` cho mỗi Hub.
- `parking_slots(id, hub_id, code, status FREE|OCCUPIED|FAULTY|MAINTENANCE, current_vehicle_id, is_active)`
- `chargers(id, hub_id, code, power_kw, connector_type, status FREE|CHARGING|IDLE_OCCUPIED|FAULTY|MAINTENANCE, current_vehicle_id, last_signal_at, temperature_c)`

### 3.3 Xe và chuyến đi
- `vehicles(id, code, ownership SHARED|PERSONAL, owner_id, type BIKE|MOTORCYCLE, model, battery_pct numeric null, battery_capacity_kwh, consumption_kwh_per_km, max_charge_kw, connector_type, status, health GOOD|NEEDS_CHECK|FAULTY, hub_id null, slot_id null, is_locked bool, lat, lng, last_telemetry_at, last_charged_at)`
- `vehicle_inspections(id, vehicle_id, trip_id null, inspector_id null, source STUDENT_REPORT|OPERATOR|INCIDENT|SIMULATOR, result OK|NEEDS_REPAIR, note, created_at)`
- `reservations(id, code, student_id, vehicle_id, hub_id, slot_id, hold_id, status, created_at, expires_at, check_in_started_at, grace_extended bool, manual_extended bool, activated_at, completed_at, cancel_reason)`
  - **Unique partial index:** `(student_id) WHERE status IN ('PENDING','ACTIVE')`: mỗi sinh viên tối đa 1 đơn/chuyến đang hiệu lực. DB tự chặn, không cần Redis.
- `trips(id, reservation_id, student_id, vehicle_id, from_hub_id, to_hub_id, started_at, ended_at, soc_start, soc_end, energy_kwh, distance_km, status IN_PROGRESS|COMPLETED|ABORTED)`

### 3.4 Giữ tài nguyên (lõi chống tranh chấp)
- `resource_holds(id, resource_type VEHICLE|SLOT|CHARGER, resource_id, owner_type RESERVATION|PARKING_BOOKING|CHARGING_ALLOCATION|RELOCATION_TASK, owner_id, start_at, end_at, expires_at, status ACTIVE|RELEASED|CONSUMED|EXPIRED, created_at)`
- **Unique partial index:** `(resource_id) WHERE resource_type='VEHICLE' AND status='ACTIVE'`.
- Với SLOT/CHARGER (theo khoảng thời gian): trong transaction, `SELECT … FOR UPDATE` dòng tài nguyên rồi kiểm tra chồng lấn khoảng `[start_at, end_at)`. Nếu `CREATE EXTENSION btree_gist` thành công, thêm exclusion constraint làm lớp bảo vệ thứ hai.

### 3.5 Đỗ xe
- `parking_bookings(id, user_id, vehicle_id, hub_id, slot_id, hold_id, mode TRIP|PERSONAL, start_at, end_at, status BOOKED|CHECKED_IN|COMPLETED|CANCELLED|EXPIRED|NO_SHOW)`

### 3.6 Sạc (vòng đời chung UC07 + UC12)
- `charging_requests(id, vehicle_id, hub_id, requester_id null, type URGENT|NORMAL|PRE_BOOKED, battery_at_request, target_pct default 90, requested_at, reserved_start, reserved_end, status WAITING|ALLOCATED|FULFILLED|CANCELLED|EXPIRED, priority_score)`
- `charging_allocations(id, request_id, charger_id, hold_id, start_at, end_at, status ALLOCATED|ACTIVE|RELEASED|EXPIRED)`
- `charging_sessions(id, allocation_id, started_at, power_stopped_at, completed_at, soc_start, soc_end, energy_kwh, status CHARGING|POWER_STOPPED|COMPLETED|INTERRUPTED)`

### 3.7 Thiết bị và telemetry
- `device_commands(id, device_type LOCK|CHARGER|SLOT_SENSOR, target_id, command LOCK|UNLOCK|CHECK_DOCK|CHECK_SAFETY|ENABLE_POWER|DISABLE_POWER|LOCK_PORT, status PENDING|ACKED|FAILED|TIMEOUT, payload jsonb, requested_by, requested_at, acked_at)`
- `telemetry_latest(source_type VEHICLE|SLOT|CHARGER, source_id, seq bigint, sensor_ts, received_at, battery_pct, lat, lng, speed_kmh, temperature_c, occupied, operational, source_priority, is_outdated bool)`: PK `(source_type, source_id)`.
- `telemetry_log(id, source_type, source_id, seq, sensor_ts, payload jsonb)`: giữ 7 ngày.
- `hub_metrics(hub_id, ts, load_kw, occupancy numeric, available_vehicles)`: mỗi 5 phút demo clock.

### 3.8 Vận hành
- `alert_rules(id, metric, hub_type, threshold, severity, is_enabled)`
- `alerts(id, rule_id, hub_id, resource_type, resource_id, dedup_key, severity, status NEW|SEEN|RESOLVED, occurrence_count, first_at, last_at, last_notified_severity, recipient_id, message)`
- `incidents(id, code, type VEHICLE_FAULT|CHARGER_FAULT|SLOT_MISUSE|OTHER, resource_type, resource_id, hub_id, source AUTO|MANUAL, priority LOW|MEDIUM|HIGH|CRITICAL, status, reporter_id, assigned_staff_id, detected_at, acked_at, closed_at, outcome, description)`
- `incident_events(id, incident_id, ts, event, actor_id, note)`
- `incident_affected(incident_id, reservation_id, state AFFECTED|REASSIGNED|CANCELLED|COMPENSATED)`
- `maintenance_requests(id, incident_id, resource_type, resource_id, status OPEN|DONE, created_by, created_at, done_at)`
- `camera_events(id, hub_id, slot_id, violation_type, confidence, evidence_ref, masked_ref, dedup_key, priority NORMAL|HIGH, status LOGGED_ONLY|PENDING|CONFIRMED|REJECTED, verified_by, verified_at, note, created_at)`
- `violations(id, camera_event_id, hub_id, slot_id, verified_by, announced bool, created_at)`
- `evidence_access_logs(id, camera_event_id, user_id, ts)`

### 3.9 Điều phối và mô phỏng
- `relocation_plans(id, status, created_by, approved_by, created_at, approved_at, auto_approved bool, reason)`
- `relocation_tasks(id, plan_id, vehicle_id, src_hub_id, dst_hub_id, dst_slot_id, vehicle_hold_id, slot_hold_id, staff_id, status, approved_at, departed_at, arrived_at, fail_reason)`
- `sim_scenarios(id, name, type DEMAND_SURGE|HUB_FULL|CHARGER_FAILURE|CONCENTRATION, params jsonb, status DRAFT|RUNNING|COMPLETED|REJECTED, created_by, created_at)`
- `sim_results(id, scenario_id, run_at, snapshot jsonb, metrics jsonb, per_hub jsonb)`
- `sim_suggestions(id, result_id, action_type RELOCATE_VEHICLE|RESCHEDULE_CHARGING|REDIRECT_USERS|ALT_TRANSPORT, from_hub_id, to_hub_id, vehicle_count, expected_benefit, status PROPOSED|APPLIED|REJECTED|STALE, applied_by, applied_at, note)`

### 3.10 Khác
- `notifications(id, user_id, kind, title, body, ref_type, ref_id, created_at, read_at)`
- `network_notices(id, hub_id null, kind INFO|REDIRECT|ALT_TRANSPORT, message, is_active, created_by, created_at)`
- `unmet_demand_events(id, hub_id, user_id, reason NO_VEHICLE|BOOKING_FAILED|HUB_FULL, ts)`
- `settings(key pk, value jsonb, version int, updated_by, updated_at)`

---

## §4. Máy trạng thái (nguồn duy nhất, mã hóa trong `stateMachine.js`)

**Mọi thay đổi trạng thái phải đi qua hàm `transition(entity, from, to)` kiểm tra bảng này; chuyển không hợp lệ ném lỗi.**

### 4.1 Vehicle.status
```
AVAILABLE -> RESERVED            (UC03 tạo reservation + hold)
RESERVED  -> AVAILABLE           (hủy/hết hạn, chỉ bởi chủ hold)
RESERVED  -> IN_USE              (UC04, sau khi UNLOCK được ACK)
IN_USE    -> PENDING_INSPECTION  (UC05, sau khi LOCK + CHECK_DOCK ACK, nếu có báo lỗi/health != GOOD)
IN_USE    -> NEEDS_CHARGE        (UC05, pin < 20%)
IN_USE    -> AVAILABLE           (UC05, pin >= 20% và health GOOD)
NEEDS_CHARGE -> CHARGING         (UC12, Session CHARGING)
CHARGING  -> AVAILABLE | NEEDS_CHARGE | PENDING_INSPECTION (kết thúc sạc)
PENDING_INSPECTION -> AVAILABLE | MAINTENANCE   (nhân viên kiểm tra)
AVAILABLE -> IN_TRANSIT          (UC10: nhân viên xác nhận xe rời Hub nguồn)
IN_TRANSIT -> AVAILABLE | NEEDS_CHARGE | PENDING_INSPECTION (UC10: xác nhận đến Hub đích)
* -> MAINTENANCE                 (UC11, trừ khi IN_USE: xem §5.7)
MAINTENANCE -> AVAILABLE | NEEDS_CHARGE   (UC11, sau verifySafe)
```
"Đã được giữ để điều phối" **không phải status**; đó là một `resource_holds` loại `RELOCATION_TASK`. Xe có hold ACTIVE thì **không bookable**.

### 4.2 Slot.status
`FREE ⇄ OCCUPIED`; `FREE|OCCUPIED → FAULTY | MAINTENANCE`; `FAULTY|MAINTENANCE → FREE` (sau verifySafe). "Đã đặt trước" **không** là status; đó là hold theo thời gian.

### 4.3 Charger.status
`FREE → CHARGING` (ENABLE_POWER ACK) `→ IDLE_OCCUPIED` (dừng cấp điện, xe còn cắm) `→ FREE` (xe rút sạc). `* → FAULTY | MAINTENANCE`; `FAULTY|MAINTENANCE → FREE`. Cổng "được giữ cho lịch" cũng là hold, không phải status.

### 4.4 Các vòng đời khác
| Đối tượng | Chuyển trạng thái |
|---|---|
| Reservation | PENDING → ACTIVE → COMPLETED; PENDING → CANCELLED \| EXPIRED; ACTIVE → CANCELLED (chỉ do Incident) |
| ParkingBooking | BOOKED → CHECKED_IN → COMPLETED; BOOKED → CANCELLED \| EXPIRED \| NO_SHOW |
| ChargingRequest | WAITING → ALLOCATED → FULFILLED; WAITING\|ALLOCATED → CANCELLED \| EXPIRED |
| ChargingAllocation | ALLOCATED → ACTIVE → RELEASED; ALLOCATED → EXPIRED \| RELEASED |
| ChargingSession | CHARGING → POWER_STOPPED → COMPLETED; CHARGING → INTERRUPTED |
| Incident | NEW → ACKNOWLEDGED → IN_PROGRESS → CLOSED \| AWAITING_MAINTENANCE \| ESCALATED; NEW → CANCELLED; AWAITING_MAINTENANCE → CLOSED; ESCALATED → IN_PROGRESS |
| Alert | NEW → SEEN → RESOLVED |
| CameraEvent | LOGGED_ONLY; PENDING → CONFIRMED \| REJECTED \| PENDING (giữ) |
| RelocationPlan | PROPOSED → APPROVED → IN_PROGRESS → COMPLETED \| PARTIALLY_COMPLETED \| FAILED; PROPOSED\|APPROVED → CANCELLED |
| RelocationTask | APPROVED → ACCEPTED → IN_TRANSIT → COMPLETED; APPROVED\|ACCEPTED → CANCELLED; IN_TRANSIT → FAILED |
| SimSuggestion | PROPOSED → APPLIED \| REJECTED \| STALE |
| Scenario | DRAFT → RUNNING → COMPLETED \| REJECTED |

Plan status tổng hợp từ task: tất cả COMPLETED → COMPLETED; có COMPLETED và có CANCELLED/FAILED → PARTIALLY_COMPLETED; không task nào COMPLETED → FAILED (nếu có task đã bắt đầu) hoặc CANCELLED.

---

## §5. Quy tắc dùng chung (bắt buộc)

### 5.1 Một hàm khả dụng duy nhất `fleet.isBookable(vehicle, now)`
```
status = AVAILABLE ∧ health = GOOD ∧ battery_pct IS NOT NULL ∧ battery_pct ≥ 20
∧ (now − last_telemetry_at) ≤ 5 phút ∧ không có hold ACTIVE ∧ không có incident mở trên xe ∧ hub.is_active
```
UC01, UC02, UC03 **cùng gọi hàm này**. Search dùng phiên bản SQL tương đương, và phải khớp bằng test.

### 5.2 Chống tranh chấp
1. Mọi thao tác chiếm tài nguyên chạy trong **một transaction**: `BEGIN` → `SELECT … FOR UPDATE` theo **thứ tự cố định** (user → vehicle → slot) để tránh deadlock → kiểm tra lại điều kiện → tạo hold + cập nhật status + tạo bản ghi nghiệp vụ → `COMMIT`.
2. Ràng buộc DB (unique partial index) là chốt chặn cuối cùng. Vi phạm unique → trả lỗi "vừa có người khác giữ".
3. **Không** gửi thông báo, không lập lịch trước COMMIT. Thông báo là dòng `notifications` ghi **trong cùng transaction** (nên cùng sống/chết).

### 5.3 Hold (chính chủ)
- `holds.acquire({resourceType, resourceId, ownerType, ownerId, start, end, expiresAt}, tx)`
- `holds.release(holdId, {ownerType, ownerId}, tx)`: **chỉ giải phóng nếu owner khớp**; không khớp thì bỏ qua và ghi log. Không bao giờ giải phóng tài nguyên chỉ dựa trên status của nó.
- `holds.consume(holdId, owner, tx)`: khi hold được "dùng hết" (ví dụ nhận xe).

### 5.4 Xác nhận vật lý qua Device Command
Các thao tác đổi trạng thái vật lý **chỉ hoàn tất khi lệnh được ACK**: UNLOCK (UC04), LOCK + CHECK_DOCK (UC05), CHECK_SAFETY + ENABLE_POWER (UC07/UC12), LOCK_PORT (UC09). Quy trình: tạo `device_commands` PENDING → Virtual Device ACK/FAIL sau độ trễ cấu hình → service hoàn tất hoặc báo lỗi. FAILED/TIMEOUT (mặc định 10 giây) → không đổi trạng thái, báo người dùng.

### 5.5 Demo clock
Tất cả mã nghiệp vụ dùng `clock.now()`, **không** dùng `Date.now()`/`NOW()` của SQL cho logic. `now = anchor_sim + (real_now − anchor_real) × speed`. Speed ∈ {1, 10, 60}, đặt qua Simulator Console. Mọi timestamp ghi vào DB là giờ demo.

### 5.6 Hết hạn (lười + tick)
Mỗi truy cập reservation/hold gọi `expireIfDue(id)` trong transaction (khóa dòng, kiểm tra status còn PENDING). Tick 30 giây quét các bản ghi quá hạn. Hai đường dùng chung hàm `expireIfDue`, nên idempotent.

### 5.7 Sự cố trên xe đang IN_USE
**Không ghi đè status IN_USE.** Đặt `health = FAULTY`, mở Incident, thông báo sinh viên (hỗ trợ/xe thay thế). Khi sinh viên trả xe, UC05 thấy `health != GOOD` → chuyển `PENDING_INSPECTION`/`MAINTENANCE`, không về AVAILABLE.

### 5.8 Chính sách no-show (thay cho tiền cọc)
Lịch sạc/đặt đỗ trước, không đến trong thời gian ân hạn → `NO_SHOW`, `no_show_strikes += 1`. `strikes ≥ 3` → `booking_blocked_until = now + 7 ngày demo`. Check-in thành công 5 lần liên tiếp thì giảm 1 strike (tùy chọn).

### 5.9 Audit và thông báo
`audit.write(...)` cho: đổi vai trò/khóa tài khoản, cấu hình, phê duyệt plan, override ưu tiên sạc, áp dụng đề xuất mô phỏng, xác minh sự kiện camera, xem bằng chứng, đóng sự cố. `notify(userId, kind, title, body, ref)` ghi `notifications`; UI polling hiển thị chuông.

### 5.10 RBAC
Mọi route có `requirePermission(code)`. Đổi vai trò/khóa tài khoản → `users.token_version++` làm mất hiệu lực phiên cũ (áp dụng ngay).

---

## §6. Ngưỡng cấu hình mặc định (bảng `settings`, đổi được ở UC17)

| key | mặc định | dùng ở |
|---|---|---|
| booking.hold_minutes | 15 | UC03 |
| booking.grace_minutes | 3 (1 lần) | UC03 |
| booking.manual_extend_minutes | 10 (1 lần, chỉ khi Hub còn ≥ min_stock+1 xe) | UC03 |
| vehicle.min_battery_pct | 20 | §5.1 |
| telemetry.fresh_minutes | 5 | §5.1 |
| telemetry.track_label_seconds | 30 | UC09 |
| trip.parking_hold_minutes | 30 | UC06 TRIP |
| charging.urgent_pct | 15 | UC12 |
| charging.target_pct | 90 | UC12 |
| charging.max_wait_minutes | 45 | UC12 |
| charging.tick_minutes | 5 | UC12 |
| charging.checkin_early_minutes | 15 | UC07 |
| charging.noshow_grace_minutes | 15 | UC07 |
| charging.w_battery / w_usage / w_reserved / w_wait | 0.40 / 0.25 / 0.25 / 0.10 | UC12 |
| charging.charge_efficiency | 0.90 | §7.3 |
| dispatch.min_battery_pct | 30 | UC10 |
| dispatch.auto_approve_max_vehicles | 3 | UC10 |
| dispatch.overdue_minutes | 60 | UC10 |
| alert.hub_util_warn / crit | 0.80 / 0.90 | UC15 (đọc từ hub_configs) |
| alert.group_window_minutes | 15 | UC15 |
| alert.charger_signal_lost_minutes | 3 | UC15 |
| alert.vehicle_idle_hours | 6 | UC15 |
| camera.low_threshold / high_threshold | 0.60 / 0.85 | UC08 |
| camera.dedup_seconds | 300 | UC08 |
| camera.evidence_link_minutes | 5 | UC08 |
| incident.sla_minutes | LOW 240, MEDIUM 120, HIGH 30, CRITICAL 15 | UC11 |
| sim.horizon_minutes / step_minutes | 60 / 5 | UC13 |
| sim.patience_minutes | 10 | UC13 |

**Quy tắc:** UC08, UC10, UC15 đều đọc **cùng** `hub_configs.occupancy_warn/crit`. Hub bị UC15 coi là "cao" thì UC10 cũng coi là "cao".

---

## §7. Công thức

### 7.1 Tiêu hao năng lượng của chuyến đi
```
distance_km = haversine(from, to) × 1.3
energy_kwh  = distance_km × consumption_kwh_per_km
soc_end     = soc_start − energy_kwh / battery_capacity_kwh × 100
duration    = distance_km / 15 × 60  (phút)
```

### 7.2 Điểm ưu tiên sạc (UC12)
Chuẩn hóa mỗi thành phần về [0,1] trước khi nhân trọng số:
```
B = (100 − soc) / 100
U = expectedUsage(vehicle, next 60 min)             // 0..1, từ thống kê (§7.5)
R = 1 nếu now nằm trong [reserved_start − 15, reserved_end], ngược lại 0
W = min(wait_minutes / max_wait_minutes, 1)
score = w_battery·B + w_usage·U + w_reserved·R + w_wait·W
nếu soc ≤ urgent_pct: tier = 1 (luôn xếp trước mọi xe tier 0)
```
Sắp xếp: `tier DESC, score DESC, wait DESC, requested_at ASC, id ASC` (bằng điểm thì ai chờ lâu hơn trước).

### 7.3 Thời gian sạc
```
p_eff = min(charger.power_kw, vehicle.max_charge_kw) × charge_efficiency
charge_minutes = battery_capacity_kwh × (target_pct − soc)/100 / p_eff × 60
```
Chỉ gán cổng **tương thích đầu nối** và **khoảng [now, now+charge_minutes] không chồng lấn hold của lịch đặt trước đã xác nhận**. Tổng công suất đồng thời của Hub không vượt `hub_capacity_kw` (mặc định = Σ công suất cổng × 0.8).

### 7.4 Gap cung–cầu (UC10)
```
forecast_h = forecastDemand(hub, now .. now+60 phút)   // §7.5
gap_h = (available_stock_h − forecast_h) 
thiếu hụt: available_stock_h − forecast_h < min_stock_h
dư thừa:   available_stock_h − forecast_h > min_stock_h + buffer
số xe có thể lấy từ Hub nguồn = available_stock − max(min_stock, forecast_h)
```
Ghép Hub dư → Hub thiếu theo thứ tự thiếu hụt giảm dần, ưu tiên Hub nguồn **gần** hơn. Chỉ chọn xe `isBookable` pin ≥ 30%, không có hold. Không cho tồn kho nguồn < `min_stock`.

### 7.5 Dự báo nhu cầu
```
base_h(hour) = trung bình số chuyến khởi hành từ Hub h trong cùng giờ trong 14 ngày gần nhất (từ trips)
forecastDemand(h, window) = Σ base_h(hour) trong window
expectedUsage(vehicle, 60') = min(1, forecastDemand(hub, 60') / max(1, available_stock_hub))
```
Dưới 14 ngày dữ liệu → gắn nhãn "dự báo tham khảo".

### 7.6 Dự báo phụ tải Hub (UC08)
```
baseline(t)  = trung bình tải cùng thứ + cùng khung giờ trong 4 tuần gần nhất
residual0    = load_now − baseline(now)
forecast(now + k·5') = clamp(baseline(now+k·5') + residual0 · e^(−k/6), 0, hub_capacity_kw), k = 1..12
```

### 7.7 Mô phỏng What-if (UC13)
Bước Δ = 5 phút, horizon H = 60 phút, chạy trên **bản sao** (deep copy) của snapshot.
```
Cho mỗi Hub h, bước t:
  D_h(t)  = base_h(hour(t)) × surge_h           // nhu cầu (surge=1 nếu không áp dụng)
  Q_h(t)  = hàng chờ; Q(t+1) = max(0, Q(t) + D(t) − served(t)) − abandon(t)
  served_h(t) = min(Q_h(t) + D_h(t), S_h(t))    // S = xe khả dụng
  abandon(t)  = người đã chờ > patience_minutes (tính xấp xỉ theo Q cũ)
  returns_h(t) = Σ_g served_g(t − τ_gh) × share(g→h),  τ_gh = ceil(travel_min(g,h)/Δ)
  S_h(t+1) = S_h(t) − served_h(t) + returns_h(t)·(1 − f_low) + chargedBack_h(t)
  f_low   = tỷ lệ xe về có pin < 20% (từ trips); số xe sạc đồng thời ≤ số cổng tương thích còn hoạt động
  returns vượt chỗ đỗ trống → blocked (tính vào "Hub đầy")
Chỉ số:
  service_rate    = Σ served / Σ D
  unmet_demand    = Σ D − Σ served           // số lượt không được phục vụ
  avg_wait_min    = (Σ_t Q(t)) · Δ / Σ D     // Định luật Little
  overloaded_hubs = Hub có occupancy > occupancy_crit  HOẶC  unmet_h > 0 HOẶC  wait_h > 10 phút
Đề xuất (theo thứ tự ưu tiên):
  1. RELOCATE_VEHICLE: từ Hub dư (xe nhàn rỗi > min_stock + forecast) sang Hub thiếu, gần nhất trước
  2. RESCHEDULE_CHARGING: ưu tiên sạc xe sắp dùng ở Hub thiếu
  3. REDIRECT_USERS: banner chuyển sang Hub lân cận còn xe/chỗ
  4. ALT_TRANSPORT: nếu unmet_demand > 0 sau khi đã tính 1–3 → "cần xe buýt/shuttle thay thế cho N người"
```
Tham số kịch bản `DEMAND_SURGE`: `{hub, arrivals_total (ví dụ 300), arrival_window_min (ví dụ 20), start_in_min}`, quy ra `surge`.
Kịch bản "tàu đến ga": `{hub:'HUB_METRO', arrivals_total:300, arrival_window_min:20}`.

### 7.8 KPI báo cáo (UC18)
| KPI | Công thức |
|---|---|
| Tỷ lệ sử dụng xe | Σ thời lượng trips / (số xe × thời lượng khoảng báo cáo) |
| Công suất sạc sử dụng | Σ phút CHARGING / (số cổng × thời lượng) |
| Thời gian chờ sạc TB | avg(session.started_at − request.requested_at) |
| Số lượt thuê | count(trips COMPLETED) |
| Tỷ lệ sự cố | số incident / 1000 trips |
| Nhu cầu không đáp ứng | count(unmet_demand_events) |
So sánh hai khoảng: **chuẩn hóa theo ngày** (KPI/ngày) và hiển thị `data_completeness = số ngày có dữ liệu / tổng số ngày`.

---

## §8. Đặc tả use case và tiêu chí "đủ" (Definition of Done)

**Mỗi UC được coi là xong khi:** luồng chính chạy trên DB thật qua UI; các ngoại lệ trong cột "Bắt buộc"; tuân thủ §4–§5; ghi audit/thông báo khi có.

| UC | Chức năng | Bắt buộc phải có |
|---|---|---|
| 01 | Tìm Hub/xe (Haversine, lọc loại xe, sắp xếp) | `isBookable` dùng chung; không xe → gợi ý Hub xa hơn + ghi `unmet_demand_events` + hiện `network_notices`; tọa độ sai báo lỗi |
| 02 | Chi tiết xe | Pin "không xác định" khi telemetry cũ/null và ẩn nút đặt; xe không bookable chỉ xem giới hạn |
| 03 | Đặt xe 15 phút | Transaction+hold; 20 request song song cùng 1 xe → đúng 1 thành công; 1 SV không đặt 2 xe; hủy; gia hạn 10' (1 lần); grace 3' khi đang check-in; hết hạn lười + tick |
| 04 | Nhận xe | Quét mã/PIN → UNLOCK command → chỉ khi ACK mới `IN_USE`, tạo `trip`, reservation `ACTIVE`; ACK FAIL → báo lỗi, xe vẫn RESERVED |
| 05 | Trả xe | Chọn Hub → kiểm tra chỗ (còn slot không bị hold) → gán ô → LOCK + CHECK_DOCK ACK → kết thúc trip, tính năng lượng; phân loại sau trả (AVAILABLE / NEEDS_CHARGE + tạo ChargingRequest / PENDING_INSPECTION); Hub đầy → gợi ý Hub khác; đỗ sai → báo lỗi, giữ trip; **báo lỗi xe** khi trả |
| 06 | Đặt chỗ đỗ | Hai chế độ: TRIP (xe đang đi, đặt ô tại Hub đích 30 phút) và PERSONAL (xe cá nhân, khung giờ tương lai). Hold theo thời gian, **không** đổi status ô tới khi check-in thật; hủy; no-show |
| 07 | Đăng ký lịch sạc | Xe cá nhân; chọn cổng tương thích + khoảng giờ liên tục (tất cả-hoặc-không); `ChargingRequest PRE_BOOKED` + Allocation + hold; gợi ý tối đa 5 khung khi trùng; hủy (chỉ chủ); check-in cửa sổ ±15': CHECK_SAFETY → ENABLE_POWER ACK mới tạo Session; no-show; kết thúc → `IDLE_OCCUPIED` → xe rút → FREE. **Không thanh toán** |
| 08 | Giám sát mạng lưới | Bản đồ + chi tiết Hub; lọc (tải cao/có cảnh báo); dự báo tải §7.6; hàng đợi sự kiện camera với ngưỡng, dedup, làm mờ, xác minh 3 lựa chọn, xem bằng chứng có log; cảnh báo đỏ → tạo Incident |
| 09 | Theo dõi xe/trạm | Bản đồ xe/trạm; chi tiết (nhãn dữ liệu cũ > 30s); biểu đồ lịch sử; pin yếu → gợi ý trạm **phù hợp** (tương thích, cổng rảnh, công suất, đến được: khoảng cách ≤ 0.8 × range); cổng lỗi → LOCK_PORT + tạo Incident qua UC11 |
| 10 | Điều phối | Gap §7.4; đề xuất; duyệt (chỉnh được); **giữ xe nguồn + ô đích trong một transaction**; accept → depart (IN_TRANSIT) → arrive (kiểm tra ô đích, pin, health); thay xe; xe bị đặt giữa chừng; Hub đích đầy; auto-approve; overdue; plan PARTIALLY_COMPLETED |
| 11 | Sự cố | Tạo thủ công/tự động; ưu tiên; khóa tài nguyên; phân công; kết quả 3 loại; **đóng chỉ khi verifySafe + không còn incident/hold khác**; leo thang theo SLA; reservation bị ảnh hưởng AFFECTED→REASSIGNED/CANCELLED/COMPENSATED; xe IN_USE theo §5.7 |
| 12 | Sạc thông minh | Hàng chờ + gán cổng theo §7.2–7.3; không chiếm cổng của lịch đặt trước; không ngắt phiên đang chạy; override có lý do; tie-break; cổng lỗi giữa phiên; chờ > 45' → đề xuất UC10; Session chỉ tạo sau ACK cấp điện |
| 13 | What-if | §7.7; snapshot deep copy; lưu lịch sử; so sánh nhiều kịch bản; **áp dụng**: revalidate live state từng tài nguyên, phát hiện xung đột, Manager xác nhận, rồi mới gọi UC10/UC12; từng đề xuất có trạng thái riêng (STALE nếu không còn khả thi) |
| 14 | Cập nhật trạng thái | Ingest API: validate (pin 0–100, ts không tương lai), **seq/sensor_ts cũ hơn bản đang có thì bỏ**, hợp nhất theo `source_priority`, đánh dấu outdated, ghi `telemetry_log`, phát sự kiện cho UC15 |
| 15 | Cảnh báo | `dedup_key = rule + hub + resource_id`; phân biệt MỚI / LẶP (tăng đếm, không gửi lại) / TĂNG MỨC (gửi lại); người nhận mặc định = Manager; xác nhận → có thể tạo Incident |
| 16 | Tài khoản/phân quyền | CRUD, khóa/mở, gán/thu hồi vai trò (kiểm quyền người thực hiện, vô hiệu phiên, audit); bcrypt; không tự khóa/tự hạ quyền admin cuối cùng |
| 17 | Cấu hình Hub | Xem/sửa/tạo Hub; ràng buộc: min ≤ max ≤ sức chứa; không giảm ô dưới số đang dùng/giữ; phân biệt ngưỡng dưới/trên; **publish tạo version mới**, mọi module đọc version đang active |
| 18 | Báo cáo | 6 KPI §7.8; lọc thời gian/Hub/loại xe; so sánh 2 khoảng (chuẩn hóa + độ đầy đủ dữ liệu); xuất CSV |

---

## §9. Simulator Console (`/simulator`, quyền USE_SIMULATOR)

| Khu | Nút/Điều khiển |
|---|---|
| Đồng hồ | Tốc độ 1x/10x/60x; đặt giờ; "nhảy +15 phút" |
| Virtual Device | Độ trễ ACK (ms); công tắc **"Giả lập lỗi thiết bị"** cho từng loại lệnh; công tắc "ô đỗ báo sai vị trí" |
| Telemetry | Bật/tắt tự động phát telemetry cho mọi xe/cổng; nút bơm một bản tin tay (pin, vị trí); nút "mất tín hiệu xe/cổng X"; nút gửi bản tin cũ/trùng/giá trị sai |
| Camera AI | Tạo sự kiện nghi vấn (Hub, ô, độ tin cậy) |
| Sự cố | Bơm lỗi xe (`health=FAULTY`); cổng quá nhiệt; |
| Kịch bản | **"Tàu đến ga (300 SV)"**: sinh yêu cầu đặt xe hàng loạt từ sinh viên ảo vào HUB_METRO; **"Hub Metro cạn xe"**; **"Hub KTX đầy chỗ"**; "Tải đồng thời: 20 request cùng 1 xe" |
| Dữ liệu | "Reset về seed" |

Simulator **gọi đúng các API** mà thiết bị thật sẽ gọi (`POST /api/telemetry/ingest`, `POST /api/device-commands/:id/ack`), không sửa DB trực tiếp.

---

## §10. Kịch bản demo (chuỗi màn hình theo đề)

1. Đăng nhập student → tìm xe (UC01) → xem (UC02) → đặt (UC03).
2. Nhận xe (UC04, Virtual Device ACK) → đi → trả ở Hub khác (UC05) → xe tự phân loại.
3. Đặt ô đỗ cho xe cá nhân + đăng ký lịch sạc (UC06, UC07) → check-in → Session.
4. **Tàu đến ga (300 SV)** → Metro cạn xe → cảnh báo (UC15) → Operator xem dashboard (UC08).
5. Manager chạy What-if (UC13) → thấy `unmet_demand` + đề xuất → áp dụng (revalidate) → UC10 tạo task → nhân viên nhận, chở, xác nhận.
6. Bơm lỗi cổng sạc → Incident (UC11) → UC12 xếp lại hàng chờ.
7. Admin đổi vai trò (UC16); Manager đổi ngưỡng (UC17); xem báo cáo (UC18).
8. **Bằng chứng NFR03:** chạy script 20 request song song → double-booking = 0.

Kiểm thử bắt buộc (`/backend/tests`): `concurrency` (20 request/1 xe; 1 SV đặt 2 xe cùng lúc), `holds` (release bởi sai chủ bị từ chối), `expire-vs-checkin` (đua giữa hết hạn và nhận xe), `stale-telemetry` (bản tin cũ không ghi đè), `isBookable` (SQL khớp hàm).

---

## §11. Giao diện (gọn, rõ)

- Layout: thanh trên (tên, vai trò, chuông thông báo, đồng hồ demo) + menu theo vai trò.
- **Sinh viên:** Tìm xe, Chi tiết, Chuyến của tôi (đếm ngược), Trả xe, Đỗ xe/Sạc (xe cá nhân), Thông báo.
- **Nhân viên:** Dashboard (bản đồ), Theo dõi xe/trạm, Sự cố, Nhiệm vụ điều chuyển, Hàng đợi camera.
- **Quản lý:** + Điều phối, Sạc thông minh, What-if, Cấu hình, Báo cáo.
- **Admin:** Tài khoản/vai trò, Audit log.
- Mọi lỗi nghiệp vụ hiển thị cùng một kiểu (banner lỗi có mã + gợi ý bước tiếp theo): "xe vừa bị giữ", "Hub mất kết nối", "lịch sạc không còn hợp lệ", "lệnh điều phối không thực hiện được".
- Dữ liệu cũ được gắn nhãn "Dữ liệu có thể chưa cập nhật".

---

## §12. Ghi chú cho báo cáo

- **Development View:** 9 module + `core`, quy tắc "chỉ gọi qua service".
- **Deployment View:** *MVP* = Browser → Render (Express + React tĩnh) → Neon Postgres. *Kiến trúc mục tiêu* = thêm Redis (khóa phân tán khi nhiều instance), MQTT broker (thiết bị thật), TimeSeries DB (telemetry quy mô lớn), Payment Gateway (nếu mở rộng thu phí). Mỗi Node ghi: môi trường chạy, giao thức, trách nhiệm.
- **Global Domain Class Diagram:** User/Role, Student, Vehicle, MobilityHub, ParkingSlot, Charger, Reservation, Trip, ChargingRequest/Allocation/Session, Incident, ...
- **Khai báo Gen AI:** ghi `docs/ai-usage-log.md` ngay từ đầu: công cụ, phạm vi, phần tự chỉnh sửa.
