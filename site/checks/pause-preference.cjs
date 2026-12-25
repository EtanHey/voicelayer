const assert = require("node:assert/strict");

// Pass a page on the local homepage. Optional capture receives only the step name.
module.exports = async function pausePreference(page, capture = async () => {}, modes = [false, true]) {
  const demo = page.locator("#demo");
  const button = (name) => demo.getByRole("button", { name, exact: true });
  const transcript = demo.locator("[dir]");
  const checkPreference = async (reduced) => {
    assert.equal(await page.evaluate(() =>
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ), reduced);
  };
  const preference = async (reduced) => {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await checkPreference(reduced);
  };

  async function exercise(startReduced) {
    const input = startReduced ? "keyboard" : "mouse";
    const activate = async (name) => {
      if (startReduced) await button(name).press("Enter");
      else await button(name).click();
    };
    await preference(startReduced);
    await page.reload();
    await demo.scrollIntoViewIfNeeded();
    await checkPreference(startReduced);
    if (startReduced) {
      await button("Play example").waitFor();
      const still = await demo.innerText();
      await page.waitForTimeout(750);
      assert.equal(await demo.innerText(), still);
      await activate("Play example");
    }

    // Wait for real progress in the first scripted response instead of timing the typing.
    await transcript.filter({ hasText: /^.{5,30}$/ }).waitFor({ timeout: 7000 });
    await activate("Pause example");
    await button("Resume example").waitFor();
    const partial = await transcript.textContent();
    assert.ok(partial.length >= 5);
    assert.equal(await transcript.locator("span").count(), 1, "typing cursor still present");
    const paused = await demo.innerText();
    await capture(input + "-paused");
    await checkPreference(startReduced);

    await preference(!startReduced);
    await page.waitForTimeout(750);
    await capture(input + "-switched");
    await checkPreference(!startReduced);
    assert.equal(await demo.getAttribute("data-paused"), "true");
    assert.equal(await demo.innerText(), paused);
    assert.equal(await transcript.textContent(), partial);

    await activate("Resume example");
    await button("Pause example").waitFor();
    await page.waitForFunction(({ prefix }) => {
      const text = document.querySelector("#demo [dir]")?.textContent;
      return text?.startsWith(prefix) && text.length > prefix.length;
    }, { prefix: partial }, { timeout: 1500 });
    await capture(input + "-advanced");
    await checkPreference(!startReduced);

    if (startReduced) {
      // Now playing in ordinary mode. Enabling reduction must stop autoplay.
      await preference(true);
      await button("Play example").waitFor();
      const still = await demo.innerText();
      await page.waitForTimeout(750);
      assert.equal(await demo.innerText(), still);
      await capture("reduced-still");
      await checkPreference(true);
    }
  }

  try {
    for (const reduced of modes) await exercise(reduced);
  } finally {
    await page.emulateMedia({ reducedMotion: null });
  }
};
