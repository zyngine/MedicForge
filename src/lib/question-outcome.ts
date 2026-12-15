import { safeParseAnswer, shortAnswerMatches } from "./quiz-grading";

/**
 * What actually happened on one question of one submission.
 *
 * Three screens need this and all three used to work it out for themselves,
 * which is how they came to disagree:
 *
 *  - the instructor's quiz results page,
 *  - the student's review of a finished quiz,
 *  - the recalculate pass that reapplies scores after questions are excluded.
 *
 * None of them read submissions.feedback.question_grades, where the instructor's
 * manual marks on short answers are stored, so a short answer the instructor had
 * already marked still showed as "Awaiting instructor" to the student and counted
 * as wrong in the instructor's own analytics. None of them skipped excluded
 * questions either, so excluding a bad question changed nothing in the results.
 *
 * Everything that needs to know whether a question was right goes through here.
 */

export type QuestionOutcomeStatus =
  | "correct"
  | "incorrect"
  | "partial"
  | "pending"
  | "excluded";

export interface QuestionOutcome {
  status: QuestionOutcomeStatus;
  pointsAwarded: number;
  /** 0 for an excluded question: it must not inflate any denominator. */
  maxPoints: number;
  gradedManually: boolean;
  excluded: boolean;
  /** Convenience for callers that only render a tick or a cross. */
  isCorrect: boolean;
}

export interface QuestionOutcomeInput {
  questionId: string;
  questionType: string | null | undefined;
  /** Raw from the database; a JSON-encoded string is parsed here. */
  correctAnswer: unknown;
  points: number | null | undefined;
  isExcluded?: boolean | null;
  studentAnswer: unknown;
  /** submissions.feedback.question_grades, question id to points awarded. */
  manualGrades?: Record<string, number> | null;
}

/** Pull the instructor's manual marks out of submissions.feedback. */
export function parseManualGrades(
  feedback: unknown
): Record<string, number> | null {
  if (!feedback || typeof feedback !== "object") return null;
  const raw = (feedback as { question_grades?: unknown }).question_grades;
  if (!raw || typeof raw !== "object") return null;

  const out: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n)) out[id] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The answers map inside submissions.content, which may be a JSON string. */
export function extractAnswers(content: unknown): Record<string, unknown> {
  let parsed: unknown = content;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object") return {};
  const answers = (parsed as { answers?: unknown }).answers;
  if (!answers || typeof answers !== "object") return {};
  return answers as Record<string, unknown>;
}

export function questionOutcome(input: QuestionOutcomeInput): QuestionOutcome {
  const maxPoints = input.points ?? 1;

  // An excluded question is not wrong, it simply is not on the test any more.
  // maxPoints drops to 0 so that summing outcomes gives the adjusted total
  // without every caller having to remember to filter first.
  if (input.isExcluded) {
    return {
      status: "excluded",
      pointsAwarded: 0,
      maxPoints: 0,
      gradedManually: false,
      excluded: true,
      isCorrect: false,
    };
  }

  // The instructor's judgement beats anything the matcher would conclude.
  const manual = input.manualGrades?.[input.questionId];
  if (typeof manual === "number" && Number.isFinite(manual)) {
    const pointsAwarded = Math.max(0, Math.min(manual, maxPoints));
    return {
      status:
        pointsAwarded >= maxPoints
          ? "correct"
          : pointsAwarded > 0
            ? "partial"
            : "incorrect",
      pointsAwarded,
      maxPoints,
      gradedManually: true,
      excluded: false,
      isCorrect: pointsAwarded >= maxPoints,
    };
  }

  const expected =
    typeof input.correctAnswer === "string"
      ? safeParseAnswer(input.correctAnswer)
      : input.correctAnswer;
  const given = input.studentAnswer;

  if (input.questionType === "short_answer") {
    if (shortAnswerMatches(given, expected)) {
      return {
        status: "correct",
        pointsAwarded: maxPoints,
        maxPoints,
        gradedManually: false,
        excluded: false,
        isCorrect: true,
      };
    }
    // Not a match and nobody has marked it: it is the instructor's call, and
    // calling it wrong here would contradict the score the student was given.
    return {
      status: "pending",
      pointsAwarded: 0,
      maxPoints,
      gradedManually: false,
      excluded: false,
      isCorrect: false,
    };
  }

  const correct = given !== undefined && given !== null && given === expected;
  return {
    status: correct ? "correct" : "incorrect",
    pointsAwarded: correct ? maxPoints : 0,
    maxPoints,
    gradedManually: false,
    excluded: false,
    isCorrect: correct,
  };
}
