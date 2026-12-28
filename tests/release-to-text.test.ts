// The "release to text" bench: an arm's numbers stay under its own name, a differing text is counted,
// a stopped pass continues, and a setting nothing reads is refused. No model, process or device.
import { describe, expect, it } from "bun:test";
import { parseArgs, unknownSettings } from "../scripts/bench-release-to-text";
import { completePasses, differing, groupName, parseSettings, passPlan, plainWords, readLines, report, rows, runPair,
  type ArmName, type Pair, type Take } from "../scripts/release-to-text";

const clips = [{ id: "a", seconds: 3 }, { id: "b", seconds: 6 }, { id: "c", seconds: 6.1 }, { id: "d", seconds: 15 }, { id: "e", seconds: 50 }];
const seconds = new Map(clips.map(clip => [clip.id, clip.seconds]));
const take = (recognition: number, text = "same", polish = 400): Take =>
  ({ total: 275 + recognition + polish, wait: 275, recognition, polish, text, raw: text, words: plainWords(text), polish_status: "applied" });

/** Every clip in every pass, with the new arm's recognition 60 ms and today's 100 ms. */
async function run(passes: number, change: (arm: ArmName, id: string, pass: number) => Take = arm => take(arm === "new" ? 60 : 100)) {
  const pairs: Pair[] = [];
  for (let pass = 0; pass < passes; pass++) {
    for (const entry of passPlan(clips.map(clip => clip.id), pass)) {
      pairs.push(await runPair(entry, "calm", pass, async (arm, id) => change(arm, id, pass)));
    }
  }
  return pairs;
}

describe("the arms", () => {
  it("keep their own numbers whichever goes first", async () => {
    const pairs = await run(2);
    expect(new Set(pairs.map(pair => pair.first))).toEqual(new Set(["today", "new"]));
    for (const pair of pairs) expect([pair.today.recognition, pair.new.recognition]).toEqual([100, 60]);
    const all = rows(pairs, seconds, "recognition").at(-1)!;
    expect(all).toEqual({ group: "all", takes: 10, today: 100, new: 60, difference: -40, spread: [-40, -40], slowest: { today: 100, new: 60 } });
  });

  it("print in their own columns, and a faster new arm below zero", async () => {
    const text = report({ pairs: await run(1), loads: [], clips, header: [] });
    expect(text).toContain("**Recognition, ms**");
    expect(text).toContain("| all | 5 | 100 | 60 | -40 (-40, -40) | 100, 60 (-40%) |");
    expect(text).not.toContain("-0");
  });

  it("change order by clip and by pass, and every pass holds every clip once", () => {
    const ids = clips.map(clip => clip.id);
    const [one, two] = [passPlan(ids, 0), passPlan(ids, 1)];
    expect(one.map(entry => entry.id).sort()).toEqual(ids);
    expect(two.map(entry => entry.id)).not.toEqual(one.map(entry => entry.id));
    expect(one[0]!.order).not.toEqual(one[1]!.order);
    for (const id of ids) {
      expect(two.find(entry => entry.id === id)!.order).toEqual([...one.find(entry => entry.id === id)!.order].reverse());
    }
  });
});

describe("the texts", () => {
  it("fail on a changed word, not on a comma or a capital", async () => {
    const text = (other: string) => run(1, (arm, id) => take(100, arm === "new" && id === "b" ? other : "Bring the red box, please."));
    expect(differing(await text("bring the red box please"), "words").between).toEqual([]);
    expect(differing(await text("bring the red box please"), "text").between).toEqual(["b"]);
    expect(differing(await text("Bring the read box, please."), "words").between).toEqual(["b"]);
    expect(report({ pairs: await text("Bring it, please."), loads: [], clips, header: [] })).toContain("Delivered words, without capitals and punctuation: 1 of 5 clips differ between the arms (b).");
  });

  it("count a clip that differs in one pass only", async () => {
    const pairs = await run(3, (arm, id, pass) => take(100, arm === "new" && id === "c" && pass === 1 ? "other" : "same"));
    expect(differing(pairs, "text")).toEqual({ between: ["c"], unstable: [] });
    expect(report({ pairs, loads: [], clips, header: [] })).toContain("Delivered text: 1 of 5 clips differ between the arms (c).");
  });

  it("tell a text today itself did not repeat from a difference between the arms", async () => {
    const pairs = await run(2, (_arm, id, pass) => take(100, id === "d" ? "pass " + pass : "same"));
    expect(differing(pairs, "raw")).toEqual({ between: [], unstable: ["d"] });
  });
});

