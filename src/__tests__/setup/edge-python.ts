import { afterEach, beforeEach, spyOn } from "bun:test";
import * as edge from "../../edge-python";

/** Suites faking synthesis children must never probe the host Python. */
export function useFixtureEdgePython() {
  let restore: () => void;
  beforeEach(() => {
    const resolver = spyOn(edge, "resolvePython3Path").mockResolvedValue("python3");
    restore = () => resolver.mockRestore();
  });
  afterEach(() => restore());
}
