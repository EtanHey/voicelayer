import { dlopen, FFIType } from "bun:ffi";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { benchHomes } from "../../scripts/bench-homes";

const project = process.argv[2]!;
const directory = join(project, "docs.local/release-to-text/first");
mkdirSync(directory, { recursive: true });
const lock = openSync(join(directory, "run.lock"), "a+", 0o600);
const libc = dlopen("/usr/lib/libSystem.B.dylib", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});
if (libc.symbols.flock(lock, 2 | 4) !== 0) throw new Error("fixture lock failed");
const home = benchHomes(join(project, ".build.noindex"), ["release-to-text-"]).create("release-to-text-");
writeFileSync(join(home, "task.json"), JSON.stringify({ directory }));
const worker = Bun.spawn(["/bin/sleep", "10"], {
  env: { ...process.env, HOME: home }, stdin: lock, stdout: "ignore", stderr: "inherit",
});
console.log(JSON.stringify({ home, pid: worker.pid }));
await worker.exited;
