import { expect, test } from "bun:test";
import { restoreNegationGaps } from "../stt-polish";

for (const [negation, tail] of [["not", "people"], ["לא", "שָׁלוֹם שָׂדֶה"]]) {
  for (const pair of ["<>", "()", '""', "“”", "[]", "``"]) {
    const number = pair[0] + "5" + pair[1];
    const plain = `${negation} 5 ${tail}`;
    const wrapped = `${negation} ${number} ${tail}`;
    const reply = `${negation}. ${number} ${tail}.`;
    test(`${negation} keeps both added marks or neither in ${number}`, () => {
      expect([plain, plain + ".", wrapped + "."]).toContain(restoreNegationGaps(plain, reply));
    });
    test(`${negation} keeps the original ${number} even if polish drops the pair`, () => {
      expect(restoreNegationGaps(wrapped, reply)).toBe(wrapped + ".");
      expect(restoreNegationGaps(wrapped, `${negation}. ${pair[0]}5 ${tail}.`)).toBe(wrapped);
      expect(restoreNegationGaps(wrapped, `${negation}. 5 ${tail}.`)).toBe(wrapped);
    });
  }
}

test("an added comparison sign cannot leave its partner behind", () => {
  expect(restoreNegationGaps("not 5 people", "Not. <5> people.")).toBe("not 5 people");
});

for (const [word, capitalized] of [["ﬀoo", "FFoo"], ["𐐨bc", "𐐀bc"]]) {
  test(`restore the whole initial letter of ${word}`, () => {
    expect(restoreNegationGaps(`not ${word}`, `Not. ${capitalized}.`)).toBe(`Not ${word}.`);
  });
}

test("an unrelated comparison is not a closing mark", () => {
  expect(restoreNegationGaps("not 5 and 7 > 6", "Not. <5 and 7 > 6.")).toBe("Not 5 and 7 > 6.");
});
