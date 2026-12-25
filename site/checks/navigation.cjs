const assert = require("node:assert/strict");

module.exports = async function navigation(page) {
  assert.equal(await page.locator("main").count(), 1);
  for (const id of ["features", "demo", "setup"]) {
    const link = page.locator('nav a[href="#' + id + '"]');
    assert.ok(await link.isVisible(), id);
    await link.press("Enter");
    await page.waitForURL("**/#" + id);
    await page.waitForFunction(id => {
      const top = document.getElementById(id)?.getBoundingClientRect().top;
      return top >= document.querySelector("nav").getBoundingClientRect().bottom && top < innerHeight / 2;
    }, id, { timeout: 3000 });
  }
};
