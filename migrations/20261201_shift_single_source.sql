-- =============================================================================
-- APPLIED by the owner on 2026-12-01 (end state verified the same day).
-- NOT APPLIED AUTOMATICALLY. Run by hand in the Supabase SQL editor
-- (project "HR INTH Project"), the whole file in one go. Do NOT run
-- `supabase db push` (it would apply every file in this folder).
--
-- Goal: one definition of every shift, and roster rows that agree with it.
--   * `shifts` is the only shift catalog (the hardcoded presets in the app are gone).
--   * A working roster row always carries its own start/end time (a snapshot),
--     so editing a shift later never rewrites history.
--   * A day-off row carries no shift and no time.
--   * There is no draft stage (owner, 2026-11-25): every row is PUBLISHED.
--
-- Owner decisions (2026-12-01):
--   * Standard shifts: กะเช้า 10:00-18:00, กะเย็น 15:00-23:00, ควบกะ 10:00-23:00,
--     เชฟ 10:00-21:30, ผู้ช่วยเชฟ 10:00-21:30, PART-TIME 10:00-21:30.
--   * กลางกะ (id 4) and INTHEHAUS (id 7) are removed from the catalog.
--   * Roster rows from 2026-12-01 on whose time differs from their shift are
--     set to the shift's standard time.
--
-- What it does NOT do: it never changes the times that past rows (before
-- 2026-12-01) show today. Step 1 only writes those times into the row so they
-- stop following later edits of the catalog.
--
-- Safe to run twice: every step only touches rows that still need it.
--
-- Expected row counts on the data as of 2026-12-01 are noted at each step.
-- The final SELECT must return zero in every "bad_*" column.
-- future_rows_with_adjusted_time is 0 right after the first run; later it counts
-- shifts whose time the owner adjusted by hand in the new screen, which is fine.
-- Run this file before, or on the same day as, the new roster screen goes live.
--
-- ROLLBACK: the first statements copy the three tables to *_bak_20261201.
-- To undo everything:
--   BEGIN;
--   DROP TRIGGER IF EXISTS roster_tx_normalize ON public.roster_transactions;
--   DELETE FROM public.roster_transactions;
--   INSERT INTO public.roster_transactions SELECT * FROM public.roster_transactions_bak_20261201;
--   UPDATE public.shifts s SET is_active = b.is_active FROM public.shifts_bak_20261201 b WHERE b.id = s.id;
--   DELETE FROM public.employee_schedules;
--   INSERT INTO public.employee_schedules OVERRIDING SYSTEM VALUE SELECT * FROM public.employee_schedules_bak_20261201;
--   COMMIT;
-- Drop the *_bak_20261201 tables once the roster has been checked.
-- =============================================================================

BEGIN;

-- 0. Backups (plain copies, no policies needed: RLS on, nobody but postgres reads them)
CREATE TABLE IF NOT EXISTS public.roster_transactions_bak_20261201 AS TABLE public.roster_transactions;
CREATE TABLE IF NOT EXISTS public.shifts_bak_20261201              AS TABLE public.shifts;
CREATE TABLE IF NOT EXISTS public.employee_schedules_bak_20261201  AS TABLE public.employee_schedules;
ALTER TABLE public.roster_transactions_bak_20261201 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shifts_bak_20261201              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_schedules_bak_20261201  ENABLE ROW LEVEL SECURITY;

