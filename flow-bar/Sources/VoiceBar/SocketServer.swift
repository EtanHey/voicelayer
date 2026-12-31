// SocketServer.swift — Unix domain socket server for Voice Bar.
//
// POSIX socket server on VoiceLayerPaths.socketPath. Accepts connections from
// MCP server instances (clients). Receives NDJSON state events, forwards
// commands back. NWListener does NOT support Unix domain sockets, so we
// use POSIX sockets + GCD DispatchSource.
//
// AIDEV-NOTE: Architecture inversion (Phase 0) — VoiceBar is the persistent
// server. MCP servers connect as clients. This replaces SocketClient.swift.

import Foundation
import VoiceBarUI

enum SocketWriteResult: Equatable {
    case wrote(Int)
    case retry
    case peerClosed(Int32)
    case failed(Int32)
}

func classifySocketWriteResult(bytesWritten: Int, errnoCode: Int32) -> SocketWriteResult {
    if bytesWritten > 0 {
        return .wrote(bytesWritten)
    }
    if bytesWritten == 0 {
        return .peerClosed(0)
    }

    switch errnoCode {
    case EINTR, EAGAIN, EWOULDBLOCK:
        return .retry
    case EPIPE, ECONNRESET:
        return .peerClosed(errnoCode)
    default:
        return .failed(errnoCode)
    }
}

private enum CapturePresentationClient: Hashable {
    case process(Int)
    case connection(UUID)
    case unidentified
}

private struct ClientConnection {
    let presentationID = UUID()
    var presentationClient: CapturePresentationClient {
        if let pid, pid > 0 { return .process(pid) }
        return .connection(presentationID)
    }

    let peerPID: Int32?
    let source: DispatchSourceRead
    var framer: NDJSONLineFramer
    var role: String?
    var pid: Int?
    var acceptsCommands: Bool
    /// Another daemon took the commands over, and this connection is still open.
    var wasReplaced = false

    init(source: DispatchSourceRead, maxLineBytes: Int, peerPID: Int32?) {
        self.peerPID = peerPID
        self.source = source
        framer = NDJSONLineFramer(maxLineBytes: maxLineBytes)
        acceptsCommands = false
    }
}

/// NDJSON framing over raw socket bytes. Bytes are buffered until a newline and only a COMPLETE line is decoded.
/// AIDEV-NOTE: never decode a read() chunk on its own (UXP-1). A chunk can end inside a multi-byte UTF-8 character;
/// `String(bytes:encoding:)` then returns nil, and the old `?? ""` silently dropped the chunk, so every vocab_list
/// reply (>8 KiB, Hebrew variants) reached VoiceState as "Bad JSON" and Settings read "Included terms (0)".
struct NDJSONLineFramer {
    struct Frame: Equatable {
        var lines: [String]
        /// A line passed `maxLineBytes`. Its bytes are dropped; the caller closes that client (UXP-1 r2).
        var overflowed: Bool
    }

    /// Well above the largest legitimate line, measured with the daemon's serializers on synthetic data: a
    /// 2,000-entry vocab_list is 547,201 B, a 60-minute TTS subtitle event 528,250 B, a 60-minute Hebrew
    /// transcription 90,219 B. A bound, not a truncation: nothing valid comes near it.
    static let defaultMaxLineBytes = 4 * 1024 * 1024

    let maxLineBytes: Int
    private var pending: [UInt8] = []
    /// Where the next newline search starts: bytes before it are known newline-free, so a long line arriving in many
    /// reads is scanned once in total, not once per read.
    private var scanOffset = 0
    private(set) var scannedByteCount = 0

    init(maxLineBytes: Int = defaultMaxLineBytes) {
        self.maxLineBytes = maxLineBytes
    }

    var pendingByteCount: Int {
        pending.count
    }

