/** What the two dictation benches share: what a run's saved rows belong to, and giving way to a dictation. */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sha256 = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

export interface SourceTree { sha: string; dirty: boolean; content: string }
/** A checkout's code as it is on disk, new and uncommitted files included: "dirty" alone does not say which edit. */
export function sourceTree(root: string, ...folders: string[]): SourceTree {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env: process.env, maxBuffer: 1 << 26 }).toString();
  const paths = [...folders, "package.json", "bun.lock"];
  const names = [...new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths).split("\0").filter(Boolean))].sort();
  const files = names.map(name => {
    const stat = lstatSync(join(root, name), { throwIfNoEntry: false });
    return [name, !stat ? "gone" : stat.isSymbolicLink() ? readlinkSync(join(root, name)) : stat.isFile() ? sha256(readFileSync(join(root, name))) : "folder"];
  });
  return { sha: git("rev-parse", "HEAD").trim(), dirty: git("status", "--porcelain", "--", ...paths).trim() !== "", content: sha256(JSON.stringify(files)) };
}
/** For reports: the commit, and which edit of it. */
export const treeName = (tree: { sha: string; dirty: boolean; content?: string }) =>
  tree.sha.slice(0, 12) + (tree.dirty ? ` with uncommitted changes${tree.content ? ` (content ${tree.content.slice(0, 12)})` : ""}` : "");

/** The product's settings in this process's environment, as one hash: a value may be private. The test harness's own names change per process. */
export const settingsHash = (env: NodeJS.ProcessEnv = process.env) =>
  sha256(JSON.stringify(Object.entries(env).filter(([name]) => /^(VOICELAYER_(?!TEST_)|QA_VOICE_)/.test(name)).sort(([a], [b]) => a < b ? -1 : 1)));

/** Writes what a run is beside its rows. Rows of anything else, or rows that do not say what they are, are refused. */
export function bindRun(file: string, rows: string, identity: Record<string, unknown>): void {
  const text = JSON.stringify(identity, null, 2);
  if (!existsSync(rows) || !readFileSync(rows, "utf8").trim()) return writeFileSync(file, text);
  const saved: Record<string, unknown> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const other = [...new Set([...Object.keys(saved), ...Object.keys(identity)])].filter(key => JSON.stringify(saved[key]) !== JSON.stringify(identity[key]));
  if (other.length) throw new Error(`The saved rows belong to another run (${other.join(", ")} differ). Use a new name.`);
}
// A stop in the middle of a write leaves half a line, and the next row would be glued to it. Cut it off before writing on.
export function cutTornLine(file: string): void {
  if (!existsSync(file)) return;
  const bytes = readFileSync(file), whole = bytes.lastIndexOf(10) + 1;
  if (whole < bytes.length) truncateSync(file, whole);
}

/** A bench's exit code when it gave way to a dictation. */
export const DICTATION = 76;
/** VoiceBar's daemon records through a `rec` process. A dry run looks for a file instead, so a test can play the dictation. */
export async function dictating(standIn?: string): Promise<boolean> {
  if (standIn) return existsSync(standIn);
  const code = await Bun.spawn(["/usr/bin/pgrep", "-x", "rec"], { env: process.env, stdout: "ignore", stderr: "ignore" }).exited;
  if (code > 1) throw new Error("Cannot tell whether a dictation is running");
  return code === 0;
}
/** Call it before anything loads. It looks at once and then twice a second, whatever else is under way, and ends this
 * process when it sees one; the exit handler stops what the process started. Returns the look, for just before a save. */
export async function yieldToDictation(standIn?: string): Promise<() => Promise<void>> {
  const look = async () => { if (await dictating(standIn)) { console.log("Stopped: a dictation is running"); process.exit(DICTATION); } };
  await look();
  let looking = false;
  setInterval(() => { if (!looking) { looking = true; void look().finally(() => { looking = false; }); } }, 500).unref();
  return look;
}
