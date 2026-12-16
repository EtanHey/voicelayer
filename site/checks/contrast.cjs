const assert = require("node:assert/strict");

module.exports = async function contrast(page, axePath) {
  await page.addScriptTag({ path: axePath });
  for (const selector of ["nav a", "#setup button", "footer a"]) {
    const target = page.locator(selector).first();
    await target.hover();
    await target.focus();
    await page.waitForTimeout(500);
    const failures = await page.evaluate(async () => {
      const report = await window.axe.run({ runOnly: ["color-contrast"] });
      return report.violations.flatMap(v => v.nodes.map(node => node.target));
    });
    assert.deepEqual(failures, []);
  }
};
