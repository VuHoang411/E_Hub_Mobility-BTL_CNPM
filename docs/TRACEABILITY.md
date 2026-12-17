# Ma trận truy xuất yêu cầu — lần khảo sát ban đầu

Cập nhật: 2026-12-17. Đánh giá dựa trên `docs/DESIGN_BASELINE.md` và code hiện có; `docs/spec/` cùng tài liệu Submission 1/3 không có trong workspace, vì vậy ma trận này chưa thể đối chiếu với các nguồn đó. Không có mục nào được đánh dấu **Đạt** nếu chưa có bằng chứng tương ứng.

## Use cases

| UC | API / module hiện có | Màn hình hiện có | Test hiện có | Trạng thái sau lần sửa mã nguồn này |
|---|---|---|---|---|
| 01 Tìm Hub/xe | `/api/hubs/search`, fleet | `StudentSearchPage` | `fleet.isBookable.test.js` | Có luồng chính; regression SQL-vs-JS có test. Chưa xác minh mới vì thiếu DB local. |
| 02 Chi tiết xe | fleet vehicle detail | `StudentVehicleDetailPage` | `fleet.isBookable.test.js` | Có luồng chi tiết; chưa kiểm tra mọi telemetry cũ/null qua trình duyệt. |
| 03 Đặt xe | reservation routes/service/repo | `StudentHubDetailPage`, trip pages | `concurrency.test.js` | Transaction/hold; test nền Aiven ngày 2026-12-17: 20 yêu cầu tranh cùng xe chỉ 1 thành công; expire-vs-checkin và sai chủ hold cùng pass. |
| 04 Nhận xe | reservation + operations/device command | `StudentTripPage` | Chưa thấy test luồng UC04 riêng | Có một phần; cần chạy ACK/FAIL trên DB và UI. |
| 05 Trả xe | reservation + operations/device command | `StudentReturnPage` | Chưa thấy test luồng UC05 riêng | Có một phần; cần kiểm chứng DB/UI, gồm Hub đầy và báo lỗi xe. |
| 06 Đặt chỗ đỗ | `POST /api/workspace/parking` | `/student/personal` (`WorkspacePage`) | Chưa thấy | Đã thêm lỗi 400 rõ khi thiếu xe/Hub và xác minh xe cá nhân thuộc người dùng. Chưa có lựa chọn tài nguyên hoàn chỉnh hoặc check-in/no-show. |
| 07 Lịch sạc | `/api/workspace/charging*` | `/student/personal` (`WorkspacePage`) | Chưa thấy | Đã kiểm tra quyền sở hữu và hủy có khóa/transaction; chưa có check-in/ACK/session/no-show hoàn chỉnh. |
| 08 Giám sát mạng lưới | baseline + operations/camera | `/ops/dashboard`, `/ops/camera` | Chưa thấy UC08 riêng | Một phần; thiếu/đang kiểm chứng bộ lọc và dự báo tải. |
| 09 Theo dõi xe/trạm | workspace route | `/ops/tracking` (đang dùng dashboard) | Chưa thấy | Chưa đạt; chưa có màn hình theo dõi riêng, lịch sử và đề xuất trạm đầy đủ. |
| 10 Điều phối | `/api/workspace/dispatch/*` | `/ops/tasks`, `/manager/dispatch` | Chưa thấy UC10 DB flow | Chưa đạt trên DB: action workflow hiện từ chối chế độ DB; cần giữ xe + ô đích nguyên tử. |
| 11 Sự cố | `/api/workspace/incidents*`, operations | `/ops/incidents` | Chưa thấy UC11 riêng | Một phần; tạo sự cố chưa khóa tài nguyên/leo thang SLA/xử lý reservation bị ảnh hưởng đầy đủ. |
| 12 Sạc thông minh | charging request API hiện có | `/manager/charging` | Chưa thấy UC12 riêng | Chưa đạt; chưa có scheduler ưu tiên và vòng đời sạc đầy đủ. |
| 13 What-if | `/api/workspace/simulation/*` | `/manager/simulation` | Chưa thấy UC13 riêng | Một phần; chưa có đủ kịch bản, so sánh và apply từng đề xuất có revalidate. |
| 14 Telemetry | `/api/telemetry/ingest`, operations | Simulator/monitoring | `operations.telemetry.test.js` | Test unit `UC14 telemetry ordering and freshness`: 5/5 pass ngày 2026-12-17; chưa có bằng chứng API end-to-end. |
| 15 Cảnh báo | operations alert service/routes | dashboard/notifications | `operations.telemetry.test.js` | Có test kiểm tra hiện có pass; cần xác minh dedup/escalation đầy đủ qua API/UI. |
| 16 Tài khoản/phân quyền | `/api/workspace/accounts*` | workspace quản trị | Chưa thấy | Đã loại `password_hash` khỏi GET/PATCH response; CRUD và cấp/thu hồi vai trò, chặn admin cuối còn thiếu. |
| 17 Cấu hình Hub | `/api/workspace/config*` | workspace cấu hình | Chưa thấy | Đã thêm chặn giảm sức chứa dưới số ô đang dùng/giữ và số xe hiện có; tạo Hub/UI chỉnh sửa còn thiếu. |
| 18 Báo cáo | `/api/workspace/reports` | workspace báo cáo | Chưa thấy | Đã sửa phép tính charging-hours và dùng demo clock; bộ KPI đầy đủ, lọc, so sánh kỳ và CSV còn thiếu. |

