import express from 'express';
import { requireAuth, requirePermission } from '../../core/auth.js';
import * as fleetService from './service.js';

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export function createFleetRouter() {
  const router = express.Router();

  // Danh sach tat ca Hub dang hoat dong (phuc vu dropdown chon Hub dich UC05/UC06/UC07)
  router.get(
    '/hubs',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (_req, res) => {
      const hubs = await fleetService.listActiveHubsSummary();
      res.status(200).json({ hubs });
    })
  );

  // UC01: Tim Hub/xe theo toa do Haversine, loai xe, sap xep (§11)
  router.get(
    '/hubs/search',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const { lat, lng, type = 'ALL', sort = 'distance' } = req.query;
      const result = await fleetService.searchHubs({
        lat,
        lng,
        type,
        sort,
        studentId: req.user.id,
      });
      res.status(200).json(result);
    })
  );

  // Chi tiet 1 Hub
  router.get(
    '/hubs/:id',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const result = await fleetService.getHubDetail(req.params.id);
      res.status(200).json(result);
    })
  );

  // Danh sach xe tai 1 Hub (ho tro loc san sang & sap xep pin)
  router.get(
    '/hubs/:id/vehicles',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const readyOnly = req.query.ready === 'true' || req.query.ready === '1';
      const sort = req.query.sort || 'battery_desc';
      const type = req.query.type || 'ALL';
      const result = await fleetService.listHubVehicles(req.params.id, {
        readyOnly,
        sort,
        type,
      });
      res.status(200).json(result);
    })
  );

  // UC02: Chi tiet 1 xe
  router.get(
    '/vehicles/:id',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const result = await fleetService.getVehicleDetail(req.params.id);
      res.status(200).json(result);
    })
  );

  return router;
}