    /// Appends bytes and returns every complete, non-empty line they finish, in order, up to any line past the cap.
    mutating func append(_ bytes: some Sequence<UInt8>) -> Frame {
        pending.append(contentsOf: bytes)
        var lines: [String] = []
        var lineStart = 0
        var searchFrom = scanOffset
        while let newline = pending[searchFrom...].firstIndex(of: 0x0A) {
            scannedByteCount += newline - searchFrom + 1
            guard newline - lineStart <= maxLineBytes else { return overflow(lines) }
            if newline > lineStart {
                lines.append(String(decoding: pending[lineStart ..< newline], as: UTF8.self))
            }
            lineStart = newline + 1
            searchFrom = lineStart
        }
        scannedByteCount += pending.count - searchFrom
        guard pending.count - lineStart <= maxLineBytes else { return overflow(lines) }
        pending.removeSubrange(0 ..< lineStart)
        scanOffset = pending.count
        return Frame(lines: lines, overflowed: false)
    }

    private mutating func overflow(_ lines: [String]) -> Frame {
        pending.removeAll()
        scanOffset = 0
        return Frame(lines: lines, overflowed: true)
    }
}

final class SocketServer {
    private let socketPath: String
    private let bindAllowed: () -> Bool
    private let onBindRefused: () -> Void
    private let maxLineBytes: Int
    private var totalBytesRead = 0
    private let queue = DispatchQueue(label: "com.voicelayer.voicebar.server", qos: .userInitiated)
    private let state: VoiceState
    var onUpdateGateDrain: (([String: Any]) -> [String: Any]?)?
    /// Main-thread continuation after the accepted reply's write attempt (even if the peer left).
    var onUpdateGateDrainReplySent: (([String: Any]) -> Void)?
    var onCloneEngineCommand: (([String: Any]) -> [String: Any])?
    private var cloneEngineEvent: [String: Any]?
    var onControlCommand: ((VoiceBarLocalControlCommand) -> Void)?
    var onCaptureFailure: ((String) -> Void)?
    var onCaptureResolved: (() -> Void)?
    // Presentation only. A PID from client_hello lets an in-flight capture survive
    // reconnect; anonymous connections never inherit another connection's capture.
    private var capturesAwaitingPresentationResult: Set<CapturePresentationClient> = []
    #if VOICEBAR_QA
        var onQAContextMenuProbe: (() -> Void)?
        var onQAVerticalHitProbe: (() -> Void)?
    #endif

    /// Listening socket file descriptor.
    private var listenFD: Int32 = -1
    /// GCD source watching the listen socket for incoming connections.
    private var listenSource: DispatchSourceRead?
    /// True only after this instance successfully binds the socket path.
    private var ownsSocketPath = false

    /// Connected clients: fd → read source, NDJSON buffer, and command eligibility.
    private var clients: [Int32: ClientConnection] = [:]
    /// Playback can belong to a passive per-tool MCP process rather than the
    /// command daemon. Retain the latest speaking owner across playback idle so
    /// replay after completion returns to the process that owns its history.
    private var lastPlaybackClientFD: Int32?
    private var recordingJobClientFDs: [String: Int32] = [:]
    private var ownedCapturesAwaitingResult: Set<String> = []
    private var activePlaybackClientFD: Int32?

    // MARK: - Lifecycle

    init(
        state: VoiceState,
        socketPath: String = VoiceLayerPaths.socketPath,
        maxLineBytes: Int = NDJSONLineFramer.defaultMaxLineBytes,
        bindAllowed: (() -> Bool)? = nil,
        onBindRefused: @escaping () -> Void = { exit(EXIT_FAILURE) }
    ) {
        self.maxLineBytes = maxLineBytes
        self.state = state
        self.socketPath = socketPath
        self.bindAllowed = bindAllowed ?? {
            SocketBindingPolicy.allowsRuntimeBind(
                bundlePath: Bundle.main.bundlePath, socketPath: socketPath,
                environment: ProcessInfo.processInfo.environment
            )
        }
        self.onBindRefused = onBindRefused
    }

    /// Start the server: bind, listen, accept loop.
    func start() {
        queue.async { [weak self] in
            self?.startOnQueue()
        }
    }

    /// Stop the server: close all clients, close listen socket, unlink.
    func stop() {
        queue.async { [weak self] in
            self?.cleanup()
        }
    }

