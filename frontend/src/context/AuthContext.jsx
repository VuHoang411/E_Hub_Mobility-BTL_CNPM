import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, setUnauthorizedHandler } from '../api/client.js';

const AuthContext = createContext(null);
const ClockContext = createContext(null);

const NOTIFICATION_POLL_MS = 15000;
const CLOCK_SYNC_MS = 60000;

const demoNowRef = { current: null };

export function getDemoNow() {
  return demoNowRef.current;
}

export function setDemoNowRef(date) {
  demoNowRef.current = date;
}

export function computeDisplayDate(syncAnchor) {
  if (!syncAnchor) return null;
  const elapsedMs = Date.now() - syncAnchor.receivedLocalMs;
  return new Date(syncAnchor.baseSimMs + elapsedMs * syncAnchor.speed);
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sessionError, setSessionError] = useState(null);

  // Dong bo dong ho demo: tinh tu moc nhan duoc de tranh lech gio may khach/may chu.
  // Khong tick moi giay o day — tick nam trong component la de khoi re-render ca cay.
  const [clockAnchor, setClockAnchor] = useState(null);

  // Thong bao trong app (§5.9)
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);

  const mountedRef = useRef(true);

  const applyClockFromServer = useCallback((clockPayload) => {
    if (!clockPayload || !clockPayload.now) return;
    const baseSimMs = Date.parse(clockPayload.now);
    if (Number.isNaN(baseSimMs)) return;
    const speed = Number(clockPayload.speed) || 1;
    setClockAnchor({
      baseSimMs,
      receivedLocalMs: Date.now(),
      speed,
    });
  }, []);

  const clearSessionState = useCallback((err = null) => {
    setUser(null);
    setNotifications([]);
    setUnreadCount(0);
    setClockAnchor(null);
    setDemoNowRef(null);
    if (err) {
      setSessionError({
        code: err.code || 'SESSION_EXPIRED',
        message: err.message || 'Phien dang nhap da het hieu luc.',
        hint: err.hint || 'Vui long dang nhap lai.',
      });
    }
  }, []);

  // Dang ky xu ly 401 toan cuc (vi du bi thu hoi phien do token_version thay doi §5.10)
  useEffect(() => {
    setUnauthorizedHandler((err) => {
      if (mountedRef.current) {
        clearSessionState(err);
      }
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [clearSessionState]);

  const refreshNotifications = useCallback(async () => {
    try {
      const data = await api.getNotifications({ limit: 50 });
      if (!mountedRef.current) return;
      setNotifications(Array.isArray(data?.items) ? data.items : []);
      setUnreadCount(Number(data?.unread_count || 0));
    } catch {
      // 401 da duoc xu ly boi unauthorizedHandler; loi mang tam thoi bo qua cho lan poll sau
    }
  }, []);

  const refreshClock = useCallback(async () => {
    try {
      const data = await api.getClock();
      if (!mountedRef.current) return;
      if (data?.clock) {
        applyClockFromServer(data.clock);
      }
    } catch {
      // Bo qua loi mang tam thoi trong vong poll
    }
  }, [applyClockFromServer]);

  const refreshSession = useCallback(async () => {
    const data = await api.getMe();
    if (!mountedRef.current) return null;
    setUser(data.user || null);
    if (data.clock) {
      applyClockFromServer(data.clock);
    }
    return data;
  }, [applyClockFromServer]);

  // Khoi tao phien khi tai trang
  useEffect(() => {
    mountedRef.current = true;
    let active = true;

    api
      .getMe()
      .then((data) => {
        if (!active) return;
        setUser(data.user || null);
        if (data.clock) {
          applyClockFromServer(data.clock);
        }
        setSessionError(null);
      })
      .catch(() => {
        if (!active) return;
        setUser(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      mountedRef.current = false;
    };
  }, [applyClockFromServer]);

  // Thong bao 15 giay, dong ho doi soat 60 giay. Dung khi tab an.
  useEffect(() => {
    if (!user) return undefined;

    const pollNotifications = () => {
      if (document.hidden) return;
      refreshNotifications();
    };
    const pollClock = () => {
      if (document.hidden) return;
      refreshClock();
    };

    pollNotifications();
    const pollId = setInterval(pollNotifications, NOTIFICATION_POLL_MS);
    const clockId = setInterval(pollClock, CLOCK_SYNC_MS);

    return () => {
      clearInterval(pollId);
      clearInterval(clockId);
    };
  }, [user, refreshNotifications, refreshClock]);

  const login = useCallback(
    async (username, password) => {
      const data = await api.login(username, password);
      setUser(data.user);
      if (data.clock) {
        applyClockFromServer(data.clock);
      }
      setSessionError(null);
      return data.user;
    },
    [applyClockFromServer]
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Van xoa trang thai phien o client ngay ca khi mat mang
    } finally {
      clearSessionState(null);
      setSessionError(null);
    }
  }, [clearSessionState]);

  const markNotificationRead = useCallback(
    async (notificationId) => {
      const res = await api.markNotificationRead(notificationId);
      const updated = res?.notification;
      if (!updated) return null;

      setNotifications((prev) =>
        prev.map((item) => (item.id === notificationId ? { ...item, read_at: updated.read_at } : item))
      );
      setUnreadCount((prev) => {
        const target = notifications.find((item) => item.id === notificationId);
        if (target && !target.read_at) {
          return Math.max(0, prev - 1);
        }
        return prev;
      });
      return updated;
    },
    [notifications]
  );

  const hasPermission = useCallback(
    (code) => {
      if (!user || !Array.isArray(user.permissions)) return false;
      return user.permissions.includes(code);
    },
    [user]
  );

  const hasRole = useCallback(
    (roleCode) => {
      if (!user || !Array.isArray(user.roles)) return false;
      return user.roles.includes(roleCode);
    },
    [user]
  );

  const value = useMemo(
    () => ({
      user,
      loading,
      sessionError,
      clearSessionError: () => setSessionError(null),
      notifications,
      unreadCount,
      login,
      logout,
      syncClock: applyClockFromServer,
      refreshSession,
      refreshNotifications,
      refreshClock,
      markNotificationRead,
      hasPermission,
      hasRole,
    }),
    [
      user,
      loading,
      sessionError,
      notifications,
      unreadCount,
      login,
      logout,
      applyClockFromServer,
      refreshSession,
      refreshNotifications,
      refreshClock,
      markNotificationRead,
      hasPermission,
      hasRole,
    ]
  );

  const clockValue = useMemo(
    () => ({ clockAnchor, speed: clockAnchor?.speed ?? 1 }),
    [clockAnchor]
  );

  return (
    <AuthContext.Provider value={value}>
      <ClockContext.Provider value={clockValue}>{children}</ClockContext.Provider>
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth phai duoc dung ben trong AuthProvider.');
  }
  return ctx;
}

export function useClock() {
  const ctx = useContext(ClockContext);
  if (!ctx) {
    throw new Error('useClock phai duoc dung ben trong AuthProvider.');
  }
  return ctx;
}
