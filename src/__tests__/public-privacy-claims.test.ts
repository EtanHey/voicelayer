import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TTS_DEFAULTS } from "../tts-settings";

const root = new URL("../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(root + path, "utf8");
const PAGES = ["README.md", "package.json", "server.json", ...new Bun.Glob("docs/**/*.md").scanSync({ cwd: root })];
const LOCAL_ONLY =
  /no data leaves|nothing leaves|\bno cloud\b|100% local|everything stays local|all (?:voice )?processing (?:on|runs)|fully local|local tts/i;

test.each(["Voice for agents, no cloud.", "Runs with no cloud dependency", "No cloud, no API keys", "No cloud APIs", "100% local"])(
  "a public page saying “%s” would be found", claim => { expect(claim).toMatch(LOCAL_ONLY); });

// The default voice is online, so no public page may promise that everything stays on the machine.
test.skipIf(TTS_DEFAULTS.engine !== "edge")("no public page promises local-only speech while the default voice is online", () => {
  expect(PAGES.length).toBeGreaterThan(20);
  expect(PAGES.filter(page => LOCAL_ONLY.test(read(page)))).toEqual([]);
  expect(read("README.md")).toContain("### What leaves your machine");
});
