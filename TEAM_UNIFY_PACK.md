# GÓI THỐNG NHẤT CHO CẢ NHÓM — Smart E-Mobility Hub

Mục đích: mọi thành viên sửa tài liệu của mình theo **cùng một mô hình** (`DESIGN_BASELINE.md`), để Sub2/Sub3/Final khớp nhau và khớp với code.

Quy trình đề xuất:
1. Cả nhóm họp 1 buổi, đọc Baseline, **chốt hoặc sửa** (mỗi người xác nhận phần UC của mình). Sau buổi họp, Baseline là bản đóng băng v1.0.
2. Mỗi người dùng **Prompt A** (mục 4) để sửa phần UC của mình.
3. Một người (bạn) dùng **Prompt B, C, D** (mục 5) để dựng sơ đồ tổng.
4. Gộp thành Sub3 mới → gộp Final.

---

## 1. Bảng đổi tên (Glossary): "cái gì của ai" → "tên chuẩn"

### 1.1 Thực thể dùng chung
| Tên cũ (xuất hiện ở đâu) | Tên chuẩn | Ghi chú |
|---|---|---|
| Hub, MobilityHub, cls_MobilityHub | **MobilityHub** (bảng `hubs`) | |
| ChargingStation (UC07, UC09) | **MobilityHub** (khu sạc của Hub) | Không có "trạm sạc" riêng. UC07 "chọn trạm" = chọn Hub có cổng tương thích, rồi chọn Charger. |
| ChargingPoint, ChargingPort | **Charger** (bảng `chargers`) | |
| ParkingSlot | **ParkingSlot** | |
| Vehicle, ElectricBike, ElectricMotorcycle | **Vehicle** (`type` = BIKE \| MOTORCYCLE, `ownership` = SHARED \| PERSONAL) | Lớp con vẫn có thể vẽ trong sơ đồ nếu muốn |
| User, Student, Operator, OperationsUser, Staff, Tài khoản | **User** + **Role** (STUDENT, OPERATOR, MANAGER, ADMIN) | Student, Operator... là *vai trò*, không phải lớp riêng |
| Vai trò, Quyền, TàikhoảnVaiTrò, LichSuThayDoi | **Role, Permission, UserRole, AuditLog** | |
| Reservation | **Reservation** | |
| (chưa có) | **Trip** | Reservation → Trip → trả xe |
| (UC06) | **ParkingBooking** (mode TRIP \| PERSONAL) | |
| ChargingSchedule + TimeSlot | **ChargingRequest** (PRE_BOOKED) + **ChargingAllocation** + **ResourceHold** | Không còn lớp TimeSlot |
| ChargingSession | **ChargingSession** | Chỉ tạo sau ACK cấp điện |
| DepositPayment, PaymentGateway | **Bỏ** | Thay bằng chính sách no-show |
| Mọi `…Gateway` (IoTSensorGateway, StationDeviceGateway, TelematicsGateway, StationIoTGateway) | **DeviceGateway** (interface) | Hiện thực: `VirtualDevice` |
| NotificationService, DichVuThongBao | **NotificationService** | Ghi bảng `notifications` |
| IStateStore, InMemoryStateStore | **Repository** (PostgreSQL) | |
| Redis lock, Redlock, LockManager, TimerQueue | **ResourceHold** + khóa dòng DB + `expireIfDue` | |
| IncidentAlert (UC08), Alert (UC15) | **Alert** | |
| IncidentTicket (UC08), MaintenanceRequest (UC09), Incident (UC11) | **Incident** (+ **MaintenanceRequest** gắn Incident) | UC08, UC09 tạo Incident qua UC11, không có ticket riêng |
| SuspiciousEvent, AIConfig, AIFeedback | **CameraEvent**; ngưỡng nằm ở `settings`; phản hồi nằm ở `CameraEvent.status = REJECTED` | |
| Violation | **Violation** | |
| HubStatus, VehicleTelemetry, StationTelemetry, TelemetryRecord | **Telemetry** (`source_type` = VEHICLE \| SLOT \| CHARGER) | `HubStatus` chỉ là DTO |
| DemandForecaster | **DemandForecaster** | |
| SimulationScenario, SimulationResult, DispatchSuggestion, NetworkSnapshot | **Scenario, SimulationResult, SimulationSuggestion, NetworkSnapshot** | |
| CauHinhHub, NguongVanHanh, DichVuCauHinhHub | **HubConfig, Setting, HubConfigService** | |
| YeuCauBaoCao, BaoCao, ChiSoThongKe, DichVuBaoCao, KhoDuLieuVanHanh | **ReportRequest, Report, Kpi, ReportService, ReportRepository** | |
| DichVuIoT | **Bỏ** (đã có DeviceGateway) | |

