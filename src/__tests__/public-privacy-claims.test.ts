import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TTS_DEFAULTS } from "../tts-settings";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const PAGES = ["README.md", "docs/index.md", "docs/what-is-voicelayer.md", "package.json"];
const LOCAL_ONLY =
  /no data leaves|nothing leaves|no cloud apis|everything stays local|all voice processing runs locally|100% local|fully local|local tts/i;

// The default voice is online, so no public page may promise that everything stays on the machine.
test("public pages do not promise local-only speech while the default voice is online", () => {
  expect(TTS_DEFAULTS.engine).toBe("edge");
  for (const page of PAGES) expect({ page, claim: read(page).match(LOCAL_ONLY)?.[0] }).toEqual({ page, claim: undefined });
  for (const page of PAGES.slice(0, 3)) expect(read(page)).toContain("Microsoft");
});
