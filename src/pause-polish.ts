import { open, unlink } from "node:fs/promises";
import { anyModelInUse, asPresenceMaintenance } from "./model-residency";
import { parakeetServer } from "./parakeet-server";
import { recordingFilePath, requireMediaDirectory } from "./paths";
import { beginRecognizerRequestAfterMaintenance, finishRecognizerRequest, recognizerPreference, recognizerRecovery } from "./recognizer-state";
import { pauseServerIdentity } from "./stt-polish-server";
import { pauseRequest, polishHttpOptions, type STTPolishInput } from "./stt-polish";
import { recentMemoryPressure } from "./preview-pressure";
import { getPlaybackQueueDepth } from "./tts";

type Wanted = () => boolean;
type Decode = (pcm: Uint8Array, signal: AbortSignal, wanted: Wanted) => Promise<string | undefined>;
type Prepare = (raw: string) => STTPolishInput;
type Job = { body: string; endpoint: string; server: object; controller: AbortController;
  reply: Promise<Response | null>; sent: number };

export function pauseDecoder(wav: (pcm: Uint8Array) => Uint8Array): Decode {
  return async (pcm, signal, wanted) => {
    requireMediaDirectory();
    const path = recordingFilePath(process.pid, Date.now()) + "." + crypto.randomUUID() + ".wav";
    const file = await open(path, "wx", 0o600);
    try {
      try { await file.writeFile(wav(pcm)); } finally { await file.close(); }
      if (!wanted()) return;
      await beginRecognizerRequestAfterMaintenance(signal);
      let raw: string | undefined;
      try { await parakeetServer.wake(path, wanted, undefined, text => { raw = text; }); }
      finally { finishRecognizerRequest(); }
      return raw;
    } finally { await unlink(path); }
  };
}

export function pauseReady() {
  return parakeetServer.loaded && !recentMemoryPressure() && !getPlaybackQueueDepth() &&
    (recognizerRecovery()?.engine ?? recognizerPreference().recognizer) === "parakeet";
}

export class PausePolish {
  private speech = 0;
  private quiet = 0;
  private armed = false;
  private released?: number;
  private pending?: AbortController;
  private job?: Job;
  private starts = 0;
  private used = 0;
  private lead = 0;
  settled = Promise.resolve();

  constructor(private decode: Decode, private prepare: Prepare, private ready: Wanted,
    private identity: () => object | null = pauseServerIdentity) {}

  observe(speech: boolean, chunks: Uint8Array[], bytes: number) {
    const size = chunks[chunks.length - 1]!.byteLength;
    if (speech) {
      this.discard();
      this.speech += size;
      this.quiet = 0;
      this.armed = true;
      return;
    }
    this.quiet += size;
    if (!this.armed || this.speech < 32000 || this.quiet < 10560 || this.starts >= 4 ||
        this.released !== undefined || process.env.VOICELAYER_STT_POLISH_IN_PAUSE === "0") return;
    if (bytes > 30 * 32000) return;
    this.armed = false;
    const count = chunks.length;
    const pending = this.pending = new AbortController();
    this.settled = new Promise<void>(resolve => setImmediate(resolve)).then(() => asPresenceMaintenance(async () => {
      const server = this.identity();
      const wanted = () => !pending.signal.aborted && server === this.identity() && this.ready();
      if (!server || anyModelInUse() || !wanted()) return;
      this.starts++;
      const raw = await this.decode(Buffer.concat(chunks.slice(0, count), bytes), pending.signal, wanted);
      if (!raw || !wanted() || anyModelInUse()) return;
      const request = pauseRequest(this.prepare(raw));
      if (!request || !wanted()) return;
      const controller = new AbortController();
      const sent = performance.now();
      const options = polishHttpOptions(request.endpoint, true);
      const headers = new Headers(options.headers);
      headers.set("X-VoiceLayer-Pause", "1");
      const reply = fetch(request.endpoint, {
        ...options, method: "POST", headers,
        keepalive: false, body: request.body, signal: controller.signal,
      }).then(async response => {
        if (!response.ok) { controller.abort(); return null; }
        const bytes = await response.arrayBuffer();
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        const content = parsed?.choices?.[0]?.message?.content;
        return typeof content === "string" && content.trim() && !parsed.error ? new Response(bytes) : null;
      }).catch(() => null);
      this.job = { ...request, controller, server, sent, reply };
    })).catch(() => {});
  }

  async completed() { await this.job?.reply; }

  release() {
    this.released ??= performance.now();
    this.pending?.abort();
  }

  discard() {
    this.pending?.abort();
    this.job?.controller.abort();
    this.job = undefined;
  }

  async take(endpoint: string, body: string, signal: AbortSignal): Promise<Response | null> {
    const job = this.job;
    this.job = undefined;
    if (!job) return null;
    const abort = () => job.controller.abort();
    if (job.endpoint !== endpoint || job.body !== body || job.server !== this.identity() || signal.aborted) {
      abort();
      return null;
    }
    signal.addEventListener("abort", abort, { once: true });
    try {
      const reply = await job.reply;
      if (!reply || job.controller.signal.aborted || job.server !== this.identity()) return null;
      this.used++;
      this.lead = Math.max(0, Math.round((this.released ?? performance.now()) - job.sent));
      return reply;
    } finally { signal.removeEventListener("abort", abort); }
  }

  finish() {
    this.release();
    this.discard();
    const counts = { starts: this.starts, used: this.used, discarded: this.starts - this.used, head_start_ms: this.lead };
    console.error("[voicelayer] pause_polish " + JSON.stringify(counts));
    return counts;
  }
}
