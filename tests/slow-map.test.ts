import { expect, test } from "bun:test";
import { jobs, median, verdict } from "../scripts/slow-map";

test("half of the tries over a second explains a state; a fix needs all of them under it and a fast median", () => {
  expect(verdict([1_200, 1_100, 300, 200], "today")).toBe("explains");
  expect(verdict([1_200, 1_000, 300, 200], "today")).toBe("does not explain");
  expect(verdict([300, 350, 900], "fixes")).toBe("fixes");
  expect(verdict([300, 350, 1_001], "fixes")).toBe("does not fix");
  expect(verdict([400, 400, 400], "fixes")).toBe("does not fix");
  expect(verdict([], "today")).toBe("not measured");
  expect(median([3, 1, 2, 10])).toBe(2.5);
});

test("both sides get the same tries: 5 with the lock file gone, 10 with the graphics chip busy", () => {
  const tries = (state: string, side: string) => jobs.filter(job => job.state === state && job.side === side)
    .flatMap(job => Array.from({ length: job.to - job.from }, (_, i) => job.from + i)).sort((a, b) => a - b);
  for (const side of ["today", "fixes"]) {
    expect(tries("lock", side)).toEqual([0, 1, 2, 3, 4]);
    expect(tries("graphics", side)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  }
});