### 1.2 Trạng thái
| Cũ | Chuẩn |
|---|---|
| Slot: EMPTY, RESERVED_SLOT, OUT_OF_SERVICE, FREE (UC10–12) | **FREE, OCCUPIED, FAULTY, MAINTENANCE** (không còn RESERVED_SLOT: đặt trước là *hold*) |
| Charger/Port: AVAILABLE, RESERVED, FAULT_LOCKED, OFFLINE, LOCK_PENDING, OCCUPIED_IDLE, BOOKED, FAULTY | **FREE, CHARGING, IDLE_OCCUPIED, FAULTY, MAINTENANCE** (mất tín hiệu là *cảnh báo*; "đã đặt" là *hold*) |
| Vehicle: CHARGING_PENDING, UNAVAILABLE, … | **AVAILABLE, RESERVED, IN_USE, PENDING_INSPECTION, NEEDS_CHARGE, CHARGING, IN_TRANSIT, MAINTENANCE** (+ `health`) |
| TimeSlot: LOCKED, BOOKED | Bỏ. Dùng `ResourceHold.status`: ACTIVE, RELEASED, CONSUMED, EXPIRED |
| Schedule: PENDING_DEPOSIT, CONFIRMED, STARTED | Request: WAITING, ALLOCATED, FULFILLED, CANCELLED, EXPIRED |

Toàn bộ vòng đời còn lại: Baseline §4.

---

## 2. Mẫu đặc tả phương thức (MỘT mẫu duy nhất cho mọi UC)

### 2.1 Bảng phương thức của mỗi lớp
| Method | Parameters (tên: kiểu) | Return | Mô tả (1–2 câu) | Pre-condition | Post-condition | Ngoại lệ chính |
|---|---|---|---|---|---|---|

### 2.2 Phương thức "nòng cốt" (khoảng 3–6 mỗi UC, những chỗ có thuật toán/giao dịch)
```
Tên: <Service>.<method>(<param: kiểu>, ...): <kiểu trả về>
Liên quan: UCxx, bước/luồng/quy tắc (VD: UC03 bước 6, E1, BR2)
Mục đích:
Input / Output:
Pre-conditions:
Post-conditions:
Ranh giới Transaction: BEGIN ... COMMIT (liệt kê thứ tự khóa: user → vehicle → slot)
Tài nguyên được giữ (Hold): loại, chủ sở hữu, thời hạn
Pseudocode:
   1. ...
Ngoại lệ & xử lý: mã lỗi → hành động
Công thức/ngưỡng: (ghi rõ, trỏ về Baseline §6, §7)
```
**Quy tắc:** tên lớp tiếng Anh; chữ ký phương thức khớp code; ngưỡng và công thức **trỏ về Baseline**, không tự bịa số mới.

---

## 3. Việc cần làm của từng thành viên

