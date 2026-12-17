import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { query } from './db.js';
import { badRequest, forbidden, unauthorized } from './errors.js';
import { isDemoMode, getDemoUserById, getDemoUserByUsername, withDemoContext } from './demoStore.js';

export const SESSION_COOKIE_NAME = 'semh_session';
const SESSION_TTL_SECONDS = 24 * 60 * 60; // 24 gio thuc cho cookie phien demo

function getSessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 8) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Thieu bien moi truong SESSION_SECRET (>= 8 ky tu) o moi truong production.');
  }
  return 'dev-insecure-session-secret';
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

/**
 * Ky token phien dang nhap (dinh dang header.payload.signature HMAC-SHA256)
 * chua userId (uid) va token_version (tv).
 */
export function signSessionToken({ userId, tokenVersion }) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'SEMH' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = base64UrlEncode(
    JSON.stringify({
      uid: userId,
      tv: Number(tokenVersion),
      iat: nowSec,
      exp: nowSec + SESSION_TTL_SECONDS,
    })
  );

  const signingInput = `${header}.${payload}`;
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(signingInput)
    .digest();

  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(signingInput)
    .digest();
  const expectedB64 = base64UrlEncode(expectedSig);

  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedB64, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(payloadB64));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.uid || typeof payload.tv !== 'number') return null;
    if (!payload.exp || payload.exp <= nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function extractTokenFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

function useSecureCookie() {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

export function setSessionCookie(res, token) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (useSecureCookie()) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (useSecureCookie()) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

/**
 * Tai thong tin nguoi dung cung danh sach roles va permissions dang hieu luc.
 */
export async function loadUserContext(userId, client = null) {
  if (isDemoMode()) {
    return withDemoContext(getDemoUserById(userId));
  }

  const { rows: userRows } = await query(
    `SELECT id, username, full_name, email, student_code, status,
            token_version, no_show_strikes, booking_blocked_until, created_at
     FROM users
     WHERE id = $1`,
    [userId],
    client
  );
  if (userRows.length === 0) return null;

  const user = userRows[0];

  const roleRes = await query(
    `SELECT DISTINCT r.code
     FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = $1 AND ur.revoked_at IS NULL
     ORDER BY r.code ASC`,
    [user.id],
    client
  );
  const permRes = await query(
    `SELECT DISTINCT rp.permission_code
     FROM user_roles ur
     JOIN role_permissions rp ON rp.role_id = ur.role_id
     WHERE ur.user_id = $1 AND ur.revoked_at IS NULL
     ORDER BY rp.permission_code ASC`,
    [user.id],
    client
  );

  return {
    id: user.id,
    username: user.username,
    full_name: user.full_name,
    email: user.email,
    student_code: user.student_code,
    status: user.status,
    token_version: Number(user.token_version),
    no_show_strikes: Number(user.no_show_strikes),
    booking_blocked_until: user.booking_blocked_until,
    created_at: user.created_at,
    roles: roleRes.rows.map((r) => r.code),
    permissions: permRes.rows.map((p) => p.permission_code),
  };
}

/**
 * Xac thuc dang nhap bang username/password (bcryptjs).
 */
export async function authenticate(username, password) {
  if (!username || !password) {
    throw badRequest(
      'MISSING_CREDENTIALS',
      'Vui long nhap day du ten dang nhap va mat khau.',
      'Dien ten dang nhap va mat khau tai khoan demo (mat khau: Demo@123).'
    );
  }

  if (isDemoMode()) {
    const demoUser = getDemoUserByUsername(username);
    const demoPassword = process.env.DEMO_ACCOUNT_PASSWORD
      || (process.env.NODE_ENV === 'production' ? null : 'Demo@123');
    if (!demoUser || !demoPassword || password !== demoPassword) {
      throw unauthorized(
        'INVALID_CREDENTIALS',
        'Tên đăng nhập hoặc mật khẩu không đúng.',
        'Kiểm tra tên đăng nhập và mật khẩu tài khoản demo đã cấu hình.'
      );
    }
    const user = withDemoContext(demoUser);
    const token = signSessionToken({ userId: user.id, tokenVersion: user.token_version });
    return { token, user };
  }

  const { rows } = await query(
    `SELECT id, username, password_hash, status, token_version
     FROM users
     WHERE username = $1`,
    [String(username).trim()]
  );

  if (rows.length === 0) {
    throw unauthorized(
      'INVALID_CREDENTIALS',
      'Ten dang nhap hoac mat khau khong dung.',
      'Kiem tra lai ten dang nhap va mat khau.'
    );
  }

  const userRow = rows[0];
  const validPassword = await bcrypt.compare(String(password), userRow.password_hash);
  if (!validPassword) {
    throw unauthorized(
      'INVALID_CREDENTIALS',
      'Ten dang nhap hoac mat khau khong dung.',
      'Kiem tra lai ten dang nhap va mat khau.'
    );
  }

  if (userRow.status !== 'ACTIVE') {
    throw forbidden(
      'ACCOUNT_LOCKED',
      'Tai khoan cua ban dang bi khoa.',
      'Lien he Quan tri vien de duoc ho tro mo khoa.'
    );
  }

  const user = await loadUserContext(userRow.id);
  const token = signSessionToken({
    userId: user.id,
    tokenVersion: user.token_version,
  });

  return { token, user };
}

/**
 * Tang token_version de vo hieu hoa ngay lap tuc moi phien dang nhap cu (§5.10).
 */
export async function bumpTokenVersion(userId, tx = null) {
  const { rows } = await query(
    `UPDATE users
     SET token_version = token_version + 1
     WHERE id = $1
     RETURNING id, token_version`,
    [userId],
    tx
  );
  return rows[0] || null;
}

/**
 * Middleware xac thuc phien dang nhap.
 * Kiem tra chu ky, han, trang thai ACTIVE va token_version khop DB (§5.10).
 */
export async function requireAuth(req, _res, next) {
  try {
    const token = extractTokenFromRequest(req);
    if (!token) {
      return next(
        unauthorized(
          'UNAUTHENTICATED',
          'Ban chua dang nhap.',
          'Vui long dang nhap de tiep tuc.'
        )
      );
    }

    const payload = verifySessionToken(token);
    if (!payload) {
      return next(
        unauthorized(
          'INVALID_SESSION',
          'Phien dang nhap khong hop le hoac da het han.',
          'Vui long dang nhap lai.'
        )
      );
    }

    const user = await loadUserContext(payload.uid);
    if (!user) {
      return next(
        unauthorized(
          'USER_NOT_FOUND',
          'Tai khoan khong con ton tai.',
          'Vui long dang nhap lai bang tai khoan hop le.'
        )
      );
    }

    if (user.status !== 'ACTIVE') {
      return next(
        unauthorized(
          'ACCOUNT_LOCKED',
          'Tai khoan da bi khoa, phien dang nhap da bi thu hoi.',
          'Lien he Quan tri vien de mo khoa tai khoan.'
        )
      );
    }

    if (Number(user.token_version) !== Number(payload.tv)) {
      return next(
        unauthorized(
          'SESSION_REVOKED',
          'Phien dang nhap da het hieu luc do thay doi vai tro hoac quyen han.',
          'Vui long dang nhap lai de cap nhat quyen moi.'
        )
      );
    }

    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * Middleware kiem tra quyen RBAC theo §3.1 & §5.10.
 * Ho tro truyen 1 ma quyen (string) hoac mang ma quyen (can du tat ca).
 */
export function requirePermission(requiredPermissions) {
  const needed = Array.isArray(requiredPermissions)
    ? requiredPermissions
    : [requiredPermissions];

  return (req, _res, next) => {
    if (!req.user) {
      return next(
        unauthorized(
          'UNAUTHENTICATED',
          'Ban chua dang nhap.',
          'Vui long dang nhap truoc khi goi chuc nang nay.'
        )
      );
    }

    const userPerms = new Set(req.user.permissions || []);
    const missing = needed.filter((code) => !userPerms.has(code));

    if (missing.length > 0) {
      return next(
        forbidden(
          'MISSING_PERMISSION',
          `Tai khoan khong co quyen thuc hien thao tac nay (thieu: ${missing.join(', ')}).`,
          'Chuyen sang tai khoan co vai tro phu hop hoac lien he Quan tri vien.'
        )
      );
    }

    return next();
  };
}

export const auth = {
  SESSION_COOKIE_NAME,
  signSessionToken,
  verifySessionToken,
  setSessionCookie,
  clearSessionCookie,
  loadUserContext,
  authenticate,
  bumpTokenVersion,
  requireAuth,
  requirePermission,
};

export default auth;