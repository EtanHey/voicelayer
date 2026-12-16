const assert = require("node:assert/strict");

module.exports = async function missingPage(page) {
  const origin = new URL(page.url()).origin;
  assert.equal((await page.goto(origin + "/missing-guide")).status(), 404);
  await page.getByRole("link", { name: "Back to VoiceLayer" }).click();
  await page.waitForURL(origin + "/");
};