| Thành viên | UC | Phải sửa (theo Baseline) |
|---|---|---|
| **Quan** | 01–03 | Bỏ Redis/MQTT/TimerQueue/SMS → dùng Hold + khóa DB + `expireIfDue` + `notifications`. `RESERVED_SLOT`/`EMPTY` → FREE/OCCUPIED. `isAvailable()` thêm `health = GOOD` và "không có hold"; dùng chung `isBookable`. Thêm `unmet_demand_events` khi không có xe. |
| **Hải** | 04–06 | **Làm mới hoàn toàn** Class Diagram và Method Descriptions (Sub3 đang thiếu). UC04: UNLOCK → ACK → IN_USE + tạo Trip. UC05: chọn Hub → ô → LOCK + CHECK_DOCK ACK → kết thúc Trip → phân loại sau trả. UC06: hai chế độ TRIP/PERSONAL, hold theo thời gian, không đổi status ô lúc đặt. Sửa precondition UC06 cho khớp. |
| **Quang** | 07–09 | **Bỏ toàn bộ thanh toán/cọc** (DepositPayment, PaymentGateway, hoàn tiền, idempotency) → no-show policy. Đổi TimeSlot/Schedule → Request + Allocation + Hold. UC08/09 tạo Incident qua UC11 (bỏ IncidentTicket, MaintenanceRequest riêng). Đổi tên trạng thái cổng theo §1.2. **Giữ nguyên** ngưỡng camera, dedup, làm mờ ảnh, công thức dự báo tải, tiêu chí chọn trạm (rất tốt). Sửa ngưỡng công suất tối thiểu thành 0.2 kW. |
| **Đạt** | 10–12 | Thêm xác nhận xe rời Hub nguồn (IN_TRANSIT), xác nhận ô đích + pin + health khi đến, giữ đồng thời xe nguồn + ô đích trong một transaction, PARTIALLY_COMPLETED. UC11: `releaseResource` kiểm incident khác/hold/vật lý; xe IN_USE theo §5.7; vòng đời AFFECTED → REASSIGNED/CANCELLED/COMPENSATED. UC12: chuẩn hóa điểm [0,1] + trọng số (§7.2), công thức thời gian sạc có dung lượng pin (§7.3), không chiếm cổng đã đặt trước, bảo vệ phiên đang chạy, Session chỉ tạo sau ACK. Bỏ `IStateStore/InMemoryStateStore`. Viết pseudocode cho 3–4 phương thức nòng cốt mỗi UC. |
| **Vũ** | 13–15 | `applySuggestion`: revalidate live state, trạng thái **theo từng đề xuất** (PROPOSED/APPLIED/REJECTED/STALE), tách `REDIRECT_USERS` / `ALT_TRANSPORT` khỏi `RELOCATE_VEHICLE`. Công thức mô phỏng §7.7. `validatePayload`: ngăn bản tin cũ ghi đè (seq/sensor_ts). UC15: `dedup_key` có `resource_id`, phân biệt MỚI/LẶP/TĂNG MỨC. Bỏ MQTT/TimeSeries DB. |
| **Huy** | 16–18 | **Đổi toàn bộ tên lớp sang tiếng Anh** (§1.1). UC16: mô tả hash mật khẩu, kiểm quyền người thực hiện, `token_version`, `audit_logs`. UC17: các ràng buộc (min ≤ max ≤ sức chứa; không giảm ô dưới số đang dùng/giữ; ngưỡng dưới/trên), `Configuration Version`. UC18: công thức KPI §7.8, so sánh chuẩn hóa theo ngày + độ đầy đủ dữ liệu. Viết pseudocode cho phương thức nòng cốt. **Cộng thêm:** Global Domain Class Diagram (Prompt C), Deployment View (Prompt D2). |

---

## 4. PROMPT A — mỗi người dán vào AI để sửa phần UC của mình

Thay các phần trong `[[...]]`, đính kèm: `DESIGN_BASELINE.md`, `TEAM_UNIFY_PACK.md` (mục 1–2) và file docx cũ của mình.

