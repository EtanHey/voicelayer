import { requireIsolatedOverride } from "./test-isolation";
import { Database } from "bun:sqlite";
import { Worker } from "node:worker_threads";
import { mkdirSync, realpathSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

export type JournalRow = { ts: string; topic: string; seat: string | null; type: string; json: string };
let daemonMode = false;
let writer: Worker | undefined;
let pending = 0;
let overflowReported = false;
const MAX_PENDING = 1024;

function reportFailure(error: unknown) {
  console.error(
    `[voicelayer] ControlLayer journal write failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

export function startDaemonJournal(): void {
  daemonMode = true;
}

function enqueue(row: JournalRow) {
  if (pending >= MAX_PENDING) {
    if (!overflowReported) reportFailure(`${MAX_PENDING} pending, dropping newest events until space available`);
    overflowReported = true;
    return;
  }
  if (!writer) {
    const worker = new Worker(new URL("./control-layer-journal-worker.ts", import.meta.url), { env: process.env });
    worker.on("message", (count: number) => {
      if (worker === writer) pending -= count;
    });
    worker.on("error", reportFailure);
    worker.on("exit", () => {
      if (worker !== writer) return;
      if (pending) reportFailure(`worker exited with ${pending} unconfirmed events`);
      writer = undefined;
      pending = 0;
    });
    writer = worker;
  }
  writer.postMessage(row);
  pending++;
}

export async function flushDaemonJournal(timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (pending && performance.now() < deadline) await Bun.sleep(5);
  if (pending) reportFailure(`shutdown deadline with ${pending} unconfirmed events`);
}

export function appendControlLayerEvent(
  type: string,
  payload: Record<string, unknown>,
  options: { topic?: string; seat?: string | null } = {},
): void {
  if (process.env.VOICELAYER_DISABLE_CONTROL_LAYER_JOURNAL === "1") return;

  try {
    const row = {
      ts: new Date().toISOString(), topic: options.topic ?? "voice.health",
      seat: options.seat ?? null, type,
      json: JSON.stringify({ component: "voicelayer", pid: process.pid, ...payload }),
    };
    if (daemonMode) enqueue(row);
    else writeJournalRows([row]);
  } catch (error) {
    reportFailure(error);
  }
}

export function writeJournalRows(rows: JournalRow[]): void {
  try {
    const base = orcBase();
    const dbPath = resolve(base, "fleet-journal.db");
    const markersDir = resolve(base, "markers");
    mkdirSync(dirname(dbPath), { recursive: true });
    mkdirSync(markersDir, { recursive: true });

    const db = new Database(dbPath);
    try {
      db.exec("PRAGMA busy_timeout=1000;");
      db.exec("PRAGMA journal_mode=WAL;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS events (
          seq          INTEGER PRIMARY KEY AUTOINCREMENT,
          ts           TEXT NOT NULL,
          topic        TEXT NOT NULL,
          seat         TEXT,
          type         TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          ack_state    TEXT NOT NULL DEFAULT 'none'
        );
      `);
      const insert = db.query(
        `INSERT INTO events (ts, topic, seat, type, payload_json, ack_state)
         VALUES (?, ?, ?, ?, ?, 'none')
         RETURNING seq`,
      );
      const markers = new Map<string, number>();
      const append = () => {
        for (const { ts, topic, seat, type, json } of rows) {
          const row = insert.get(ts, topic, seat, type, json) as { seq: number };
          markers.set(tagForTopic(topic), row.seq);
        }
      };
      if (rows.length === 1) append();
      else db.transaction(append)();
      // All rows in a transaction become visible together.
      for (const [tag, seq] of markers) {
        try {
          writeFileSync(resolve(markersDir, tag), `${seq}\n`);
        } catch (error) {
          reportFailure(error);
        }
      }
    } finally {
      db.close();
    }
  } catch (error) {
    reportFailure(error);
  }
}

export function startControlLayerHeartbeat(
  payload: () => Record<string, unknown>,
  intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
): void {
  stopControlLayerHeartbeat();
  appendControlLayerEvent("daemon.heartbeat", payload());
  heartbeatTimer = setInterval(() => {
    appendControlLayerEvent("daemon.heartbeat", payload());
  }, intervalMs);
  heartbeatTimer.unref();
}

export function stopControlLayerHeartbeat(): void {
  if (!heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function orcBase(): string {
  requireIsolatedOverride(process.env, "VOICELAYER_CONTROL_LAYER_BASE");
  const override = process.env.VOICELAYER_CONTROL_LAYER_BASE?.trim();
  if (override) return resolve(override);

  const home = realpathSync(homedir());
  const stats = statSync(home);
  if (!stats.isDirectory()) {
    throw new Error(`HOME is not a directory: ${home}`);
  }
  return join(home, ".local/share/orc");
}

function tagForTopic(topic: string): string {
  const tag = topic.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return tag || "root";
}
