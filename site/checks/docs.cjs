// Pass a Playwright Page on the local homepage at each viewport.
const assert = require("node:assert/strict");

module.exports = async function docs(page) {
  const origin = new URL(page.url()).origin;
  for (const region of ["nav", "footer"]) {
    const link = page.locator(region).getByRole("link", { name: "Docs" });
    assert.equal(await link.getAttribute("href"), "/docs");
    await link.click();
    await page.waitForURL(origin + "/docs");
    assert.match(await page.locator("main").innerText(), /VoiceBar/);
    await page.getByRole("link", { name: "Back to VoiceLayer" }).click();
    await page.waitForURL(origin + "/");
  }
};