```
Bạn là trợ lý biên tập tài liệu Công nghệ phần mềm. Tôi là [[TÊN]], phụ trách [[UC ...]] của đề tài Smart E-Mobility Hub.

Tôi đính kèm:
(1) DESIGN_BASELINE.md: mô hình thống nhất của cả nhóm (NGUỒN SỰ THẬT, không được đổi).
(2) Bảng đổi tên + mẫu đặc tả trong TEAM_UNIFY_PACK.md.
(3) Tài liệu Sub1/Sub3 cũ của tôi.
(4) Danh sách feedback của Thầy liên quan UC của tôi: [[dán các góp ý số ... từ hai file feedback]].

Hãy sửa lại phần UC của tôi theo các bước:
BƯỚC 1 — So khớp: lập bảng liệt kê mọi tên lớp, thuộc tính, trạng thái, ngưỡng trong bản cũ; cột bên cạnh là tên chuẩn theo Baseline; đánh dấu cái nào PHẢI đổi, cái nào BỎ (Redis, MQTT, thanh toán, SMS...).
BƯỚC 2 — Liệt kê mâu thuẫn còn lại giữa UC của tôi và Baseline (nếu có) để tôi quyết định. KHÔNG tự ý thay đổi Baseline.
BƯỚC 3 — Viết lại:
  a) Danh sách lớp (entity / service / controller / interface) và quan hệ (Association, Aggregation, Composition, Dependency + multiplicity).
  b) Với mỗi lớp: bảng phương thức theo mẫu 2.1.
  c) 3–6 phương thức nòng cốt theo mẫu 2.2, có pseudocode, ranh giới Transaction, hold, ngoại lệ, công thức/ngưỡng trỏ về Baseline.
  d) Ánh xạ mỗi góp ý của Thầy → thay đổi cụ thể đã làm (bảng: góp ý # | đã sửa ở đâu | cách sửa).
BƯỚC 4 — Tự kiểm: chạy checklist sau và báo PASS/FAIL từng dòng:
  [ ] Không còn Redis/MQTT/TimerQueue/thanh toán/SMS.
  [ ] Mọi trạng thái đúng bộ enum Baseline §4.
  [ ] Mọi "giải phóng tài nguyên" đi qua Hold và kiểm tra chủ sở hữu.
  [ ] Mọi thao tác vật lý có bước xác nhận Device Command ACK.
  [ ] Không gửi thông báo trước COMMIT.
  [ ] Ngưỡng/công thức lấy từ Baseline §6–§7.
  [ ] Tên lớp tiếng Anh, chữ ký phương thức nhất quán giữa sơ đồ và bảng.
Trả lời bằng tiếng Việt, giữ thuật ngữ kỹ thuật tiếng Anh. Không bịa tính năng ngoài Baseline.
```

Lưu ý: AI sinh ra chỉ là **bản nháp**. Người phụ trách phải đọc kỹ, sửa cho đúng ý và hiểu từng phần (đề chấm điểm điều này). Ghi lại prompt đã dùng vào `docs/ai-usage-log.md`.

---

## 5. Prompt dựng sơ đồ (một người làm, dán vào AI, dùng Mermaid hoặc PlantUML)

