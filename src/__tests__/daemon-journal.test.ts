import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withChildFixtureEnv } from "./setup/child-env";

const modulePath = join(import.meta.dir, "../control-layer-journal.ts");

function launch(base: string, body: string) {
  const env = { ...process.env, VOICELAYER_CONTROL_LAYER_BASE: base, VOICELAYER_DISABLE_CONTROL_LAYER_JOURNAL: "0" };
  const script = `
    const j = await import(${JSON.stringify(modulePath)});
    // Keep the contention probe runnable against the synchronous implementation.
    j.startDaemonJournal?.();
    ${body}
    process.exit(0);
  `;
  return withChildFixtureEnv(env, () => Bun.spawn([process.execPath, "-e", script], {
    env, stdout: "pipe", stderr: "pipe",
  }));
}

test("a separate writer cannot stall the daemon, and quit drains 500 ordered snapshots", async () => {
  const base = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "journal-"));
  const db = new Database(join(base, "fleet-journal.db"));
  db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
  const child = launch(base, `
    const payload = { i: 0 };
    const started = performance.now();
    j.appendControlLayerEvent("fixture", payload);
    await Bun.sleep(1);
    console.log(JSON.stringify([performance.now() - started, Date.now()]));
    for (payload.i = 1; payload.i < 500; payload.i++) j.appendControlLayerEvent("fixture", payload);
    await j.flushDaemonJournal?.(700);
  `);
  try {
    const chunk = await child.stdout.getReader().read();
    const [elapsed, latest] = JSON.parse(new TextDecoder().decode(chunk.value));
    await Bun.sleep(40);
    db.exec("COMMIT");
    expect(elapsed).toBeLessThan(250);
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
    const rows = db.query<{seq: number; ts: string; payload_json: string}, []>(
      "SELECT seq, ts, payload_json FROM events ORDER BY seq",
    ).all();
    expect(rows.map(row => JSON.parse(row.payload_json).i)).toEqual(Array.from({length: 500}, (_, i) => i));
    expect(Date.parse(rows[0].ts)).toBeLessThanOrEqual(latest);
    expect(readFileSync(join(base, "markers", "voice_health"), "utf8")).toBe(rows[499].seq + "\n");
  } finally {
    db.close();
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}, 5000);

test("quit has a deadline even when the other writer never releases its lock", async () => {
  const base = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "journal-"));
  const db = new Database(join(base, "fleet-journal.db"));
  db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
  const child = launch(base, `
    j.appendControlLayerEvent("fixture", {});
    console.log("started");
    await j.flushDaemonJournal(100);
  `);
  try {
    await child.stdout.getReader().read();
    const start = performance.now();
    expect(await child.exited).toBe(0);
    expect(performance.now() - start).toBeLessThan(750);
    expect(await new Response(child.stderr).text()).toContain("shutdown deadline with 1 unconfirmed");
  } finally {
    db.close();
    if (child.exitCode === null) child.kill();
  }
}, 5000);

test("overflow drops newest rows and reports once, disabled events take no space", async () => {
  const base = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "journal-"));
  const child = launch(base, `
    process.env.VOICELAYER_DISABLE_CONTROL_LAYER_JOURNAL = "1";
    j.appendControlLayerEvent("disabled", {});
    process.env.VOICELAYER_DISABLE_CONTROL_LAYER_JOURNAL = "0";
    for (let i = 0; i < 1030; i++) j.appendControlLayerEvent("fixture", {i});
    await j.flushDaemonJournal(700);
  `);
  expect(await child.exited).toBe(0);
  expect((await new Response(child.stderr).text()).match(/dropping newest/g)).toHaveLength(1);
  const db = new Database(join(base, "fleet-journal.db"), { readonly: true });
  try {
    const rows = db.query<{payload_json: string}, []>("SELECT payload_json FROM events ORDER BY seq").all();
    expect(rows.map(row => JSON.parse(row.payload_json).i)).toEqual(Array.from({length: 1024}, (_, i) => i));
  } finally {
    db.close();
  }
}, 5000);

test("a broken journal reports the write failure without killing the caller", async () => {
  const base = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "journal-"));
  writeFileSync(join(base, "fleet-journal.db"), "invalid".repeat(100));
  const child = launch(base, `
    j.appendControlLayerEvent("fixture", {});
    await j.flushDaemonJournal(700);
  `);
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toContain("ControlLayer journal write failed");
}, 5000);
