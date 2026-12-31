#!/usr/bin/env bun
import { DISABLE_POLL_INTERVAL_MS } from "./daemon-disable-poll";
import { recoverAbandonedUpdate } from "./update-gate-installer";
import { initializeVoiceGate } from "./update-gate-admission";
import { createNativeDrainParticipant, createVoiceDrainControl } from "./update-gate-native-participant";
import { hasActiveVoiceOperation } from "./voice-operation-reservation";
import { stopPlayback } from "./tts";
import { recoverSpeechArchives, interruptLiveSpeech, flushSpeechArchives } from "./speech-archive-live";
/**
 * VoiceLayer MCP Daemon — persistent singleton replacing per-session MCP processes.
 *
 * Listens on /tmp/voicelayer-mcp.sock for MCP clients (via the reconnecting stdio bridge).
 * Connects to Voice Bar on /tmp/voicelayer.sock for UI state.
 *
 * Resilience features:
 * - Orphan socket detection (probe before remove)
 * - Startup validation (refuse if another instance holds socket)
 * - Socket permissions (chmod 600)
 * - Health ping/pong endpoint
 * - Log rotation at 10MB
 * - Graceful shutdown (SIGTERM → flush, close, remove socket, release PID lock)
 *
 * Usage:
 *   bun src/mcp-server-daemon.ts
 *
 * MCP client config (.mcp.json):
 *   "voicelayer": { "command": "/absolute/path/to/bun", "args": ["/absolute/package/src/mcp-bridge.ts"] }
 */

import { createSpeechControl, loadSpeechSecret } from "./speech-control";
import { getBackend, shutdownSTTBackends } from "./stt";
import {
  DISABLE_VOICELAYER,
  MCP_SOCKET_PATH,
  isDefaultMcpSocketPath,
  isDefaultVoiceBarSocketPath,
  isVoicelayerDisabled,
  shouldAcceptVoiceBarCommands,
  sweepDecoderCopies,
} from "./paths";
import {
  broadcast,
  connectToBar,
  disconnectFromBar,
  isConnected,
  onCommand,
} from "./socket-client";
import { handleSocketCommand } from "./socket-handlers";
import { archiveKeptTakes } from "./kept-takes";
import { createMcpDaemon, isSocketLive, logUnhandledNdjsonMessage } from "./mcp-daemon";
import { registerParakeetDaemonOwner } from "./parakeet-server";
import { runRecognizerBootWarmup } from "./recognizer-boot-warmup";
import { sweepFileTranscriptionSnapshots } from "./file-transcription";
import { startPresenceResidency, stopPresenceResidency } from "./presence-daemon";
import { getConnectionCount, getUptimeSeconds } from "./daemon-health";
import {
  isProcessAlive,
  readProcessCommandLine,
  resolveMcpPidOwnerStartup,
  resolveMcpSocketStartup,
  resolveOrphanStartupDecision,
} from "./daemon-startup";
import { resolvePython3Path } from "./tts-health";
import { acquireProcessLock, releaseProcessLock } from "./process-lock";
import { startLogRotation, stopLogRotation } from "./log-rotation";
import { initEnrichedPATH } from "./resolve-binary";
import { primeRecordingProvenanceProbes } from "./recording-provenance";
import {
  stopSTTPolishServerForShutdown,
} from "./stt-polish-server";
import {
  startSTTPolishStatusReporting,
} from "./stt-polish-daemon-status";
import {
  appendControlLayerEvent,
  flushDaemonJournal,
  startDaemonJournal,
  startControlLayerHeartbeat,
  stopControlLayerHeartbeat,
} from "./control-layer-journal";
import {
  readProcessParentPid,
  resolveInitialParentPid,
  startParentProcessWatchdog,
  type ParentProcessWatchdog,
} from "./daemon-parent-watchdog";
import { handleVoiceSpeak, handleVoiceAsk, handleVoiceAskResults } from "./handlers";
import type { VoiceToolContext } from "./mcp-notifications";
import {
  startDaemonHeartbeat,
  type DaemonHeartbeatPublisher,
} from "./daemon-heartbeat";

