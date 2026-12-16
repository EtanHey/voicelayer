const assert = require("node:assert/strict");

module.exports = async function setup(page) {
  await page.getByRole("link", { name: "Get started" }).click();
  await page.waitForURL("**/#setup");
  const text = await page.locator("body").innerText();
  assert.doesNotMatch(text, /F6|Karabiner|voicelayer bar/);
  assert.match(text, /Hold F5/);
  const commands = await page.locator("#setup button code").allTextContents();
  assert.deepEqual(commands, [
    "brew install etanhey/layers/voicelayer",
    "brew install --cask etanhey/layers/voicebar",
    "voicelayer setup",
  ]);
  await page.locator("#setup").getByRole("link", { name: /guide/i }).click();
  await page.waitForURL("**/docs");
  assert.match(await page.locator("main").innerText(), /ggml-large-v3-turbo.bin/);
};
