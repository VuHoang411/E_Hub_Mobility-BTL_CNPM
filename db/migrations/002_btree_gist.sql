-- ============================================================================
-- Migration 002: Lop bao ve thu hai cho resource_holds (SLOT / CHARGER) (§3.4)
-- Thu bat btree_gist va tao exclusion constraint chong chong lan [start_at, end_at).
-- Neu DB khong cho phep tao extension (thieu quyen hoac chua cai), bo qua an toan;
-- lop bao ve chinh van la SELECT ... FOR UPDATE trong transaction.
-- ============================================================================

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS btree_gist;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'excl_resource_holds_slot_charger_overlap'
  ) THEN
    ALTER TABLE resource_holds
      ADD CONSTRAINT excl_resource_holds_slot_charger_overlap
      EXCLUDE USING gist (
        resource_type WITH =,
        resource_id WITH =,
        tstzrange(start_at, end_at, '[)') WITH &&
      )
      WHERE (
        resource_type IN ('SLOT', 'CHARGER')
        AND status = 'ACTIVE'
        AND start_at IS NOT NULL
        AND end_at IS NOT NULL
      );
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'Bo qua btree_gist / exclusion constraint tren resource_holds: %', SQLERRM;
END
$$;