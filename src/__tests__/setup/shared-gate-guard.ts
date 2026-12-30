import { afterEach, beforeEach } from "bun:test";
import { existsSync } from "fs";
import { restoreEnv } from "./child-env";

// One Bun process shares one update gate. A fault recorded there is sticky by design, so a test that
// breaks writes during a voice call makes every later file see an UNKNOWN gate and fail far away.
const marker = `${process.env.VOICELAYER_UPDATE_GATE_PATH}.voice-diag.json`;
let faulted = false;
// The same process shares one environment. After it is replaced by a copy, a later file's changes no
// longer reach Bun itself (os.tmpdir(), children), and that file fails far away.
const environment = process.env;
beforeEach(() => { faulted = existsSync(marker); });
afterEach(() => {
  if (process.env !== environment) {
    const copy = process.env;
    process.env = environment;
    restoreEnv(copy);
    throw new Error("This test replaced process.env by another object. Put its values back with restoreEnv().");
  }
  if (!faulted && existsSync(marker))
    throw new Error("This test left a fault on the run's shared update gate. Give it its own VOICELAYER_UPDATE_GATE_PATH.");
});
