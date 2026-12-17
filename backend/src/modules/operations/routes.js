import express from 'express';
import { requireAuth, requirePermission } from '../../core/auth.js';
import * as operationsService from './service.js';

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export function createOperationsRouter() {
  const router = express.Router();

  // Endpoint thiet bi that / Virtual Device gui ACK hoac FAILED (§5.4, §9)
  router.post(
    '/device-commands/:id/ack',
    requireAuth,
    requirePermission('USE_SIMULATOR'),
    asyncHandler(async (req, res) => {
      const { result = 'ACKED', payload = {}, reason = null } = req.body || {};
      const command = await operationsService.ackDeviceCommand(req.params.id, {
        result,
        payload,
        reason,
      });
      res.status(200).json({ command });
    })
  );

  // Xem danh sach lenh thiet bi gan day (phuc vu theo doi trong Simulator / Van hanh)
  router.get(
    '/device-commands',
    requireAuth,
    requirePermission('USE_SIMULATOR'),
    asyncHandler(async (req, res) => {
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      const items = await operationsService.listDeviceCommands({ limit });
      res.status(200).json({ items });
    })
  );

  // Endpoint thiet bi / Simulator gui telemetry, cap nhat latest va kich hoat alert (§8 UC14–15)
  router.post(
    '/telemetry/ingest',
    requireAuth,
    requirePermission('USE_SIMULATOR'),
    asyncHandler(async (req, res) => {
      const result = await operationsService.ingestTelemetry(req.body || {});
      res.status(200).json(result);
    })
  );

  router.get(
    '/alerts',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const status = req.query.status ? String(req.query.status).toUpperCase() : null;
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const items = await operationsService.listAlerts({ status, limit });
      res.status(200).json({ items });
    })
  );

  router.patch(
    '/alerts/:id',
    requireAuth,
    requirePermission('MANAGE_INCIDENT'),
    asyncHandler(async (req, res) => {
      const alert = await operationsService.updateAlertStatus(req.params.id, req.body?.status);
      res.status(200).json({ alert });
    })
  );

  // Endpoint nhan su kien Camera AI (§9, UC08)
  router.post(
    '/camera-events/ingest',
    requireAuth,
    requirePermission('USE_SIMULATOR'),
    asyncHandler(async (req, res) => {
      const { hub_id, slot_id, violation_type, confidence, evidence_ref, masked_ref, note } =
        req.body || {};
      const result = await operationsService.ingestCameraEvent(
        {
          hubId: hub_id,
          slotId: slot_id,
          violationType: violation_type,
          confidence,
          evidenceRef: evidence_ref,
          maskedRef: masked_ref,
          note,
        },
        req.user.id
      );
      res.status(result.deduplicated ? 200 : 201).json(result);
    })
  );

  router.get(
    '/camera-events',
    requireAuth,
    requirePermission('VIEW_EVIDENCE'),
    asyncHandler(async (req, res) => {
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      const items = await operationsService.listRecentCameraEvents({ limit });
      res.status(200).json({ items });
    })
  );

  return router;
}