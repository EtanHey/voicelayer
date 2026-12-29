import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, rmdir, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { getLanguageModeFromEnv, type LanguageMode } from "./language-config";
import { asPresenceMaintenance, beginModelUse } from "./model-residency";
import { getStateDir } from "./paths";
import { FILE_TRANSCRIPTION_LANGUAGES, FileTranscriptionError, isFileLanguage, TRANSCRIPT_FORMAT,
  type FileLanguage, type FileTranscript } from "./file-transcription-protocol";
import type { STTBackend, STTResult } from "./stt";

const MAX_PCM_BYTES = 600 * 16_000 * 2;
const MAX_WAV_BYTES = MAX_PCM_BYTES + 65_536;
const SNAPSHOT_PREFIX = "file-stt-";
const SNAPSHOT_NAME = "audio.wav";
const MAC_LOCAL_ONLY_HOME_FOLDERS = new Set([
  "desktop", "documents", "downloads", "library", "pictures", "music", "movies", ".trash",
]);

function isInside(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

let directoryServiceHome: Promise<string | null> | undefined;

async function readMacAccountHome(): Promise<string | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  try {
    const child = Bun.spawn(["/usr/bin/dscacheutil", "-q", "user", "-a", "uid", String(uid)], {
      env: process.env, signal: AbortSignal.timeout(1000), stdout: "pipe", stderr: "ignore",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return code === 0 ? /^dir: (\/[^\r\n]+)$/m.exec(output)?.[1] ?? null : null;
  } catch { return null; }
}

/** Outside the user's ordinary home folders and system temporary files, keep
 * permission-sensitive reads with the CLI. The daemon repeats this policy. */
export async function isDaemonFilePath(path: string, platform = process.platform, home?: string): Promise<boolean> {
  if (platform !== "darwin") return true;
  // The CLI can run with an inherited HOME override. VoiceBar's file
  // permissions are associated with the logged-in account's home.
  const accountHome = home ?? await (directoryServiceHome ??= readMacAccountHome().then(value => {
    if (value === null) directoryServiceHome = undefined;
    return value;
  }));
  if (accountHome && isInside(accountHome, path)) {
    return !MAC_LOCAL_ONLY_HOME_FOLDERS.has(relative(accountHome, path).split(sep)[0]!.toLowerCase());
  }
  const canonicalTmp = tmpdir().replace(/^\/var\/folders\//, "/private/var/folders/");
  return isInside("/tmp", path) || isInside("/private/tmp", path) ||
    (/^\/private\/var\/folders\/[^/]+\/[^/]+\/T\/?$/.test(canonicalTmp) &&
      isInside(canonicalTmp, path.replace(/^\/var\/folders\//, "/private/var/folders/")));
}

export async function resolveFilePath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`file not found: ${path}`);
    throw error;
  }
}

async function readWav(path: string, daemon = false): Promise<Buffer> {
  let file: FileHandle;
  let flags = constants.O_RDONLY | constants.O_NONBLOCK;
  if (daemon) flags |= constants.O_NOFOLLOW;
  try { file = await open(path, flags); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`file not found: ${path}`);
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
    if (!daemon) return await file.readFile();
    if (info.size > MAX_WAV_BYTES) throw new FileTranscriptionError("file-too-long");
    // Read at most the bytes witnessed at open, even if the file grows.
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw new Error("WAV changed while reading");
    }
    return bytes;
  } finally { await file.close(); }
}

async function modelForBackend(backend: string): Promise<string> {
  const { normalizeWhisperBackend } = await import("./recording-provenance");
  const { whisperServerLaunchRecord } = await import("./whisper-server");
  const { whisperAssetPath, defaultParakeetModelPath } = await import("./recognizer-assets");
  const kind = normalizeWhisperBackend(backend);
  if (kind === "server") return basename(whisperServerLaunchRecord()?.modelPath ?? whisperAssetPath());
  if (kind === "cli") return basename(whisperAssetPath());
  const produced = backend.split("->").pop()?.trim() ?? "";
  if (produced.startsWith("parakeet")) return basename(process.env.VOICELAYER_PARAKEET_MODEL || defaultParakeetModelPath());
  if (produced.startsWith("wispr")) return "wispr-flow";
  return "unknown";
}

async function validateWav(path: string, bytes: Buffer, daemon = false): Promise<void> {
  const { parseWavAudioInfo } = await import("./stt-pause-map");
  const info = parseWavAudioInfo(bytes);
  if (!info) throw new Error(`${path}: not a readable WAV file`);
  if (info.audioFormat !== 1 || info.sampleRate !== 16000 || info.channels !== 1 || info.bitsPerSample !== 16) {
    throw new Error(`${path}: unsupported WAV (${info.sampleRate} Hz, ${info.channels} channel(s), ${info.bitsPerSample}-bit, format ${info.audioFormat}); need 16 kHz mono 16-bit PCM`);
  }
  if (daemon && info.dataSize > MAX_PCM_BYTES) throw new FileTranscriptionError("file-too-long");
}

/** Decode a file as dictation, without capture, paste, or a History entry. */
export async function transcribeFile(
  path: string,
  language: FileLanguage | undefined,
  signal?: AbortSignal,
  selectBackend?: () => Promise<STTBackend>,
): Promise<FileTranscript> {
  signal?.throwIfAborted();
  await validateWav(path, await readWav(path));
  const { getBackend } = await import("./stt");
  return decodeFile(path, language, await (selectBackend ?? getBackend)(), signal);
}

async function decodeFile(path: string, language: FileLanguage | undefined, backend: STTBackend,
  signal?: AbortSignal, backgroundFile = false): Promise<FileTranscript> {
  const { buildBoundaryContext, finalizeTranscriptionResultForSurface, shouldBuildBoundaryContext } = await import("./input");
  const { processingEnv } = await import("./processing-settings");
  const languageMode: LanguageMode = language ? FILE_TRANSCRIPTION_LANGUAGES[language] : getLanguageModeFromEnv();
  signal?.throwIfAborted();
  let result: STTResult;
  try { result = await backend.transcribe(path, { signal, languageMode, backgroundFile }); }
  catch (error) {
    signal?.throwIfAborted();
    if (!backgroundFile || error instanceof FileTranscriptionError) throw error;
    throw new FileTranscriptionError(backend.name.startsWith("parakeet") ? "parakeet-failed" : "recognizer-failed");
  }
  signal?.throwIfAborted();
  const env = processingEnv();
  const boundary = shouldBuildBoundaryContext(result.text, env)
    ? await buildBoundaryContext(path, result.segments, result.segmentsAudioSha256, env)
    : undefined;
  signal?.throwIfAborted();
  const finalized = await finalizeTranscriptionResultForSurface(result.text, "dictation", env, boundary);
  return {
    format: TRANSCRIPT_FORMAT,
    text: finalized.text.trim() ? finalized.text : "",
    backend: result.backend,
    model: await modelForBackend(result.backend),
    language: languageMode === "english" ? "en" : languageMode === "hebrew" ? "he" : "auto",
  };
}

let fileRequestActive = false;

export async function createSnapshotPaths() {
  const root = getStateDir();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, SNAPSHOT_PREFIX));
  return { directory, path: join(directory, SNAPSHOT_NAME) };
}

