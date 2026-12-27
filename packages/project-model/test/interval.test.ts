import { describe, expect, it } from "vitest";
import { IntervalSchema } from "@ave/project-model";

const cases: { interval: [number | string, number | string]; valid: boolean }[] = [
  { interval: ["2", "10"], valid: true },
  { interval: ["10", "2"], valid: false },
  { interval: [2, 10], valid: true },
  { interval: [10, 2], valid: false },
  { interval: ["10", "10"], valid: false },
];

const malformed: { interval: unknown }[] = [
  { interval: ["foo", "2"] },
  { interval: ["2", "foo"] },
  { interval: ["1.5", "2"] },
  { interval: [1.5, 2] },
  { interval: [null, "2"] },
];

describe("IntervalSchema", () => {
  it.each(cases)("compares $interval by exact numeric value", ({ interval, valid }) => {
    expect(IntervalSchema.safeParse(interval).success).toBe(valid);
  });

  it.each(malformed)("returns a validation failure for $interval without throwing", ({ interval }) => {
    expect(() => IntervalSchema.safeParse(interval)).not.toThrow();
    expect(IntervalSchema.safeParse(interval).success).toBe(false);
  });
});
