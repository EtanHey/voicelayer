const assert = require("node:assert/strict");

module.exports = async function privacy(page) {
  const text = await page.locator("body").innerText();
  assert.doesNotMatch(text, /no cloud|no latency/i);
  for (const engine of ["Whisper", "Wispr Flow", "edge-tts", "Qwen3"]) {
    assert.ok(text.includes(engine), engine);
  }
};
