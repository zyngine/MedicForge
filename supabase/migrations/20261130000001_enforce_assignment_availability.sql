-- Migration: 20261130000001_enforce_assignment_availability.sql
-- Description: Enforce an assignment's availability window, published state and
--              attempt cap on the server instead of only in the browser.
--
-- Why this exists
-- ---------------
-- A customer reported a student sitting a quiz twelve days before its scheduled
-- open time. The cause: the submissions INSERT policy only checked identity.
--
--   with_check: tenant_id = get_user_tenant_id()
--               AND student_id = (SELECT auth.uid())
--
-- Nothing checked is_published, available_from, due_date or attempts_allowed.
-- The attempt cap was enforced only in React (previousSubmissions.length <
-- attempts_allowed), so a replayed request could exceed it too.
--
-- The quiz flow writes an entire attempt as one INSERT at submit time (there is
-- no in_progress row for a quiz), so INSERT is the only point where these rules
-- can be applied.
--
-- NOTE ON TIME ZONES: available_from and due_date are timestamptz, so every
-- comparison below is between absolute instants and is correct in any zone.
-- Whether the stored instants are the ones the instructor intended is a
-- separate data question and not something this migration tries to guess at.

-- ---------------------------------------------------------------------------
-- can_student_submit
-- ---------------------------------------------------------------------------
-- One source of truth for "may this student record an attempt right now", so
-- the policy and the UI cannot drift apart.
--
-- SECURITY DEFINER because the attempt cap has to be measured against every
-- attempt that exists, not the subset the calling student is allowed to see.
--
-- Returns NULL for an assignment id that does not exist. NULL is not TRUE, so
-- the calling policy denies it, which is the right answer for a bad id.
CREATE OR REPLACE FUNCTION can_student_submit(
    p_assignment_id UUID,
    p_student_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT a.is_published IS TRUE
       AND (a.available_from IS NULL OR now() >= a.available_from)
       AND (a.due_date IS NULL OR now() <= a.due_date)
       AND (
             SELECT count(*)
               FROM submissions s
              WHERE s.assignment_id = p_assignment_id
                AND s.student_id    = p_student_id
           ) < GREATEST(COALESCE(a.attempts_allowed, 1), 1)
      FROM assignments a
     WHERE a.id = p_assignment_id;
$$;

COMMENT ON FUNCTION can_student_submit(UUID, UUID) IS
    'True when the assignment is published, inside its availability window, and '
    'the student has attempts left. Used by the submissions INSERT policy and by '
    'the student UI so the two cannot disagree.';

-- Supabase's default privileges grant EXECUTE on new public-schema functions to
-- both anon and authenticated, and revoking from PUBLIC does not remove an
-- explicit role grant, so anon has to be named directly. Verified against
-- pg_proc.proacl after applying: postgres, authenticated, service_role only.
REVOKE ALL ON FUNCTION can_student_submit(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION can_student_submit(UUID, UUID) FROM anon;
GRANT EXECUTE ON FUNCTION can_student_submit(UUID, UUID) TO authenticated;

-- ---------------------------------------------------------------------------
-- Student INSERT: now gated on the window
-- ---------------------------------------------------------------------------
-- ALTER rather than DROP + CREATE: swapping the predicate in place keeps the
-- table protected throughout. A DROP would leave a brief window with no check
-- at all on inserts, and this was applied while a cohort was mid-quiz.
ALTER POLICY "Students can create submissions"
    ON submissions
    WITH CHECK (
        tenant_id = get_user_tenant_id()
        AND student_id = (SELECT auth.uid())
        AND can_student_submit(assignment_id, student_id)
    );

-- ---------------------------------------------------------------------------
-- Staff INSERT: capability preserved, now stated explicitly
-- ---------------------------------------------------------------------------
-- Tightening the student policy would otherwise have removed an instructor's
-- ability to record an attempt on a student's behalf, which is how a paper
-- makeup or an oral practical is entered. Staff are deliberately not bound by
-- the window, since entering a late or makeup attempt is the entire point.
--
-- The bulk grade importer is unaffected either way: it runs on the service_role
-- client and bypasses RLS.
CREATE POLICY "Staff can create submissions"
    ON submissions
    FOR INSERT
    WITH CHECK (
        tenant_id = get_user_tenant_id()
        AND get_user_role() = ANY (ARRAY['admin', 'instructor']::user_role[])
    );
