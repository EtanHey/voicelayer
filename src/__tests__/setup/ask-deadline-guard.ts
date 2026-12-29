import { afterEach } from "bun:test";
import "./shared-gate-guard";

// A real Ask deadline can fire three minutes later in an unrelated socket test.
// Only inspect stacks for the playback/prompt budget. Other timers are unrelated.
const active = new Set<ReturnType<typeof setTimeout>>();
const schedule = globalThis.setTimeout;
const cancel = globalThis.clearTimeout;
globalThis.setTimeout = ((fn, ms, ...args) => {
  const handle = schedule(fn, ms, ...args);
  if (ms === 180_000 && new Error().stack?.includes("armTimeout (")) {
    active.add(handle);
  }
  return handle;
}) as typeof setTimeout;
globalThis.clearTimeout = ((handle) => {
  if (active.size) active.delete(handle as ReturnType<typeof setTimeout>);
  cancel(handle);
}) as typeof clearTimeout;
afterEach(() => {
  if (!active.size) return;
  const count = active.size;
  for (const timer of active) cancel(timer);
  active.clear();
  throw new Error(`Left ${count} Ask deadline(s) armed. Release held fixtures and await the Ask before teardown.`);
});
