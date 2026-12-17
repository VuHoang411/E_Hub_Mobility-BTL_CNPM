-- Enforce one active alert per rule/resource key (§8 UC15).
CREATE UNIQUE INDEX uq_alerts_active_dedup
  ON alerts (dedup_key)
  WHERE status IN ('NEW', 'SEEN');
