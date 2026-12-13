BEGIN;

ALTER TABLE "Appointment"
  ADD COLUMN "bufferMinutes" INTEGER NOT NULL DEFAULT 0;

-- Existing appointments keep a zero buffer: do not backfill from Service,
-- because historical service settings are not a reliable booking-time snapshot.
-- This preserves all existing ranges while the updated exclusion constraint is
-- installed.
ALTER TABLE "Appointment"
  DROP CONSTRAINT appointment_no_overlap;

ALTER TABLE "Appointment"
  ADD CONSTRAINT appointment_no_overlap
  EXCLUDE USING gist (
    "employeeId" WITH =,
    tsrange(
      "startTime",
      "endTime" + "bufferMinutes" * interval '1 minute'
    ) WITH &&
  )
  WHERE (status = 'CONFIRMED');

COMMIT;
