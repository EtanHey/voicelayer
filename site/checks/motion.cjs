const assert = require("node:assert/strict");

module.exports = async function motion(page) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await page.reload();
    assert.equal(await page.locator("h1").evaluate(el => getComputedStyle(el).opacity), "1");
    const demo = page.locator("#demo");
    await demo.scrollIntoViewIfNeeded();
    await demo.getByRole("button", { name: "Play example" }).waitFor();
    const snapshot = await demo.innerText();
    assert.match(snapshot, /voice_ask/);
    await page.waitForTimeout(3000);
    assert.equal(await demo.innerText(), snapshot);
    await demo.getByRole("button", { name: "Play example" }).click();
    await demo.getByRole("button", { name: "Pause example" }).click();
    await demo.getByRole("button", { name: "Resume example" }).waitFor();
    const paused = await demo.innerText();
    await page.waitForTimeout(1000);
    assert.equal(await demo.innerText(), paused);
  } finally {
    await session.detach();
  }
};
