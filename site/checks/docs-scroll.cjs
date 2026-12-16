const assert = require("node:assert/strict");

module.exports = async function docsScroll(page) {
  await page.goto(new URL("/docs", page.url()).href);
  const blocks = page.locator("pre");
  assert.equal(await blocks.count(), 2);
  for (const block of await blocks.all()) {
    const { lines, commands, overflow } = await block.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el.querySelector("code"));
      return {
        lines: new Set([...range.getClientRects()].map(r => r.top)).size,
        commands: el.textContent.split("\n").length,
        overflow: el.scrollWidth > el.clientWidth,
      };
    });
    assert.equal(lines, commands);
    if (overflow) {
      assert.equal(await block.getAttribute("tabindex"), "0");
      assert.ok(await block.getAttribute("aria-label"));
      await block.press("ArrowRight");
      await page.waitForFunction(el => el.scrollLeft > 0, await block.elementHandle());
      assert.equal(await page.evaluate(() => window.scrollX), 0);
    }
  }
};
