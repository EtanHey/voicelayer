const assert = require("node:assert/strict");

module.exports = async function rewind(page) {
  await page.goto(new URL("/lab/notch-v10", page.url()).href);
  const back = page.getByRole("button", { name: "Go back five seconds" });
  const time = page.getByRole("status");
  assert.equal(await time.innerText(), "0:08");
  for (const value of ["0:03", "0:00", "0:00"]) {
    await back.click();
    await page.getByRole("status").filter({ hasText: value }).waitFor();
    assert.equal(await time.innerText(), value);
  }
};
