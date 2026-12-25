// Pass a Playwright Page on the local homepage at each viewport.
const assert = require("node:assert/strict");

const MODEL = "ggml-large-v3-turbo.bin";
const BOXES = [
  {
    label: "Homebrew installation commands",
    commands: [
      "brew tap etanhey/layers",
      "brew trust etanhey/layers",
      "brew install etanhey/layers/voicelayer",
      "brew install --cask etanhey/layers/voicebar",
    ],
  },
  {
    label: "Whisper model commands",
    commands: [
      "brew install whisper-cpp",
      "mkdir -p ~/.cache/whisper",
      `curl -fL --no-clobber -o ~/.cache/whisper/${MODEL} https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL}`,
    ],
  },
];

module.exports = async function docsCommands(page) {
  await page.goto(new URL("/docs", page.url()).href);
  const blocks = await page.locator("pre").all();
  assert.equal(blocks.length, BOXES.length);
  for (const [i, block] of blocks.entries()) {
    const box = await block.evaluate(el => ({
      role: el.getAttribute("role"),
      label: el.getAttribute("aria-label"),
      text: el.textContent,
      overflow: el.scrollWidth - el.clientWidth,
    }));
    assert.equal(box.role, "region");
    assert.equal(box.label, BOXES[i].label);
    assert.equal(box.overflow, 0, `${box.label} overflows sideways`);
    // A shell joins a backslash line break; only whole arguments may sit either side of one.
    assert.deepEqual(box.text.replace(/ \\\n {2}/g, " ").split("\n"), BOXES[i].commands);
  }
  // html and body both hide sideways overflow, so too-wide content is clipped rather than scrolled;
  // body is then its own scroll container and its scrollWidth still counts what was clipped.
  const layout = await page.evaluate(() => ({
    html: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    body: document.body.scrollWidth - document.body.clientWidth,
    scrollX: window.scrollX,
  }));
  assert.deepEqual(layout, { html: 0, body: 0, scrollX: 0 }, "the Docs page overflows sideways");
};