/** Called after acquiring daemon ownership, before accepting file requests. */
export async function sweepFileTranscriptionSnapshots(): Promise<void> {
  const root = getStateDir();
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^file-stt-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
      const directory = join(root, entry.name);
      const snapshot = join(directory, SNAPSHOT_NAME);
      try {
        if (!(await lstat(directory)).isDirectory()) continue;
        if ((await lstat(snapshot)).isFile()) await unlink(snapshot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try { await rmdir(directory); }
      catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[voicelayer] Could not sweep stale file transcription snapshots");
    }
  }
}

export async function transcribeFileInDaemon(params: Record<string, unknown>, signal?: AbortSignal): Promise<FileTranscript> {
  const { path, language } = params;
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new Error("Expected an absolute WAV path");
  if (language !== undefined && !isFileLanguage(language)) throw new Error("Expected language auto, en or he");
  if (!(await isDaemonFilePath(path))) throw new FileTranscriptionError("protected-path");
  const { withAsyncVoiceAdmission } = await import("./update-gate-admission");
  const { getEffectiveRecordingState } = await import("./recording-state");
  const { getBackend } = await import("./stt");
  return withAsyncVoiceAdmission(async () => {
    signal?.throwIfAborted();
    if (fileRequestActive || getEffectiveRecordingState() !== "idle") throw new FileTranscriptionError("busy");
    // This reservation only excludes other files. A live take or Ask can start
    // during a file decode without waiting to acquire the microphone.
    fileRequestActive = true;
    let snapshotDir: string | undefined;
    try {
      const canonical = await resolveFilePath(path);
      if (!(await isDaemonFilePath(canonical))) throw new FileTranscriptionError("protected-path");
      const bytes = await readWav(canonical, true);
      await validateWav(canonical, bytes, true);
      const { directory, path: snapshot } = await createSnapshotPaths();
      snapshotDir = directory;
      await writeFile(snapshot, bytes, { mode: 0o600, flag: "wx" });
      const backend = await getBackend();
      if (getEffectiveRecordingState() !== "idle") throw new FileTranscriptionError("busy");
      return await asPresenceMaintenance(async () => {
        const endUse = beginModelUse();
        try { return await decodeFile(snapshot, language, backend, signal, true); }
        finally { endUse(); }
      });
    } finally {
      try { if (snapshotDir) await rm(snapshotDir, { recursive: true, force: true }); }
      finally { fileRequestActive = false; }
    }
  }, { kind: "capture" });
}
