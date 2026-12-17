import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { computeDisplayDate, setDemoNowRef, useAuth, useClock } from '../context/AuthContext.jsx';
import logo from '../../../cc8b59e4-95ab-4dc1-8b4f-65befa36499d.webp';

const ROLE_LABELS = {
  STUDENT: 'Sinh viên',
  OPERATOR: 'Nhân viên vận hành',
  MANAGER: 'Quản lý',
  ADMIN: 'Quản trị viên',
};

function formatDemoClock(date) {
  if (!date) return '--/--/---- --:--:--';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function DemoClockPill() {
  const { clockAnchor, speed } = useClock();
  const [now, setNow] = useState(null);

  useEffect(() => {
    if (!clockAnchor) {
      setDemoNowRef(null);
      setNow(null);
      return undefined;
    }
    const tick = () => {
      const next = computeDisplayDate(clockAnchor);
      setDemoNowRef(next);
      setNow(next);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [clockAnchor]);

  return (
    <div className="clock-pill" title="Thời gian nghiệp vụ (Demo Clock)">
      <span className="clock-label">Demo Clock</span>
      <strong className="clock-value">{formatDemoClock(now)}</strong>
      <span className="clock-speed">{speed}x</span>
    </div>
  );
}

function formatShortTime(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function buildNavigationGroups(user) {
  if (!user) return [];
  const roles = new Set(user.roles || []);
  const perms = new Set(user.permissions || []);
  const groups = [];

  // Menu Sinh vien (§11)
  if (roles.has('STUDENT')) {
    groups.push({
      title: 'Sinh viên',
      items: [
        { to: '/student/search', label: 'Tìm xe' },
        { to: '/student/my-trip', label: 'Chuyến của tôi' },
        { to: '/student/return', label: 'Trả xe' },
        { to: '/student/personal', label: 'Đỗ xe / Sạc (xe cá nhân)' },
      ],
    });
  }

  // Menu Van hanh (OPERATOR / MANAGER / ADMIN) (§11)
  const opsItems = [];
  if (roles.has('OPERATOR') || roles.has('MANAGER') || roles.has('ADMIN')) {
    if (perms.has('VIEW_HUB')) {
      opsItems.push({ to: '/ops/dashboard', label: 'Dashboard mạng lưới' });
    }
    if (perms.has('MANAGE_INCIDENT')) {
      opsItems.push({ to: '/ops/tracking', label: 'Theo dõi xe / trạm' });
      opsItems.push({ to: '/ops/incidents', label: 'Sự cố' });
    }
    if (perms.has('MANAGE_DISPATCH')) {
      opsItems.push({ to: '/ops/tasks', label: 'Nhiệm vụ điều chuyển' });
    }
    if (perms.has('VIEW_EVIDENCE')) {
      opsItems.push({ to: '/ops/camera', label: 'Hàng đợi camera' });
    }
  }
  if (opsItems.length > 0) {
    groups.push({ title: 'Vận hành', items: opsItems });
  }

  // Menu Quan ly (§11)
  const managerItems = [];
  if (roles.has('MANAGER') || roles.has('ADMIN')) {
    if (perms.has('MANAGE_DISPATCH')) {
      managerItems.push({ to: '/manager/dispatch', label: 'Điều phối' });
    }
    if (perms.has('OVERRIDE_CHARGING_PRIORITY')) {
      managerItems.push({ to: '/manager/charging', label: 'Sạc thông minh' });
    }
    if (perms.has('RUN_SIMULATION')) {
      managerItems.push({ to: '/manager/simulation', label: 'Mô phỏng What-if' });
    }
    if (perms.has('MANAGE_CONFIG')) {
      managerItems.push({ to: '/manager/config', label: 'Cấu hình Hub' });
    }
  }
  if (perms.has('VIEW_REPORTS') && (roles.has('OPERATOR') || roles.has('MANAGER') || roles.has('ADMIN'))) {
    managerItems.push({ to: '/manager/reports', label: 'Báo cáo KPI' });
  }
  if (managerItems.length > 0) {
    groups.push({ title: 'Quản lý', items: managerItems });
  }

  // Menu Quan tri (§11)
  if (perms.has('MANAGE_ACCOUNTS')) {
    groups.push({
      title: 'Quản trị',
      items: [
        { to: '/admin/accounts', label: 'Tài khoản & Vai trò' },
        { to: '/admin/audit', label: 'Audit Log' },
      ],
    });
  }

  // Cong cu chung & Simulator (§9, §11)
  const utilityItems = [{ to: '/notifications', label: 'Thông báo' }];
  if (perms.has('USE_SIMULATOR')) {
    utilityItems.push({ to: '/simulator', label: 'Simulator Console' });
  }
  groups.push({ title: 'Hệ thống', items: utilityItems });

  return groups;
}

export default function Layout() {
  const {
    user,
    notifications,
    unreadCount,
    logout,
    markNotificationRead,
  } = useAuth();
  const navigate = useNavigate();

  const [bellOpen, setBellOpen] = useState(false);
  const [theme, setTheme] = useState(() => localStorage.getItem('semh-theme') || 'light');
  const bellRef = useRef(null);

  const navGroups = useMemo(() => buildNavigationGroups(user), [user]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('semh-theme', theme);
  }, [theme]);

  useEffect(() => {
    function handleOutsideClick(e) {
      if (bellRef.current && !bellRef.current.contains(e.target)) {
        setBellOpen(false);
      }
    }
    if (bellOpen) {
      document.addEventListener('mousedown', handleOutsideClick);
    }
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [bellOpen]);

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  const handleNotificationClick = async (item) => {
    if (!item.read_at) {
      try {
        await markNotificationRead(item.id);
      } catch {
        // Bo qua loi tam thoi khi danh dau da doc
      }
    }
  };

  const roleText = (user?.roles || [])
    .map((code) => ROLE_LABELS[code] || code)
    .join(', ');

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <Link to="/" className="topbar-brand">
            <img className="brand-logo" src={logo} alt="E-Hub" />
            Smart E-Mobility Hub
          </Link>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className="btn btn-secondary btn-sm theme-toggle"
            onClick={() => setTheme((current) => current === 'light' ? 'dark' : 'light')}
            aria-label={`Chuyển sang chế độ ${theme === 'light' ? 'tối' : 'sáng'}`}
            title={`Chuyển sang chế độ ${theme === 'light' ? 'tối' : 'sáng'}`}
          >
            {theme === 'light' ? '☾ Tối' : '☀ Sáng'}
          </button>
          {/* Dong ho demo (§5.5, §11) — component la, khong keo ca Layout moi giay */}
          <DemoClockPill />

          {/* Chuong thong bao (§5.9, §11) */}
          <div className="bell-wrapper" ref={bellRef}>
            <button
              type="button"
              className="bell-btn"
              onClick={() => setBellOpen((open) => !open)}
              aria-label="Thông báo"
              aria-expanded={bellOpen}
            >
              <span className="bell-icon" aria-hidden="true">
                🔔
              </span>
              {unreadCount > 0 && (
                <span className="bell-badge">{unreadCount > 99 ? '99+' : unreadCount}</span>
              )}
            </button>

            {bellOpen && (
              <div className="bell-dropdown">
                <div className="bell-dropdown-header">
                  <strong>Thông báo ({unreadCount} chưa đọc)</strong>
                  <Link
                    to="/notifications"
                    className="link-inline"
                    onClick={() => setBellOpen(false)}
                  >
                    Xem tất cả
                  </Link>
                </div>

                {notifications.length === 0 ? (
                  <div className="bell-empty">Chưa có thông báo nào.</div>
                ) : (
                  <ul className="bell-list">
                    {notifications.slice(0, 8).map((item) => (
                      <li
                        key={item.id}
                        className={`bell-item ${item.read_at ? 'is-read' : 'is-unread'}`}
                      >
                        <div className="bell-item-top">
                          <span className="bell-item-title">{item.title}</span>
                          <span className="bell-item-time">{formatShortTime(item.created_at)}</span>
                        </div>
                        {item.body && <div className="bell-item-body">{item.body}</div>}
                        {!item.read_at && (
                          <button
                            type="button"
                            className="btn-link-sm"
                            onClick={() => handleNotificationClick(item)}
                          >
                            Đánh dấu đã đọc
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {/* Thong tin nguoi dung & nut dang xuat */}
          <div className="user-chip">
            <div className="user-chip-text">
              <span className="user-name">{user?.full_name || user?.username}</span>
              <span className="user-role">{roleText || 'Người dùng'}</span>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleLogout}>
              Đăng xuất
            </button>
          </div>
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar" aria-label="Menu điều hướng theo vai trò">
          <nav className="sidebar-nav" aria-label="Các mục chính">
            {navGroups.map((group) => (
              <div key={group.title} className="nav-group">
                <div className="nav-group-title">{group.title}</div>
                <ul className="nav-list">
                  {group.items.map((item) => (
                    <li key={item.to}>
                      <NavLink
                        to={item.to}
                        className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
                      >
                        <span>{item.label}</span>
                        {item.to === '/notifications' && unreadCount > 0 && (
                          <span className="nav-pill">{unreadCount}</span>
                        )}
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </aside>

        <main className="main-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}