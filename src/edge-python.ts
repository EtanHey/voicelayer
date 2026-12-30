import { join } from "node:path";
import { homedir } from "node:os";
import { readdir, realpath } from "node:fs/promises";
import { abortErrorFor, throwIfAbortedSafe } from "./abort";

const HEALTH_CACHE_TTL_MS = 60_000;

interface Search {
  home?: string;
  bins: string[];
  frameworks: string;
  timeout: number;
}

const defaults: Search = {
  bins: ["/opt/homebrew/bin", "/usr/local/bin"],
  frameworks: "/Library/Frameworks/Python.framework/Versions",
  timeout: 2000,
};
let search = defaults;
let cached: { path: string; expires: number } | undefined;
let pending: Promise<string | null> | undefined;

async function versions(dir: string, pattern: RegExp) {
  try {
    return (await readdir(dir)).filter(name => pattern.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  } catch {
    return [];
  }
}

// Discover versioned installs only after the common choices fail. A venv
// symlink and its target have different packages, so keep both spellings.
async function* candidates() {
  const isolated = process.env.VOICELAYER_TEST_ISOLATED === "1";
  const root = process.env.VOICELAYER_TEST_RUN_ROOT?.trim();
  if (isolated && !root) return;
  const home = isolated ? (search.home ?? root!) : homedir();
  const current = Bun.which("python3", { PATH: process.env.PATH });
  const system = "/usr/bin/python3";
  if (current && current !== system) yield current;
  yield join(home, ".voicelayer/venv/bin/python3");
  if (isolated && search === defaults) return;
  for (const bin of search.bins) {
    yield join(bin, "python3");
    for (const name of await versions(bin, /^python3\.\d+$/)) yield join(bin, name);
  }
  for (const name of await versions(search.frameworks, /^3\.\d+$/)) {
    yield join(search.frameworks, name, "bin/python3");
  }
  if (isolated) return;
  // Apple's stub opens a developer tools installation dialog without CLT.
  if (process.platform === "darwin") {
    try {
      const tools = Bun.spawn(["/usr/bin/xcode-select", "-p"], {
        env: process.env, stdout: "ignore", stderr: "ignore", timeout: search.timeout, killSignal: "SIGKILL",
      });
      if (await tools.exited !== 0) return;
    } catch { return; }
  }
  yield system;
}

export function acceptsEdgeVersion(version: string): boolean {
  const release = /^v?(\d+(?:\.\d+)*)/i.exec(version);
  const segments = release?.[1].split(".").map(Number);
  const floor = [7, 3, 1];
  let comparison = 0;
  if (segments) {
    for (let i = 0; i < Math.max(segments.length, floor.length); i++) {
      const difference = (segments[i] ?? 0) - (floor[i] ?? 0);
      if (difference !== 0) {
        comparison = difference;
        break;
      }
    }
  }
  const prerelease = release && /^[._-]?(?:a|b|rc|alpha|beta|pre|preview|dev)\d*/i.test(version.slice(release[0].length));
  return !!segments && (comparison > 0 || (comparison === 0 && !prerelease));
}

// Only this specific failure supports an install recommendation.
const probe = `
try:
    import edge_tts
except ModuleNotFoundError as exc:
    if exc.name == "edge_tts":
        raise SystemExit(42)
    raise
try:
    from importlib.metadata import version
    print(version("edge-tts"))
except Exception:
    print("unknown")
`;
let missing = false;
let unverified: string | undefined;

export function isUnverified(path: string) {
  return path === unverified;
}

export function failureHint() {
  return missing
    ? "edge-tts is not importable. Run: python3 -m pip install --upgrade 'edge-tts>=7.3.1'"
    : "Could not verify edge-tts availability. Check the Python interpreter and retry.";
}

export function rememberSuccessfulSynthesis(path: string) {
  if (path === unverified) {
    cached = { path, expires: Date.now() + HEALTH_CACHE_TTL_MS };
    unverified = undefined;
  }
}

// Bound the pipe too. A wrapper can leave stdout open in a descendant
// after the interpreter itself has exited or hit its timeout.
async function readVersion(stdout: ReadableStream<Uint8Array>, timeout: number) {
  const reader = stdout.getReader();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, timeout);
  try {
    let output = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) return expired ? "" : output.trim();
      output += new TextDecoder().decode(value);
      if (output.length > 256) {
        await reader.cancel();
        return "";
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

function remember(path: string, version: string) {
  if (cached?.path !== path) console.error(`[voicelayer] python3: ${path} (imports edge-tts ${version})`);
  cached = { path, expires: Date.now() + HEALTH_CACHE_TTL_MS };
  return path;
}

async function findPython(): Promise<string | null> {
  const seen = new Set<string>();
  let older: { path: string; version: string } | undefined;
  let uncertain: string | undefined;
  let absent = false;
  missing = false;
  unverified = undefined;
  for await (const path of candidates()) {
    if (seen.has(path)) continue;
    seen.add(path);
    const target = await realpath(path).catch(() => "");
    if (!target) continue;
    if (process.env.VOICELAYER_TEST_ISOLATED === "1") {
      const root = await realpath(process.env.VOICELAYER_TEST_RUN_ROOT!);
      if (!target.startsWith(root + "/")) continue;
    }
    // Also defer aliases of Apple's developer-tools stub.
    if (process.platform === "darwin" && path !== "/usr/bin/python3" && target === "/usr/bin/python3") continue;
    try {
      const child = Bun.spawn([path, "-c", probe], {
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        stdout: "pipe", stderr: "ignore", timeout: search.timeout, killSignal: "SIGKILL",
      });
      const [code, version] = await Promise.all([child.exited, readVersion(child.stdout, search.timeout)]);
      if (code === 42) { absent = true; continue; }
      if (code !== 0 || !version) {
        if (cached?.path === path) {
          unverified = path;
          return path;
        }
        uncertain ??= path;
        continue;
      }
      if (acceptsEdgeVersion(version)) return remember(path, version);
      older ??= { path, version };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (cached?.path === path) {
        unverified = path;
        return path;
      }
      uncertain ??= path;
    }
  }
  if (older) {
    console.error(`[voicelayer] Warning: edge-tts version ${older.version}; version 7.3.1 or newer is required. Upgrade: ${older.path} -m pip install --upgrade 'edge-tts>=7.3.1'`);
    return remember(older.path, older.version);
  }
  cached = undefined;
  if (uncertain) {
    unverified = uncertain;
    return uncertain;
  }
  missing = absent;
  console.error(`[voicelayer] ${failureHint()}`);
  return null;
}

function sharedLookup(forceFresh: boolean): Promise<string | null> {
  // Never queue a fresh synthesis behind a diagnostic or a retry.
  if (!forceFresh && cached) return Promise.resolve(cached.path);
  pending ??= findPython().finally(() => { pending = undefined; });
  return pending;
}

// Cancellation belongs to the caller. Other chunks may still need this probe.
export function resolvePython3Path(forceFresh = false, signal?: AbortSignal): Promise<string | null> {
  throwIfAbortedSafe(signal);
  const lookup = sharedLookup(forceFresh);
  if (!signal) return lookup;
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortErrorFor(signal));
    signal.addEventListener("abort", abort, { once: true });
    lookup.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function getPython3Path() {
  return cached?.path ?? null;
}

export async function checkEdgeTTSHealth(forceFresh = false): Promise<boolean> {
  await resolvePython3Path(forceFresh || !cached || Date.now() >= cached.expires);
  return !!cached;
}

/** Reset the cache and optionally isolate install roots for fixture tests. */
export function resetHealthCache(roots = defaults): void {
  cached = undefined;
  missing = false;
  unverified = undefined;
  search = roots;
}
