import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TTS_DEFAULTS } from "../tts-settings";
import { sourceFiles } from "./setup/source-files";

const root = new URL("../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(root + path, "utf8");
const SITE = [...sourceFiles(root, "site", false)].filter(page => page.endsWith(".tsx"));
const DOCS = [...sourceFiles(root, "docs", false)].filter(page => page.endsWith(".md"));
const PAGES = ["README.md", "package.json", "server.json", "landing/index.html", ...SITE, ...DOCS];
// Markup wraps a sentence over several lines or splits it with inline tags, so a claim is matched on its words.
const words = (text: string) => text.replace(/<[^<>]*>|\{"\s*"\}|&nbsp;/g, " ").replace(/\s+/g, " ");
const LOCAL_ONLY =
  /no data leaves|nothing leaves|\bno cloud\b|100% local|everything stays local|all (?:voice )?processing (?:on|runs)|fully local|local tts/i;

test.each(["Voice for agents, no cloud.", "Runs with no cloud dependency", "No cloud, no API keys", "No cloud APIs", "100% local"])(
  "a public page saying “%s” would be found", claim => { expect(claim).toMatch(LOCAL_ONLY); });

// The default voice is online, so no public page may promise that everything stays on the machine.
test.skipIf(TTS_DEFAULTS.engine !== "edge")("no public page promises local-only speech while the default voice is online", () => {
  expect(PAGES.length).toBeGreaterThan(20);
  expect(SITE.length).toBeGreaterThan(10);
  expect(SITE).toContain("site/components/hero.tsx");
  expect(PAGES.filter(page => LOCAL_ONLY.test(words(read(page))))).toEqual([]);
  expect(read("README.md")).toContain("### What leaves your machine");
});

test("a claim wrapped over two lines of markup would be found", () => {
  expect(words('Hebrew + English. No\n        cloud, no API key.')).toMatch(LOCAL_ONLY);
  expect(words('No{" "}\n        cloud')).toMatch(LOCAL_ONLY);
  expect(words("No <strong>cloud</strong>")).toMatch(LOCAL_ONLY);
  expect(words("No <em>latency</em>")).toMatch(/\bno latency\b/i);
});

test("no public page promises speech without latency", () => {
  expect(PAGES.filter(page => /\b(?:no|zero) latency\b/i.test(words(read(page))))).toEqual([]);
});
