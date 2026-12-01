import { describe, it, expect } from "vitest";
import {
  attemptAvailability,
  attemptRefusalMessage,
} from "../assignment-availability";

const NOW = new Date("2026-11-18T01:58:00Z");

function base(over: Partial<Parameters<typeof attemptAvailability>[0]> = {}) {
  return attemptAvailability({
    isPublished: true,
    availableFrom: null,
    dueDate: null,
    attemptsAllowed: 1,
    attemptsUsed: 0,
    now: NOW,
    ...over,
  });
}

describe("attemptAvailability", () => {
  it("allows an attempt with no window and an unused attempt", () => {
    expect(base()).toEqual({ allowed: true });
  });

  // The actual reported bug: a student sat the 11/30 quiz on 11/18.
  it("refuses an attempt before the assignment opens", () => {
    const result = base({ availableFrom: "2026-11-30T17:00:00Z" });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("not_yet_open");
  });

  it("allows an attempt once the open time has passed", () => {
    expect(base({ availableFrom: "2026-11-17T17:00:00Z" })).toEqual({
      allowed: true,
    });
  });

  it("refuses an attempt after the close time", () => {
    const result = base({ dueDate: "2026-11-17T23:00:00Z" });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("closed");
  });

  it("allows an attempt inside the window", () => {
    expect(
      base({
        availableFrom: "2026-11-18T00:00:00Z",
        dueDate: "2026-11-18T06:00:00Z",
      })
    ).toEqual({ allowed: true });
  });

  it("treats the boundaries as inclusive, matching the SQL comparisons", () => {
    expect(base({ availableFrom: NOW.toISOString() })).toEqual({ allowed: true });
    expect(base({ dueDate: NOW.toISOString() })).toEqual({ allowed: true });
  });

  it("refuses an unpublished assignment even inside its window", () => {
    const result = base({
      isPublished: false,
      availableFrom: "2026-11-17T00:00:00Z",
      dueDate: "2026-11-19T00:00:00Z",
    });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("unpublished");
  });

  it("refuses when the attempt cap is used up", () => {
    const result = base({ attemptsAllowed: 2, attemptsUsed: 2 });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("no_attempts_left");
  });

  it("allows a retake while attempts remain", () => {
    expect(base({ attemptsAllowed: 3, attemptsUsed: 1 })).toEqual({
      allowed: true,
    });
  });

  // GREATEST(COALESCE(attempts_allowed, 1), 1)
  it("treats a null cap as one attempt", () => {
    expect(base({ attemptsAllowed: null, attemptsUsed: 0 })).toEqual({
      allowed: true,
    });
    const used = base({ attemptsAllowed: null, attemptsUsed: 1 });
    expect(used.allowed).toBe(false);
  });

  it("treats a zero or negative cap as one attempt, not as zero", () => {
    expect(base({ attemptsAllowed: 0, attemptsUsed: 0 })).toEqual({
      allowed: true,
    });
    expect(base({ attemptsAllowed: -5, attemptsUsed: 0 })).toEqual({
      allowed: true,
    });
  });

  it("checks the window before the attempt cap, so the reason is the useful one", () => {
    // Both would refuse; the student needs to know it is not open yet.
    const result = base({
      availableFrom: "2026-11-30T17:00:00Z",
      attemptsAllowed: 1,
      attemptsUsed: 1,
    });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toBe("not_yet_open");
  });

  it("ignores an unparseable timestamp rather than crashing", () => {
    expect(base({ availableFrom: "not a date" })).toEqual({ allowed: true });
    expect(base({ dueDate: "" })).toEqual({ allowed: true });
  });
});

describe("attemptRefusalMessage", () => {
  const fmt = (d: Date) => d.toISOString();

  it("returns null when the attempt is allowed", () => {
    expect(attemptRefusalMessage({ allowed: true }, fmt)).toBeNull();
  });

  it("names the open time so the student knows when to come back", () => {
    const result = base({ availableFrom: "2026-11-30T17:00:00Z" });
    expect(attemptRefusalMessage(result, fmt)).toContain("2026-11-30T17:00:00");
  });

  it("points a locked-out student at their instructor", () => {
    const result = base({ dueDate: "2026-11-17T23:00:00Z" });
    expect(attemptRefusalMessage(result, fmt)).toContain("instructor");
  });

  it("explains a used-up attempt cap", () => {
    const result = base({ attemptsAllowed: 1, attemptsUsed: 1 });
    expect(attemptRefusalMessage(result, fmt)).toContain("all available attempts");
  });
});
