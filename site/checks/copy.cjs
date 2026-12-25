const assert = require("node:assert/strict");

module.exports = async function copy(page) {
  // Stub only this document. Never read or overwrite the machine clipboard.
  const buttons = page.locator("button").filter({ has: page.locator("code") });
  assert.ok(await buttons.count());
  const positions = () => buttons.evaluateAll(nodes => nodes.map(el => {
    const rect = el.getBoundingClientRect();
    return [rect.left + scrollX, rect.top + scrollY, rect.width, rect.height];
  }));
  await page.evaluate(() => document.fonts.ready);
  const initial = await positions();
  for (const button of await buttons.all()) {
    const command = (await button.locator("code").textContent()).replace(/^\$ /, "");
    assert.equal(await button.getAttribute("aria-label"), "Copy " + command);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new Error("denied"); } },
    }));
    await button.click();
    const fallback = page.getByRole("textbox", { name: "Command to copy manually" });
    assert.equal(await fallback.inputValue(), command);
    assert.ok(await fallback.evaluate(el =>
      el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
    ));
    await fallback.focus();
    assert.equal(await fallback.evaluate(el =>
      el.value.slice(el.selectionStart, el.selectionEnd)
    ), command);
    assert.deepEqual(await positions(), initial);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async text => { window.copiedCommand = text; } },
    }));
    await button.press("Enter");
    await fallback.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.copiedCommand), command);
    await page.getByText("Copied", { exact: true }).first().waitFor();
    assert.deepEqual(await positions(), initial);
  }
};