Render sơ đồ ở mermaid.live hoặc plantuml.com. **Nền trắng, chữ ≥ 12pt, hiển thị đầy đủ multiplicity** (feedback #4 chê nền tối, chữ nhỏ).

### Prompt B — ERD từ Baseline
```
Đính kèm DESIGN_BASELINE.md §3. Hãy sinh mã Mermaid `erDiagram` cho TOÀN BỘ bảng, nhưng chia thành 5 sơ đồ nhỏ cho dễ đọc, mỗi sơ đồ có các bảng "cầu nối" lặp lại ở rìa:
  (1) Định danh & phân quyền, (2) Hạ tầng & xe & chuyến đi, (3) Giữ tài nguyên & đỗ xe & sạc,
  (4) Vận hành (telemetry, alert, incident, camera), (5) Điều phối & mô phỏng & báo cáo.
Mỗi bảng liệt kê khóa chính, khóa ngoại và 3–6 cột quan trọng (không liệt kê hết). Ghi cardinality đúng (||--o{ ...). Sau đó xuất thêm bảng chú giải ngắn: mỗi quan hệ nghĩa là gì.
```

### Prompt C — Global Domain Class Diagram (feedback #4, #5)
```
Đính kèm DESIGN_BASELINE.md và Bảng đổi tên. Sinh mã Mermaid `classDiagram` cho Global Domain Class Diagram với đúng các lớp:
User, Role, Permission, Vehicle, MobilityHub, ParkingSlot, Charger, Reservation, Trip, ParkingBooking, ResourceHold,
ChargingRequest, ChargingAllocation, ChargingSession, Incident, Alert, CameraEvent, RelocationPlan, RelocationTask, Scenario, SimulationResult, SimulationSuggestion.
Chỉ vẽ thuộc tính chính (khóa, trạng thái enum, thời gian) và multiplicity trên mọi quan hệ. Dùng đúng Association / Aggregation / Composition / Inheritance:
 - MobilityHub ◆— ParkingSlot, Charger (Composition); MobilityHub o— Vehicle (Aggregation).
 - Reservation —> Trip (1..0..1); Reservation, ParkingBooking, ChargingAllocation, RelocationTask đều "sở hữu" ResourceHold.
 - RelocationPlan ◆— RelocationTask; SimulationResult ◆— SimulationSuggestion.
Thêm các enum chính (VehicleStatus, SlotStatus, ChargerStatus, ReservationStatus) dạng <<enumeration>> theo Baseline §4.
Kèm bảng "Mỗi lớp xuất hiện ở UC nào" (ma trận lớp × UC).
```
Sau đó mỗi người vẽ **Class Diagram chi tiết của UC mình** (thêm Service/Controller) bằng cách yêu cầu AI "mở rộng từ Global Diagram, chỉ thêm lớp của UC xx".

### Prompt D1 — Development View (feedback #1)
```
Dựa trên DESIGN_BASELINE.md §1: vẽ Component Diagram (Mermaid `flowchart` hoặc PlantUML) với 3 tầng: Presentation (React SPA), Application (9 module: identity, hubs, fleet, reservation, parking, charging, operations, dispatch, simulation, reporting, simulator) và Core (db, clock, holds, notify, audit, auth, stateMachine, settings), cùng Data (PostgreSQL).
Chỉ vẽ phụ thuộc cho phép: module → module khác CHỈ qua Service; mọi module → Core. Cấm module đọc bảng của module khác.
Kèm bảng: mỗi module có trách nhiệm, interface công khai (liệt kê hàm service), được phép gọi module nào. Bố cục theo tầng, không đường chéo chồng chéo; đặt nhãn dependency (<<uses>>).
```

### Prompt D2 — Deployment View (feedback #2)
```
Vẽ hai Deployment Diagram: (a) MVP: Browser → Render Web Service (Express + React tĩnh) → Neon PostgreSQL; Virtual Device nằm TRONG tiến trình backend. (b) Kiến trúc mục tiêu: thêm API Gateway/Load Balancer, nhiều instance Backend, Redis (khóa phân tán), MQTT Broker + IoT Gateway + thiết bị thật, TimeSeries DB, Payment Gateway (nếu mở rộng).
Với từng Node ghi: môi trường chạy, giao thức (HTTPS/REST, SQL qua TLS, MQTT...), trách nhiệm, và lý do quyết định kiến trúc. Lập bảng phân biệt rõ "MVP" và "Mục tiêu" (đặc biệt Redis, MQTT, TimeSeries DB, Payment Gateway, InMemoryStateStore → PostgreSQL).
```

---

## 6. Tin nhắn gợi ý gửi nhóm

> Nhóm ơi, sau khi đọc feedback Thầy mình thấy các phần đang lệch tên lớp, trạng thái và công nghệ. Mình đã gom lại thành 1 file **DESIGN_BASELINE.md** (mô hình chung) cùng **TEAM_UNIFY_PACK.md** (bảng đổi tên, mẫu đặc tả, prompt sửa tài liệu). Mọi người đọc phần UC của mình trong §8 của Baseline và bảng việc cần làm ở mục 3 của Pack. Mình đề xuất họp 1 buổi để chốt Baseline v1.0. Điểm thay đổi lớn nhất: bỏ thanh toán/cọc ở UC07 (Sub1 đã ghi ngoài phạm vi), bỏ Redis/MQTT, dùng "Hold" chung cho mọi tài nguyên. Mỗi người cần hiểu và tự chỉnh nội dung do AI hỗ trợ (đề yêu cầu khai báo rõ). Chốt hạn sửa tài liệu: [[ngày]].

---

## 7. Cấu trúc báo cáo Final (1 file PDF theo đề)

1. **Sub1:** đặc tả, stakeholder, mục tiêu, phạm vi (cập nhật: ghi giả định và hạn chế §0), Use-case diagram, UC scenario (đã sửa), NIR, NFR.
2. **Sub2:** UI mockup (**ảnh chụp từ app thật**), Sequence + Activity diagram (cập nhật theo UC đã sửa; UC04–06 phải có lifeline thiết bị), State-chart (bonus: dùng §4 Baseline).
3. **Sub3:** Development view, Deployment view, Global Domain Class Diagram, Class Diagram + Method Descriptions từng UC, ERD, Test case (bonus: `verify-report.md`).
4. **Final:** chuỗi màn hình demo (ảnh chụp theo kịch bản §10), **phần khai báo Gen AI** (công cụ: Claude, Gemini; phạm vi: thiết kế, sinh code, sinh bản nháp tài liệu; phần nhóm tự chỉnh/kiểm chứng; liên kết `ai-usage-log.md`), bài học kinh nghiệm.

**Nên làm UI mockup từ chính app** vì Thầy đã chê UI Mockup thiếu UC03–07 (feedback Sub2 #1).