-- 1. Freeze: working rows that have no time of their own get the time they
--    show today (their shift's current time). Nothing changes on screen.
--    Must run before any catalog change below.                     (175 rows)
UPDATE public.roster_transactions t
SET custom_start_time = COALESCE(t.custom_start_time, s.start_time::time),
    custom_end_time   = COALESCE(t.custom_end_time,   s.end_time::time)
FROM public.shifts s
WHERE s.id = t.shift_id
  AND t.is_off = false
  AND (t.custom_start_time IS NULL OR t.custom_end_time IS NULL)
  AND s.start_time ~ '^\d{1,2}:\d{2}' AND s.end_time ~ '^\d{1,2}:\d{2}';

-- 2. Day-off rows keep no leftover shift or time.                   (100 rows)
UPDATE public.roster_transactions
SET shift_id = NULL, custom_start_time = NULL, custom_end_time = NULL
WHERE is_off = true
  AND (shift_id IS NOT NULL OR custom_start_time IS NOT NULL OR custom_end_time IS NOT NULL);

-- 3. No draft stage: every row is live.                             (638 rows)
UPDATE public.roster_transactions SET status = 'PUBLISHED' WHERE status IS DISTINCT FROM 'PUBLISHED';

-- 4. Merge duplicate shifts (same name and time) into the lower id.
--    9 -> 5 เชฟ, 12 -> 6 ผู้ช่วยเชฟ, 13 -> 8 PART-TIME, 10 -> 3 ควบกะ, 11 -> 2 กะเย็น
--    Times were frozen in step 1, so this changes names/ids only.   (73 roster rows, 4 template rows)
WITH map(dup, keep) AS (VALUES (9, 5), (12, 6), (13, 8), (10, 3), (11, 2))
UPDATE public.roster_transactions t SET shift_id = map.keep FROM map WHERE t.shift_id = map.dup;

WITH map(dup, keep) AS (VALUES (9, 5), (12, 6), (13, 8), (10, 3), (11, 2))
UPDATE public.employee_schedules e SET shift_id = map.keep FROM map WHERE e.shift_id = map.dup;

WITH map(dup, keep) AS (VALUES (9, 5), (12, 6), (13, 8), (10, 3), (11, 2))
UPDATE public.employees e SET shift_id = map.keep FROM map WHERE e.shift_id = map.dup;

-- 5. Catalog: hide the duplicates and the two removed shifts. Rows are kept
--    (never deleted) so old roster rows still show their name.
UPDATE public.shifts SET is_active = false WHERE id IN (9, 10, 11, 12, 13)   -- duplicates
                                              OR id IN (4, 7);               -- กลางกะ, INTHEHAUS (owner: remove)

-- 6. Weekly template: days that pointed at a removed shift become a day off
--    (owner's rows only: INTHEHAUS x4, กลางกะ x1).                   (5 rows)
UPDATE public.employee_schedules
SET shift_id = NULL, is_off = true
WHERE shift_id IN (4, 7);

-- 7. Working rows typed as free time that exactly match ONE active shift are
--    linked to it (e.g. 15:00-23:00 -> กะเย็น). Times do not change.  (25 rows)
UPDATE public.roster_transactions t
SET shift_id = m.shift_id
FROM (
    SELECT s.start_time::time AS st, s.end_time::time AS en, MIN(s.id) AS shift_id
    FROM public.shifts s
    WHERE s.is_active IS NOT FALSE
      AND s.start_time ~ '^\d{1,2}:\d{2}' AND s.end_time ~ '^\d{1,2}:\d{2}'
    GROUP BY 1, 2
    HAVING COUNT(*) = 1
) m
WHERE t.shift_id IS NULL AND t.is_off = false
  AND t.custom_start_time = m.st AND t.custom_end_time = m.en;

-- 8. From 2026-12-01 on: rows whose time differs from their (active) shift
--    take the shift's standard time (owner decision).
--    กิมเหมย PART-TIME 12:30 -> 10:00 (10), ปุ้ย เชฟ 20:30 -> 21:30 (5), แคสเปอร์ ควบกะ 22:00 -> 23:00 (5).  (20 rows)
UPDATE public.roster_transactions t
SET custom_start_time = s.start_time::time,
    custom_end_time   = s.end_time::time
FROM public.shifts s
WHERE s.id = t.shift_id
  AND s.is_active IS NOT FALSE
  AND t.is_off = false
  AND t.date >= DATE '2026-12-01'
  -- Only rows last saved before the new roster screen went live: a time the
  -- owner adjusts by hand afterwards ("ปรับเวลา") is deliberate and is kept.
  AND t.updated_at < TIMESTAMPTZ '2026-12-02 00:00:00+07'
  AND s.start_time ~ '^\d{1,2}:\d{2}' AND s.end_time ~ '^\d{1,2}:\d{2}'
  AND (t.custom_start_time IS DISTINCT FROM s.start_time::time
    OR t.custom_end_time   IS DISTINCT FROM s.end_time::time);

-- 9. Guard: keep the rules true for every future write, whichever screen,
--    API route or LINE command it comes from.
CREATE OR REPLACE FUNCTION public.roster_tx_normalize()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    s_start text;
    s_end   text;
BEGIN
    NEW.status := 'PUBLISHED';
    IF NEW.slot_type IS NULL THEN NEW.slot_type := 'MAIN'; END IF;
    IF NEW.is_off IS NULL THEN NEW.is_off := false; END IF;

    IF NEW.is_off THEN
        NEW.shift_id := NULL;
        NEW.custom_start_time := NULL;
        NEW.custom_end_time := NULL;
    ELSIF NEW.shift_id IS NOT NULL
          AND (NEW.custom_start_time IS NULL OR NEW.custom_end_time IS NULL) THEN
        SELECT start_time, end_time INTO s_start, s_end FROM public.shifts WHERE id = NEW.shift_id;
        IF s_start ~ '^\d{1,2}:\d{2}' AND s_end ~ '^\d{1,2}:\d{2}' THEN
            NEW.custom_start_time := COALESCE(NEW.custom_start_time, s_start::time);
            NEW.custom_end_time   := COALESCE(NEW.custom_end_time,   s_end::time);
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS roster_tx_normalize ON public.roster_transactions;
CREATE TRIGGER roster_tx_normalize
    BEFORE INSERT OR UPDATE ON public.roster_transactions
    FOR EACH ROW EXECUTE FUNCTION public.roster_tx_normalize();

COMMIT;

-- Check (read-only). Every bad_* column must be 0.
SELECT
    COUNT(*)                                                                                           AS roster_rows,
    COUNT(*) FILTER (WHERE status <> 'PUBLISHED')                                                      AS bad_not_published,
    COUNT(*) FILTER (WHERE is_off AND (shift_id IS NOT NULL OR custom_start_time IS NOT NULL
                                        OR custom_end_time IS NOT NULL))                               AS bad_off_with_shift,
    COUNT(*) FILTER (WHERE NOT is_off AND (custom_start_time IS NULL OR custom_end_time IS NULL))      AS bad_work_without_time,
    COUNT(*) FILTER (WHERE shift_id IN (9, 10, 11, 12, 13))                                            AS bad_duplicate_shift,
    COUNT(*) FILTER (WHERE NOT is_off AND date >= DATE '2026-12-01' AND shift_id IS NOT NULL
                       AND EXISTS (SELECT 1 FROM public.shifts s
                                   WHERE s.id = roster_transactions.shift_id AND s.is_active IS NOT FALSE
                                     AND (s.start_time::time <> custom_start_time
                                       OR s.end_time::time   <> custom_end_time)))                     AS future_rows_with_adjusted_time,
    COUNT(*) FILTER (WHERE NOT is_off AND shift_id IS NULL)                                            AS free_time_rows_ok
FROM public.roster_transactions;
