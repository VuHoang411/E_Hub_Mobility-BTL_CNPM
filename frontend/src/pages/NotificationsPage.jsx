import React, { useState } from 'react';
import ErrorBanner from '../components/ErrorBanner.jsx';
import { useAuth } from '../context/AuthContext.jsx';

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
}

export default function NotificationsPage() {
  const { notifications, unreadCount, refreshNotifications, markNotificationRead } = useAuth();
  const [filter, setFilter] = useState('ALL');
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);

  const visibleItems =
    filter === 'UNREAD' ? notifications.filter((n) => !n.read_at) : notifications;

  const handleMarkRead = async (id) => {
    setError(null);
    setBusyId(id);
    try {
      await markNotificationRead(id);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <h1>Thông báo</h1>
          <p className="muted">
            Danh sách thông báo nội bộ được ghi trong bảng <code>notifications</code> (tự cập nhật mỗi 5 giây).
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className={`btn btn-sm ${filter === 'ALL' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setFilter('ALL')}
          >
            Tất cả ({notifications.length})
          </button>
          <button
            type="button"
            className={`btn btn-sm ${filter === 'UNREAD' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setFilter('UNREAD')}
          >
            Chưa đọc ({unreadCount})
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => refreshNotifications()}
          >
            Làm mới
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      <div className="card">
        {visibleItems.length === 0 ? (
          <div className="empty-state">
            {filter === 'UNREAD'
              ? 'Không còn thông báo chưa đọc.'
              : 'Tài khoản của bạn hiện chưa có thông báo nào.'}
          </div>
        ) : (
          <ul className="notif-full-list">
            {visibleItems.map((item) => (
              <li
                key={item.id}
                className={`notif-full-item ${item.read_at ? 'is-read' : 'is-unread'}`}
              >
                <div className="notif-full-main">
                  <div className="notif-full-meta">
                    <span className="badge">{item.kind}</span>
                    <span className="muted">{formatDateTime(item.created_at)}</span>
                    {item.ref_type && (
                      <span className="muted">
                        Tham chiếu: {item.ref_type}
                        {item.ref_id ? ` #${item.ref_id}` : ''}
                      </span>
                    )}
                  </div>
                  <h3 className="notif-full-title">{item.title}</h3>
                  {item.body && <p className="notif-full-body">{item.body}</p>}
                </div>

                <div className="notif-full-action">
                  {item.read_at ? (
                    <span className="badge badge-muted">Đã đọc</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyId === item.id}
                      onClick={() => handleMarkRead(item.id)}
                    >
                      {busyId === item.id ? 'Đang lưu...' : 'Đánh dấu đã đọc'}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}