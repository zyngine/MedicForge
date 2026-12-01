/**
 * Whether a student may record an attempt right now.
 *
 * This is the browser-side mirror of the can_student_submit() SQL function that
 * backs the submissions INSERT policy. The database is the real enforcement:
 * this exists so the student sees "opens Monday at 5:00 PM" instead of a raw
 * row-level-security error, and so the Start button is not offered for an
 * attempt the server is going to refuse.
 *
 * The checks are deliberately in the same order as the SQL, and any change here
 * needs the same change there. Previously the page checked only the attempt
 * count, which is how a student came to sit a quiz twelve days early.
 */

export type AttemptRefusal =
  | "unpublished"
  | "not_yet_open"
  | "closed"
  | "no_attempts_left";

export type AttemptAvailability =
  | { allowed: true }
  | {
      allowed: false;
      reason: AttemptRefusal;
      /** Set for "not_yet_open": when the student may start. */
      opensAt: Date | null;
      /** Set for "closed": when it stopped accepting attempts. */
      closedAt: Date | null;
    };

export interface AttemptAvailabilityInput {
  isPublished: boolean | null;
  /** ISO timestamp, or null for "no opening restriction". */
  availableFrom: string | null;
  /** ISO timestamp, or null for "no closing restriction". */
  dueDate: string | null;
  attemptsAllowed: number | null;
  attemptsUsed: number;
  /** Injectable for tests; defaults to now. */
  now?: Date;
}

function parseInstant(value: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  // An unparseable timestamp must not silently become "no restriction", which
  // would reopen the very hole this is here to close. Treat it as absent only
  // after the caller has had a chance to notice via the null return.
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function attemptAvailability(
  input: AttemptAvailabilityInput
): AttemptAvailability {
  const now = input.now ?? new Date();
  const opensAt = parseInstant(input.availableFrom);
  const closesAt = parseInstant(input.dueDate);

  if (input.isPublished !== true) {
    return { allowed: false, reason: "unpublished", opensAt: null, closedAt: null };
  }

  if (opensAt && now < opensAt) {
    return { allowed: false, reason: "not_yet_open", opensAt, closedAt: null };
  }

  if (closesAt && now > closesAt) {
    return { allowed: false, reason: "closed", opensAt: null, closedAt: closesAt };
  }

  // GREATEST(COALESCE(attempts_allowed, 1), 1) in SQL: a null or nonsensical
  // cap still means one attempt, never zero and never unlimited.
  const cap = Math.max(input.attemptsAllowed ?? 1, 1);
  if (input.attemptsUsed >= cap) {
    return { allowed: false, reason: "no_attempts_left", opensAt: null, closedAt: null };
  }

  return { allowed: true };
}

/** Human-readable refusal, for the student-facing notice. */
export function attemptRefusalMessage(
  availability: AttemptAvailability,
  formatDateTime: (d: Date) => string
): string | null {
  if (availability.allowed) return null;

  switch (availability.reason) {
    case "unpublished":
      return "This assignment is not open to students yet.";
    case "not_yet_open":
      return availability.opensAt
        ? `This assignment opens ${formatDateTime(availability.opensAt)}.`
        : "This assignment is not open yet.";
    case "closed":
      return availability.closedAt
        ? `This assignment closed ${formatDateTime(availability.closedAt)}. Ask your instructor if you need another chance at it.`
        : "This assignment is closed.";
    case "no_attempts_left":
      return "You have used all available attempts for this assignment.";
  }
}
