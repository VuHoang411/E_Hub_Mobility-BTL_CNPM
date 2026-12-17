import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  authenticate,
  clearSessionCookie,
  requireAuth,
  requirePermission,
  setSessionCookie,
} from './core/auth.js';
import { clock } from './core/clock.js';
import { AppError, badRequest, mapPgError, notFound, serviceUnavailable } from './core/errors.js';
import { listForUser, markRead } from './core/notify.js';
import { createFleetRouter } from './modules/fleet/routes.js';
import { createOperationsRouter } from './modules/operations/routes.js';
import { createReservationRouter } from './modules/reservation/routes.js';
import { createSimulatorRouter } from './modules/simulator/routes.js';
import { createBaselineRouter } from './modules/baseline/routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIST_DIR = path.resolve(__dirname, '../../frontend/dist');

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // §1.2 Health check: KHONG cham DB
  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'smart-e-mobility-hub',
      uptime_s: Math.floor(process.uptime()),
    });
  });

  const apiRouter = express.Router();

  // --- Auth routes (P0.3) ---
  apiRouter.post(
    '/auth/login',
    asyncHandler(async (req, res) => {
      const { username, password } = req.body || {};
      const { token, user } = await authenticate(username, password);
      setSessionCookie(res, token);
      res.status(200).json({
        user,
        clock: clock.getState(),
      });
    })
  );

  apiRouter.post('/auth/logout', (_req, res) => {
    clearSessionCookie(res);
    res.status(200).json({ ok: true });
  });

  // --- Current session & demo clock ---
  apiRouter.get(
    '/me',
    requireAuth,
    requirePermission('VIEW_HUB'),
    (req, res) => {
      res.status(200).json({
        user: req.user,
        clock: clock.getState(),
      });
    }
  );

  apiRouter.get(
    '/clock',
    requireAuth,
    requirePermission('VIEW_HUB'),
    (_req, res) => {
      res.status(200).json({ clock: clock.getState() });
    }
  );

  // --- Notifications routes (P0.3) ---
  apiRouter.get(
    '/notifications',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const unreadOnly = req.query.unread === 'true' || req.query.unread === '1';
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const data = await listForUser(req.user.id, { unreadOnly, limit });
      res.status(200).json(data);
    })
  );

  apiRouter.post(
    '/notifications/:id/read',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const notification = await markRead(req.params.id, req.user.id);
      res.status(200).json({ notification });
    })
  );

  // --- Fleet & Hubs read routes (P1.1) ---
  apiRouter.use(createFleetRouter());

  // --- Reservation routes (P1.2 — UC03) ---
  apiRouter.use(createReservationRouter());

  // --- Operations device/telemetry/camera routes (P0.4) ---
  apiRouter.use(createOperationsRouter());

  // --- Simulator Console routes (P0.4) ---
  apiRouter.use('/simulator', createSimulatorRouter());

  // UC06-18: workspace operating APIs
  apiRouter.use(createBaselineRouter());

  // 404 cho duong dan API khong ton tai
  apiRouter.use((_req, _res, next) => {
    next(
      notFound(
        'API_ROUTE_NOT_FOUND',
        'Duong dan API khong ton tai.',
        'Kiem tra lai URL va phuong thuc HTTP.'
      )
    );
  });

  app.use('/api', apiRouter);

  // Phuc vu frontend da build (Vite -> /frontend/dist)
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/healthz') {
      return next();
    }
    if (fs.existsSync(FRONTEND_DIST_DIR)) {
      return express.static(FRONTEND_DIST_DIR)(req, res, next);
    }
    return next();
  });

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/healthz') {
      return next();
    }
    const indexFile = path.join(FRONTEND_DIST_DIR, 'index.html');
    if (fs.existsSync(indexFile)) {
      return res.sendFile(indexFile);
    }
    return res.status(200).json({
      service: 'smart-e-mobility-hub',
      message: 'Backend da san sang. Chua co build frontend tai frontend/dist.',
    });
  });

  // Middleware xu ly loi chuan { code, message, hint, ...extra }
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      const jsonErr = badRequest(
        'INVALID_JSON',
        'Noi dung JSON trong yeu cau khong hop le.',
        'Kiem tra lai cu phap JSON va header Content-Type: application/json.'
      );
      return res.status(jsonErr.status).json(jsonErr.toJSON());
    }

    if (err instanceof AppError) {
      return res.status(err.status).json(err.toJSON());
    }

    const mappedPg = mapPgError(err);
    if (mappedPg) {
      return res.status(mappedPg.status).json(mappedPg.toJSON());
    }

    if (String(err?.message || '').includes('Thieu bien moi truong DATABASE_URL')) {
      const unavailable = serviceUnavailable(
        'DATABASE_REQUIRED',
        'Chức năng này cần kết nối PostgreSQL; chế độ bộ nhớ hiện chưa hỗ trợ thao tác này.',
        'Khởi chạy với DATABASE_URL trỏ tới PostgreSQL cục bộ để sử dụng đầy đủ chức năng.'
      );
      return res.status(unavailable.status).json(unavailable.toJSON());
    }

    console.error('[error] Loi khong mong doi:', err);
    return res.status(500).json({
      code: 'INTERNAL_ERROR',
      message: 'Da xay ra loi noi bo tren may chu.',
      hint: 'Vui long thu lai sau hoac kiem tra log may chu.'
    });
  });

  return app;
}