const assert = require("node:assert/strict");

module.exports = async function lab(page) {
  await page.goto(new URL("/lab/notch-v10", page.url()).href);
  const button = name => page.getByRole("button", { name, exact: true });
  await button(/^idle$/i).click();
  await page.locator('[data-state="idle"]').waitFor();
  await button("Replay morph").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.ariaLabel), "Start recording");
  await page.keyboard.press("Enter");
  await button("Pause recording").click();
  await button("Resume recording").click();
  await button("Cancel recording").click();
  await page.locator('[data-state="idle"]').waitFor();
};
