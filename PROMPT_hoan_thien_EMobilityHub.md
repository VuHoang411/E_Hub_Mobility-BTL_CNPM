# Nhiệm vụ: hoàn thiện đồ án Smart E-Mobility Hub

Bạn là kỹ sư full-stack đang hoàn thiện một MVP có sẵn (Node 20 ESM + Express + PostgreSQL, React 18 + Vite). Làm liên tục từ giai đoạn 0 đến 6, không dừng lại hỏi sau mỗi bước. Chỉ dừng khi việc tiếp theo đụng tới database cloud, hoặc thiếu thứ bạn không tự giải quyết được.

## Quy tắc bắt buộc
1. KHÔNG sửa `backend/.env` và KHÔNG kết nối database cloud trong đó. Server tự chạy migration khi khởi động, còn seed và test ghi vào database, nên trước MỌI lệnh server/seed/test phải đặt biến môi trường trỏ về PostgreSQL local, ví dụ:
   `DATABASE_URL=postgres://postgres:postgres@localhost:5432/emob_dev PGSSLMODE=disable`
   In ra host đang dùng trước khi chạy. Không có PostgreSQL local thì dừng và hỏi.
2. Không `git push`, không deploy.
3. Thay đổi schema bằng file migration mới, không sửa migration cũ.
4. Sửa dựa trên code hiện có, không viết lại dự án. Không làm hỏng UC01–05, 14, 15.
5. Không làm giả tính năng (số liệu hard-code, nút không có xử lý). Chỉ ghi "xong" khi đã chạy kiểm chứng.
6. Nguồn yêu cầu, theo thứ tự ưu tiên: đề bài, Use Case Scenario (Submission 1), Class Diagram và Method Descriptions (Submission 3), `docs/DESIGN_BASELINE.md`, góp ý giảng viên. Hãy đọc các file trong `docs/spec/`. Nếu tài liệu mâu thuẫn, chọn một cách và ghi vào `docs/DECISIONS.md`.

## Giai đoạn 0: Khảo sát
Đọc toàn bộ code và tài liệu, chạy build và test trên DB local. Lập `docs/TRACEABILITY.md`: mỗi UC01–UC18 và yêu cầu tự động/phi chức năng ứng với API, màn hình, test và trạng thái.

## Giai đoạn 1: Sửa lỗi đã biết
- UC18: `GET /workspace/reports` lỗi 500 do gọi `EXTRACT` hai lần.
- UC03: `getTableColumnsMap` (fleet/repo.js) và `getNotificationColumns` (reservation/repo.js) truy vấn ngoài transaction, làm cạn pool khi đặt đồng thời lúc mới khởi động. Giữ pool = 5, test 20 yêu cầu song song phải pass.
- UC16: API khóa tài khoản đang trả về `password_hash`.
- UC07: hủy lịch sạc phải kiểm tra chủ sở hữu trước khi giải phóng allocation và hold. Đăng ký sạc và đỗ xe phải kiểm tra xe thuộc người dùng.
- UC06: thiếu mã xe đang gây 500; phải trả lỗi 400 rõ ràng.
- UC17: không cho cấu hình thấp hơn số tài nguyên đang dùng hoặc đã giữ.
- Chế độ bộ nhớ: nhiều API lỗi vì đòi `DATABASE_URL`. Ưu tiên cho chế độ PostgreSQL đầy đủ 18 UC; chế độ bộ nhớ nếu giữ thì không được có màn hình lỗi 500.

## Giai đoạn 2: UC còn thiếu
- UC12: scheduler chạy theo sự kiện và định kỳ. Điểm ưu tiên chuẩn hóa về cùng thang (pin, nhu cầu sắp tới, lịch đặt trước, thời gian chờ); pin ≤ 15% xếp trước; bằng điểm thì ai chờ lâu hơn trước. Kiểm tra cổng tương thích, công suất Hub, không chiếm lịch đã xác nhận, có grace period, xử lý cổng hỏng. Thời gian sạc tính theo dung lượng pin và công suất. Quản lý override kèm lý do.
- UC09: màn hình riêng cho xe và trạm (bản đồ, chi tiết, lịch sử, cảnh báo pin yếu, gợi ý trạm gần nhất, khóa cổng lỗi, yêu cầu bảo trì).
- UC18: lọc theo thời gian/Hub/loại xe, công thức từng KPI, so sánh hai kỳ, cảnh báo thiếu dữ liệu, xuất CSV.

## Giai đoạn 3: Hoàn thiện UC làm một phần
- UC06, UC07: chọn Hub, xe, khung giờ từ danh sách, không gõ UUID. UC07 có cọc GIẢ LẬP (không tích hợp thanh toán thật), hết hạn giữ chỗ, check-in; chỉ tạo phiên sạc khi thiết bị ảo xác nhận cấp điện.
- UC08: chi tiết Hub, bộ lọc, dự báo phụ tải đơn giản có giải thích, ngưỡng tin cậy cho camera.
- UC10: trên PostgreSQL phải chạy đủ đề xuất, duyệt, nhận, rời Hub, đến nơi; giữ xe và ô đích trong một transaction; giữ tồn kho tối thiểu; hỗ trợ hủy, thay xe, hoàn thành một phần.
- UC11: tạo sự cố thì khóa tài nguyên, phân công, SLA và leo thang, xử lý đơn đặt bị ảnh hưởng; không ghi đè trạng thái xe đang có chuyến.
- UC13: đủ các kịch bản (tăng nhu cầu, Hub đầy, nhu cầu sạc tăng, cổng hỏng, xe dồn một chỗ), chạy trên snapshot, so sánh, và áp dụng từng đề xuất sang UC10/UC12 sau khi kiểm tra lại trạng thái thật.
- UC16: tạo, sửa tài khoản, gán/thu hồi vai trò, thu hồi phiên, ghi audit.
- UC17: tạo Hub, sửa giá trị trên giao diện, có phiên bản cấu hình.

## Giai đoạn 4: Tính đúng đắn
Thống nhất enum và chuyển trạng thái giữa các module. Thao tác giữ tài nguyên phải atomic, kiểm tra quyền sở hữu; thông báo gửi sau commit. Tách UC06–18 khỏi `baseline/routes.js` thành các module đúng với README và Component Diagram.

## Giai đoạn 5: Giao diện
Tiếng Việt, dùng tốt trên điện thoại (rộng 360px). Mỗi màn hình có trạng thái đang tải, rỗng, lỗi. Menu đúng theo vai trò.

## Giai đoạn 6: Kiểm chứng và bàn giao
- Test tự động cho luồng chính và ít nhất một luồng lỗi của mỗi UC; chạy lại toàn bộ.
- Đi thử từng UC trên trình duyệt bằng tài khoản đúng vai trò.
- Cập nhật README, `TRACEABILITY.md`, kịch bản demo 7–10 phút.
- Cập nhật `docs/ai-usage-log.md` trung thực: công cụ, phạm vi, mức đóng góp của AI.
- Báo cáo cuối: UC nào đạt (kèm bằng chứng), phần nào chưa làm được, chỗ nào code khác Class Diagram, và migration nào sẽ thay đổi database cloud nếu triển khai.

Sau mỗi giai đoạn: chạy test, commit local, ghi ngắn việc đã làm rồi làm tiếp.
