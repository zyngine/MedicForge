-- Migration: 20261130000000_allow_staff_to_delete_attempts.sql
-- Description: Let instructors and admins delete a student's attempt, and keep
--              an archive copy of anything deleted.
--
-- Why this exists
-- ---------------
-- A customer reported a student taking a quiz by mistake and the instructor
-- having "no way to delete her attempt". That is literally true: the
-- submissions table had policies for INSERT, SELECT and UPDATE and none for
-- DELETE, so no one could remove an attempt, not even a tenant admin.
--
-- Deleting graded work is destructive and the mistake it fixes is a human one,
-- so every delete is archived first by a trigger rather than trusting the
-- caller to have meant it. Restoring is then a single INSERT from the archive.

-- ---------------------------------------------------------------------------
-- Archive
-- ---------------------------------------------------------------------------
-- Deliberately not a foreign key back to submissions: the point is to outlive
-- the row. Shape is kept loose (jsonb) so that later columns on submissions do
-- not need a matching migration here to be preserved.
CREATE TABLE IF NOT EXISTS deleted_submissions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id   UUID        NOT NULL,
    tenant_id       UUID        NOT NULL,
    assignment_id   UUID        NOT NULL,
    student_id      UUID        NOT NULL,
    submission      JSONB       NOT NULL,
    deleted_by      UUID,
    deleted_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS deleted_submissions_tenant_idx
    ON deleted_submissions (tenant_id, deleted_at DESC);
CREATE INDEX IF NOT EXISTS deleted_submissions_lookup_idx
    ON deleted_submissions (assignment_id, student_id);

COMMENT ON TABLE deleted_submissions IS
    'Archive of submissions removed by staff. Written by a trigger on delete so '
    'an attempt removed by mistake can be restored.';

ALTER TABLE deleted_submissions ENABLE ROW LEVEL SECURITY;

-- Readable by staff in the owning tenant only. No INSERT/UPDATE/DELETE policy
-- is granted to anyone: the trigger below is SECURITY DEFINER and is the only
-- writer, so the archive cannot be edited or cleared from the client.
CREATE POLICY "Staff can read deleted submissions"
    ON deleted_submissions
    FOR SELECT
    USING (
        tenant_id = get_user_tenant_id()
        AND get_user_role() = ANY (ARRAY['admin', 'instructor']::user_role[])
    );

-- ---------------------------------------------------------------------------
-- Archive trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION archive_deleted_submission()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO deleted_submissions (
        submission_id, tenant_id, assignment_id, student_id,
        submission, deleted_by
    )
    VALUES (
        OLD.id, OLD.tenant_id, OLD.assignment_id, OLD.student_id,
        to_jsonb(OLD), auth.uid()
    );
    RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS archive_submission_before_delete ON submissions;
CREATE TRIGGER archive_submission_before_delete
    BEFORE DELETE ON submissions
    FOR EACH ROW
    EXECUTE FUNCTION archive_deleted_submission();

-- ---------------------------------------------------------------------------
-- Staff DELETE policy
-- ---------------------------------------------------------------------------
-- plagiarism_checks.submission_id and rubric_assessments.submission_id both
-- cascade, so removing a submission leaves no orphans. Students deliberately
-- get no delete: a student must not be able to erase a bad score.
DROP POLICY IF EXISTS "Staff can delete submissions" ON submissions;
CREATE POLICY "Staff can delete submissions"
    ON submissions
    FOR DELETE
    USING (
        tenant_id = get_user_tenant_id()
        AND get_user_role() = ANY (ARRAY['admin', 'instructor']::user_role[])
    );
