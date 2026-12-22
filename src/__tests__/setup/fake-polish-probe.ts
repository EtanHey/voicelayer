import { afterEach, beforeEach, spyOn } from "bun:test";
import * as polish from "../../stt-polish";

/** A fake child has no HTTP listener. Never send its launch probe to a resident server. */
export function useFakePolishProbe(): void {
  let restore: () => void;
  beforeEach(() => {
    const warmup = polish.requestPolishWarmupOverHttp;
    const probe = spyOn(polish, "requestPolishWarmupOverHttp").mockImplementation(
      (endpoint, env, ms, launchSignal) => launchSignal ? Promise.resolve() : warmup(endpoint, env, ms),
    );
    restore = () => probe.mockRestore();
  });
  afterEach(() => restore());
}
