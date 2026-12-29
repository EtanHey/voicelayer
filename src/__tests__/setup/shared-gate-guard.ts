import { afterEach, beforeEach } from "bun:test";
import { existsSync } from "fs";

// One Bun process shares one update gate. A fault recorded there is sticky by design, so a test that
// breaks writes during a voice call makes every later file see an UNKNOWN gate and fail far away.
const marker = `${process.env.VOICELAYER_UPDATE_GATE_PATH}.voice-diag.json`;
let faulted = false;
beforeEach(() => { faulted = existsSync(marker); });
afterEach(() => {
  if (!faulted && existsSync(marker))
    throw new Error("This test left a fault on the run's shared update gate. Give it its own VOICELAYER_UPDATE_GATE_PATH.");
});
