import { describe, expect, test } from "bun:test";
import { applyRules } from "../rules-engine";
import { cleanupTranscriptionText } from "../stt-cleanup";

describe("conjunctions inside hundreds", () => {
  test.each([
    ["The budget is one hundred and fifty thousand dollars", "The budget is 150000 dollars"],
    ["Three hundred and twenty-five million votes", "325000000 votes"],
    ["One hundred and fifty thousand two hundred and six", "150,206"],
    ["One hundred and fifty", "150"],
    ["Two and three thousand", "2 and 3000"],
    ["Thirty thousand and sixty thousand", "30000 and 60000"],
    ["One hundred and two three thousand", "100 and 2 3000"],
    ["One hundred and two hundred thousand", "100 and 200000"],
    ["Between one hundred and fifty thousand", "Between 100 and 50000"],
    ["One thousand two hundred and fifty thousand", "1200 and 50000"],
    ["One hundred and zero thousand", "100 and 1000"],
    ["In nineteen ninety-nine and twenty ten", "In 1999 and 2010"],
    ["מאה וחמישים אלף", "מאה וחמישים אלף"],
  ])("cleans %s", (raw, expected) => {
    expect(cleanupTranscriptionText(raw)).toBe(expected);
  });
});

describe("scaled hundreds in context", () => {
  test.each([
    ["The lower and upper limits are one hundred and two thousand respectively", "The lower and upper limits are 100 and 2000 respectively"],
    ["Between about one hundred and two thousand", "Between about 100 and 2000"],
    ["Between around three hundred and twelve thousand seats", "Between around 300 and 12000 seats"],
    ["Choose between roughly two hundred and forty-five million", "Choose between roughly 200 and 45000000"],
    ["Between approximately one hundred and fifty thousand dollars.", "Between approximately 100 and 50000 dollars."],
    ["Between pages one hundred and two thousand", "Between pages 100 and 2000"],
    ["Between row number one hundred and two thousand", "Between row number 100 and 2000"],
    ["Use both one hundred and two thousand", "Use both 100 and 2000"],
    ["Test both roughly one hundred and twenty five thousand", "Test both roughly 100 and 25000"],
    ["Check both limits one hundred and two thousand", "Check both limits 100 and 2000"],
    ["Check both values around six hundred and ten million", "Check both values around 600 and 10000000"],
    ["The counts were one hundred and two thousand, respectively.", "The counts were 100 and 2000, respectively."],
    ["The bids were three hundred and twenty-five thousand dollars, respectively.", "The bids were 300 and 25000 dollars, respectively."],
    ["We saw one hundred and two thousand requests per second respectively", "We saw 100 and 2000 requests per second respectively"],
    ["Both one hundred and two thousand respectively", "Both 100 and 2000 respectively"],
  ])("keeps both values in %s", (raw, expected) => {
    expect(cleanupTranscriptionText(raw)).toBe(expected);
  });

  test.each([
    "The total is one hundred and two thousand respectively.",
    "A single amount of one hundred and twenty-five thousand dollars, respectively.",
    "Between one hundred and two thousand in total.",
    "Both one hundred and two thousand dollars combined.",
    "Between one hundred and two thousand and three thousand.",
    "The limits are one hundred and two thousand and three thousand respectively.",
  ])("leaves conflicting quantities in words in %s", raw => {
    expect(cleanupTranscriptionText(raw)).toBe(raw);
  });

  test.each([
    ["One hundred and two thousand", "102000"],
    ["The estimate is about one hundred and fifty thousand dollars", "The estimate is about 150000 dollars"],
    ["Around two hundred and six thousand people", "Around 206000 people"],
    ["Roughly three hundred and seventeen million", "Roughly 317000000"],
    ["Approximately eight hundred and ninety nine thousand votes", "Approximately 899000 votes"],
    ["A total of four hundred and sixty-two thousand dollars", "A total of 462000 dollars"],
    ["We sold one hundred and two thousand in total.", "We sold 102000 in total."],
    ["They both paid one hundred and fifty thousand dollars", "They both paid 150000 dollars"],
    ["Both teams raised one hundred and two thousand", "Both teams raised 102000"],
    ["Between them they saved one hundred and two thousand", "Between them they saved 102000"],
    ["Between shifts, we made one hundred and two thousand parts", "Between shifts, we made 102000 parts"],
    ["One hundred and two thousand people voted for red and blue respectively", "102000 people voted for red and blue respectively"],
    ["It cost one hundred and two thousand. Respectively is a long word.", "It cost 102000. Respectively is a long word."],
    ["We tried both! One hundred and two thousand worked.", "We tried both! 102000 worked."],
    ["Between? One hundred and two thousand.", "Between? 102000."],
    ["Both\none hundred and two thousand\nrespectively", "Both\n102000\nRespectively"],
    ["From one hundred to two thousand", "From 100 to 2000"],
    ["Between one hundred and two thousand. The budget is one hundred and fifty thousand dollars.", "Between 100 and 2000. The budget is 150000 dollars."],
  ])("does not borrow a pair cue in %s", (raw, expected) => {
    expect(cleanupTranscriptionText(raw)).toBe(expected);
  });
});

