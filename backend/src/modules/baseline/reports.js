import { query } from '../../core/db.js';
import { badRequest } from '../../core/errors.js';
import { clock } from '../../core/clock.js';

export async function getReport({ from, to, hubId }) {
  const now=clock.now();
  const endDay=to||now.toISOString().slice(0,10);
  const startDay=from||new Date(new Date(`${endDay}T00:00:00.000Z`).getTime()-29*86400000).toISOString().slice(0,10);
  const start=new Date(`${startDay}T00:00:00.000Z`);
  const end=new Date(`${endDay}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate()+1);
  const durationMs=end.getTime()-start.getTime();
  if(!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime())||durationMs<=0)throw badRequest('INVALID_REPORT_RANGE','Khoảng ngày báo cáo không hợp lệ.');
  const params=[start,end,hubId||null,now];
  const [{rows},{rows:hubs}]=await Promise.all([
    query(`WITH shared_fleet AS (
        SELECT count(*)::numeric AS vehicle_count FROM vehicles WHERE ownership='SHARED'
      ),
      trip_data AS (
        SELECT t.id,t.status,
          GREATEST(0,EXTRACT(EPOCH FROM (LEAST(COALESCE(t.ended_at,$4),$2)-GREATEST(t.started_at,$1)))/60) AS duration_minutes
        FROM trips t WHERE t.started_at<$2 AND COALESCE(t.ended_at,$4)>$1 AND ($3::uuid IS NULL OR t.from_hub_id=$3)
      ),
      charger_count AS (
        SELECT count(*)::numeric AS port_count FROM chargers c WHERE $3::uuid IS NULL OR c.hub_id=$3
      ),
      session_data AS (
        SELECT cs.id,cs.started_at,cs.status,cr.requested_at,
          GREATEST(0,EXTRACT(EPOCH FROM (LEAST(COALESCE(cs.completed_at,cs.power_stopped_at,CASE WHEN cs.status='CHARGING' THEN $4 ELSE cs.started_at END),$2)-GREATEST(cs.started_at,$1)))/60) AS duration_minutes
        FROM charging_sessions cs JOIN charging_allocations ca ON ca.id=cs.allocation_id
        JOIN chargers c ON c.id=ca.charger_id JOIN charging_requests cr ON cr.id=ca.request_id
        WHERE cs.started_at<$2 AND COALESCE(cs.completed_at,cs.power_stopped_at,CASE WHEN cs.status='CHARGING' THEN $4 ELSE cs.started_at END)>$1
          AND ($3::uuid IS NULL OR c.hub_id=$3)
      ),
      incident_data AS (
        SELECT count(*)::numeric AS count FROM incidents i WHERE i.detected_at >= $1 AND i.detected_at < $2 AND ($3::uuid IS NULL OR i.hub_id=$3)
      ),
      unmet_data AS (
        SELECT count(*)::int AS count FROM unmet_demand_events u WHERE u.ts >= $1 AND u.ts < $2 AND ($3::uuid IS NULL OR u.hub_id=$3)
      ),
      completeness AS (
        SELECT count(DISTINCT day)::int AS days FROM (
          SELECT t.started_at::date AS day FROM trips t WHERE t.started_at >= $1 AND t.started_at < $2 AND ($3::uuid IS NULL OR t.from_hub_id=$3)
          UNION SELECT i.detected_at::date FROM incidents i WHERE i.detected_at >= $1 AND i.detected_at < $2 AND ($3::uuid IS NULL OR i.hub_id=$3)
          UNION SELECT u.ts::date FROM unmet_demand_events u WHERE u.ts >= $1 AND u.ts < $2 AND ($3::uuid IS NULL OR u.hub_id=$3)
          UNION SELECT cs.started_at::date FROM charging_sessions cs JOIN charging_allocations ca ON ca.id=cs.allocation_id JOIN chargers c ON c.id=ca.charger_id WHERE cs.started_at >= $1 AND cs.started_at < $2 AND ($3::uuid IS NULL OR c.hub_id=$3)
        ) observed
      )
      SELECT
        COALESCE((SELECT sum(duration_minutes) FROM trip_data),0)::numeric AS trip_minutes,
        COALESCE((SELECT count(*) FROM trips t WHERE t.status='COMPLETED' AND t.ended_at >= $1 AND t.ended_at < $2 AND ($3::uuid IS NULL OR t.from_hub_id=$3)),0)::int AS completed_trips,
        COALESCE((SELECT sum(duration_minutes) FROM session_data WHERE status IN ('CHARGING','POWER_STOPPED','COMPLETED')),0)::numeric AS charging_minutes,
        (SELECT port_count FROM charger_count) AS port_count,
        COALESCE((SELECT avg(EXTRACT(EPOCH FROM (sd.started_at-sd.requested_at))/60) FROM session_data sd WHERE sd.started_at >= $1 AND sd.started_at < $2),0)::numeric AS avg_wait_minutes,
        (SELECT count FROM incident_data) AS incident_count,
        (SELECT count FROM unmet_data) AS unmet_count,
        (SELECT days FROM completeness) AS data_days,
        (SELECT vehicle_count FROM shared_fleet) AS shared_vehicles`,params),
    query(`SELECT id,code,name FROM hubs WHERE is_active=true ORDER BY code`),
  ]);
  const row=rows[0];
  const periodMinutes=durationMs/60000;
  const dayCount=Math.max(1,Math.ceil(durationMs/86400000));
  const tripMinutes=Number(row.trip_minutes)||0;
  const sharedVehicles=Number(row.shared_vehicles)||0;
  const chargingMinutes=Number(row.charging_minutes)||0;
  const ports=Number(row.port_count)||0;
  const completedTrips=Number(row.completed_trips)||0;
  const incidentCount=Number(row.incident_count)||0;
  return {
    range:{from:startDay,to:endDay,hub_id:hubId||null},
    hubs,
    kpis:{
      vehicle_utilization:sharedVehicles&&periodMinutes?tripMinutes/(sharedVehicles*periodMinutes):0,
      charging_utilization:ports&&periodMinutes?chargingMinutes/(ports*periodMinutes):0,
      average_charging_wait_minutes:Number(row.avg_wait_minutes)||0,
      completed_trips:completedTrips,
      incidents_per_1000_trips:completedTrips?incidentCount/completedTrips*1000:0,
      unmet_demand:Number(row.unmet_count)||0,
    },
    data_completeness:(Number(row.data_days)||0)/dayCount,
  };
}
