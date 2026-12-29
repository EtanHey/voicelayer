/** Explicit model-file mutations. Capture and transcription mechanics stay unchanged. */
import { linkSync, lstatSync, unlinkSync, existsSync, readdirSync } from "fs";
import { basename, dirname, join } from "path";
import { resetBackendCache } from "./stt";
import { stopRecognizer } from "./recognizer-controller";
import { recognizerAssetPaths, readRecognizerAssets } from "./recognizer-assets";
import { assertRecognizerNotDownloading, beginRecognizerTransition, finishRecognizerTransition, readRecognizerStatus,
  noteRecognizerEngine, noteRecognizerEffective, persistRecognizer, setRecognizerRecovery, recheckRecognizerBusy, type Recognizer } from "./recognizer-state";

// Called only after delete admission and directory checks, before making new links.
function discardInterruptedBackups(paths: string[]): void {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const dir = dirname(paths[0]);
  if (!existsSync(dir)) return;
  const prefixes = paths.filter(path => dirname(path) === dir).map(path => basename(path) + ".delete-");
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && prefixes.some(prefix =>
      entry.name.startsWith(prefix) && uuid.test(entry.name.slice(prefix.length)))) {
      discardBackup(join(dir, entry.name));
    }
  }
}

// Keep each inode alive until both removal and the preference write succeed.
// Same-directory hard links avoid copying model weights or overwriting a replacement.
function removeAssets(paths: string[], selectAfterRemoval: Recognizer | null): void {
  const backups: { path: string; backup: string; removed: boolean }[] = [];
  try {
    for (const path of paths) {
      if (!existsSync(path)) continue;
      const backup = `${path}.delete-${crypto.randomUUID()}`;
      linkSync(path, backup);
      backups.push({ path, backup, removed: false });
    }
    for (const file of backups) {
      unlinkSync(file.path);
      file.removed = true;
    }
    if (selectAfterRemoval) persistRecognizer(selectAfterRemoval);
  } catch (error) {
    const retained: string[] = [];
    for (const file of backups) {
      if (!file.removed) continue;
      try { linkSync(file.backup, file.path); }
      catch { retained.push(file.backup); }
    }
    for (const { backup } of backups) {
      if (!retained.includes(backup)) discardBackup(backup);
    }
    if (retained.length) throw new Error(`Model restore failed. Files retained at ${retained.join(", ")}`, { cause: error });
    throw error;
  }
  for (const { backup } of backups) discardBackup(backup);
}

function discardBackup(path: string): void {
  try { unlinkSync(path); }
  catch { console.warn(`Could not remove temporary recognizer file: ${path}`); }
}

export async function deleteRecognizer(engine: Recognizer, stop: typeof stopRecognizer = stopRecognizer): Promise<{ outcome: "accept" | "reject"; reason?: string; recognizer_status: ReturnType<typeof readRecognizerStatus> }> {
  let acquired = false, outcome: "accept" | "reject" = "accept", reason: string | undefined;
  try {
    assertRecognizerNotDownloading(engine);
    beginRecognizerTransition(); acquired = true;
    const status = readRecognizerStatus(), other = engine === "parakeet" ? "whisper" : "parakeet";
    if (!readRecognizerAssets(other).assets_present) throw new Error("last-installed-recognizer");
    const paths = recognizerAssetPaths(engine);
    // Delete named regular files only. Never follow links into shared caches or
    // recurse through a user-supplied model directory containing unrelated data.
    // A symlinked model DIRECTORY makes each file lstat as a regular file, so
    // check the containing directory too: unlinking through it would delete the
    // files in the shared target (e.g. a Hugging Face cache).
    const assertManagedFiles = () => {
      for (const path of paths) {
        const dir = dirname(path);
        if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw new Error("external-model-link");
        if (existsSync(path) && !lstatSync(path).isFile()) throw new Error("external-model-link");
      }
    };
    assertManagedFiles();
    // Keep transition ownership across the await: a request cannot load these
    // weights between confirmed process exit and the synchronous unlink.
    await stop(engine);
    recheckRecognizerBusy();
    assertManagedFiles();
    discardInterruptedBackups(paths);
    removeAssets(paths, status.desired === engine ? other : null);
    setRecognizerRecovery(null); resetBackendCache();
    if (status.effective === engine) noteRecognizerEffective(null);
    noteRecognizerEngine(engine, { phase: "sleeping", available: null, error: null });
  } catch (error) {
    outcome = "reject"; reason = error instanceof Error ? error.message : "delete-failed";
  } finally { if (acquired) finishRecognizerTransition(); }
  return { outcome, ...(reason ? { reason } : {}), recognizer_status: readRecognizerStatus() };
}
