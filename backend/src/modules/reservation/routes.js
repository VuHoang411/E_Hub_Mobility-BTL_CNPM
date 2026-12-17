import express from 'express';
import { requireAuth, requirePermission } from '../../core/auth.js';
import * as reservationService from './service.js';

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export function createReservationRouter() {
  const router = express.Router();

  // Danh sach / don hien tai cua sinh vien (co lazy expire)
  router.get(
    '/reservations/current',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const data = await reservationService.getMyReservations(req.user.id);
      res.status(200).json(data);
    })
  );

  // Chi tiet 1 don (co lazy expire)
  router.get(
    '/reservations/:id',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const data = await reservationService.getReservationById(req.params.id, req.user);
      res.status(200).json(data);
    })
  );

  // UC03: Dat xe giu cho 15 phut
  router.post(
    '/reservations',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const vehicleId = body.vehicleId || body.vehicle_id;
      const hubId = body.hubId || body.hub_id || null;
      const result = await reservationService.createReservation({
        studentId: req.user.id,
        vehicleId,
        hubId,
      });
      res.status(201).json(result);
    })
  );

  // UC03: Huy don dat xe (chi chu don, chi PENDING)
  router.post(
    '/reservations/:id/cancel',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const result = await reservationService.cancelReservation({
        reservationId: req.params.id,
        studentId: req.user.id,
        reason: req.body?.reason || 'STUDENT_CANCELLED',
      });
      res.status(200).json(result);
    })
  );

  // UC03: Gia han thu cong +10 phut
  router.post(
    '/reservations/:id/extend',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const result = await reservationService.extendReservation({
        reservationId: req.params.id,
        studentId: req.user.id,
      });
      res.status(200).json(result);
    })
  );

  // UC03/UC04: Bat dau check-in nhan xe (kich hoat bao ve grace 3 phut)
  router.post(
    '/reservations/:id/start-checkin',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const result = await reservationService.startCheckIn({
        reservationId: req.params.id,
        studentId: req.user.id,
      });
      res.status(200).json(result);
    })
  );

  // UC04: Nhan xe — gui UNLOCK command, chi chuyen IN_USE khi ACKED
  router.post(
    '/reservations/:id/unlock',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const result = await reservationService.unlockReservation({
        reservationId: req.params.id,
        studentId: req.user.id,
      });
      res.status(200).json(result);
    })
  );

  // UC05: Tra xe — kiem tra o trong, LOCK + CHECK_DOCK ACK, tinh §7.1, phan loai sau tra
  router.post(
    '/reservations/:id/return',
    requireAuth,
    requirePermission('VIEW_HUB'),
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const toHubId = body.to_hub_id || body.toHubId || body.hubId;
      const reportedFault = Boolean(body.reported_fault ?? body.reportedFault ?? false);
      const faultNote = body.fault_note || body.note || null;
      const result = await reservationService.returnVehicle({
        reservationId: req.params.id,
        studentId: req.user.id,
        toHubId,
        reportedFault,
        faultNote,
      });
      res.status(200).json(result);
    })
  );

  return router;
}
