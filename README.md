# Smart E-Mobility Hub (MVP)

Hệ thống quản lý trạm xe điện thông minh khu đô thị ĐHQG-HCM (thuê xe một chiều, đặt chỗ đỗ, đặt lịch & điều phối sạc thông minh, giám sát vận hành, điều phối xe, mô phỏng What-if).

Tài liệu thiết kế gốc: `docs/DESIGN_BASELINE.md` (v1.0).

## 1. Kiến trúc & Công nghệ

- **Mô hình:** Modular monolith (1 service duy nhất, backend phục vụ luôn frontend đã build tại `frontend/dist`).
- **Backend:** Node.js 20 (JavaScript ESM), Express, `pg` + SQL thuần (pool tối đa 5 kết nối, có retry khi DB thức dậy), `bcryptjs`.
- **Frontend:** React 18 + Vite, CSS viết tay, `react-router-dom`, Leaflet + OpenStreetMap, Chart.js.
- **Database:** PostgreSQL 15+ (Neon Postgres free tier).
- **Triển khai:** Render free web service (512 MB RAM).

## 2. Cấu trúc thư mục

```text
/backend
  /src
    /core        db.js  clock.js  holds.js  notify.js  audit.js  errors.js  auth.js  settings.js  stateMachine.js
    /modules     identity/ hubs/ fleet/ reservation/ parking/ charging/
                 operations/ dispatch/ simulation/ reporting/ simulator/
    app.js  server.js
  /tests
/db
  /migrations    001_init.sql  002_btree_gist.sql
  /seed          seed.js
/frontend        (React 18 + Vite -> build ra /frontend/dist)
/docs            DESIGN_BASELINE.md  ai-usage-log.md

## 3. Chạy demo local không cần database

MVP có chế độ dữ liệu trong bộ nhớ để thử luồng sinh viên, vận hành, mô phỏng và điều phối mà không cần cấu hình Neon. Express phục vụ frontend đã build nên chỉ cần một tiến trình backend.

1. Build frontend bằng `npm --prefix frontend run build`.
2. Trong PowerShell, đặt `$env:DEMO_MODE='memory'` rồi chạy `npm --prefix backend start`.
3. Mở `http://localhost:3000`; mật khẩu các tài khoản demo là `Demo@123`. Khi phát triển giao diện, có thể chạy Vite riêng tại `http://localhost:5173`.

Luồng demo ngắn: đăng nhập `student1` → tìm xe → đặt xe → nhận xe → trả ở Hub khác; sau đó đăng nhập `manager1` → chạy What-if hoặc mở Simulator → vào Điều phối để tạo task → nhận, rời Hub và xác nhận đến. Dữ liệu local chỉ sống trong bộ nhớ của backend và được xóa khi khởi động lại hoặc chọn **Reset về seed**. Đây là chế độ trình diễn, không thay thế luồng DB-backed dùng trên Render/Neon.

Với database thật, chạy migrations tự động cùng backend và nạp dữ liệu bằng `npm run seed` trong thư mục `backend`.

## 4. Render Free và dữ liệu trình diễn

`render.yaml` tạo web service Node trên gói Free, build Vite rồi phục vụ frontend từ backend. Trên Render, cấu hình `DATABASE_URL` trỏ tới PostgreSQL bên ngoài và đặt `DEMO_ACCOUNT_PASSWORD` thành một mật khẩu demo riêng; `SESSION_SECRET` được Render tạo tự động. Không dùng mật khẩu demo mặc định cho website công khai. Web service Free có thể ngủ khi không có truy cập và khởi động lại; vì vậy dữ liệu phải nằm trong PostgreSQL bên ngoài, không dựa vào bộ nhớ tiến trình.

Để nạp dữ liệu lần đầu, hãy dùng một database demo rỗng/riêng và chạy `npm run seed` trong thư mục `backend` với `DATABASE_URL` và `DEMO_ACCOUNT_PASSWORD` đã cấu hình. **Seed xóa toàn bộ dữ liệu ứng dụng hiện có trong database trước khi nạp lại**, không chạy trên database có dữ liệu cần giữ. Các vị trí Hub trong seed là điểm demo xấp xỉ quanh ĐHQG-HCM; cần xác minh tọa độ và quyền đặt trạm trước khi dùng cho vận hành thực tế.

Tài khoản seed: sinh viên `student1` (Đình Quang), `student2` (Vũ Hải), `student3` (Thành Đạt); vận hành `operator1` (Nguyễn Quang); quản lý `manager1` (Mạnh Huy); quản trị `admin1` (Hoàng Vũ). Sinh viên demo còn có `student4` và `student5`; tài khoản seed dùng chung giá trị `DEMO_ACCOUNT_PASSWORD`.