// --- Tool dispatch table ---

const toolDispatch: Record<
  string,
  (
    args: Record<string, unknown>,
    context?: VoiceToolContext,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  }>
> = {
  voice_speak: handleVoiceSpeak,
  voice_ask: handleVoiceAsk,
  voice_ask_results: handleVoiceAskResults,
};

// --- Startup ---

const ALLOW_ORPHAN_DAEMON_ENV = "VOICELAYER_ALLOW_ORPHAN_DAEMON";
// Share the app's one-second grace period with backend and archive cleanup.
const JOURNAL_DRAIN_MS = 700;
let daemonHeartbeat: DaemonHeartbeatPublisher | null = null;

async function main() {
  startDaemonJournal();
  if (isVoicelayerDisabled()) {
    console.error(
      `[voicelayer-daemon] ${DISABLE_VOICELAYER}=1 or daemon disable flag present — exiting`,
    );
    process.exit(0);
  }

  const initialParentPid = resolveInitialParentPid();
  const orphanStartupDecision = resolveOrphanStartupDecision({
    initialParentPid,
    isParentAlive: isProcessAlive(initialParentPid),
    allowOrphan: process.env[ALLOW_ORPHAN_DAEMON_ENV] === "1",
  });
  if (orphanStartupDecision.action === "stand_down") {
    console.error(
      `[voicelayer-daemon] Refusing orphan startup (${orphanStartupDecision.reason}; parent PID ${initialParentPid}). VoiceBar.app must spawn the MCP daemon. Set ${ALLOW_ORPHAN_DAEMON_ENV}=1 only for isolated dev/QA runs.`,
    );
    process.exit(0);
  }

  // Enrich PATH before any binary resolution — captures login shell PATH
  // for LaunchAgent/VoiceBar context where /opt/homebrew/bin is missing
  const enrichedPath = initEnrichedPATH();
  console.error(
    `[voicelayer-daemon] PATH enriched (${enrichedPath.split(":").length} dirs)`,
  );

  // Warm the provenance subprocess probes off the recording hot path. Not
  // awaited: a recording never waits on these, it just gets `pending` fields
  // if it happens to land before they resolve.
  void primeRecordingProvenanceProbes();

  // Startup validation: yield cleanly if another healthy daemon already owns
  // the socket. Exit 0 prevents launchd KeepAlive from tight-respawning a
  // redundant loser during VoiceBar/LaunchAgent contention.
  const socketStartupDecision = await resolveMcpSocketStartup({
    socketPath: MCP_SOCKET_PATH,
    isSocketLive,
    sleep: Bun.sleep,
    log: console.error,
  });
  if (socketStartupDecision.action === "stand_down") {
    process.exit(socketStartupDecision.exitCode);
  }

  // Acquire process lock after socket validation so a test or accidental start
  // against the live daily-driver socket cannot kill the existing daemon via
  // the PID file before discovering the socket is still owned.
  const lockResult = acquireProcessLock(undefined, { killAlive: false });
  let killedStalePid = lockResult.killedStale ? lockResult.stalePid : undefined;
  if (!lockResult.acquired) {
    const stalePid = lockResult.stalePid;
    if (typeof stalePid !== "number") {
      throw new Error("MCP PID lock refused acquisition without an owner PID");
    }
    const ownerDecision = await resolveMcpPidOwnerStartup({
      ownerPid: stalePid,
      socketPath: MCP_SOCKET_PATH,
      isSocketLive,
      sleep: Bun.sleep,
      log: console.error,
      readProcessCommand: readProcessCommandLine,
    });
    appendControlLayerEvent("daemon.pid_owner_live_decision", {
      owner_pid: stalePid,
      mcp_socket_path: MCP_SOCKET_PATH,
      action: ownerDecision.action,
      reason: ownerDecision.reason,
      owner_command_kind: ownerDecision.ownerCommandKind,
    });
    if (ownerDecision.action === "stand_down") {
      await flushDaemonJournal(JOURNAL_DRAIN_MS);
      process.exit(0);
    }

    const reclaimResult = acquireProcessLock(undefined, { killAlive: true });
    if (!reclaimResult.acquired) {
      throw new Error(`Failed to reclaim MCP PID lock from PID ${stalePid}`);
    }
    killedStalePid = reclaimResult.killedStale
      ? reclaimResult.stalePid
      : killedStalePid;
  }
  if (killedStalePid !== undefined) {
    console.error(
      `[voicelayer-daemon] Killed orphan MCP server (PID ${killedStalePid})`,
    );
  }

  // This sequence advances only when Bun's event loop runs. VoiceBar watches
  // it independently and force-restarts an owned child that wedges in JS.
  registerParakeetDaemonOwner();
  daemonHeartbeat = startDaemonHeartbeat();
  sweepDecoderCopies();
  await sweepFileTranscriptionSnapshots();
  void recoverSpeechArchives();

  // Start log rotation (10MB threshold, 60s interval)
  startLogRotation();

  // Warm the shared Edge resolver without delaying daemon readiness.
  void resolvePython3Path().catch(err => console.error("[voicelayer] Edge probe failed", err));

  try {
    await getBackend();
  } catch (err: unknown) {
    console.error(
      `[voicelayer-daemon] Warning: no STT backend — converse mode will fail`,
    );
    console.error(
      `[voicelayer-daemon]   ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Connect to Voice Bar for UI state
  const { reporter: polishStatusReporter, unsubscribe: unsubscribePolishStatus } = startSTTPolishStatusReporting(broadcast);
  const nativeDrain = createNativeDrainParticipant({
    secret: process.env.VOICEBAR_UPDATE_SECRET, nativePid: initialParentPid, send: broadcast,
  });
  const drain = createVoiceDrainControl(nativeDrain, () => isConnected() &&
    readProcessParentPid() === initialParentPid && !hasActiveVoiceOperation());
  onCommand(handleSocketCommand);
  connectToBar(undefined, {
    role: "mcp-daemon",
    acceptsCommands: shouldAcceptVoiceBarCommands(),
    onConnected: () => { polishStatusReporter.replay(); archiveKeptTakes(); },
    onDrainReply: nativeDrain.receive, onDisconnected: nativeDrain.disconnect,
  });

  // Start MCP daemon (includes orphan socket cleanup and chmod 600)
  const daemon = await createMcpDaemon({
    socketPath: MCP_SOCKET_PATH,
    speechControl: createSpeechControl(loadSpeechSecret(), handleSocketCommand, drain),
    toolExecutor: {
      executeTool: async (name, args, context) => {
        const handler = toolDispatch[name];
        if (!handler) {
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
        }
        return await handler(args, { ...context, connection: "daemon", emit: event => context?.emit(event) });
      },
    },
    onNdjsonMessage: logUnhandledNdjsonMessage,
  });

  // Bootstrap only after connection setup; even its first lock attempt stays off the pre-connect path.
  // 2.4.18 P1: a daemon that boots while Etan is away (no keyboard/mouse input for the away
  // threshold, e.g. a headless login) loads nothing until his first input or request.
  if (startPresenceResidency(readProcessParentPid()).warmAtBoot) void runRecognizerBootWarmup();
  void Promise.resolve().then(async () => {
    await initializeVoiceGate();
    await recoverAbandonedUpdate();
  }).catch(() => {
    console.error("[update-gate] startup gate fault; continuing voice service; updates REFUSED");
  });

  console.error(
    `[voicelayer-daemon] MCP daemon listening on ${MCP_SOCKET_PATH}`,
  );
  console.error(
    `[voicelayer-daemon] Client config: run scripts/migrate-to-daemon.sh --dry-run for absolute bridge argv`,
  );
  appendControlLayerEvent("daemon.started", {
    mcp_socket_path: MCP_SOCKET_PATH,
    default_mcp_socket: isDefaultMcpSocketPath(),
    default_voicebar_socket: isDefaultVoiceBarSocketPath(),
    parent_pid: readProcessParentPid(),
    expected_parent_pid: resolveInitialParentPid(),
  });
  startControlLayerHeartbeat(() => ({
    uptime_seconds: getUptimeSeconds(),
    mcp_connections: getConnectionCount(),
    voicebar_connected: isConnected(),
    mcp_socket_path: MCP_SOCKET_PATH,
    parent_pid: readProcessParentPid(),
    expected_parent_pid: resolveInitialParentPid(),
  }));

  // Graceful shutdown: flush, close, remove socket, release PID lock
  let shuttingDown = false;
  let disablePollTimer: ReturnType<typeof setInterval> | null = null;
  let parentWatchdog: ParentProcessWatchdog | null = null;
  const shutdown = async (reason = "signal") => {
    if (shuttingDown) return;
    shuttingDown = true;
    const journalDeadline = performance.now() + JOURNAL_DRAIN_MS;
    console.error("[voicelayer-daemon] Shutting down...");
    if (disablePollTimer) {
      clearInterval(disablePollTimer);
      disablePollTimer = null;
    }
    parentWatchdog?.stop();
    parentWatchdog = null;
    stopPresenceResidency();
    appendControlLayerEvent("daemon.shutdown", {
      reason,
      uptime_seconds: getUptimeSeconds(),
      mcp_connections: getConnectionCount(),
      voicebar_connected: isConnected(),
      parent_pid: readProcessParentPid(),
      expected_parent_pid: resolveInitialParentPid(),
    });
    interruptLiveSpeech();
    stopPlayback();
    stopControlLayerHeartbeat();
    daemonHeartbeat?.stop();
    daemonHeartbeat = null;
    stopLogRotation();
    unsubscribePolishStatus();
    // Our own polish child, even mid-launch: TERM, 300 ms, KILL, 300 ms (inside VoiceBar's 1 s grace).
    const polishStopped = stopSTTPolishServerForShutdown().catch(() => false);
    daemon.stop(); // Stop new admissions before cancelling/draining STT.
    await shutdownSTTBackends();
    disconnectFromBar();
    await flushSpeechArchives();
    // Awaited so the child gets its full 600 ms; an unconfirmed exit is only logged, never a veto.
    if (!(await polishStopped)) console.error("[voicelayer-daemon] Polish server exit unconfirmed.");
    await flushDaemonJournal(journalDeadline - performance.now());
    releaseProcessLock();
    console.error("[voicelayer-daemon] Shutdown complete.");
    process.exit(0);
  };

  parentWatchdog = startParentProcessWatchdog({
    onParentLost: (details) => {
      console.error(
        `[voicelayer-daemon] VoiceBar parent lost (expected ${details.initialParentPid}, current ${details.currentParentPid}) — shutting down`,
      );
      appendControlLayerEvent("daemon.parent_lost", {
        initial_parent_pid: details.initialParentPid,
        current_parent_pid: details.currentParentPid,
      });
      shutdown("parent_lost");
    },
  });

  disablePollTimer = setInterval(() => {
    if (!isVoicelayerDisabled()) return;
    console.error(
      "[voicelayer-daemon] Daemon disable flag detected — shutting down cleanly",
    );
    shutdown("disable_flag");
  }, DISABLE_POLL_INTERVAL_MS);

  process.on("SIGTERM", () => shutdown("sigterm"));
  process.on("SIGINT", () => shutdown("sigint"));
}

main().catch(async (err) => {
  console.error("[voicelayer-daemon] Fatal:", err);
  appendControlLayerEvent("daemon.fatal", {
    error: err instanceof Error ? err.message : String(err),
  });
  stopControlLayerHeartbeat();
  daemonHeartbeat?.stop();
  daemonHeartbeat = null;
  stopLogRotation();
  disconnectFromBar();
  await flushDaemonJournal(JOURNAL_DRAIN_MS);
  releaseProcessLock();
  process.exit(1);
});