describe("independent spoken numbers", () => {
  test.each([
    ["select two three and seven cards", "Select 2 3 and 7 cards"],
    ["select four five and six cards", "Select 4 5 and 6 cards"],
    ["codes zero one two three", "Codes 0 1 2 3"],
    ["count five five five items", "Count 5 5 5 items"],
    ["choose twelve three items", "Choose 12 3 items"],
    ["choose twenty thirty items", "Choose 20 30 items"],
    ["choose twenty zero items", "Choose 20 0 items"],
    ["choose twenty one two items", "Choose 21 2 items"],
    ["choose four\tfive and six items", "Choose 4 5 and 6 items"],
  ])("keeps each value in %s", (raw, expected) => {
    expect(applyRules(raw)).toBe(expected);
  });

  test.each([
    ["forty two", "42"],
    ["one hundred twenty three", "123"],
    ["one thousand two hundred", "1200"],
    ["two million three hundred thousand forty five", "2300045"],
    ["twenty\tone", "21"],
    ["one thousand\ntwo hundred", "1000\n200"],
  ])("retains compound number %s", (raw, expected) => {
    expect(applyRules(raw)).toBe(expected);
  });

  test("keeps retractions, fragments, conjunctions, and genuine repetitions", () => {
    expect(applyRules("four no five and si… six six tickets")).toBe(
      "4 no 5 and si… 6 6 tickets",
    );
    expect(applyRules("pick four, five and six tickets")).toBe(
      "Pick four, 5 and 6 tickets",
    );
  });

  test("respects the disabled number stage", () => {
    expect(applyRules("choose two three items", {
      disabledStages: new Set(["numbers"]),
    })).toBe("Choose two three items");
  });
});

describe("whole numbers and decimal boundaries", () => {
  test.each([
    ["The minimum and maximum are one hundred and five thousand respectively.", "The minimum and maximum are 100 and 5000 respectively."],
    ["Keep the count between roughly one hundred and five thousand.", "Keep the count between roughly 100 and 5000."],
    ["We need two twenty-seven point five inch monitors.", "We need 2 27.5 inch monitors."],
    ["twenty-five twenty-five point six", "25 25.6"],
    ["twenty-seven point five inch monitors.", "27.5 inch monitors."],
    ["two twenty seven point zero five", "2 27.05"],
    ["two three four point five", "2 3 4.5"],
    ["We saw four zero point two five", "We saw 4 0.25"],
    ["two one hundred and seven point five", "2 107.5"],
    ["one hundred and fifty thousand point five", "150000.5"],
    ["one thousand two thousand point five", "1000 2000.5"],
    ["one hundred two hundred", "100 200"],
    ["one thousand two thousand", "1000 2000"],
    ["two million five million", "2000000 5000000"],
    ["five thousand two hundred thousand", "5000 200000"],
    ["one hundred and two hundred and three", "100 and 203"],
    ["two million three hundred and twenty thousand four hundred and five", "2320405"],
    ["one million and two thousand and three", "1002003"],
    ["one thousand and two hundred and thirty-four point zero six", "1234.06"],
    ["Between one hundred and five", "Between 100 and 5"],
    ["Both two thousand and six hundred", "Both 2000 and 600"],
    ["The totals are one thousand and five respectively", "The totals are 1000 and 5 respectively"],
    ["Between one hundred and two thousand point five", "Between 100 and 2000.5"],
    ["The limits are one hundred and two thousand point five respectively", "The limits are 100 and 2000.5 respectively"],
    ["Between one hundred and two thousand point five in total", "Between one hundred and two thousand point five in total"],
    ["They both bid one hundred and two thousand dollars", "They both bid 102000 dollars"],
    ["The load was two point five million requests.", "The load was 2.5 million requests."],
    ["Plan new line 1. Pack supplies new line 3. Call home.", "Plan\n1. Pack supplies\n3. Call home."],
  ])("cleans %s", (raw, expected) => {
    expect(cleanupTranscriptionText(raw)).toBe(expected);
  });

  // Here adjacency alone cannot tell us the intended partition. Keep the
  // established reading for plain speech, and bind the longest suffix to point.
  test.each([
    ["twenty one two", "21 2"],
    ["twenty six hundred", "2600"],
    ["one thousand two hundred", "1200"],
    ["one hundred and five", "105"],
    ["one hundred two three point four", "102 3.4"],
    ["one thousand two hundred and fifty thousand", "1200 and 50000"],
  ])("resolves the ambiguous phrase %s", (raw, expected) => {
    expect(applyRules(raw)).toBe(expected);
  });

  test.each([
    // Unlike the plain case above, "point" explicitly selects the longest
    // complete suffix, even when its hundreds overlap an earlier value.
    ["one thousand two hundred and fifty thousand point five", "1000 250000.5"],
    ["three million five hundred and twelve million point zero one", "3000000 512000000.01"],
    ["two thousand three hundred and fifty thousand and six point seven", "2000 350006.7"],
    ["Between one thousand two hundred and fifty thousand point five", "Between 1200 and 50000.5"],
    ["nine hundred and ninety nine million and nine hundred and ninety nine thousand and nine hundred and ninety nine point zero", "999999999.0"],
    ["twenty-five k and thirty two k", "25k and 32k"],
    ["It ran on March 12, 2026 at 3:30 for two twenty-seven point five minute sessions.", "It ran on March 12, 2026 at 3:30 for 2 27.5 minute sessions."],
    ["We checked two twenty-seven point five, then three point zero five.", "We checked 2 27.5, then 3.05."],
    ["We used two\ntwenty-seven point five", "We used 2\n27.5"],
  ])("binds the decimal without changing neighboring values in %s", (raw, expected) => {
    expect(cleanupTranscriptionText(raw)).toBe(expected);
  });
});

