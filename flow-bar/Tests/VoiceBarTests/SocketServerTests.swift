import AppKit
import Darwin
import SwiftUI
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

final class SocketServerTests: XCTestCase {
    private var windows: [NSWindow] = []
    deinit {}

    func testCloneEngineBroadcastConnectReplayAndCorrelatedLocalAck() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        let event = CloneEngineSnapshot(state: .running, since: "2026-11-05T00:00:00Z",
            reason: "adopted_existing", pid: 123, startWithVoiceBar: true).payload
        fixture.server.publishCloneEngine(event)
        for fd in [fixture.legacyClient, fixture.commandClient] {
            let line = try XCTUnwrap(readLine(from: fd, timeout: 2))
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
            XCTAssertEqual(CloneEngineSnapshot(payload: payload)?.pid, 123)
        }
        let reconnect = try connectUnixSocket(path: fixture.directory.appendingPathComponent("voicelayer.sock").path)
        defer { close(reconnect) }
        XCTAssertTrue(try XCTUnwrap(readLine(from: reconnect, timeout: 2)).contains("clone_engine"))
        var commands: [[String: Any]] = []
        fixture.server.onCloneEngineCommand = { command in
            commands.append(command)
            return CloneEngineController.acknowledgement(command, reason: nil)
        }
        try writeLine(#"{"cmd":"clone_engine","action":"start","id":"engine-ack"}"#, to: reconnect)
        XCTAssertTrue(waitUntil(timeout: 2) { commands.count == 1 })
        let ack = try XCTUnwrap(readLine(from: reconnect, timeout: 2))
        XCTAssertTrue(ack.contains("engine-ack"))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.025), "App commands must never reach the MCP child")
        // A peer cannot spoof the app's authoritative lifecycle snapshot.
        try writeLine(#"{"type":"clone_engine","state":"failed"}"#, to: reconnect)
        _ = fixture.server.bytesReadForTesting()
        XCTAssertNil(fixture.state.cloneEngine)
    }

    func testOwnedDictationReceiptsAndCancelRouteOnlyToTheirProducingClient() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        fixture.server.sendCommandToOwner(command: ["cmd": "record", "take_id": "early-release"])
        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1)).contains("record"))
        fixture.server.sendCommandToOwner(command: ["cmd": "stop", "take_id": "early-release"])
        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1)).contains("stop"))
        XCTAssertNil(try readLine(from: fixture.legacyClient, timeout: 0.025))
        // The original daemon owns the queue before a later hello replaces the generic command owner.
        try writeLine(#"{"type":"state","state":"transcribing","mic_take_id":null,"recording_jobs":[{"take_id":"owned-take","kind":"live","phase":"processing"}]}"#, to: fixture.commandClient)
        XCTAssertTrue(waitUntil(timeout: 1) { fixture.state.processingTakeCount == 1 })
        try writeLine(#"{"type":"client_hello","role":"mcp-daemon","pid":111,"accepts_commands":true}"#, to: fixture.legacyClient)
        XCTAssertTrue(waitForRegisteredRoles(fixture.server, ["mcp-daemon", "mcp-daemon"]))
        for command in ["dictation_delivered", "cancel", "stop"] {
            fixture.server.sendCommandToOwner(command: ["cmd": command, "take_id": "owned-take", "delivery_id": "owned-take"])
            let line = try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1))
            XCTAssertTrue(line.contains(command))
            XCTAssertNil(try readLine(from: fixture.legacyClient, timeout: 0.025))
        }
        fixture.server.sendCommandToOwner(command: ["cmd": "cancel", "take_id": "unowned-take"])
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.025))
        XCTAssertNil(try readLine(from: fixture.legacyClient, timeout: 0.025))
    }

    func testQuitDrainWritesAckBeforeRequestingTermination() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        var events: [String] = []
        var policy = VoiceBarTerminationPolicy()
        fixture.server.onUpdateGateDrain = { request in
            policy.authorize(.controlledUpdate)
            events.append("authorized")
            return ["cmd": "update_gate_drain_ack", "id": request["id"]!]
        }
        fixture.server.onUpdateGateDrainReplySent = { request in
            XCTAssertTrue(Thread.isMainThread)
            XCTAssertEqual(request["action"] as? String, "quit")
            do {
                let line = try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 0.05))
                let ack = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
                XCTAssertEqual(ack["cmd"] as? String, "update_gate_drain_ack")
                XCTAssertEqual(ack["id"] as? String, "quit-order")
                events.append("ack-written")
            } catch { XCTFail("Termination requested before ACK was readable: \(error)") }
            events.append("termination-requested")
            XCTAssertEqual(policy.reply(enforcesSingleton: true, voiceBusy: true, gatePermitsQuit: false), .terminateNow,
                           "Ingress after authorization cannot rescind the acknowledged quit")
        }
        try writeLine("{\"type\":\"update_gate_drain\",\"action\":\"quit\",\"id\":\"quit-order\",\"pid\":\(getpid())}",
                      to: fixture.commandClient)
        XCTAssertTrue(waitUntil(timeout: 1) { events.contains("termination-requested") })
        XCTAssertEqual(events, ["authorized", "ack-written", "termination-requested"])
    }

    func testQuitDrainRequestsTerminationExactlyOnceWhenPeerGoneBeforeAck() throws {
        try assertQuitDrainFinishesAfterPeerFailure(disconnectBeforeReply: true)
    }

    func testQuitDrainRequestsTerminationExactlyOnceWhenAckWriteFails() throws {
        try assertQuitDrainFinishesAfterPeerFailure(disconnectBeforeReply: false)
    }

    private func assertQuitDrainFinishesAfterPeerFailure(disconnectBeforeReply: Bool) throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        // nil represents the process having accepted termination: no live policy can leak to a later Quit.
        var livePolicy: VoiceBarTerminationPolicy? = VoiceBarTerminationPolicy()
        var terminationRequests = 0
        var authorizations = 0
        fixture.server.onUpdateGateDrain = { request in
            livePolicy?.authorize(.controlledUpdate)
            authorizations += 1
            if disconnectBeforeReply {
                XCTAssertEqual(shutdown(fixture.commandClient, SHUT_RDWR), 0)
                XCTAssertTrue(waitForRegisteredRoles(fixture.server, ["mcp-server"]),
                              "Peer must be removed before returning the authorized reply")
            } else {
                // Leave the peer connected without reading: a reply beyond the Unix socket
                // buffer forces write(2) to fail with EAGAIN through the bounded retry path.
                XCTAssertEqual(fixture.server.registeredClientRolesForTesting(), ["mcp-daemon", "mcp-server"])
            }
            var reply: [String: Any] = ["cmd": "update_gate_drain_ack", "id": request["id"]!]
            if !disconnectBeforeReply { reply["padding"] = String(repeating: "x", count: 4 * 1024 * 1024) }
            return reply
        }
        fixture.server.onUpdateGateDrainReplySent = { _ in
            XCTAssertTrue(Thread.isMainThread)
            terminationRequests += 1
            XCTAssertEqual(livePolicy?.reply(enforcesSingleton: true, voiceBusy: true, gatePermitsQuit: false), .terminateNow)
            livePolicy = nil
        }
        try writeLine("{\"type\":\"update_gate_drain\",\"action\":\"quit\",\"id\":\"peer-failure\",\"pid\":\(getpid())}",
                      to: fixture.commandClient)
        XCTAssertTrue(waitUntil(timeout: 1) { terminationRequests == 1 })
        XCTAssertTrue(waitForRegisteredRoles(fixture.server, ["mcp-server"]))
        _ = fixture.server.bytesReadForTesting()
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        XCTAssertEqual(authorizations, 1)
        XCTAssertEqual(terminationRequests, 1)
        XCTAssertNil(livePolicy, "No running app may retain a committed quit for a later menu or singleton Quit")
    }

    func testDrainUsesOSPeerPIDAndRepliesOnlyToTheSingleDaemonOwner() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        var calls = 0
        fixture.server.onUpdateGateDrain = { request in
            calls += 1
            return ["cmd": "update_gate_drain_ack", "id": request["id"]!]
        }
        func send(_ pid: Int32, to fd: Int32) throws {
            try writeLine("{\"type\":\"update_gate_drain\",\"id\":\"synthetic\",\"pid\":\(pid)}", to: fd)
        }
        try send(getpid() + 1, to: fixture.commandClient)
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.05))
        try send(getpid(), to: fixture.legacyClient)
        XCTAssertNil(try readLine(from: fixture.legacyClient, timeout: 0.05))
        XCTAssertEqual(calls, 0)
        try send(getpid(), to: fixture.commandClient)
        XCTAssertTrue(waitUntil(timeout: 1) { calls == 1 })
        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1)).contains("update_gate_drain_ack"))
        XCTAssertEqual(calls, 1)
        try writeLine(#"{"type":"client_hello","role":"mcp-daemon","pid":111,"accepts_commands":true}"#, to: fixture.legacyClient)
        try send(getpid(), to: fixture.commandClient)
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.05))
        XCTAssertEqual(calls, 1, "competing command owners must remain UNKNOWN")
    }

    func testPRIV1DroppedSpeakTextLogsOnlyMetadata() throws {
        let server = SocketServer(state: VoiceState())
        let canary = "CANARY-TXT-\(UUID().uuidString)"
        let home = "CANARY-HOME-\(UUID().uuidString)"
        let command: [String: Any] = ["cmd": "speak_text", "id": "priv1-command",
                                      "text": canary, "transcript": canary,
                                      "selection": "/Users/\(home)/recordings/audio.wav"]
        let bytes = try JSONSerialization.data(withJSONObject: command).count
        let output = try captureSocketStderr {
            server.sendCommandToOwner(command: command)
            _ = server.bytesReadForTesting() // Drain the server queue before reading its log.
        }
        XCTAssertTrue(output.contains("speak_text"), output)
        XCTAssertTrue(output.contains("priv1-command"), output)
        XCTAssertTrue(output.contains("bytes=\(bytes)"), output)
        XCTAssertFalse(output.contains(canary), output)
        XCTAssertFalse(output.contains(home), output)
    }

    func testPRIV1BadJSONLogsByteCountWithoutPayload() throws {
        let server = SocketServer(state: VoiceState())
        let canary = "CANARY-TXT-\(UUID().uuidString)"
        let line = "{\"type\":\"transcription\",\"text\":\"\(canary)\""
        let output = try captureSocketStderr { server.parseLine(line) }
        XCTAssertTrue(output.contains("Bad JSON"), output)
        XCTAssertTrue(output.contains("bytes=\(line.utf8.count)"), output)
        XCTAssertFalse(output.contains(canary), output)
    }

    func testSpeakSelectionSendsRawTextAsSpeakTextNDJSONToDaemonOnly() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        let selection = "  **שלום**\n```swift\nprint(\"hi\")\n```  "
        fixture.state.selectionTextCaptureHandler = { $0(.completed(selection)) }
        fixture.state.sendCommand = { fixture.server.sendCommandToOwner(command: $0) }
        fixture.state.speakSelection()
        let line = try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1))
        var command = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: String])
        let requestID = try XCTUnwrap(command.removeValue(forKey: "id"))
        XCTAssertNotNil(UUID(uuidString: requestID), "Selection acks must correlate to this exact request")
        XCTAssertEqual(command, ["cmd": "speak_text", "text": selection, "profile": "auto",
                                 "format": "markdown", "source": "selection",
                                 "text_hash": "faa53a985af19b9b92d489bb22b001a75ae497c3889e4b907def95b60aeb1d41"])
        XCTAssertNil(try readLine(from: fixture.legacyClient, timeout: 0.1))
    }

    func testQueueAdmissionSocketBoundary() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        fixture.state.sendCommand = { fixture.server.sendCommandToOwner(command: $0) }
        var wire: [String] = []
        func press(_ text: String, command: String?, note: String = "Already queued") throws -> String? {
            fixture.state.selectionTextCaptureHandler = { $0(.completed(text)) }
            fixture.state.speakSelection()
            let line = try readLine(from: fixture.commandClient, timeout: command == nil ? 0.01 : 1)
            if let line {
                wire.append(line)
                let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
                XCTAssertEqual(payload["cmd"] as? String, command)
                return payload["id"] as? String
            }
            XCTAssertNil(command)
            XCTAssertEqual(fixture.state.selectionFeedbackNote, note)
            return nil
        }
        // Etan, 2026-11-08: Next is the button's job; the same text as the read is "Already reading this".
        func next() throws {
            fixture.state.skipToNextRead()
            let line = try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1))
            wire.append(line)
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
            XCTAssertEqual(payload["cmd"] as? String, "read_next")
        }
        let a = try XCTUnwrap(press("Alpha", command: "speak_text"))
        fixture.state.handleEvent(["type": "state", "state": "speaking", "text": "Alpha", "request_id": a,
                                  "long_read": ["id": "read-A", "preparing": false]])
        let b = try XCTUnwrap(press("Bravo", command: "speak_text"))
        let c = try XCTUnwrap(press("Charlie", command: "speak_text"))
        fixture.state.handleEvent(["type": "read_queue", "count": 2, "current_request_id": a])
        for text in ["Charlie", "* [ ] Bravo", "2. Charlie"] { _ = try press(text, command: nil) }
        _ = try press("1. Alpha", command: nil, note: "Already reading this")
        try next()
        fixture.state.handleEvent(["type": "state", "state": "speaking", "text": "Bravo", "request_id": b,
                                  "long_read": ["id": "read-B", "preparing": false]])
        fixture.state.handleEvent(["type": "read_queue", "count": 1, "current_request_id": b])
        _ = try press("2. Charlie", command: nil)
        _ = try press("- [x] Bravo", command: nil, note: "Already reading this")
        try next()
        fixture.state.handleEvent(["type": "state", "state": "speaking", "text": "Charlie", "request_id": c,
                                  "long_read": ["id": "read-C", "preparing": false]])
        fixture.state.handleEvent(["type": "read_queue", "count": 0, "current_request_id": c])
        XCTAssertEqual(fixture.state.readQueueCount, 0)
        if let path = ProcessInfo.processInfo.environment["VOICELAYER_ADMISSION_WIRE"] {
            try wire.joined(separator: "\n").write(toFile: path, atomically: true, encoding: .utf8)
        }
    }

    func testUnstartedServerDeinitDoesNotUnlinkSocketPathItDoesNotOwn() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        FileManager.default.createFile(atPath: socketURL.path, contents: Data("owned by another server".utf8))

        weak var releasedServer: SocketServer?
        do {
            let server = SocketServer(state: VoiceState(), socketPath: socketURL.path)
            releasedServer = server
        }

        XCTAssertNil(releasedServer)
        XCTAssertTrue(FileManager.default.fileExists(atPath: socketURL.path))
    }

    func testControlStartRecordingRoutesToControlHandler() {
        let expectation = expectation(description: "control command routed")
        let server = SocketServer(state: VoiceState())
        server.onControlCommand = { command in
            XCTAssertTrue(Thread.isMainThread)
            XCTAssertEqual(command, .startRecording)
            expectation.fulfill()
        }

        server.parseLine(#"{"type":"control","command":"start-recording"}"#)

        wait(for: [expectation], timeout: 1)
    }

    func testControlUnknownCommandDoesNotRouteToControlHandler() {
        let expectation = expectation(description: "unknown control command ignored")
        expectation.isInverted = true
        let server = SocketServer(state: VoiceState())
        server.onControlCommand = { _ in
            expectation.fulfill()
        }

        server.parseLine(#"{"type":"control","command":"unknown-command"}"#)

        wait(for: [expectation], timeout: 0.2)
    }

    func testQAContextMenuProbeRoutesOnlyWhenExplicitlyInstalled() {
        let expectation = expectation(description: "QA context-menu probe routed")
        let server = SocketServer(state: VoiceState())
        server.onQAContextMenuProbe = {
            XCTAssertTrue(Thread.isMainThread)
            expectation.fulfill()
        }

        server.parseLine(#"{"type":"qa_context_menu_probe"}"#)

        wait(for: [expectation], timeout: 1)
    }

    func testQAVerticalHitProbeRoutesIndependentlyFromTheContextMenuProbe() {
        let verticalExpectation = expectation(description: "QA vertical-hit probe routed")
        let contextExpectation = expectation(description: "QA context-menu probe not routed")
        contextExpectation.isInverted = true
        let server = SocketServer(state: VoiceState())
        server.onQAVerticalHitProbe = {
            XCTAssertTrue(Thread.isMainThread)
            verticalExpectation.fulfill()
        }
        server.onQAContextMenuProbe = {
            contextExpectation.fulfill()
        }

        server.parseLine(#"{"type":"qa_vertical_hit_probe"}"#)

        wait(for: [verticalExpectation, contextExpectation], timeout: 0.2)
    }

    func testStateEventsStillRouteToVoiceState() {
        let state = VoiceState()
        let expectation = expectation(description: "state event routed")
        state.onModeChange = { mode in
            if mode == .recording {
                expectation.fulfill()
            }
        }
        let server = SocketServer(state: state)

        server.parseLine(#"{"type":"state","state":"recording"}"#)

        wait(for: [expectation], timeout: 1)
        XCTAssertEqual(state.mode, .recording)
    }

    func testBrokenMicCaptureFailureRoutesToDaemonControllerCallbackAndVoiceState() {
        let state = VoiceState()
        let expectation = expectation(description: "capture failure routed")
        let server = SocketServer(state: state)
        server.onCaptureFailure = { failureType in
            XCTAssertTrue(Thread.isMainThread)
            XCTAssertEqual(failureType, "broken-mic")
            expectation.fulfill()
        }

        server.parseLine(
            #"{"type":"error","message":"Microphone returned silence","recoverable":true,"show_during_bar_recording":true,"capture_failure":"broken-mic"}"#
        )

        wait(for: [expectation], timeout: 1)
        XCTAssertEqual(state.mode, .error)
        XCTAssertEqual(state.errorMessage, "Microphone returned silence")
    }

    func testMicrophoneRecoveryIsPerClientAndIgnoresArchiveOrdering() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        var resolved = 0
        fixture.server.onCaptureResolved = { resolved += 1 }
        try writeLine(#"{"type":"state","state":"recording","bar_owned":false}"#, to: fixture.commandClient)
        XCTAssertTrue(waitForMode(fixture.state, mode: .recording, timeout: 1))
        try writeLine(#"{"type":"transcription","text":"Synthetic other-client archive","recording_is_latest":true}"#, to: fixture.legacyClient)
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(resolved, 0, "Another client's archive must not clear this capture")
        try writeLine(#"{"type":"transcription","text":"Synthetic Ask reply","recording_is_latest":false}"#, to: fixture.commandClient)
        XCTAssertTrue(waitForCondition(timeout: 1) { resolved == 1 })
    }

    func testMicrophoneCaptureReceiptSurvivesSamePIDReconnectWithOrWithoutPeer() throws {
        for keepPeer in [false, true] {
            let directory = URL(fileURLWithPath: "/tmp/h11-" + String(UUID().uuidString.prefix(8)))
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: directory) }
            let state = VoiceState()
            let server = SocketServer(state: state, socketPath: directory.appendingPathComponent("v.sock").path, bindAllowed: { true })
            server.start()
            defer { server.stop() }
            let path = directory.appendingPathComponent("v.sock").path
            XCTAssertTrue(waitForSocket(at: path))
            var capture = try connectUnixSocket(path: path)
            defer { if capture >= 0 { close(capture) } }
            let peer = keepPeer ? try connectUnixSocket(path: path) : -1
            defer { if peer >= 0 { close(peer) } }
            try writeLine(#"{"type":"client_hello","role":"capture","pid":424201,"accepts_commands":false}"#, to: capture)
            XCTAssertTrue(waitForRegisteredRoles(server, ["capture"]))
            try writeLine(#"{"type":"state","state":"recording","bar_owned":true}"#, to: capture)
            XCTAssertTrue(waitForMode(state, mode: .recording, timeout: 1))
            shutdown(capture, SHUT_RDWR); close(capture); capture = -1
            XCTAssertTrue(waitForCondition(timeout: 1) { !server.registeredClientRolesForTesting().contains("capture") })
            capture = try connectUnixSocket(path: path)
            try writeLine(#"{"type":"client_hello","role":"capture-again","pid":424201,"accepts_commands":false}"#, to: capture)
            XCTAssertTrue(waitForRegisteredRoles(server, ["capture-again"]))
            var resolved = 0
            server.onCaptureResolved = { resolved += 1 }
            try writeLine(#"{"type":"transcription","text":"Synthetic reconnect Ask reply","recording_is_latest":false}"#, to: capture)
            XCTAssertTrue(waitForCondition(timeout: 1) { resolved == 1 }, "keepPeer=\(keepPeer)")
        }
    }

    func testCommandsAreSentOnlyToClientHelloCommandOwner() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        let server = SocketServer(state: VoiceState(), socketPath: socketURL.path)
        server.start()
        defer { server.stop() }

        XCTAssertTrue(waitForSocket(at: socketURL.path))

        let passiveClient = try connectUnixSocket(path: socketURL.path)
        let commandClient = try connectUnixSocket(path: socketURL.path)
        defer {
            close(passiveClient)
            close(commandClient)
        }

        try writeLine(
            #"{"type":"client_hello","role":"mcp-server","pid":111,"accepts_commands":false}"#,
            to: passiveClient
        )
        try writeLine(
            #"{"type":"client_hello","role":"mcp-daemon","pid":222,"accepts_commands":true}"#,
            to: commandClient
        )

        XCTAssertTrue(waitForRegisteredRoles(server, ["mcp-daemon", "mcp-server"]))
        server.sendCommandToOwner(command: ["cmd": "record"])

        let commandLine = try readLine(from: commandClient, timeout: 1)
        XCTAssertNotNil(commandLine)
        XCTAssertTrue(commandLine?.contains(#""cmd":"record""#) == true || commandLine?.contains(#""record""#) == true)
        XCTAssertNil(try readLine(from: passiveClient, timeout: 0.2))
    }

    func testSeekTargetsActivePassivePlaybackOwnerThenFallsBackAfterIdle() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        try writeLine(#"{"type":"state","state":"speaking","text":"Legacy speech"}"#, to: fixture.legacyClient)
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 5))
        fixture.server.sendCommandToOwner(command: ["cmd": "seek", "offset_ms": 250])
        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 1)).contains(#""cmd":"seek""#))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.1))
        try writeLine(#"{"type":"state","state":"idle","source":"playback"}"#, to: fixture.legacyClient)
        XCTAssertTrue(waitForMode(fixture.state, mode: .idle, timeout: 5))
        fixture.server.sendCommandToOwner(command: ["cmd": "seek", "offset_ms": 250])
        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1)).contains(#""cmd":"seek""#))
        XCTAssertNil(try readLine(from: fixture.legacyClient, timeout: 0.1))
        fixture.server.sendCommandToOwner(command: ["cmd": "seek", "scope": "readback", "readback_id": "legacy", "offset_ms": 250])
        let readback = try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 1))
        XCTAssertTrue(readback.contains(#""scope":"readback""#))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.1))
    }

    func testStopInterruptReachesLegacyPlaybackClientAndCommandOwner() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }

        fixture.server.sendCommandToOwner(command: ["cmd": "stop"])

        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 5)).contains(#""cmd":"stop""#))
        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 5)).contains(#""cmd":"stop""#))
    }

    func testStopInterruptReachesEveryPlaybackClientWhenLatestSpeakingOwnerOverlapsAnEarlierOwner() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        let state = VoiceState()
        let server = SocketServer(state: state, socketPath: socketURL.path)
        server.start()
        defer { server.stop() }
        XCTAssertTrue(waitForSocket(at: socketURL.path))

        let earlierPlaybackClient = try connectUnixSocket(path: socketURL.path)
        let latestPlaybackClient = try connectUnixSocket(path: socketURL.path)
        let commandClient = try connectUnixSocket(path: socketURL.path)
        defer {
            close(earlierPlaybackClient)
            close(latestPlaybackClient)
            close(commandClient)
        }

        try writeLine(
            #"{"type":"client_hello","role":"mcp-server","pid":111,"accepts_commands":false}"#,
            to: earlierPlaybackClient
        )
        try writeLine(
            #"{"type":"client_hello","role":"mcp-server","pid":222,"accepts_commands":false}"#,
            to: latestPlaybackClient
        )
        try writeLine(
            #"{"type":"client_hello","role":"mcp-daemon","pid":333,"accepts_commands":true}"#,
            to: commandClient
        )
        try writeLine(
            #"{"type":"state","state":"speaking","text":"Earlier overlapping playback"}"#,
            to: earlierPlaybackClient
        )
        try writeLine(
            #"{"type":"state","state":"speaking","text":"Latest visible playback"}"#,
            to: latestPlaybackClient
        )
        XCTAssertTrue(waitForMode(state, mode: .speaking, timeout: 5))
        // The stop routes by registered role; both playback clients' hellos must be in first (CI #164:
        // 5.3 s when the second one hadn't registered yet and never got the stop).
        XCTAssertTrue(waitForRegisteredRoles(server, ["mcp-daemon", "mcp-server", "mcp-server"]))

        server.sendCommandToOwner(command: ["cmd": "stop"])

        XCTAssertTrue(
            try XCTUnwrap(readLine(from: earlierPlaybackClient, timeout: 5)).contains(#""cmd":"stop""#)
        )
        XCTAssertTrue(
            try XCTUnwrap(readLine(from: latestPlaybackClient, timeout: 5)).contains(#""cmd":"stop""#)
        )
        XCTAssertTrue(try XCTUnwrap(readLine(from: commandClient, timeout: 5)).contains(#""cmd":"stop""#))
    }

    @MainActor
    func testReplayAfterFinishedPlaybackRoutesToTheClientThatOwnedTheLastSpeak() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }

        try writeLine(
            #"{"type":"state","state":"speaking","text":"Replay survives playback idle"}"#,
            to: fixture.legacyClient
        )
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 1))
        try writeLine(
            #"{"type":"state","state":"idle","source":"playback"}"#,
            to: fixture.legacyClient
        )
        XCTAssertTrue(waitForMode(fixture.state, mode: .idle, timeout: 1))

        fixture.server.sendCommandToOwner(command: ["cmd": "replay", "id": "finished-replay"])

        let replay = try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 1))
        XCTAssertTrue(replay.contains(#""cmd":"replay""#))
        XCTAssertTrue(replay.contains(#""id":"finished-replay""#))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.2))
    }

    @MainActor
    func testUnregisteredAskGateCannotStrandHistoryBusy() {
        let state = VoiceState()
        state.historyPlayback = SettingsAudioPlayback(start: { _ in true }, stop: {})
        let server = SocketServer(state: state)
        server.parseLine(#"{"type":"history_playback_gate","id":"missing-owner","busy":true}"#)
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        XCTAssertFalse(state.historyPlayback.isVoiceBusy)
    }

    @MainActor
    func testAskGateStopsNotchHistoryBeforeAcknowledgingItsExactClient() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        let url = URL(fileURLWithPath: "/tmp/synthetic-history.wav")
        let askClient = fixture.legacyClient
        var events: [String] = []
        fixture.state.historyPlayback = SettingsAudioPlayback(start: { _ in
            events.append("start")
            return true
        }, stop: {
            // If ACK has already been dispatched, it can arrive here while the main actor is still stopping.
            do {
                XCTAssertNil(try readLine(from: askClient, timeout: 0.1))
            } catch {
                XCTFail("Could not check for an early ready ACK: \(error)")
            }
            events.append("stop")
        })
        let bar = BarView(state: fixture.state, commandRouter: VoiceBarCommandRouter(voiceState: fixture.state),
                          onOpenSettings: {}, onOpenHistory: {})
        let player = try XCTUnwrap(bar.historyDetailActions.playback)
        XCTAssertTrue(player === fixture.state.historyPlayback)
        let owner = UUID()
        player.toggle([url], owner: owner)
        XCTAssertEqual(events, ["start"])
        try writeLine(
            #"{"type":"client_hello","role":"mcp-server","pid":\#(ProcessInfo.processInfo.processIdentifier),"accepts_commands":false}"#,
            to: askClient
        )
        try writeLine(#"{"type":"history_playback_gate","id":"ask-synthetic","busy":true}"#, to: askClient)
        XCTAssertTrue(waitUntil(timeout: 2) { player.isVoiceBusy })
        let receipt = try XCTUnwrap(readLine(from: askClient, timeout: 2))
        XCTAssertEqual(events, ["start", "stop"])
        XCTAssertNil(player.playingURL)
        XCTAssertTrue(receipt.contains(#""cmd":"history_playback_ready""#))
        XCTAssertTrue(receipt.contains(#""id":"ask-synthetic""#))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.1))

        player.toggle([url], owner: owner)
        XCTAssertNil(player.playingURL)
        XCTAssertEqual(events, ["start", "stop"], "Play is refused until Ask releases the gate")
        XCTAssertEqual(
            fixture.state.playbackElapsedMilliseconds(),
            0,
            "History never starts a synthetic teleprompter clock"
        )

        try writeLine(#"{"type":"history_playback_gate","id":"ask-synthetic","busy":false}"#, to: askClient)
        XCTAssertTrue(waitUntil(timeout: 2) { !player.isVoiceBusy })
        let release = try XCTUnwrap(readLine(from: askClient, timeout: 2))
        XCTAssertTrue(release.contains(#""cmd":"history_playback_ready""#))
        player.toggle([url], owner: owner)
        XCTAssertEqual(player.playingURL, url)
        XCTAssertEqual(events, ["start", "stop", "start"])
    }

    @MainActor
    func testReplayDuringVoiceAskRoutesOnlyToTheActivePlaybackOwner() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }

        try writeLine(
            #"{"type":"state","state":"speaking","text":"Question playback remains blocking"}"#,
            to: fixture.legacyClient
        )
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 1))

        fixture.server.sendCommandToOwner(command: ["cmd": "replay", "id": "active-replay"])

        let replay = try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 1))
        XCTAssertTrue(replay.contains(#""cmd":"replay""#))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.2))
    }

    @MainActor
    func testRealSpeakingStopButtonInterruptsPlaybackOwnerThroughSocketThenReachesIdle() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        fixture.state.sendCommand = { fixture.server.sendCommandToOwner(command: $0) }

        try writeLine(
            #"{"type":"state","state":"speaking","text":"Zorb runs supabase cmuxlayer golems and BrainLayer"}"#,
            to: fixture.legacyClient
        )
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 1))

        let router = VoiceBarCommandRouter(voiceState: fixture.state)
        let host = NSHostingView(rootView: BarView(
            state: fixture.state,
            commandRouter: router,
            onOpenSettings: {},
            onOpenHistory: {}
        ))
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        presentOffscreenForInteraction(window)
        windows.append(window)
        host.layoutSubtreeIfNeeded()

        let legacyStop = try clickSpeakingStop(
            host,
            in: window,
            playbackClient: fixture.legacyClient
        )

        XCTAssertTrue(legacyStop.contains(#""cmd":"stop""#))
        let stopPayload = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(legacyStop.utf8)) as? [String: Any]
        )
        XCTAssertNotNil(stopPayload["playback_elapsed_ms"] as? Int)
        XCTAssertTrue(
            try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1)).contains(#""cmd":"stop""#)
        )
        try writeLine(#"{"type":"state","state":"idle","source":"playback"}"#, to: fixture.legacyClient)
        XCTAssertTrue(waitForMode(fixture.state, mode: .idle, timeout: 1))
    }

    @MainActor
    func testRealSpeakingReplayButtonRoutesAtomicReplayToPlaybackOwner() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        fixture.state.sendCommand = { fixture.server.sendCommandToOwner(command: $0) }

        try writeLine(
            #"{"type":"state","state":"speaking","text":"Replay the active teleprompter output"}"#,
            to: fixture.legacyClient
        )
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 1))

        let router = VoiceBarCommandRouter(voiceState: fixture.state)
        let host = NSHostingView(rootView: BarView(
            state: fixture.state,
            commandRouter: router,
            onOpenSettings: {},
            onOpenHistory: {}
        ))
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(
            contentRect: host.frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.contentView = host
        presentOffscreenForInteraction(window)
        windows.append(window)
        host.layoutSubtreeIfNeeded()

        // 2.3 U5: Stop left the lower row, which re-centred Replay; find it by its native tooltip view and click its
        // centre in window coordinates (`click` takes window points; the hosting view is flipped).
        func subviews(_ view: NSView) -> [NSView] { view.subviews + view.subviews.flatMap(subviews) }
        let replay = try XCTUnwrap(subviews(host).first { $0.toolTip == "Replay" && !$0.visibleRect.isEmpty })
        try click(host, at: replay.convert(NSPoint(x: replay.bounds.midX, y: replay.bounds.midY), to: nil), in: window)

        let replayCommand = try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 1))
        XCTAssertTrue(replayCommand.contains(#""cmd":"replay""#))
        XCTAssertTrue(replayCommand.contains(#""id":"#))
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.2))
    }

    @MainActor
    func testRapidActiveReplayForwardsOnlyReplayIntentsToPlaybackOwner() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        fixture.state.sendCommand = { fixture.server.sendCommandToOwner(command: $0) }
        try writeLine(
            #"{"type":"state","state":"speaking","text":"Rapid replay must not echo"}"#,
            to: fixture.legacyClient
        )
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 1))

        let router = VoiceBarCommandRouter(voiceState: fixture.state)
        router.handleReplay()
        router.handleReplay()

        // Wait for the two replays themselves (a loaded runner can take far longer than
        // 200 ms); only the "no third line" check is a short negative window.
        let replays = try readLines(from: fixture.legacyClient, count: 2, timeout: 5)
        XCTAssertEqual(replays.count, 2)
        XCTAssertEqual(try readLines(from: fixture.legacyClient, count: 1, timeout: 0.2), [])
        XCTAssertTrue(replays.allSatisfy { $0.contains(#""cmd":"replay""#) })
        XCTAssertTrue(replays.allSatisfy { !$0.contains(#""cmd":"stop""#) })
        XCTAssertNil(try readLine(from: fixture.commandClient, timeout: 0.2))
    }

    @MainActor
    func testF18AndEscapeEventsDriveProductionDispatcherToPlaybackStopAndIdle() throws {
        let fixture = try makeConnectedServerFixture()
        defer { fixture.cleanup() }
        fixture.state.sendCommand = { fixture.server.sendCommandToOwner(command: $0) }
        let router = VoiceBarCommandRouter(voiceState: fixture.state)
        var f18DownCount = 0

        let f18 = hotkeyAction(
            type: .keyDown,
            keycode: 79,
            flags: [],
            autorepeat: 0,
            targetKeycodes: HotkeyManager.defaultTargetKeycodes,
            useModifierMode: false
        )
        dispatchHotkeyAction(f18, onKeyDown: { f18DownCount += 1 }, onCancel: { router.handleEscape() })
        XCTAssertTrue(waitForCondition(timeout: 1) { f18DownCount == 1 })

        try writeLine(#"{"type":"state","state":"speaking","text":"Zorb"}"#, to: fixture.legacyClient)
        XCTAssertTrue(waitForMode(fixture.state, mode: .speaking, timeout: 1))
        let escape = hotkeyAction(
            type: .keyDown,
            keycode: 53,
            flags: [],
            autorepeat: 0,
            targetKeycodes: HotkeyManager.defaultTargetKeycodes,
            useModifierMode: false,
            cancellationIsActive: router.shouldHandleEscape
        )
        dispatchHotkeyAction(escape, onKeyDown: {}, onCancel: { router.handleEscape() })
        XCTAssertTrue(waitForCondition(timeout: 1) {
            fixture.state.mode == .speaking
        })
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))

        XCTAssertTrue(try XCTUnwrap(readLine(from: fixture.legacyClient, timeout: 1)).contains(#""cmd":"stop""#))
        XCTAssertTrue(
            try XCTUnwrap(readLine(from: fixture.commandClient, timeout: 1)).contains(#""cmd":"stop""#)
        )
        try writeLine(#"{"type":"state","state":"idle","source":"playback"}"#, to: fixture.legacyClient)
        XCTAssertTrue(waitForMode(fixture.state, mode: .idle, timeout: 1))
    }

    func testPassiveClientDoesNotMarkVoiceBarConnectedUntilCommandOwnerRegisters() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        let state = VoiceState()
        let server = SocketServer(state: state, socketPath: socketURL.path)
        server.start()
        defer { server.stop() }

        XCTAssertTrue(waitForSocket(at: socketURL.path))

        let passiveClient = try connectUnixSocket(path: socketURL.path)
        let commandClient = try connectUnixSocket(path: socketURL.path)
        defer {
            close(passiveClient)
            close(commandClient)
        }

        try writeLine(
            #"{"type":"client_hello","role":"mcp-server","pid":111,"accepts_commands":false}"#,
            to: passiveClient
        )
        XCTAssertFalse(waitForConnectionStatus(state, connected: true, timeout: 0.2))
        XCTAssertFalse(state.isConnected)

        try writeLine(
            #"{"type":"client_hello","role":"mcp-daemon","pid":222,"accepts_commands":true}"#,
            to: commandClient
        )
        XCTAssertTrue(waitForConnectionStatus(state, connected: true, timeout: 1))
    }

    func testNoCommandOwnerRejectsPendingRecordIntent() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        let state = VoiceState()
        let server = SocketServer(state: state, socketPath: socketURL.path)
        state.sendCommand = { command in
            server.sendCommandToOwner(command: command)
        }
        server.start()
        defer { server.stop() }

        XCTAssertTrue(waitForSocket(at: socketURL.path))

        state.record(pressToTalk: true)

        XCTAssertTrue(waitForMode(state, mode: .error, timeout: 1))
        XCTAssertNil(state.pendingIntent)
        XCTAssertEqual(state.hotkeyPhase, .idle)
        XCTAssertEqual(state.errorMessage, "VoiceLayer is starting")
    }

    func testTheDaemonsHelloSaysWhetherItReadsVoiceBarsRecorder() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(String(UUID().uuidString.prefix(8)))
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let socketURL = directory.appendingPathComponent("v.sock")
        let state = VoiceState(), server = SocketServer(state: state, socketPath: socketURL.path)
        server.start()
        defer { server.stop() }
        XCTAssertTrue(waitForSocket(at: socketURL.path))
        let daemon = try connectUnixSocket(path: socketURL.path)
        try writeLine(#"{"type":"client_hello","role":"mcp-daemon","pid":222,"accepts_commands":true,"press_recorder":1}"#, to: daemon)
        XCTAssertTrue(waitForConnectionStatus(state, connected: true, timeout: 1))
        XCTAssertTrue(state.readsPressRecorder)
        close(daemon)
        XCTAssertTrue(waitForConnectionStatus(state, connected: false, timeout: 1))
        XCTAssertFalse(state.readsPressRecorder)
    }

    /// UXP-1: the daemon's `vocab_list` reply is over 8 KiB and carries the bundled rows' Hebrew variants, so a
    /// socket read can end inside a multi-byte character. Each read chunk used to be decoded on its own, a split
    /// chunk decoded to nil and was dropped, and the reply arrived as "Bad JSON" — Settings read "Included terms (0)".
    func testALineSplitInsideAMultiByteCharacterAcrossTwoReadsStillArrives() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        let state = VoiceState()
        let server = SocketServer(state: state, socketPath: socketURL.path)
        server.start()
        defer { server.stop() }

        XCTAssertTrue(waitForSocket(at: socketURL.path))
        let daemon = try connectUnixSocket(path: socketURL.path)
        defer { close(daemon) }
        try writeLine(
            #"{"type":"client_hello","role":"mcp-daemon","pid":222,"accepts_commands":true}"#,
            to: daemon
        )
        XCTAssertTrue(waitForConnectionStatus(state, connected: true, timeout: 1))
        XCTAssertFalse(state.readsPressRecorder, "this hello does not offer it")

        // Synthetic rows only. "אבג" is three 2-byte characters; the split lands inside the first one.
        let reply = #"{"type":"vocab_list","entries":[],"display_entries":["#
            + #"{"row_id":"bundled:Synthterm","source":"bundled","canonical":"Synthterm","variants":["אבג"]}]}"#
            + "\n"
        let bytes = Array(reply.utf8)
        let hebrewStart = try XCTUnwrap(bytes.firstIndex(of: 0xD7))
        let split = hebrewStart + 1
        // Barrier (r2): the second half is written only after the server has read the first, so the two writes
        // can never coalesce into one read, however slow the runner.
        let readBefore = server.bytesReadForTesting()
        try writeBytes(Array(bytes[..<split]), to: daemon)
        XCTAssertTrue(
            waitUntil(timeout: 2) { server.bytesReadForTesting() == readBefore + split },
            "the server never consumed the first half on its own"
        )
        try writeBytes(Array(bytes[split...]), to: daemon)

        let deadline = Date().addingTimeInterval(2)
        while Date() < deadline, state.transcriptionVocabularyDisplayEntries == nil {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
        }
        let rows = try XCTUnwrap(
            state.transcriptionVocabularyDisplayEntries,
            "the vocab_list reply split inside a multi-byte character never reached VoiceState"
        )
        XCTAssertEqual(rows.map(\.rowID), ["bundled:Synthterm"])
        XCTAssertEqual(rows.first?.entry.variants, ["אבג"])
    }

    /// UXP-1 r2 (RXF3 Medium): a peer that never sends a newline may not grow VoiceBar's memory or hold up the
    /// shared server queue. Past the cap its connection is closed; every other client keeps flowing.
    func testAnOverCapLineClosesOnlyItsOwnClientAndALineAtTheCapStillArrives() throws {
        let directory = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let cap = 64 * 1024
        let socketURL = directory.appendingPathComponent("voicelayer.sock")
        let state = VoiceState()
        let server = SocketServer(state: state, socketPath: socketURL.path, maxLineBytes: cap)
        server.start()
        defer { server.stop() }

        XCTAssertTrue(waitForSocket(at: socketURL.path))
        let flooder = try connectUnixSocket(path: socketURL.path)
        let daemon = try connectUnixSocket(path: socketURL.path)
        defer {
            close(flooder)
            close(daemon)
        }
        try writeLine(#"{"type":"client_hello","role":"mcp-server","pid":111,"accepts_commands":false}"#, to: flooder)
        try writeLine(#"{"type":"client_hello","role":"mcp-daemon","pid":222,"accepts_commands":true}"#, to: daemon)
        XCTAssertTrue(waitForRegisteredRoles(server, ["mcp-daemon", "mcp-server"]))

        try writeBytes(Array(repeating: 0x61, count: cap + 1), to: flooder)

        XCTAssertTrue(waitForPeerClose(flooder, timeout: 2), "the over-cap client was not closed")
        XCTAssertTrue(waitForRegisteredRoles(server, ["mcp-daemon"]), "the over-cap client is still registered")

        // A synthetic vocab_list padded to exactly the cap, from the other client, still arrives.
        let head = #"{"type":"vocab_list","entries":[],"display_entries":["#
            + #"{"row_id":"bundled:Synthterm","source":"bundled","canonical":"Synthterm","variants":[]}],"pad":""#
        let tail = #""}"#
        let line = head + String(repeating: "x", count: cap - head.utf8.count - tail.utf8.count) + tail
        XCTAssertEqual(line.utf8.count, cap)
        try writeLine(line, to: daemon)

        XCTAssertTrue(
            waitUntil(timeout: 2) { state.transcriptionVocabularyDisplayEntries != nil },
            "a line at the cap from the healthy client never arrived"
        )
        XCTAssertEqual(state.transcriptionVocabularyDisplayEntries?.map(\.rowID), ["bundled:Synthterm"])
    }
}

/// Runtime-only leg. The Bun corpus harness owns the daemon lifecycle, then
/// releases its temporary VoiceBar server so this test can bind the exact same
/// isolated socket and exercise production input/UI event dispatch against the
/// still-running daemon.
@MainActor
private final class ModeTransitionWitness {
    private var modes: [VoiceMode] = []
    var count: Int {
        modes.count
    }

    func record(_ mode: VoiceMode) {
        modes.append(mode)
    }

    func saw(_ mode: VoiceMode, after baseline: Int) -> Bool {
        modes.dropFirst(baseline).contains(mode)
    }
}

final class CorpusReplayRuntimeInteractionTests: XCTestCase {
    @MainActor
    func testRecordingTransitionRemainsObservableAfterTheModeMovesOn() {
        let state = VoiceState()
        let witness = ModeTransitionWitness()
        state.onModeChange = { witness.record($0) }
        let baseline = witness.count

        state.handleEvent(["type": "state", "state": "recording"])
        state.handleEvent(["type": "state", "state": "idle"])

        XCTAssertEqual(state.mode, .idle)
        XCTAssertTrue(witness.saw(.recording, after: baseline))
    }

    private final class ScratchCmuxApplication: NSRunningApplication, @unchecked Sendable {
        override var bundleIdentifier: String? {
            "com.cmuxterm.app"
        }

        override var processIdentifier: pid_t {
            52005
        }
    }

    private final class ScratchEditorApplication: NSRunningApplication, @unchecked Sendable {
        override var bundleIdentifier: String? {
            "com.example.document-editor"
        }

        override var processIdentifier: pid_t {
            52006
        }
    }

    private func writeTerminalProof(
        environmentKey: String,
        environment: [String: String],
        workDirectory: String
    ) throws {
        guard let rawProofPath = environment[environmentKey],
              !rawProofPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            XCTFail("missing \(environmentKey) runtime proof path")
            return
        }
        let workDirectoryURL = URL(fileURLWithPath: workDirectory, isDirectory: true)
            .standardizedFileURL
            .resolvingSymlinksInPath()
        let proofURL = URL(fileURLWithPath: rawProofPath)
            .standardizedFileURL
            .resolvingSymlinksInPath()
        guard proofURL.deletingLastPathComponent().path == workDirectoryURL.path else {
            XCTFail("runtime terminal proof path is outside the verifier work directory")
            return
        }

        try Data("pass\n".utf8).write(to: proofURL, options: .atomic)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: proofURL.path
        )
    }

    @MainActor
    func testF18EscapeAndStopButtonDriveSpawnedDaemonNDJSON() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let rawSocketPath = environment["VOICELAYER_VERIFY_VOICEBAR_SOCKET_PATH"],
              !rawSocketPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let rawMCPSocketPath = environment["VOICELAYER_VERIFY_MCP_SOCKET_PATH"],
              !rawMCPSocketPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let rawDaemonPID = environment["VOICELAYER_VERIFY_DAEMON_PID"],
              let daemonPID = Int32(rawDaemonPID),
              daemonPID > 0,
              let rawWorkDirectory = environment["VOICELAYER_VERIFY_WORK_DIR"],
              !rawWorkDirectory.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let audioFixture = environment["VOICELAYER_VERIFY_AUDIO_FIXTURE"],
              FileManager.default.fileExists(atPath: audioFixture)
        else {
            throw XCTSkip("corpus runtime interaction environment is not configured")
        }

        let socketPath = URL(fileURLWithPath: rawSocketPath)
            .standardizedFileURL
            .resolvingSymlinksInPath()
            .path
        let workDirectory = URL(fileURLWithPath: rawWorkDirectory, isDirectory: true)
            .standardizedFileURL
            .resolvingSymlinksInPath()
            .path
        let expectedSocketPath = URL(fileURLWithPath: workDirectory, isDirectory: true)
            .appendingPathComponent("voicebar.sock")
            .path
        let mcpSocketPath = URL(fileURLWithPath: rawMCPSocketPath)
            .standardizedFileURL
            .resolvingSymlinksInPath()
            .path
        let expectedMCPSocketPath = URL(fileURLWithPath: workDirectory, isDirectory: true)
            .appendingPathComponent("mcp.sock")
            .path
        guard socketPath == expectedSocketPath, mcpSocketPath == expectedMCPSocketPath else {
            XCTFail("runtime sockets are outside the verifier work directory")
            return
        }

        let state = VoiceState()
        state.barInitiatedTranscriptionTimeout = .seconds(240)
        let server = SocketServer(state: state, socketPath: rawSocketPath)
        var replayIntentCount = 0
        state.sendCommand = { command in
            if command["cmd"] as? String == "replay" {
                replayIntentCount += 1
            }
            server.sendCommandToOwner(command: command)
        }
        server.start()
        defer {
            state.sendCommand = nil
            state.onModeChange = nil
            server.stop()
        }

        guard waitForSocket(at: rawSocketPath, timeout: 10) else {
            XCTFail("runtime VoiceBar socket was not created")
            return
        }
        let reconnectTimeout = Double(
            environment["VOICELAYER_VERIFY_DAEMON_RECONNECT_TIMEOUT"] ?? "30"
        ) ?? 30
        guard waitForConnectionStatus(state, connected: true, timeout: reconnectTimeout) else {
            XCTFail("spawned daemon did not reconnect to the runtime VoiceBar socket")
            return
        }

        let router = VoiceBarCommandRouter(voiceState: state)
        var recordingTransitions = 0
        var idleTransitions = 0
        let modeWitness = ModeTransitionWitness()
        let interactionStartedAt = ProcessInfo.processInfo.systemUptime
        var modeTimeline: [(mode: VoiceMode, elapsed: TimeInterval)] = []
        state.onModeChange = { mode in
            if mode == .recording { recordingTransitions += 1 }
            if mode == .idle { idleTransitions += 1 }
            modeWitness.record(mode)
            modeTimeline.append((mode, ProcessInfo.processInfo.systemUptime - interactionStartedAt))
        }

        dispatchRuntimeKey(virtualKey: 79, router: router)
        XCTAssertTrue(waitForCondition(timeout: 15) { recordingTransitions >= 2 })

        dispatchRuntimeKey(virtualKey: 53, router: router)
        XCTAssertTrue(waitForCondition(timeout: 15) { idleTransitions >= 2 })

        // A terminal target never takes AX: AX insertion is unbracketed, so every
        // newline reaches the shell as a Return. Since 2026-09-13 it never takes
        // the clipboard either — the transcript is TYPED (printable text, line breaks
        // as Shift+Return) and the pasteboard is untouched (Etan's spec, VoiceState's
        // paste call site).
        // This leg is the runtime proof that a real F5 capture lands in cmux that way.
        let cmux = ScratchCmuxApplication()
        var scratchTerminal: String?
        var clipboardWrites: [String] = []
        var pasteShortcutPosted = false
        var axInsertionFired = false
        state.frontmostAppProvider = { cmux }
        // Since 2.3 (P1, #683) delivery selects the focused field when the final
        // arrives and refuses when no eligible focus exists. The app supplies
        // this from AX; cmux's Ghostty surface reports AXTextArea whose value is
        // not writable, which the terminal typed route accepts.
        state.focusedTargetEligibilityProvider = {
            DictationFocusedTargetEligibility(
                processIdentifier: cmux.processIdentifier, role: "AXTextArea",
                isEditable: false, isSecure: false, matchesCurrentFocus: { true })
        }
        state.targetAppActivator = { _ in }
        state.pasteScheduler = { _, block in block() }
        state.pasteConfirmationDelay = 0
        state.asyncDictationInsertionHandlerProvider = {
            { _, completion in
                axInsertionFired = true
                completion(.verified)
                return true
            }
        }
        state.pasteboardWriter = {
            clipboardWrites.append($0)
        }
        state.pasteboardStringProvider = { nil }
        state.simulatedPasteHandler = {
            pasteShortcutPosted = true
            return true
        }
        var typedDeliveries: [String] = []
        state.textTypingHandler = { text in
            typedDeliveries.append(text)
            scratchTerminal = text
            return true
        }
        recordingTransitions = 0
        dispatchRuntimeKey(virtualKey: 79, router: router)
        XCTAssertTrue(waitForCondition(timeout: 15) { recordingTransitions >= 2 })

        let surface = NotchSurfaceModel()
        let host = NSHostingView(rootView: BarView(
            state: state,
            commandRouter: router,
            onOpenSettings: {},
            onOpenHistory: {},
            surface: surface
        ))
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(
            contentRect: host.frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        // XCTest retains this offscreen window through its autorelease pool.
        // Disable AppKit's release-on-close so ARC owns the final release.
        window.isReleasedWhenClosed = false
        window.contentView = host
        presentOffscreenForInteraction(window)
        defer {
            window.orderOut(nil)
            window.contentView = nil
            window.close()
        }
        guard try clickRecordingStop(host, in: window, state: state, surface: surface) else { return }
        // This is the STT half of the mission's paste/subtitle surface: subtitle
        // word boundaries are emitted by the separate TTS playback queue.
        XCTAssertTrue(waitForCondition(timeout: 240) { !state.transcript.isEmpty })
        XCTAssertFalse(axInsertionFired, "a terminal target must never take the AX path")
        XCTAssertEqual(clipboardWrites, [], "dictation must never write the pasteboard")
        XCTAssertFalse(pasteShortcutPosted, "and never posts Cmd+V")
        XCTAssertEqual(
            typedDeliveries,
            [TerminalPasteTargets.strippingSingleTrailingNewline(state.transcript)],
            "the real captured transcript is typed into cmux verbatim, in one delivery"
        )
        XCTAssertEqual(scratchTerminal, typedDeliveries.last)
        XCTAssertEqual(state.lastTranscriptionPolished, true)
        XCTAssertTrue(waitForMode(state, mode: .idle, timeout: 15))
        try writeTerminalProof(
            environmentKey: "VOICELAYER_VERIFY_F5_TERMINAL_PROOF_PATH",
            environment: environment,
            workDirectory: workDirectory
        )

        let veryLongState = VoiceState()
        let veryLongTranscript = String(
            repeating: "A very long dictated terminal transcript must land atomically. ",
            count: 220
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        // Atomicity for a very long terminal transcript now comes from the
        // single clipboard write, not from the AX atomic value rewrite. The
        // `.valueRewrite` planner contract for cmux is unchanged and stays a
        // pure-function test
        // (`CommandModeAXHelperTests.testVeryLongCmuxTerminalInsertionUsesSingleValueRewritePlan`).
        var veryLongScratchTerminal: String?
        var veryLongClipboardWrites: [String] = []
        var veryLongInsertionAttempts = 0
        var veryLongPastePosted = false
        veryLongState.sendCommand = { _ in }
        veryLongState.pasteConfirmationDelay = 0
        veryLongState.frontmostAppProvider = { cmux }
        veryLongState.targetAppActivator = { _ in }
        veryLongState.pasteScheduler = { _, block in block() }
        veryLongState.asyncDictationInsertionHandlerProvider = {
            { _, completion in
                veryLongInsertionAttempts += 1
                completion(.verified)
                return true
            }
        }
        veryLongState.pasteboardWriter = {
            veryLongClipboardWrites.append($0)
        }
        veryLongState.pasteboardStringProvider = { nil }
        veryLongState.simulatedPasteHandler = {
            veryLongPastePosted = true
            return true
        }
        var veryLongTyped: [String] = []
        veryLongState.textTypingHandler = { text in
            veryLongTyped.append(text)
            veryLongScratchTerminal = text
            return true
        }

        XCTAssertGreaterThan((veryLongTranscript as NSString).length, 10000)
        veryLongState.record()
        veryLongState.handleEvent(["type": "state", "state": "transcribing"])
        veryLongState.handleEvent(["type": "transcription", "text": veryLongTranscript])

        XCTAssertEqual(veryLongInsertionAttempts, 0, "a terminal target must never take the AX path")
        XCTAssertEqual(veryLongClipboardWrites, [], "a 10k+ transcript still never touches the pasteboard")
        XCTAssertFalse(veryLongPastePosted, "and never posts Cmd+V")
        XCTAssertEqual(
            veryLongTyped,
            [veryLongTranscript],
            "a 10k+ transcript is typed in exactly one delivery"
        )
        XCTAssertEqual(veryLongScratchTerminal, veryLongTranscript)
        XCTAssertEqual(veryLongState.confirmationText, veryLongTranscript)

        // The AX leg this harness used to prove for cmux still has to hold
        // wherever AX is still the delivery path.
        let editor = ScratchEditorApplication()
        let editorState = VoiceState()
        let editorTranscript = "Runtime AX delivery must still reach a non-terminal target"
        var editorScratchDocument = ""
        var editorInsertionAttempts = 0
        var editorClipboardWrites: [String] = []
        editorState.sendCommand = { _ in }
        editorState.pasteConfirmationDelay = 0
        editorState.frontmostAppProvider = { editor }
        editorState.targetAppActivator = { _ in }
        editorState.pasteScheduler = { _, block in block() }
        editorState.asyncDictationInsertionHandlerProvider = {
            { text, completion in
                editorInsertionAttempts += 1
                editorScratchDocument.append(text)
                completion(.verified)
                return true
            }
        }
        editorState.pasteboardWriter = { editorClipboardWrites.append($0) }
        editorState.simulatedPasteHandler = {
            XCTFail("a non-terminal target keeps the AX-first path")
            return false
        }

        editorState.record()
        editorState.handleEvent(["type": "state", "state": "transcribing"])
        editorState.handleEvent(["type": "transcription", "text": editorTranscript])

        XCTAssertEqual(editorInsertionAttempts, 1)
        XCTAssertEqual(editorScratchDocument, editorTranscript)
        XCTAssertEqual(editorClipboardWrites, [], "AX delivered it; the clipboard is never touched")
        XCTAssertEqual(editorState.confirmationText, editorTranscript)
        try writeTerminalProof(
            environmentKey: "VOICELAYER_VERIFY_F5_TERMINAL_VERY_LONG_PROOF_PATH",
            environment: environment,
            workDirectory: workDirectory
        )

        let finishedReplayPhrase = "Finished speech replay must start this exact audio again from the beginning."
        let finishedSpeakStartEpoch = state.playbackEpoch
        let finishedSpeakClient = try sendMCPToolCall(
            socketPath: mcpSocketPath,
            id: "runtime-finished-speak",
            name: "voice_speak",
            arguments: [
                "message": finishedReplayPhrase,
                "mode": "announce",
                "rate": "-10%",
            ]
        )
        defer { close(finishedSpeakClient) }
        XCTAssertTrue(waitForCondition(timeout: 60) {
            state.playbackEpoch > finishedSpeakStartEpoch && state.mode == .speaking
        })
        XCTAssertEqual(state.teleprompterText, finishedReplayPhrase)
        XCTAssertTrue(waitForCondition(timeout: 10) {
            directChildProcessCount(named: "afplay", parentPID: daemonPID) == 1
        })
        XCTAssertTrue(waitForMode(state, mode: .idle, timeout: 60))

        host.frame.size = host.fittingSize
        window.setContentSize(host.frame.size)
        host.layoutSubtreeIfNeeded()
        let finishedReplayStartEpoch = state.playbackEpoch
        let finishedReplayIntentCount = replayIntentCount
        try clickReplay(host, in: window)
        XCTAssertTrue(waitForCondition(timeout: 1) {
            replayIntentCount == finishedReplayIntentCount + 1
        })
        XCTAssertTrue(waitForCondition(timeout: 15) {
            state.playbackEpoch > finishedReplayStartEpoch && state.mode == .speaking
        })
        XCTAssertEqual(state.teleprompterText, finishedReplayPhrase)
        XCTAssertTrue(waitForCondition(timeout: 10) {
            directChildProcessCount(named: "afplay", parentPID: daemonPID) == 1
        })
        XCTAssertTrue(waitForMode(state, mode: .idle, timeout: 60))
        if replayIntentCount == finishedReplayIntentCount + 1 {
            print("[replay-runtime] finished replay intent observed")
        }

        let askReplayPhrase = "Replay this blocking voice ask prompt without entering recording early."
        let askStartEpoch = state.playbackEpoch
        let askRecordingBaseline = modeWitness.count
        let askClient = try sendMCPToolCall(
            socketPath: mcpSocketPath,
            id: "runtime-active-ask",
            name: "voice_ask",
            arguments: [
                "message": askReplayPhrase,
                "timeout_seconds": 30,
                "silence_mode": "quick",
                "press_to_talk": true,
            ]
        )
        defer { close(askClient) }
        XCTAssertTrue(waitForCondition(timeout: 60) {
            state.playbackEpoch > askStartEpoch && state.mode == .speaking
        })
        XCTAssertEqual(state.teleprompterText, askReplayPhrase)
        XCTAssertTrue(waitForCondition(timeout: 10) {
            directChildProcessCount(named: "afplay", parentPID: daemonPID) == 1
        })
        let originalAskEpoch = state.playbackEpoch

        let askHost = NSHostingView(rootView: BarView(
            state: state,
            commandRouter: router,
            onOpenSettings: {},
            onOpenHistory: {}
        ))
        askHost.frame = NSRect(origin: .zero, size: askHost.fittingSize)
        let askWindow = NSWindow(
            contentRect: askHost.frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        askWindow.isReleasedWhenClosed = false
        askWindow.contentView = askHost
        presentOffscreenForInteraction(askWindow)
        defer {
            askWindow.orderOut(nil)
            askWindow.contentView = nil
            askWindow.close()
        }
        askHost.layoutSubtreeIfNeeded()
        let askReplayIntentCount = replayIntentCount
        try clickReplay(askHost, in: askWindow)
        try clickReplay(askHost, in: askWindow)
        XCTAssertTrue(waitForCondition(timeout: 1) {
            replayIntentCount == askReplayIntentCount + 2
        })

        var maxConcurrentAfplay = directChildProcessCount(named: "afplay", parentPID: daemonPID)
        var sawRestartedAsk = false
        var enteredRecordingBeforeReplay = false
        let restartDeadline = Date().addingTimeInterval(20)
        while Date() < restartDeadline {
            let concurrent = directChildProcessCount(named: "afplay", parentPID: daemonPID)
            maxConcurrentAfplay = max(maxConcurrentAfplay, concurrent)
            XCTAssertLessThanOrEqual(concurrent, 1)
            if state.playbackEpoch > originalAskEpoch {
                sawRestartedAsk = true
                break
            }
            if modeWitness.saw(.recording, after: askRecordingBaseline) {
                enteredRecordingBeforeReplay = true
                break
            }
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
        }
        if enteredRecordingBeforeReplay || !sawRestartedAsk {
            router.handleCancel()
            _ = waitForMode(state, mode: .idle, timeout: 15)
            XCTFail(
                enteredRecordingBeforeReplay
                    ? "voice_ask advanced before replay started"
                    : "voice_ask never emitted the restarted speaking epoch"
            )
            return
        }
        XCTAssertEqual(state.teleprompterText, askReplayPhrase)

        let recordingDeadline = Date().addingTimeInterval(60)
        while Date() < recordingDeadline, !modeWitness.saw(.recording, after: askRecordingBaseline) {
            let concurrent = directChildProcessCount(named: "afplay", parentPID: daemonPID)
            maxConcurrentAfplay = max(maxConcurrentAfplay, concurrent)
            XCTAssertLessThanOrEqual(concurrent, 1)
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
        }
        if !modeWitness.saw(.recording, after: askRecordingBaseline) {
            let transitions = modeTimeline.map { "\($0.mode)@\(String(format: "%.3f", $0.elapsed))s" }
            XCTFail(
                "voice_ask recording transition missing; final mode=\(state.mode); modes=\(transitions.joined(separator: ","))"
            )
        }
        XCTAssertEqual(maxConcurrentAfplay, 1)
        router.handleCancel()
        XCTAssertTrue(waitForMode(state, mode: .idle, timeout: 15))
        print("[replay-runtime] active voice_ask replay stayed blocking; maxConcurrentAfplay=1")
    }
}

private func sendMCPToolCall(
    socketPath: String,
    id: String,
    name: String,
    arguments: [String: Any]
) throws -> Int32 {
    let fd = try connectUnixSocket(path: socketPath, timeout: 10)
    do {
        let body = try JSONSerialization.data(withJSONObject: [
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": [
                "name": name,
                "arguments": arguments,
            ],
        ])
        var frame = Data("Content-Length: \(body.count)\r\n\r\n".utf8)
        frame.append(body)
        try writeData(frame, to: fd)
        return fd
    } catch {
        close(fd)
        throw error
    }
}

private func writeData(_ data: Data, to fd: Int32) throws {
    try data.withUnsafeBytes { rawBuffer in
        guard let baseAddress = rawBuffer.baseAddress else { return }
        var offset = 0
        while offset < rawBuffer.count {
            let written = write(fd, baseAddress.advanced(by: offset), rawBuffer.count - offset)
            if written > 0 {
                offset += written
                continue
            }
            if written == -1, errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK {
                Thread.sleep(forTimeInterval: 0.01)
                continue
            }
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
    }
}

private func directChildProcessCount(named name: String, parentPID: Int32) -> Int {
    let process = Process()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
    process.arguments = ["-P", String(parentPID), "-x", name]
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    do {
        try process.run()
        process.waitUntilExit()
    } catch {
        return 0
    }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    guard let text = String(data: data, encoding: .utf8) else { return 0 }
    return text.split(whereSeparator: \Character.isNewline).count
}

private struct ConnectedServerFixture {
    let directory: URL
    let state: VoiceState
    let server: SocketServer
    let legacyClient: Int32
    let commandClient: Int32

    func cleanup() {
        state.sendCommand = nil
        state.onModeChange = nil
        close(legacyClient)
        close(commandClient)
        server.stop()
        try? FileManager.default.removeItem(at: directory)
    }
}

@MainActor
private func presentOffscreenForInteraction(_ window: NSWindow) {
    window.setFrameOrigin(NSPoint(x: -100_000, y: -100_000))
    window.orderBack(nil)
}

private func makeConnectedServerFixture() throws -> ConnectedServerFixture {
    let directory = URL(fileURLWithPath: "/tmp")
        .appendingPathComponent("vbs-\(UUID().uuidString.prefix(8))", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let socketURL = directory.appendingPathComponent("voicelayer.sock")
    let state = VoiceState()
    let server = SocketServer(state: state, socketPath: socketURL.path)
    server.start()
    guard waitForSocket(at: socketURL.path) else {
        throw NSError(domain: "SocketServerTests", code: 1)
    }
    let legacyClient = try connectUnixSocket(path: socketURL.path)
    let commandClient = try connectUnixSocket(path: socketURL.path)
    try writeLine(#"{"type":"client_hello","role":"mcp-server","pid":111,"accepts_commands":false}"#, to: legacyClient)
    try writeLine(#"{"type":"client_hello","role":"mcp-daemon","pid":222,"accepts_commands":true}"#, to: commandClient)
    guard waitForConnectionStatus(state, connected: true, timeout: 5),
          waitForRegisteredRoles(server, ["mcp-daemon", "mcp-server"])
    else {
        throw NSError(domain: "SocketServerTests", code: 4)
    }
    return ConnectedServerFixture(
        directory: directory,
        state: state,
        server: server,
        legacyClient: legacyClient,
        commandClient: commandClient
    )
}

@MainActor
private func dispatchRuntimeKey(virtualKey: CGKeyCode, router: VoiceBarCommandRouter) {
    guard let event = CGEvent(
        keyboardEventSource: CGEventSource(stateID: .privateState),
        virtualKey: virtualKey,
        keyDown: true
    ) else {
        XCTFail("could not construct runtime key event")
        return
    }
    let action = hotkeyAction(
        type: event.type,
        keycode: event.getIntegerValueField(.keyboardEventKeycode),
        flags: event.flags,
        autorepeat: 0,
        targetKeycodes: HotkeyManager.defaultTargetKeycodes,
        useModifierMode: false,
        cancellationIsActive: router.shouldHandleEscape
    )
    dispatchHotkeyAction(
        action,
        onKeyDown: { router.handleHotkeyHoldStart() },
        onCancel: { router.handleEscape() }
    )
}

@MainActor
private func click(_ host: NSView, at point: NSPoint, in window: NSWindow) throws {
    guard host.hitTest(point) != nil else {
        throw NSError(domain: "SocketServerTests", code: 2)
    }
    let timestamp = ProcessInfo.processInfo.systemUptime
    let down = try XCTUnwrap(NSEvent.mouseEvent(
        with: .leftMouseDown, location: point, modifierFlags: [], timestamp: timestamp,
        windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 0
    ))
    let up = try XCTUnwrap(NSEvent.mouseEvent(
        with: .leftMouseUp, location: point, modifierFlags: [], timestamp: timestamp + 0.01,
        windowNumber: window.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0
    ))
    window.sendEvent(down)
    window.sendEvent(up)
}

@MainActor
private func clickReplay(_ host: NSView, in window: NSWindow) throws {
    host.layoutSubtreeIfNeeded()
    func descendants(_ view: NSView) -> [NSView] {
        view.subviews + view.subviews.flatMap(descendants)
    }
    let replay = try XCTUnwrap(descendants(host).first {
        $0.toolTip == "Replay" && !$0.visibleRect.isEmpty
    }, "Replay must expose a visible native tooltip control")
    let centre = NSPoint(x: replay.bounds.midX, y: replay.bounds.midY)
    try click(host, at: replay.convert(centre, to: nil), in: window)
}

@MainActor
private func clickSpeakingStop(
    _ host: NSView,
    in window: NSWindow,
    playbackClient: Int32
) throws -> String {
    // T7 (Etan QA 2026-11-09): with the teleprompter open the red Stop is the eye row's terminal control (20 pt above
    // the body's bottom); collapsed, it is in the right wing's top row. Sweep both rows, in either orientation.
    let eyeRow = VoiceBarPresentation.teleprompterLowerControlBottomInset + VoiceBarNotchContract.material.compactControlSize / 2
    let rows = host.bounds.height > VoiceBarNotchContract.topHeight
        ? [host.bounds.maxY - VoiceBarNotchContract.topHeight / 2, host.bounds.minY + VoiceBarNotchContract.topHeight / 2,
           host.bounds.minY + eyeRow, host.bounds.maxY - eyeRow]
        : [host.bounds.midY]
    for y in rows {
        var x = host.bounds.maxX - 10
        while x >= host.bounds.midX {
            try click(host, at: NSPoint(x: x, y: y), in: window)
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
            if let line = try readLine(from: playbackClient, timeout: 0.02) {
                return line
            }
            x -= 3
        }
    }
    throw NSError(domain: "SocketServerTests", code: 3)
}

@MainActor
private func clickRecordingStop(
    _ host: NSView,
    in window: NSWindow,
    state: VoiceState,
    surface: NotchSurfaceModel
) throws -> Bool {
    let stopLabel = "Stop recording"
    // The notch registers this native view at the drawn control's frame, including in an offscreen window.
    func stopControl(in view: NSView) -> NSView? {
        if view is PillControlTooltip.TooltipView, view.toolTip == stopLabel, !view.visibleRect.isEmpty {
            return view
        }
        return view.subviews.lazy.compactMap { stopControl(in: $0) }.first
    }

    var control: NSView?
    _ = waitForCondition(timeout: 2) {
        host.layoutSubtreeIfNeeded()
        control = stopControl(in: host)
        return surface.state != .closed && control != nil
    }
    guard surface.state == .recording else {
        XCTFail("Expected the notch surface to be recording before clicking \(stopLabel), found \(surface.state)")
        return false
    }
    let target = try XCTUnwrap(control, "Missing the visible \(stopLabel) control")
    let center = target.convert(NSPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil)
    try click(host, at: center, in: window)
    let transcribing = waitForCondition(timeout: 2) { state.mode == .transcribing }
    XCTAssertTrue(transcribing, "Clicking \(stopLabel) must transition to transcribing")
    return transcribing
}

private func waitForSocket(at path: String, timeout: TimeInterval = 5) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if FileManager.default.fileExists(atPath: path) {
            return true
        }
        Thread.sleep(forTimeInterval: 0.02)
    }
    return FileManager.default.fileExists(atPath: path)
}

private func connectUnixSocket(path: String, timeout: TimeInterval = 1) throws -> Int32 {
    let deadline = Date().addingTimeInterval(timeout)
    var lastReadinessError: NSError?
    repeat {
        do {
            return try connectUnixSocketOnce(path: path)
        } catch let error as NSError
            where error.domain == NSPOSIXErrorDomain &&
            (error.code == Int(ECONNREFUSED) || error.code == Int(ENOENT)) {
            lastReadinessError = error
            Thread.sleep(forTimeInterval: 0.01)
        }
    } while Date() < deadline
    throw lastReadinessError ?? NSError(domain: NSPOSIXErrorDomain, code: Int(ETIMEDOUT))
}

private func connectUnixSocketOnce(path: String) throws -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = path.utf8CString
    guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
        close(fd)
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(ENAMETOOLONG))
    }
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dest in
            pathBytes.withUnsafeBufferPointer { src in
                _ = memcpy(dest, src.baseAddress!, src.count)
            }
        }
    }

    let result = withUnsafePointer(to: &addr) { addrPtr in
        addrPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { ptr in
            connect(fd, ptr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard result == 0 else {
        let code = errno
        close(fd)
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
    }

    let flags = fcntl(fd, F_GETFL)
    _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
    return fd
}

/// Waits until the server closes this client: a read returns end-of-file.
private func waitForPeerClose(_ fd: Int32, timeout: TimeInterval) -> Bool {
    waitUntil(timeout: timeout) {
        var byte: UInt8 = 0
        return read(fd, &byte, 1) == 0
    }
}

/// Spins the main run loop (VoiceState updates land there) until the condition holds; the deadline is liveness only.
private func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if condition() { return true }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    return condition()
}

private func writeLine(_ line: String, to fd: Int32) throws {
    try writeBytes(Array((line + "\n").utf8), to: fd)
}

private func writeBytes(_ payload: [UInt8], to fd: Int32) throws {
    var offset = 0
    while offset < payload.count {
        let written = payload.withUnsafeBufferPointer { ptr in
            write(fd, ptr.baseAddress!.advanced(by: offset), payload.count - offset)
        }
        if written > 0 {
            offset += written
            continue
        }
        if written == -1, errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK {
            Thread.sleep(forTimeInterval: 0.01)
            continue
        }
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
}

/// Waits until the server has processed a hello from every expected role. Commands route by role and each
/// client's socket is read independently, so this, not a fixed sleep or the first client's state, is the
/// transition to wait on before sending a command. The deadline is liveness only.
private func waitForRegisteredRoles(_ server: SocketServer, _ roles: [String], timeout: TimeInterval = 5) -> Bool {
    let expected = roles.sorted()
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if server.registeredClientRolesForTesting() == expected {
            return true
        }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    return server.registeredClientRolesForTesting() == expected
}

private func waitForConnectionStatus(_ state: VoiceState, connected: Bool, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if state.isConnected == connected {
            return true
        }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
    }
    return state.isConnected == connected
}

private func waitForMode(_ state: VoiceState, mode: VoiceMode, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if state.mode == mode {
            return true
        }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
    }
    return state.mode == mode
}

private func waitForCondition(timeout: TimeInterval, condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if condition() { return true }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
    }
    return condition()
}

private func readLine(from fd: Int32, timeout: TimeInterval) throws -> String? {
    let deadline = Date().addingTimeInterval(timeout)
    var bytes: [UInt8] = []
    var buffer = [UInt8](repeating: 0, count: 1024)

    while Date() < deadline {
        let count = read(fd, &buffer, buffer.count)
        if count > 0 {
            bytes.append(contentsOf: buffer[0 ..< count])
            if let newlineIndex = bytes.firstIndex(of: 10) {
                return String(bytes: bytes[0 ..< newlineIndex], encoding: .utf8)
            }
        } else if count == -1, errno != EAGAIN, errno != EWOULDBLOCK, errno != EINTR {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        Thread.sleep(forTimeInterval: 0.02)
    }

    return nil
}

private func readLines(from fd: Int32, count expectedCount: Int, timeout: TimeInterval) throws -> [String] {
    let deadline = Date().addingTimeInterval(timeout)
    var bytes: [UInt8] = []
    var lines: [String] = []
    var buffer = [UInt8](repeating: 0, count: 1024)

    while Date() < deadline, lines.count < expectedCount {
        let count = read(fd, &buffer, buffer.count)
        if count > 0 {
            bytes.append(contentsOf: buffer[0 ..< count])
            while let newlineIndex = bytes.firstIndex(of: 10) {
                if let line = String(bytes: bytes[0 ..< newlineIndex], encoding: .utf8) {
                    lines.append(line)
                }
                bytes.removeSubrange(...newlineIndex)
            }
        } else if count == -1, errno != EAGAIN, errno != EWOULDBLOCK, errno != EINTR {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        if lines.count < expectedCount {
            Thread.sleep(forTimeInterval: 0.02)
        }
    }

    return lines
}

/// Capture the real NSLog sink without installing a test-only logging path.
private func captureSocketStderr(_ body: () -> Void) throws -> String {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("priv1-\(UUID().uuidString).log")
    FileManager.default.createFile(atPath: url.path, contents: nil)
    defer { try? FileManager.default.removeItem(at: url) }
    let file = try FileHandle(forWritingTo: url)
    defer { try? file.close() }
    let saved = dup(STDERR_FILENO)
    guard saved >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    defer { dup2(saved, STDERR_FILENO); close(saved) }
    fflush(stderr)
    guard dup2(file.fileDescriptor, STDERR_FILENO) >= 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    body()
    fflush(stderr)
    return String(decoding: try Data(contentsOf: url), as: UTF8.self)
}
