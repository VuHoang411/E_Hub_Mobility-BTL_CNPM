import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import ErrorBanner from '../components/ErrorBanner.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import logo from '../../../cc8b59e4-95ab-4dc1-8b4f-65befa36499d.webp';

export function getDefaultRouteForUser(user) {
  const roles = new Set(user?.roles || []);
  if (roles.has('ADMIN')) return '/admin/accounts';
  if (roles.has('MANAGER') || roles.has('OPERATOR')) return '/ops/dashboard';
  return '/student/search';
}

export default function LoginPage() {
  const { user, login, sessionError, clearSessionError } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState(null);

  useEffect(() => {
    document.documentElement.dataset.theme = localStorage.getItem('semh-theme') || 'light';
  }, []);

  useEffect(() => {
    if (user) {
      const target = location.state?.from?.pathname || getDefaultRouteForUser(user);
      navigate(target, { replace: true });
    }
  }, [user, navigate, location.state]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormError(null);
    clearSessionError();
    setSubmitting(true);

    try {
      const loggedInUser = await login(username.trim(), password);
      const target = location.state?.from?.pathname || getDefaultRouteForUser(loggedInUser);
      navigate(target, { replace: true });
    } catch (err) {
      setFormError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const activeError = formError || sessionError;

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-header">
          <img className="login-logo" src={logo} alt="Logo E-Hub" />
          <h1>Smart E-Mobility Hub</h1>
          <p className="muted">Hệ thống quản lý trạm xe điện thông minh — ĐHQG-HCM</p>
        </div>

        <ErrorBanner
          error={activeError}
          onDismiss={() => {
            setFormError(null);
            clearSessionError();
          }}
        />

        <form onSubmit={handleSubmit} className="login-form">
          <div className="form-field">
            <label htmlFor="username">Tên đăng nhập</label>
            <input
              id="username"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Nhập tên đăng nhập"
              required
            />
          </div>

          <div className="form-field">
            <label htmlFor="password">Mật khẩu</label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Nhập mật khẩu"
              required
            />
          </div>

          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? 'Đang đăng nhập...' : 'Đăng nhập'}
          </button>
        </form>

        <div className="login-note">
          Đăng nhập bằng thông tin tài khoản đã được cấp. Màn hình này không lưu hoặc hiển thị danh sách tài khoản.
        </div>
      </div>
    </div>
  );
}