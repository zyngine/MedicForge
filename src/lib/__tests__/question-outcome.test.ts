import { describe, it, expect } from "vitest";
import {
  questionOutcome,
  parseManualGrades,
  extractAnswers,
} from "../question-outcome";

const mc = {
  questionId: "q1",
  questionType: "multiple_choice",
  correctAnswer: 2,
  points: 1,
};

const sa = {
  questionId: "q2",
  questionType: "short_answer",
  correctAnswer: "Hypoglycemia",
  points: 2,
};

describe("questionOutcome: multiple choice", () => {
  it("credits a matching choice", () => {
    const o = questionOutcome({ ...mc, studentAnswer: 2 });
    expect(o.status).toBe("correct");
    expect(o.pointsAwarded).toBe(1);
    expect(o.isCorrect).toBe(true);
  });

  it("marks a different choice incorrect", () => {
    const o = questionOutcome({ ...mc, studentAnswer: 0 });
    expect(o.status).toBe("incorrect");
    expect(o.pointsAwarded).toBe(0);
  });

  it("marks an unanswered question incorrect rather than correct", () => {
    expect(questionOutcome({ ...mc, studentAnswer: undefined }).status).toBe("incorrect");
    expect(questionOutcome({ ...mc, studentAnswer: null }).status).toBe("incorrect");
  });

  it("parses a JSON-encoded correct answer", () => {
    const o = questionOutcome({ ...mc, correctAnswer: "2", studentAnswer: 2 });
    expect(o.isCorrect).toBe(true);
  });
});

describe("questionOutcome: short answer", () => {
  it("credits an exact match ignoring case and spacing", () => {
    const o = questionOutcome({ ...sa, studentAnswer: "  hypoglycemia " });
    expect(o.status).toBe("correct");
    expect(o.pointsAwarded).toBe(2);
  });

  // The bug: an unmatched short answer is the instructor's call, not a zero.
  it("leaves an unmatched answer pending, not incorrect", () => {
    const o = questionOutcome({ ...sa, studentAnswer: "low blood sugar" });
    expect(o.status).toBe("pending");
    expect(o.isCorrect).toBe(false);
  });

  it("leaves a blank answer pending too", () => {
    expect(questionOutcome({ ...sa, studentAnswer: "" }).status).toBe("pending");
  });
});

describe("questionOutcome: the instructor's manual mark wins", () => {
  // This is what no screen was reading, so a graded short answer still showed
  // as awaiting the instructor and counted as wrong in the analytics.
  it("credits a manually awarded full mark on an unmatched answer", () => {
    const o = questionOutcome({
      ...sa,
      studentAnswer: "low blood sugar",
      manualGrades: { q2: 2 },
    });
    expect(o.status).toBe("correct");
    expect(o.pointsAwarded).toBe(2);
    expect(o.gradedManually).toBe(true);
    expect(o.isCorrect).toBe(true);
  });

  it("reports a partial mark as partial, not correct", () => {
    const o = questionOutcome({ ...sa, studentAnswer: "x", manualGrades: { q2: 1 } });
    expect(o.status).toBe("partial");
    expect(o.pointsAwarded).toBe(1);
    expect(o.isCorrect).toBe(false);
  });

  it("reports an explicit zero as incorrect, not pending", () => {
    const o = questionOutcome({ ...sa, studentAnswer: "x", manualGrades: { q2: 0 } });
    expect(o.status).toBe("incorrect");
    expect(o.gradedManually).toBe(true);
  });

  it("overrides the auto-matcher even when the text would have matched", () => {
    const o = questionOutcome({
      ...sa,
      studentAnswer: "Hypoglycemia",
      manualGrades: { q2: 0 },
    });
    expect(o.status).toBe("incorrect");
  });

  it("clamps a mark above the maximum and below zero", () => {
    expect(questionOutcome({ ...sa, studentAnswer: "x", manualGrades: { q2: 99 } }).pointsAwarded).toBe(2);
    expect(questionOutcome({ ...sa, studentAnswer: "x", manualGrades: { q2: -5 } }).pointsAwarded).toBe(0);
  });

  it("ignores a mark belonging to a different question", () => {
    const o = questionOutcome({ ...sa, studentAnswer: "x", manualGrades: { other: 2 } });
    expect(o.status).toBe("pending");
    expect(o.gradedManually).toBe(false);
  });
});

describe("questionOutcome: excluded questions", () => {
  // The bug: excluding a question changed nothing in the results.
  it("contributes nothing to either side of the fraction", () => {
    const o = questionOutcome({ ...mc, studentAnswer: 2, isExcluded: true });
    expect(o.status).toBe("excluded");
    expect(o.pointsAwarded).toBe(0);
    expect(o.maxPoints).toBe(0);
    expect(o.excluded).toBe(true);
  });

  it("excludes regardless of a manual mark on it", () => {
    const o = questionOutcome({
      ...sa,
      studentAnswer: "x",
      isExcluded: true,
      manualGrades: { q2: 2 },
    });
    expect(o.maxPoints).toBe(0);
    expect(o.pointsAwarded).toBe(0);
  });

  it("summing outcomes gives the adjusted total without extra filtering", () => {
    const qs = [
      { ...mc, questionId: "a", studentAnswer: 2 },
      { ...mc, questionId: "b", studentAnswer: 0 },
      { ...mc, questionId: "c", studentAnswer: 2, isExcluded: true },
    ];
    const outs = qs.map(questionOutcome);
    expect(outs.reduce((n, o) => n + o.maxPoints, 0)).toBe(2);
    expect(outs.reduce((n, o) => n + o.pointsAwarded, 0)).toBe(1);
  });
});

describe("parseManualGrades", () => {
  it("reads the marks out of feedback", () => {
    expect(parseManualGrades({ question_grades: { a: 1, b: 0 } })).toEqual({ a: 1, b: 0 });
  });

  it("coerces numeric strings, which is how some rows were written", () => {
    expect(parseManualGrades({ question_grades: { a: "2" } })).toEqual({ a: 2 });
  });

  it("returns null for anything unusable", () => {
    expect(parseManualGrades(null)).toBeNull();
    expect(parseManualGrades({})).toBeNull();
    expect(parseManualGrades({ question_grades: {} })).toBeNull();
    expect(parseManualGrades({ question_grades: "nope" })).toBeNull();
    expect(parseManualGrades({ question_grades: { a: "abc" } })).toBeNull();
  });
});

describe("extractAnswers", () => {
  it("reads answers from an object", () => {
    expect(extractAnswers({ answers: { a: 1 } })).toEqual({ a: 1 });
  });

  it("reads answers from a JSON string, which is how older rows are stored", () => {
    expect(extractAnswers('{"answers":{"a":1}}')).toEqual({ a: 1 });
  });

  it("returns an empty map rather than throwing on junk", () => {
    expect(extractAnswers("not json")).toEqual({});
    expect(extractAnswers(null)).toEqual({});
    expect(extractAnswers({ nope: 1 })).toEqual({});
  });
});
