import React from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import ErrorBanner from './components/ErrorBanner.jsx';
import Layout from './components/Layout.jsx';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import LoginPage, { getDefaultRouteForUser } from './pages/LoginPage.jsx';
import NotificationsPage from './pages/NotificationsPage.jsx';
import SimulatorPage from './pages/SimulatorPage.jsx';
import StudentHubDetailPage from './pages/StudentHubDetailPage.jsx';
import StudentSearchPage from './pages/StudentSearchPage.jsx';
import StudentVehicleDetailPage from './pages/StudentVehicleDetailPage.jsx';
import StudentTripPage from './pages/StudentTripPage.jsx';
import StudentReturnPage from './pages/StudentReturnPage.jsx';
import WorkspacePage from './pages/WorkspacePage.jsx';
import TrackingPage from './pages/TrackingPage.jsx';

function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="fullscreen-center">
        <div className="card">Đang tải phiên đăng nhập...</div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return children;
}

function RequireAccess({ permission = null, roles = null, children }) {
  const { user, hasPermission, hasRole } = useAuth();

  if (permission && !hasPermission(permission)) {
    return (
      <section className="page-section">
        <ErrorBanner
          error={{
            code: 'MISSING_PERMISSION',
            message: `Tài khoản "${user?.username}" không có quyền ${permission} để truy cập màn hình này.`,
            hint: 'Chuyển sang tài khoản có vai trò phù hợp hoặc liên hệ Quản trị viên.',
          }}
        />
      </section>
    );
  }

  if (Array.isArray(roles) && roles.length > 0 && !roles.some((r) => hasRole(r))) {
    return (
      <section className="page-section">
        <ErrorBanner
          error={{
            code: 'ROLE_FORBIDDEN',
            message: `Màn hình này chỉ dành cho vai trò: ${roles.join(', ')}.`,
            hint: 'Chọn một chức năng trong menu bên trái tương ứng với vai trò của bạn.',
          }}
        />
      </section>
    );
  }

  return children;
}

function RoleHomeRedirect() {
  const { user } = useAuth();
  return <Navigate to={getDefaultRouteForUser(user)} replace />;
}

/**
 * Trang giu cho cho tung vai tro/UC chua xay dung.
 * Cac giai doan P1.2..P4 se lan luot thay the tung route bang man hinh nghiep vu day du.
 */
function RolePlaceholderPage({ title, roleGroup, ucRef, description }) {
  const { user } = useAuth();
  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <span className="badge">{roleGroup}</span>{' '}
          <span className="badge">{ucRef}</span>
          <h1>{title}</h1>
          <p className="muted">{description}</p>
        </div>
      </div>

      <div className="card placeholder-card">
        <p>
          Khung phân quyền và điều hướng cho màn hình <strong>{title}</strong> đã sẵn sàng.
        </p>
        <p className="muted">
          Tài khoản hiện tại: <strong>{user?.username}</strong> — Vai trò:{' '}
          <code>{(user?.roles || []).join(', ')}</code>
        </p>
        <p className="muted">
          Quyền hiệu lực: <code>{(user?.permissions || []).join(', ')}</code>
        </p>
      </div>
    </section>
  );
}

