const assert = require("node:assert/strict");

module.exports = async function labFit(page) {
  await page.goto(new URL("/lab/notch-v10", page.url()).href);
  await page.getByRole("button", { name: /^recording$/i }).click();
  const cancel = page.getByRole("button", { name: "Cancel recording" });
  // A trial click can scroll clipped content into view and mask this regression.
  await page.locator('[data-state="recording"][data-phase="settled"]').waitFor();
  assert.ok(await cancel.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.right - 3, rect.y + rect.height / 2));
  }));
  const rect = await cancel.boundingBox();
  assert.ok(rect.x + rect.width <= page.viewportSize().width);
  await cancel.click();
  await page.locator('[data-state="idle"]').waitFor();
};
