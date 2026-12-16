const assert = require("node:assert/strict");

module.exports = async function labVisibility(page) {
  await page.goto(new URL("/lab/notch-v10", page.url()).href);
  const button = name => page.getByRole("button", { name, exact: true });
  for (const mode of ["recording", "teleprompter"]) {
    await button(new RegExp("^" + mode + "$", "i")).click();
    await button("Pause " + mode).click();
    const visible = await button("Resume " + mode).locator("svg path").evaluate(path => {
      const style = getComputedStyle(path);
      return style.fill !== "none" && path.getBoundingClientRect().width > 0;
    });
    assert.ok(visible, mode);
    await button("Resume " + mode).click();
  }
  await button(/^idle$/i).click();
  await page.locator('[data-state="idle"]').waitFor();
  await button("Replay morph").focus();
  await page.keyboard.press("Tab");
  for (const name of ["Start recording", "Open history", "Open dictionary"]) {
    await page.keyboard.press("Tab");
    const target = button(name);
    await target.waitFor();
    await page.waitForFunction(el => el.matches(":focus-visible"), await target.elementHandle());
    assert.ok(await target.evaluate(el => {
      const style = getComputedStyle(el);
      const width = parseFloat(style.outlineWidth);
      return width >= 2 && parseFloat(style.outlineOffset) + width <= 0;
    }), name);
  }
};