## Yêu cầu tự động, phi chức năng và kiểm chứng

| Yêu cầu | Bằng chứng hiện có | Trạng thái |
|---|---|---|
| Pool PostgreSQL tối đa 5 | `backend/src/core/db.js` cấu hình `max: 5` | Code xác nhận; concurrency suite chạy qua Aiven thành công. |
| UC03: 20 yêu cầu đồng thời, chỉ một thành công | `backend/tests/concurrency.test.js` | Đã chạy trên Aiven demo ngày 2026-12-17: 1 thành công, 19 nhận 409 như kỳ vọng. |
| Schema chỉ đổi qua migration mới | Các migration trong `db/migrations/` | Tuân thủ trong lần sửa này; không sửa migration. |
| Không lộ mật khẩu băm | API tài khoản | Đã bỏ trường khỏi hai response tài khoản; chưa chạy test API. |
| API DB-backed trong memory mode không trả 500 do thiếu DB URL | Error middleware | Thiếu `DATABASE_URL` giờ trả 503 có giải thích; đây là báo lỗi có chủ đích, không phải triển khai memory backend. |
| Build và test toàn bộ | `frontend/package.json`, `backend/package.json` | Backend tests: 11/11 pass trên Aiven ngày 2026-12-17. Frontend build chưa chạy lại trong nhiệm vụ này. |
| Đi thử 18 UC trên trình duyệt | Chưa có bằng chứng | Chưa thực hiện; cần môi trường DB local và tài khoản seed. |
| Responsive 360px, trạng thái loading/empty/error | CSS/pages | Chưa rà soát toàn bộ. |

## Bằng chứng chạy nền — 2026-12-17

- Đích database được xác nhận bằng `SELECT 1`: PostgreSQL Aiven demo `pg-14f0701c-hoangvu-f2c0.k.aivencloud.com:23664` (không ghi credential). Người dùng xác nhận đây là DB demo và cho phép xóa/nạp lại.
- Migration: `runMigrations()` trên Aiven, kết quả `0` migration mới (đã ở phiên bản mới nhất).
- Seed: `node ../db/seed/seed.js` trong `backend`; hoàn tất thành công, log báo 9 users, 6 hubs, 68 vehicles, 2,544 trips và 24,198 hub_metrics. Seed có hành vi TRUNCATE trước khi nạp.
- Tests: `npm --prefix backend test`; 11/11 pass, 3 suites, 0 fail. Bao gồm 20 đặt xe đồng thời, 1 đặt xe/user, expire-vs-checkin + grace, release sai owner, SQL/JS `isBookable`, và 5 telemetry freshness/ordering checks.
- Một lệnh phụ trợ thử in host từ workspace root không tìm thấy package `dotenv`; npm test vẫn hoàn tất và suite concurrency tự load `backend/.env`. Host được in xác nhận ngay trước đó trong phiên seed cùng endpoint.
- Chưa chạy server/API walkthrough UC01–05, chưa chạy lại frontend build cho nhiệm vụ này. Không có bằng chứng API nên các UC chưa được đánh dấu **Đạt**.
- `docs/spec/` cùng Submission 1/3 vẫn chưa có trong workspace; cần bổ sung để đối chiếu nguồn yêu cầu.