function NotFoundInsideApp() {
  return (
    <section className="page-section">
      <div className="card">
        <h2>404 — Không tìm thấy màn hình</h2>
        <p className="muted">Đường dẫn bạn truy cập không tồn tại trong hệ thống.</p>
      </div>
    </section>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />

        <Route
          path="/"
          element={
            <RequireAuth>
              <Layout />
            </RequireAuth>
          }
        >
          <Route index element={<RoleHomeRedirect />} />

          {/* Nhom man hinh Sinh vien (§11) */}
          <Route
            path="student/search"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['STUDENT']}>
                <StudentSearchPage />
              </RequireAccess>
            }
          />
          <Route
            path="student/hubs/:id"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['STUDENT']}>
                <StudentHubDetailPage />
              </RequireAccess>
            }
          />
          <Route
            path="student/vehicles/:id"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['STUDENT']}>
                <StudentVehicleDetailPage />
              </RequireAccess>
            }
          />
          <Route
            path="student/my-trip"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['STUDENT']}>
                <StudentTripPage />
              </RequireAccess>
            }
          />
          <Route
            path="student/return"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['STUDENT']}>
                <StudentReturnPage />
              </RequireAccess>
            }
          />
          <Route
            path="student/personal"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['STUDENT']}>
                <WorkspacePage mode="personal" title="Đỗ xe & Lịch sạc (Xe cá nhân)" uc="UC06–UC07" />
              </RequireAccess>
            }
          />

          {/* Nhom man hinh Nhan vien van hanh (§11) */}
          <Route
            path="ops/dashboard"
            element={
              <RequireAccess permission="VIEW_HUB" roles={['OPERATOR', 'MANAGER', 'ADMIN']}>
                <WorkspacePage mode="dashboard" title="Dashboard Giám sát mạng lưới" uc="UC08, UC15" />
              </RequireAccess>
            }
          />
          <Route
            path="ops/tracking"
            element={
              <RequireAccess permission="MANAGE_INCIDENT">
                <TrackingPage />
              </RequireAccess>
            }
          />
          <Route
            path="ops/incidents"
            element={
              <RequireAccess permission="MANAGE_INCIDENT">
                <WorkspacePage mode="incidents" title="Quản lý Sự cố" uc="UC11" />
              </RequireAccess>
            }
          />
          <Route
            path="ops/tasks"
            element={
              <RequireAccess permission="MANAGE_DISPATCH">
                <WorkspacePage mode="dispatch" title="Nhiệm vụ điều chuyển" uc="UC10" />
              </RequireAccess>
            }
          />
          <Route
            path="ops/camera"
            element={
              <RequireAccess permission="VIEW_EVIDENCE">
                <WorkspacePage mode="camera" title="Hàng đợi sự kiện Camera" uc="UC08" />
              </RequireAccess>
            }
          />

          {/* Nhom man hinh Quan ly (§11) */}
          <Route
            path="manager/dispatch"
            element={
              <RequireAccess permission="MANAGE_DISPATCH" roles={['MANAGER', 'ADMIN']}>
                <WorkspacePage mode="dispatch" title="Điều phối cung–cầu" uc="UC10" />
              </RequireAccess>
            }
          />
          <Route
            path="manager/charging"
            element={
              <RequireAccess permission="OVERRIDE_CHARGING_PRIORITY">
                <WorkspacePage mode="charging" title="Sạc thông minh" uc="UC12" />
              </RequireAccess>
            }
          />
          <Route
            path="manager/simulation"
            element={
              <RequireAccess permission="RUN_SIMULATION">
                <WorkspacePage mode="simulation" title="Mô phỏng What-if" uc="UC13" />
              </RequireAccess>
            }
          />
          <Route
            path="manager/config"
            element={
              <RequireAccess permission="MANAGE_CONFIG">
                <WorkspacePage mode="config" title="Cấu hình Hub & Ngưỡng hệ thống" uc="UC17" />
              </RequireAccess>
            }
          />
          <Route
            path="manager/reports"
            element={
              <RequireAccess permission="VIEW_REPORTS">
                <WorkspacePage mode="reports" title="Báo cáo KPI & Xuất CSV" uc="UC18" />
              </RequireAccess>
            }
          />

          {/* Nhom man hinh Quan tri (§11) */}
          <Route
            path="admin/accounts"
            element={
              <RequireAccess permission="MANAGE_ACCOUNTS">
                <WorkspacePage mode="accounts" title="Quản lý Tài khoản & Vai trò" uc="UC16" />
              </RequireAccess>
            }
          />
          <Route
            path="admin/audit"
            element={
              <RequireAccess permission="MANAGE_ACCOUNTS">
                <WorkspacePage mode="audit" title="Nhật ký kiểm toán (Audit Log)" uc="UC16, §5.9" />
              </RequireAccess>
            }
          />

          {/* Simulator Console (§9, P0.4b) */}
          <Route
            path="simulator"
            element={
              <RequireAccess permission="USE_SIMULATOR">
                <SimulatorPage />
              </RequireAccess>
            }
          />

          {/* Thong bao chung (§5.9, §11) */}
          <Route
            path="notifications"
            element={
              <RequireAccess permission="VIEW_HUB">
                <NotificationsPage />
              </RequireAccess>
            }
          />

          <Route path="*" element={<NotFoundInsideApp />} />
        </Route>
      </Routes>
    </AuthProvider>
  );
}