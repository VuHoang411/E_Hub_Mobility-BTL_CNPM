# Nhật ký quyết định thiết kế

## DEC-003 — Giới hạn hoàn thiện MVP theo PostgreSQL

- **Ngày:** 2026-12-17
- **Bối cảnh:** Đồ án chỉ cần chạy được kịch bản demo §10 trên dữ liệu ảo; workspace có cả nhánh memory/demoStore và nhiều UC mới còn thiếu.
- **Quyết định:** Chỉ triển khai và kiểm chứng PostgreSQL; giữ nguyên nhánh memory/demoStore, không thêm module cấp cao hoặc di chuyển code. Logic UC06–18 mới đặt trong file riêng dưới `backend/src/modules/baseline/`, routes chỉ làm lớp gọi. Migration chỉ thêm file mới và pool tối đa 5 kết nối. Không push/deploy; chỉ commit local khi workspace có Git.
- **Giới hạn ngoài phạm vi của MVP:** SLA/leo thang tự động; thay xe giữa chuyến; overdue; auto-approve; so sánh nhiều kịch bản; xuất CSV; tạo Hub mới; làm mờ camera; dự báo tải §7.6; rà responsive 360px; test riêng cho từng UC. Vẫn giữ các ràng buộc §4, §5.2–5.5, §6 và công thức §7 liên quan.
- **Tác động:** Không đánh dấu UC đạt khi chưa chạy thật qua API/UI. Nếu môi trường không có Git hoặc DB/API bị chặn, ghi rõ giới hạn thay vì giả lập bằng memory mode.

## DEC-004 — Check-in đặt chỗ đỗ UC06

- **Ngày:** 2026-12-17
- **Bối cảnh:** §8 yêu cầu check-in/no-show cho UC06 nhưng không chỉ định lệnh thiết bị cho việc nhận chỗ đỗ; §5.4 chỉ bắt buộc ACK cho các lệnh vật lý được liệt kê.
- **Quyết định:** Check-in PERSONAL là thao tác xác nhận của sinh viên trong khung đặt chỗ, trong một transaction đánh dấu booking `CHECKED_IN`, ô `OCCUPIED` và xe tại ô. Khi rời chỗ, booking hoàn tất và ô được giải phóng. Đặt chỗ TRIP tiếp tục được xác nhận/tiêu thụ trong quy trình trả xe UC05 hiện có; hết giờ booking chưa check-in được xử lý lười thành `NO_SHOW`, tăng strike theo §5.8.
- **Tác động:** Không thêm device command không có trong baseline; dữ liệu trạng thái xe/ô được cập nhật nguyên tử trên PostgreSQL.

## DEC-001 — Không có bộ tài liệu `docs/spec/` trong workspace

- **Ngày:** 2026-12-17
- **Bối cảnh:** Prompt yêu cầu đối chiếu đề bài, Use Case Scenario (Submission 1), Class Diagram/Method Descriptions (Submission 3), baseline và góp ý giảng viên. Workspace hiện không có `docs/spec/`, Submission 1/3 hoặc góp ý giảng viên.
- **Quyết định:** Dùng `docs/DESIGN_BASELINE.md` làm nguồn kỹ thuật hiện có, không suy đoán nội dung các tài liệu vắng mặt; ghi rõ giới hạn này trong `docs/TRACEABILITY.md`.
- **Tác động:** Ma trận truy xuất là đánh giá ban đầu, không thay thế đối chiếu với tài liệu đồ án gốc. Cần bổ sung nguồn gốc khi có.

## DEC-002 — Cọc giả lập trong UC07

- **Ngày:** 2026-12-17
- **Bối cảnh:** Prompt hoàn thiện đề cập cọc GIẢ LẬP, trong khi baseline §0.4, §5.8 và tiêu chí UC07 §8 xác định không có thanh toán/tiền cọc, dùng hold có hạn và chính sách no-show.
- **Quyết định:** Theo baseline hiện hành: không thêm cọc giả lập; giữ hold, hạn check-in và no-show. Nếu giảng viên yêu cầu cọc giả lập, cần cập nhật baseline/đặc tả có thẩm quyền trước khi đổi code.
- **Tác động:** Tránh tạo hành vi thanh toán không có trong nguồn thiết kế chuẩn đang có.