describe("the passes", () => {
  it("refuses a doubled clip before it can shift the median", async () => {
    const pairs = await run(1, (arm, id) => take(arm === "new" && id === "b" ? 200 : 100));
    const a = pairs.find(pair => pair.id === "a")!, b = pairs.find(pair => pair.id === "b")!;
    expect(() => report({ pairs: [a, a, b], loads: [], clips: clips.slice(0, 2), header: [] }))
      .toThrow("Clip a appears twice in calm pass 1");
  });

  it("spread is the lowest and highest pass median of the paired differences", async () => {
    const all = rows(await run(3, (arm, _id, pass) => take(arm === "new" ? 100 + [-10, 5, 20][pass]! : 100)), seconds, "total").at(-1)!;
    expect([all.difference, all.spread]).toEqual([5, [-10, 20]]);
  });

  it("an unfinished pass stays out of the table, and its cut-off line runs again", async () => {
    const pairs = await run(2);
    const saved = pairs.map(pair => JSON.stringify(pair) + "\n").join("").slice(0, -30);
    const read = readLines<Pair>(saved);
    expect(read).toEqual(pairs.slice(0, -1));
    expect(completePasses(read, "calm", clips.length)).toEqual(pairs.slice(0, 5));
    expect(completePasses(read, "loaded", clips.length)).toEqual([]);
  });

  it("the length groups end on the boundary", () => {
    expect(clips.map(clip => groupName(clip.seconds))).toEqual(["up to 6 s", "up to 6 s", "6 to 10 s", "10 to 20 s", "over 40 s"]);
  });
});

describe("the settings", () => {
  it("directs the copy-ahead switch to the polish server", () => {
    const setting = "VOICELAYER_STT_POLISH_COPY_AHEAD=0";
    const source = ["env.VOICELAYER_STT_POLISH_COPY_AHEAD"];
    expect(() => unknownSettings(parseArgs(["run", "--new", "client:" + setting]).arms, { today: source, new: source }))
      .toThrow("polish:VOICELAYER_STT_POLISH_COPY_AHEAD");
    expect(parseArgs(["run", "--new", "polish:" + setting]).arms.new.polish).toEqual({ VOICELAYER_STT_POLISH_COPY_AHEAD: "0" });
  });

  it("belong to one process each", () => {
    expect(parseSettings(["recognizer:A_B=1", "polish:C=x=y", "client:D="])).toEqual({ recognizer: { A_B: "1" }, polish: { C: "x=y" }, client: { D: "" } });
    expect(() => parseSettings(["A_B=1"])).toThrow();
  });

  it("are refused when no source file reads them", () => {
    const { arms } = parseArgs(["run", "--new", "polish:VOICELAYER_NOT_THERE=1", "--new", "recognizer:VOICELAYER_THERE=1", "--today", "client:OTHER=1"]);
    expect(unknownSettings(arms, { today: [], new: ["env.VOICELAYER_THERE"] })).toEqual(["VOICELAYER_NOT_THERE"]);
    // Only the other arm's checkout reads it, so this arm would run without it.
    expect(unknownSettings(arms, { today: ["env.VOICELAYER_THERE"], new: ["env.VOICELAYER_NOT_THERE"] })).toEqual(["VOICELAYER_THERE"]);
  });

  it("a mistyped option stops the run", () => {
    expect(() => parseArgs(["run", "--level", "busy"])).toThrow();
    expect(() => parseArgs(["run", "--pases", "2"])).toThrow();
    expect(() => parseArgs(["../run"])).toThrow();
  });
});