// Independent encoder for a repeatable sample across 0..999,999. Vary both
// accepted spellings of tens and the conjunction within hundreds.
const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
function say(n: number, useAnd: boolean, hyphen: boolean): string {
  if (n < 20) return small[n];
  if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? (hyphen ? "-" : " ") + small[n % 10] : "");
  const scale = n < 1000 ? 100 : 1000;
  const head = say(Math.floor(n / scale), useAnd, hyphen) + (scale === 100 ? " hundred" : " thousand");
  return n % scale === 0 ? head : head + (useAnd && scale === 100 ? " and " : " ") + say(n % scale, useAnd, hyphen);
}

function printed(n: number): string {
  return n >= 10000 && n % 1000 !== 0 ? n.toLocaleString("en-US") : String(n);
}

describe("seeded cardinal round trips", () => {
  const edges = [0, 1, 9, 10, 11, 19, 20, 21, 99, 100, 101, 110, 199, 999, 1000, 1001,
    9999, 10000, 10001, 101000, 101101, 999999];
  let seed = 466;
  const draw = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % 1_000_000;
  };
  const sample = [...Array.from({ length: 234 }, draw), ...edges].map((n, i) => {
    // End the first value in a complete tens-unit group. The next value
    // cannot be its remainder, a year suffix or a multiplier.
    const first = Math.floor(draw() / 100) * 100 + 22 + (i % 8);
    return { n, first, left: say(first, false, i % 2 === 0), right: say(n, false, i % 2 !== 0) };
  });

  test("each single value returns itself", () => {
    for (const [i, { n }] of sample.entries()) {
      expect(applyRules(say(n, i % 2 === 0, i % 4 < 2))).toBe(printed(n));
    }
  });
  test("adjacent values retain both magnitudes", () => {
    for (const { n, first, left, right } of sample) {
      expect(applyRules(`${left} ${right}`)).toBe(`${printed(first)} ${printed(n)}`);
    }
  });
  test("repeated scales belong to separate values", () => {
    for (const { n, first } of sample) {
      const a = 1 + (first % 999), b = 1 + (n % 999);
      expect(applyRules(`${say(a, false, true)} thousand ${say(b, false, false)} thousand`))
        .toBe(`${a * 1000} ${b * 1000}`);
    }
  });
  test.each(["Between", "Both"])("%s keeps the conjunction", cue => {
    for (const { n, first, left, right } of sample) {
      expect(applyRules(`${cue} ${left} and ${right}`)).toBe(`${cue} ${printed(first)} and ${printed(n)}`);
      const hundreds = (1 + first % 9) * 100, units = 1 + n % 99;
      expect(applyRules(`${cue} ${say(hundreds, false, false)} and ${say(units, false, true)}`))
        .toBe(`${cue} ${hundreds} and ${units}`);
    }
  });
  test("only the final value owns the fraction", () => {
    for (const { n, first, left, right } of sample) {
      expect(applyRules(`${left} ${right} point zero five`)).toBe(`${printed(first)} ${n}.05`);
    }
  });
});