    // MARK: - Server setup (runs on queue)

    private func startOnQueue() {
        guard bindAllowed() else {
            NSLog("[VoiceBar] SOCKET_ISOLATION_REFUSED: non-resident/QA build cannot bind %@", socketPath)
            onBindRefused()
            return
        }
        // Clean up stale socket from previous crash
        unlink(socketPath)

        // Create POSIX Unix domain socket
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            NSLog("[VoiceBar] Failed to create socket: errno %d", errno)
            return
        }

        // Bind to path
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = socketPath.utf8CString
        guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
            NSLog("[VoiceBar] Socket path too long: %@", socketPath)
            close(fd)
            return
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dest in
                pathBytes.withUnsafeBufferPointer { src in
                    _ = memcpy(dest, src.baseAddress!, src.count)
                }
            }
        }

        let bindResult = withUnsafePointer(to: &addr) { addrPtr in
            addrPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { ptr in
                bind(fd, ptr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindResult == 0 else {
            NSLog("[VoiceBar] Failed to bind socket: errno %d", errno)
            close(fd)
            return
        }
        ownsSocketPath = true

        // Restrict to current user (0600)
        chmod(socketPath, 0o600)

        // Listen with a small backlog
        guard listen(fd, 5) == 0 else {
            NSLog("[VoiceBar] Failed to listen: errno %d", errno)
            close(fd)
            unlinkOwnedSocketPath()
            return
        }

        listenFD = fd

        // Accept loop via GCD
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in
            self?.acceptClient()
        }
        source.setCancelHandler { [weak self] in
            guard let self else { return }
            close(fd)
            listenFD = -1
        }
        source.resume()
        listenSource = source

        NSLog("[VoiceBar] Server listening on %@", socketPath)
        updateConnectionState()
    }

    // MARK: - Accept

    private func acceptClient() {
        let clientFD = accept(listenFD, nil, nil)
        guard clientFD >= 0 else {
            if errno != EWOULDBLOCK, errno != EAGAIN {
                NSLog("[VoiceBar] accept() failed: errno %d", errno)
            }
            return
        }

        // Set non-blocking
        let flags = fcntl(clientFD, F_GETFL)
        _ = fcntl(clientFD, F_SETFL, flags | O_NONBLOCK)

        // Prevent SIGPIPE crash when writing to a disconnecting client
        var nosigpipe: Int32 = 1
        setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &nosigpipe, socklen_t(MemoryLayout<Int32>.size))

        NSLog("[VoiceBar] Client connected (fd: %d, total: %d)", clientFD, clients.count + 1)

        // Read source for this client
        let readSource = DispatchSource.makeReadSource(fileDescriptor: clientFD, queue: queue)
        readSource.setEventHandler { [weak self] in
            self?.readFromClient(fd: clientFD)
        }
        readSource.setCancelHandler { [weak self] in
            close(clientFD)
            self?.removeClient(fd: clientFD)
        }
        readSource.resume()

        var peerPID: Int32 = 0
        var peerSize = socklen_t(MemoryLayout<Int32>.size)
        let peerKnown = getsockopt(clientFD, SOL_LOCAL, LOCAL_PEERPID, &peerPID, &peerSize) == 0
        clients[clientFD] = ClientConnection(source: readSource, maxLineBytes: maxLineBytes, peerPID: peerKnown ? peerPID : nil)
        if let cloneEngineEvent { sendCommandToOwnerOnQueue(command: cloneEngineEvent, targetFD: clientFD) }
        updateConnectionState()
    }

    func publishCloneEngine(_ event: [String: Any]) {
        queue.async { [weak self] in
            guard let self else { return }
            cloneEngineEvent = event
            for fd in Array(clients.keys) { sendCommandToOwnerOnQueue(command: event, targetFD: fd) }
        }
    }

    // MARK: - Read

    private func readFromClient(fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 65536)
        let bytesRead = read(fd, &buf, buf.count)

        if bytesRead <= 0 {
            if bytesRead == -1, errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR {
                // Spurious GCD/kqueue wake-up — no data available yet.
                // Can happen on the first DispatchSource resume() on macOS,
                // or when read() is interrupted by a signal (EINTR).
                // Not a disconnect; just ignore and wait for the next event.
                return
            }
            // True EOF (bytesRead == 0) or real error — client disconnected
            NSLog("[VoiceBar] Client disconnected (fd: %d)", fd)
            clients[fd]?.source.cancel()
            return
        }

        guard clients[fd] != nil else { return }

        totalBytesRead += bytesRead
        guard let frame = clients[fd]?.framer.append(buf[0 ..< bytesRead]) else { return }
        for line in frame.lines {
            parseLine(line, from: fd)
        }
        if frame.overflowed {
            // UXP-1 r2: a line past the cap is never delivered or truncated. Close the peer (its cancel handler
            // closes the fd and removes the client); the MCP socket client reconnects on close with backoff.
            NSLog(
                "[VoiceBar] Client sent a line over %d bytes without a newline; closing it (fd: %d)",
                maxLineBytes,
                fd
            )
            clients[fd]?.source.cancel()
        }
    }

    func parseLine(_ json: String, from fd: Int32? = nil) {
        guard let data = json.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            NSLog("[VoiceBar] Bad JSON from client: bytes=%d", json.utf8.count)
            return
        }

        if dict["cmd"] as? String == "clone_engine" {
            guard let fd, let connectionID = clients[fd]?.presentationID else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, let reply = onCloneEngineCommand?(dict) else { return }
                queue.async { [weak self] in
                    guard let self, clients[fd]?.presentationID == connectionID else { return }
                    sendCommandToOwnerOnQueue(command: reply, targetFD: fd)
                }
            }
            return
        }
        // Only VoiceBar may publish authoritative clone lifecycle state.
        if dict["type"] as? String == "clone_engine" { return }
        if dict["type"] as? String == "update_gate_drain" {
            guard let fd, let client = clients[fd], client.role == "mcp-daemon", client.acceptsCommands,
                  let peer = client.peerPID, peer == dict["pid"] as? Int32,
                  clients.values.filter({ $0.acceptsCommands }).count == 1 else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, let reply = onUpdateGateDrain?(dict) else { return }
                queue.async { [self] in
                    if self.clients[fd]?.peerPID == peer {
                        self.sendCommandToOwnerOnQueue(command: reply, targetFD: fd)
                    }
                    // Authorization is final even if the peer disconnected or the ACK write failed.
                    DispatchQueue.main.async { [self] in self.onUpdateGateDrainReplySent?(dict) }
                }
            }
            return
        }
        if let controlCommand = VoiceBarLocalControlCommand(payload: dict) {
            DispatchQueue.main.async { [weak self] in
                self?.onControlCommand?(controlCommand)
            }
            return
        }

        // AIDEV-NOTE: QA probes are dev/CI-only (Etan ruling 2). A build without VOICEBAR_QA
        // still swallows every qa_* message here, so it answers them with nothing instead of
        // letting them reach the generic handlers below.
        if let type = dict["type"] as? String, type.hasPrefix("qa_") {
            #if VOICEBAR_QA
                routeQAProbe(type)
            #endif
            return
        }

        if dict["type"] as? String == "client_hello" {
            handleClientHello(dict, from: fd)
            return
        }

        if dict["type"] as? String == "history_playback_gate" {
            guard let id = dict["id"] as? String, !id.isEmpty, id.count <= 64,
                  dict["busy"] is Bool, let fd, let client = clients[fd],
                  let ownerPID = client.pid.flatMap({ Int32(exactly: $0) }), ownerPID > 0
            else { return }
            var gateEvent = dict
            gateEvent["owner_pid"] = ownerPID
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                state.handleEvent(gateEvent) // Stops AVAudioPlayer synchronously before acknowledging.
                queue.async { [weak self] in
                    guard let self, clients[fd]?.pid == client.pid else { return }
                    sendCommandToOwnerOnQueue(command: ["cmd": "history_playback_ready", "id": id], targetFD: fd)
                }
            }
            return
        }

        if let fd, clients[fd]?.acceptsCommands == true {
            if let jobs = dict["recording_jobs"] as? [[String: Any]] {
                let ids = Set(jobs.compactMap { $0["take_id"] as? String }.filter { !$0.isEmpty && $0.count <= 256 })
                for id in ids where recordingJobClientFDs[id] == nil || recordingJobClientFDs[id] == fd {
                    recordingJobClientFDs[id] = fd
                }
            }
        }

        if dict["type"] as? String == "state", let stateName = dict["state"] as? String {
            if stateName == "speaking", let fd, clients[fd] != nil {
                lastPlaybackClientFD = fd
                activePlaybackClientFD = fd
            } else if stateName == "idle",
                      dict["source"] as? String == "playback",
                      activePlaybackClientFD == fd {
                activePlaybackClientFD = nil
            } else if stateName == "recording" || stateName == "transcribing" {
                activePlaybackClientFD = nil
            }
        }

        let playbackAmplitude = SocketPlaybackAmplitudeParser.parse(event: dict)
        let presentationClient = fd.flatMap { clients[$0]?.presentationClient } ?? .unidentified
        let wasReplaced = fd.flatMap { clients[$0]?.wasReplaced } ?? false

        DispatchQueue.main.async { [weak self] in
            if dict["type"] as? String == "state", dict["state"] as? String == "recording" {
                if let id = dict["take_id"] as? String, dict["mode"] != nil {
                    self?.ownedCapturesAwaitingResult.insert(id)
                } else if dict["recording_jobs"] == nil {
                    self?.capturesAwaitingPresentationResult.insert(presentationClient)
                }
            }
            if dict["type"] as? String == "error",
               let captureFailure = dict["capture_failure"] as? String {
                self?.onCaptureFailure?(captureFailure)
                self?.capturesAwaitingPresentationResult.remove(presentationClient)
            }
            // Archive ordering is unrelated to capture success: Ask replies are never
            // "latest dictation". Require a capture from THIS client, not a global flag.
            if dict["type"] as? String == "transcription",
               let text = dict["text"] as? String,
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               (dict["take_id"] as? String).map({ self?.ownedCapturesAwaitingResult.remove($0) != nil })
                ?? (self?.capturesAwaitingPresentationResult.remove(presentationClient) != nil) {
                self?.onCaptureResolved?()
            }
            if dict["type"] as? String == "state", dict["state"] as? String == "idle",
               dict["source"] as? String == "recording" {
                self?.capturesAwaitingPresentationResult.remove(presentationClient)
            }
            self?.state.handleEvent(dict, playbackAmplitude: playbackAmplitude, fromReplacedDaemon: wasReplaced)
        }
    }

    #if VOICEBAR_QA
        private func routeQAProbe(_ type: String) {
            let probe: (() -> Void)? = switch type {
            case "qa_context_menu_probe": onQAContextMenuProbe
            case "qa_vertical_hit_probe": onQAVerticalHitProbe
            default: nil
            }
            guard let probe else { return }
            DispatchQueue.main.async { probe() }
        }
    #endif

    private func handleClientHello(_ payload: [String: Any], from fd: Int32?) {
        guard let fd, clients[fd] != nil else {
            return
        }

        let role = payload["role"] as? String
        let acceptsCommands = payload["accepts_commands"] as? Bool ?? false
        let pid = payload["pid"] as? Int ?? (payload["pid"] as? NSNumber)?.intValue

        if acceptsCommands {
            let readsPressRecorder = payload["press_recorder"] as? Int == 1
            DispatchQueue.main.async { [weak self] in self?.state.prepareForCommandOwner(readsPressRecorder: readsPressRecorder) }
            for otherFD in clients.keys where otherFD != fd {
                if clients[otherFD]?.acceptsCommands == true { clients[otherFD]?.wasReplaced = true }
                clients[otherFD]?.acceptsCommands = false
            }
            clients[fd]?.wasReplaced = false
        }

        clients[fd]?.role = role
        clients[fd]?.pid = pid
        clients[fd]?.acceptsCommands = acceptsCommands

        NSLog(
            "[VoiceBar] Client hello (fd: %d, role: %@, pid: %@, acceptsCommands: %@)",
            fd,
            role ?? "unknown",
            pid.map(String.init) ?? "unknown",
            acceptsCommands ? "true" : "false"
        )
        updateConnectionState()
    }

    // MARK: - Send to command client

    /// Send normal commands to the command-owning daemon. Stop/cancel also go
    /// to legacy direct MCP clients because a long-lived session may own the
    /// active playback process.
    /// Tests: the roles of clients whose hello the server has processed, read on the server queue. Commands
    /// route by these roles, and each client's socket is read independently, so a test must wait for every
    /// hello before it sends one (the stop-interrupt flake: a stop sent before the second playback client
    /// registered never reached it).
    /// Tests: every byte the server has read from any client so far, read on the server queue. A barrier for a test
    /// that must know one write was consumed before it sends the next.
    func bytesReadForTesting() -> Int {
        queue.sync { totalBytesRead }
    }

    func registeredClientRolesForTesting() -> [String] {
        queue.sync { clients.values.compactMap(\.role).sorted() }
    }

    func sendCommandToOwner(command: [String: Any]) {
        queue.async { [weak self] in
            self?.sendCommandToOwnerOnQueue(command: command)
        }
    }

    private func sendCommandToOwnerOnQueue(command: [String: Any], targetFD: Int32? = nil) {
        let commandName = command["cmd"] as? String

        guard let jsonData = try? JSONSerialization.data(withJSONObject: command),
              var jsonString = String(data: jsonData, encoding: .utf8)
        else { return }
        jsonString.append("\n")
        let bytes = Array(jsonString.utf8)

        let commandFDs = clients
            .filter(\.value.acceptsCommands)
            .map(\.key)
            .sorted()

        let isInterrupt = commandName == "stop" || commandName == "cancel"
        let legacyPlaybackFDs = isInterrupt
            ? clients.filter { $0.value.role == "mcp-server" }.map(\.key)
            : []
        let targetFDs: [Int32] = if let targetFD {
            [targetFD]
        } else if let takeID = command["take_id"] as? String,
                  isInterrupt || commandName == "dictation_delivered" {
            recordingJobClientFDs[takeID].map { [$0] } ?? []
        } else if isInterrupt {
            Array(Set(commandFDs + legacyPlaybackFDs)).sorted()
        } else if commandName == "seek",
                  let playbackFD = activePlaybackClientFD,
                  clients[playbackFD] != nil {
            [playbackFD]
        } else if commandName == "replay" || (commandName == "seek" && command["scope"] as? String == "readback"),
                  let playbackFD = lastPlaybackClientFD,
                  clients[playbackFD] != nil {
            [playbackFD]
        } else {
            Array(commandFDs.prefix(1))
        }

        if commandName == "record", let takeID = command["take_id"] as? String, let fd = targetFDs.first {
            // An immediate F5 release must reach this owner before the first mic-open snapshot arrives.
            recordingJobClientFDs[takeID] = fd
        }

        guard !targetFDs.isEmpty else {
            NSLog(
                // Only routing metadata is safe to log; commands can carry private selections.
                "[VoiceBar] No command client registered; dropping command type=%@ id=%@ bytes=%d",
                String(reflecting: commandName ?? "unknown"),
                String(reflecting: command["id"] as? String ?? "none"),
                jsonData.count
            )
            notifyCommandDeliveryFailed(command: command, reason: "VoiceLayer is starting")
            return
        }

        if isInterrupt, targetFDs.count > 1 {
            NSLog("[VoiceBar] Broadcasting interrupt to %d playback-capable clients", targetFDs.count)
        }

        var deadFDs: [Int32] = []
        var deliveredCount = 0
        for targetFD in targetFDs {
            var totalWritten = 0
            var transientRetryCount = 0
            var deliveryFailed = false
            while totalWritten < bytes.count {
                switch writeToClient(fd: targetFD, bytes: bytes, offset: totalWritten) {
                case let .wrote(count):
                    totalWritten += count
                    transientRetryCount = 0
                case .retry:
                    transientRetryCount += 1
                    if transientRetryCount >= 3 {
                        NSLog(
                            "[VoiceBar] Socket write stalled (fd: %d) after %d retries",
                            targetFD,
                            transientRetryCount
                        )
                        deadFDs.append(targetFD)
                        deliveryFailed = true
                        totalWritten = bytes.count
                    }
                case let .peerClosed(errnoCode):
                    NSLog("[VoiceBar] Socket peer closed during write (fd: %d, errno: %d)", targetFD, errnoCode)
                    deadFDs.append(targetFD)
                    deliveryFailed = true
                    totalWritten = bytes.count
                case let .failed(errnoCode):
                    NSLog("[VoiceBar] Socket write failed (fd: %d, errno: %d)", targetFD, errnoCode)
                    deadFDs.append(targetFD)
                    deliveryFailed = true
                    totalWritten = bytes.count
                }
            }
            if !deliveryFailed { deliveredCount += 1 }
        }
        // Clean up clients that failed on write
        for fd in deadFDs {
            clients[fd]?.source.cancel()
        }
        if deliveredCount == 0 {
            notifyCommandDeliveryFailed(command: command, reason: "VoiceLayer is reconnecting")
        } else if commandName == "stop", let id = command["take_id"] as? String {
            let sent = DispatchTime.now().uptimeNanoseconds
            DispatchQueue.main.async { [weak self] in self?.state.dictationStopSent(id, at: sent) }
        }
    }

    private func notifyCommandDeliveryFailed(command: [String: Any], reason: String) {
        DispatchQueue.main.async { [weak self] in
            self?.state.handleCommandDeliveryFailure(command, reason: reason)
        }
    }

    private func writeToClient(fd: Int32, bytes: [UInt8], offset: Int) -> SocketWriteResult {
        let result = bytes.withUnsafeBufferPointer { ptr in
            write(fd, ptr.baseAddress!.advanced(by: offset), bytes.count - offset)
        }
        let errnoCode = errno
        return classifySocketWriteResult(bytesWritten: result, errnoCode: errnoCode)
    }

    // MARK: - Client management

    private func removeClient(fd: Int32) {
        recordingJobClientFDs = recordingJobClientFDs.filter { $0.value != fd }
        if lastPlaybackClientFD == fd { lastPlaybackClientFD = nil }
        if activePlaybackClientFD == fd { activePlaybackClientFD = nil }
        clients.removeValue(forKey: fd)
        NSLog("[VoiceBar] Client removed (fd: %d, remaining: %d)", fd, clients.count)
        updateConnectionState()
    }

    private func updateConnectionState() {
        let hasCommandClient = clients.values.contains { $0.acceptsCommands }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            state.setConnectionStatus(hasCommandClient)
        }
    }

    // MARK: - Cleanup

    private func cleanup() {
        cleanupOnQueue()
        NSLog("[VoiceBar] Server stopped")
        updateConnectionState()
    }

    deinit {
        // AIDEV-NOTE: Do NOT use queue.sync here — deinit can fire on the
        // queue itself (e.g., from a cancel handler) causing a deadlock.
        // Direct cleanup is safe in deinit because no other code holds a
        // reference to self at this point.
        cleanupOnQueue()
    }

    private func cleanupOnQueue() {
        listenSource?.cancel()
        listenSource = nil

        for (_, entry) in clients {
            entry.source.cancel()
        }
        clients.removeAll()
        recordingJobClientFDs.removeAll()

        if listenFD >= 0 {
            // listenSource's cancelHandler already calls close(fd), but guard
            // against the case where listenSource was nil (never started).
            listenFD = -1
        }

        unlinkOwnedSocketPath()
    }

    private func unlinkOwnedSocketPath() {
        guard ownsSocketPath else { return }
        unlink(socketPath)
        ownsSocketPath = false
    }
}
