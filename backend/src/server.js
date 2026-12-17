import 'dotenv/config';
import { createApp } from './app.js';
import { clock } from './core/clock.js';
import { closePool, runMigrations } from './core/db.js';
import { demoStore, isDemoMode } from './core/demoStore.js';
import {
  startReservationExpiryWorker,
  stopReservationExpiryWorker,
} from './modules/reservation/service.js';
import {
  startVirtualDeviceWorker,
  stopVirtualDeviceWorker,
} from './modules/simulator/service.js';
import {
  evaluateAlertRules,
  startOperationsWorker,
  stopOperationsWorker,
} from './modules/operations/service.js';
import { assignAllChargers } from './modules/baseline/charging.js';

const PORT = Number(process.env.PORT || 3000);

async function start() {
  if (isDemoMode()) {
    console.warn('[startup] DATABASE_URL chua duoc cau hinh - bat che do demo local trong bo nho.');
  } else {
    const applied = await runMigrations();
    console.log(
      applied.length > 0
        ? `[startup] Da chay ${applied.length} migration moi.`
        : '[startup] Database da o phien ban migration moi nhat.'
    );
  }

  const clockState = await clock.init();
  console.log(
    `[startup] Demo clock san sang: ${clockState.now} (toc do ${clockState.speed}x)`
  );

  const demoTelemetryTimer = isDemoMode()
    ? setInterval(() => {
        const sensorTs = clock.nowIso();
        for (const vehicle of demoStore.vehicles) {
          if (vehicle.ownership === 'SHARED' && vehicle.status === 'AVAILABLE' && vehicle.health === 'GOOD') {
            vehicle.last_telemetry_at = sensorTs;
          }
        }
      }, 30_000)
    : null;
  demoTelemetryTimer?.unref();

  const app = createApp();
  const server = app.listen(PORT, async () => {
    console.log(`[startup] Smart E-Mobility Hub dang lang nghe tai cong ${PORT}`);
    try {
      if (!isDemoMode()) await startVirtualDeviceWorker({ apiBaseUrl: `http://127.0.0.1:${PORT}` });
    } catch (err) {
      console.error('[startup] Khoi dong Virtual Device worker that bai:', err);
    }
  });

  if (!isDemoMode()) {
    startReservationExpiryWorker({ intervalMs: 30_000 });
    startOperationsWorker({ intervalMs: 30_000 });
  }

  // Canh bao demo va xep cong sac chay nen, khong chan request GET.
  const maintenanceTimer = setInterval(() => {
    const jobs = isDemoMode() ? [evaluateAlertRules()] : [assignAllChargers()];
    Promise.all(jobs).catch((err) => console.error('[maintenance]', err.message));
  }, 30_000);
  maintenanceTimer.unref?.();

  const shutdown = async (signal) => {
    console.log(`[shutdown] Nhan tin hieu ${signal}, dang dong ket noi...`);
    clearInterval(maintenanceTimer);
    if (demoTelemetryTimer) clearInterval(demoTelemetryTimer);
    stopVirtualDeviceWorker();
    stopReservationExpiryWorker();
    stopOperationsWorker();
    server.close(async () => {
      try {
        await closePool();
        console.log('[shutdown] Da dong pg pool an toan.');
        process.exit(0);
      } catch (err) {
        console.error('[shutdown] Loi khi dong pg pool:', err.message);
        process.exit(1);
      }
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('[startup] Khoi dong that bai:', err);
  process.exit(1);
});

if (isDemoMode()) {
  console.warn(
    '[startup] Dang o che do demo. Mot so tinh nang co the bi gioi han.'
  );
}