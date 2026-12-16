const assert = require("node:assert/strict");

module.exports = async function setupLayout(page) {
  await page.evaluate(() => document.fonts.ready);
  const commands = await page.locator("#setup button code").evaluateAll(nodes =>
    nodes.map(code => {
      const range = document.createRange();
      const node = code.firstChild;
      const box = code.closest("button").getBoundingClientRect();
      const intact = [...node.textContent.matchAll(/\S+/g)].every(match => {
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        return range.getClientRects().length === 1;
      });
      return { top: box.top, bottom: box.bottom, left: box.left, intact };
    })
  );
  assert.equal(commands.length, 3);
  assert.ok(commands.every(command => command.intact));
  if (page.viewportSize().width >= 900) {
    assert.equal(new Set(commands.map(c => c.top)).size, 1);
    assert.equal(new Set(commands.map(c => c.bottom)).size, 1);
  } else {
    assert.equal(new Set(commands.map(c => c.left)).size, 1);
    assert.ok(commands.every((c, i) => !i || c.top > commands[i - 1].bottom));
  }
};
