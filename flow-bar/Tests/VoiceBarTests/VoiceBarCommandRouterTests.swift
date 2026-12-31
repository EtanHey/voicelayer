@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

final class VoiceBarCommandRouterTests: XCTestCase {
    func testF5HeldDuringSpeechStartsCaptureAndReleaseNeverStopsSpeech() {
        let state = VoiceState()
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        var sent: [[String: Any]] = []
        state.sendCommand = { sent.append($0) }
        state.handleEvent(["type": "state", "state": "speaking", "text": "One two", "playback_id": "read", "generation": 1])
        let router = VoiceBarCommandRouter(voiceState: state)
        router.handleHotkeyHoldStart()
        XCTAssertEqual(sent.last?["cmd"] as? String, "record")
        XCTAssertEqual(state.mode, .recording)
        router.handleHotkeyHoldEnd(holdDuration: 1)
        XCTAssertEqual(sent.last?["cmd"] as? String, "stop")
        XCTAssertEqual(sent.last?["scope"] as? String, "capture")
    }

    func testF5ReleaseAfterSettlementNeverStopsResumedSpeech() throws {
        let state = VoiceState()
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        var sent: [[String: Any]] = []
        state.sendCommand = { sent.append($0) }
        let router = VoiceBarCommandRouter(voiceState: state)
        for outcome in ["timeout", "failed", "cancelled"] {
            state.pendingIntent = nil
            state.handleEvent(["type": "state", "state": "speaking", "text": outcome, "playback_id": outcome, "generation": 1])
            router.handleHotkeyHoldStart()
            let start = try XCTUnwrap(sent.last)
            XCTAssertEqual(start["cmd"] as? String, "record")
            state.handleEvent(["type": "ack", "command": "record", "outcome": "reject",
                               "id": try XCTUnwrap(start["id"] as? String), "reason": outcome])
            state.handleEvent(["type": "state", "state": "speaking", "text": outcome, "playback_id": outcome, "generation": 3])
            let count = sent.count
            router.handleHotkeyHoldEnd(holdDuration: 10)
            XCTAssertEqual(sent.count, count, outcome)
            XCTAssertEqual(state.mode, .speaking)
        }
    }

    func testF5ReleaseWhileStartIsUnansweredOnlyStopsItsOwnCapture() throws {
        let state = VoiceState()
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        var sent: [[String: Any]] = []
        state.sendCommand = { sent.append($0) }
        let router = VoiceBarCommandRouter(voiceState: state)
        state.handleEvent(["type": "state", "state": "speaking", "text": "Read", "playback_id": "read", "generation": 1])
        router.handleHotkeyHoldStart()
        let take = try XCTUnwrap(sent.last?["take_id"] as? String)
        state.handleEvent(["type": "state", "state": "speaking", "text": "Read", "playback_id": "read", "generation": 3])
        let count = sent.count
        router.handleHotkeyHoldEnd(holdDuration: 10)
        XCTAssertEqual(sent.count, count + 1)
        XCTAssertEqual(sent.last?["cmd"] as? String, "stop")
        XCTAssertEqual(sent.last?["scope"] as? String, "capture")
        XCTAssertEqual(sent.last?["take_id"] as? String, take)
        XCTAssertEqual(state.mode, .speaking)
    }

    func testF5DoubleTapKeepsCaptureLockedAcrossPhysicalRelease() {
        let state = VoiceState()
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        var sent: [[String: Any]] = []
        state.sendCommand = { sent.append($0) }
        state.handleEvent(["type": "state", "state": "speaking", "text": "One two", "playback_id": "read", "generation": 1])
        let router = VoiceBarCommandRouter(voiceState: state)
        router.handleHotkeyHoldStart()
        router.handleHotkeyDoubleTap()
        let count = sent.count
        router.handleHotkeyHoldEnd(holdDuration: 1)
        XCTAssertEqual(sent.count, count)
        XCTAssertEqual(state.mode, .recording)
        router.handleHotkeySingleTap()
        XCTAssertEqual(sent.last?["scope"] as? String, "capture")
    }

    func testLateKeyUpCannotStopANewerMouseStartedTake() {
        let state = VoiceState()
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        var sent: [[String: Any]] = []
        state.sendCommand = { sent.append($0) }
        let router = VoiceBarCommandRouter(voiceState: state)
        router.handleHotkeyHoldStart()
        let first = state.activeCaptureTakeID
        state.pendingIntent = nil
        state.handleEvent(["type": "state", "state": "speaking", "text": "Resumed", "playback_id": "read", "generation": 3])
        state.record(pressToTalk: true)
        XCTAssertNotEqual(state.activeCaptureTakeID, first)
        let count = sent.count
        router.handleHotkeyHoldEnd(holdDuration: 10)
        XCTAssertEqual(sent.count, count)
        XCTAssertEqual(state.mode, .recording)
    }

    final class SpyCommandRouter: VoiceBarCommandRouter {
        var handledURLs: [URL] = []
        var holdStartCount = 0
        var physicalHoldStarts = 0
        var holdEndCount = 0
        var doubleTapCount = 0

        init() {
            super.init(voiceState: VoiceState())
        }

        override func handle(url: URL) {
            handledURLs.append(url)
        }

        override func handleHotkeyHoldStart(physical: Bool = false) {
            holdStartCount += 1
            if physical { physicalHoldStarts += 1 }
        }

        override func handleHotkeyHoldEnd(holdDuration: TimeInterval) {
            holdEndCount += 1
        }

        override func handleHotkeyDoubleTap() {
            doubleTapCount += 1
        }
    }

    func testEveryStopPathDiscardsStaleSelectionAndAllowsFreshCapture() {
        for action in ["option", "stop", "cancel", "escape", "pill"] {
            let state = VoiceState()
            state.isConnected = true
            var completion: ((SelectionCaptureResult) -> Void)?
            var commands: [String] = []
            state.sendCommand = { commands.append($0["cmd"] as! String) }
            state.selectionTextCaptureHandler = { completion = $0 }
            state.speakSelection()
            state.mode = .speaking
            let router = VoiceBarCommandRouter(voiceState: state)
            switch action {
            case "option": state.speakSelection()
            case "stop": state.stop()
            case "cancel": state.cancel()
            case "escape": router.handleEscape()
            default: router.handleStop()
            }
            state.mode = .idle // daemon confirms playback stopped
            completion?(.completed("stale selection"))
            let command = action == "cancel" ? "cancel" : "stop"
            XCTAssertEqual(commands, [command], action)
            state.speakSelection()
            completion?(.completed("fresh selection"))
            XCTAssertEqual(commands, [command, "speak_text"], action)
        }
    }

    func testSecondPressQueuesCaptureAndEscapeStillCancelsWithRecoveryNotice() {
        for escape in [false, true] {
            let state = VoiceState(
                recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
                recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in }
            )
            state.frontmostAppProvider = { nil }
            state.isConnected = true
            var commands: [String] = []
            state.sendCommand = { commands.append($0["cmd"] as? String ?? "") }
            state.record(pressToTalk: true)
            state.handleEvent(["type": "state", "state": "recording", "bar_owned": true])
            state.stop()
            let router = VoiceBarCommandRouter(voiceState: state)
            if escape { router.handleEscape() } else { router.handleHotkeySingleTap() }
            XCTAssertEqual(commands.last, escape ? "cancel" : "stop")
            XCTAssertEqual(state.mode, escape ? .idle : .recording)
            if escape {
                XCTAssertEqual(state.confirmationText,
                               "Transcription cancelled. Audio saved. Re-transcribe it from History when processing finishes.")
            } else {
                XCTAssertNotNil(state.queuedRecordingTakeID)
                XCTAssertNil(state.confirmationText)
                XCTAssertEqual(commands, ["record", "stop"])
                state.handleEvent(["type": "state", "state": "idle", "source": "recording"])
                XCTAssertEqual(commands, ["record", "stop", "record"])
                state.handleEvent(["type": "state", "state": "recording", "bar_owned": true])
                XCTAssertEqual(state.mode, .recording)
                XCTAssertNil(state.confirmationText)
            }
            XCTAssertTrue(state.latestReusableTranscript.isEmpty)
            XCTAssertNil(state.lastDictationCardEntry)
        }
    }

    func testToggleStartsRecordingIntentWhenIdle() throws {
        let state = VoiceState()
        var commands: [[String: Any]] = []
        let router = VoiceBarCommandRouter(voiceState: state)
        state.sendCommand = { commands.append($0) }

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://toggle")))

        XCTAssertEqual(state.mode, .idle)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "record")
        XCTAssertEqual(commands.first?["press_to_talk"] as? Bool, true)
        XCTAssertNotNil(commands.first?["id"] as? String)
    }

    func testSettingsURLOpensSettingsOnTheNamedTab() throws {
        var opened: [SettingsTab?] = []
        let router = VoiceBarCommandRouter(voiceState: VoiceState(), openSettings: { opened.append($0) })

        for (url, tab) in [
            ("voicebar://settings", nil),
            ("voicebar://settings/", nil),
            ("voicebar://settings/general", SettingsTab.general),
            ("voicebar://settings/models", .transcription),
            ("voicebar://settings/MoDeLs", .transcription),
            ("voicebar://settings/transcription", .transcription),
            ("voicebar://settings/TrAnScRiPtIoN", .transcription),
            ("voicebar://settings/narration", .speech),
            ("voicebar://settings/NaRrAtIoN", .speech),
            ("voicebar://settings/speech", .speech),
            ("voicebar://settings/SpEeCh", .speech),
            ("voicebar://settings/dictionary", .dictionary),
            ("voicebar://settings/history", .history),
            ("voicebar://settings/HiStOrY", .history),
            ("voicebar://settings/dictation", .history),
            ("voicebar://settings/unknown-tab", nil),
        ] as [(String, SettingsTab?)] {
            opened.removeAll()
            try router.handle(url: XCTUnwrap(URL(string: url)))
            XCTAssertEqual(opened, [tab], url)
        }
    }

    func testShowURLRunsShowVoiceBarHandler() throws {
        let state = VoiceState()
        var showCount = 0
        let router = VoiceBarCommandRouter(
            voiceState: state,
            showVoiceBar: { showCount += 1 }
        )

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://show")))

        XCTAssertEqual(showCount, 1)
    }

    func testReplayControlSendsOneAtomicReplayIntentFromIdleOrSpeakingState() {
        for mode in [VoiceMode.idle, .speaking] {
            let state = VoiceState()
            if mode == .speaking {
                state.handleEvent([
                    "type": "state",
                    "state": "speaking",
                    "text": "Replay this active output",
                ])
            }
            let router = VoiceBarCommandRouter(voiceState: state)
            var commands: [[String: Any]] = []
            state.sendCommand = { commands.append($0) }

            router.handleReplay()

            XCTAssertEqual(commands.compactMap { $0["cmd"] as? String }, ["replay"], "\(mode)")
            let ids = commands.compactMap { $0["id"] as? String }
            XCTAssertEqual(ids.count, 1, "\(mode)")
        }
    }

    func testToggleStopsRecordingWhenAlreadyRecording() throws {
        let state = VoiceState()
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://toggle")))

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "stop")
    }

    func testStartRecordingOnlyTriggersFromIdle() throws {
        let idleState = VoiceState()
        let idleRouter = VoiceBarCommandRouter(voiceState: idleState)
        var idleCommands: [[String: Any]] = []
        idleState.sendCommand = { idleCommands.append($0) }
        try idleRouter.handle(
            url: XCTUnwrap(URL(string: "voicebar://start-recording"))
        )
        XCTAssertEqual(idleState.mode, .idle)
        XCTAssertEqual(idleCommands.count, 1)
        XCTAssertEqual(idleCommands.first?["cmd"] as? String, "record")
        XCTAssertEqual(idleCommands.first?["press_to_talk"] as? Bool, true)
        XCTAssertNotNil(idleCommands.first?["id"] as? String)

        let transcribingState = VoiceState()
        transcribingState.mode = .transcribing
        let transcribingRouter = VoiceBarCommandRouter(voiceState: transcribingState)
        var transcribingCommands: [[String: Any]] = []
        transcribingState.sendCommand = { transcribingCommands.append($0) }
        try transcribingRouter.handle(
            url: XCTUnwrap(URL(string: "voicebar://start-recording"))
        )
        XCTAssertEqual(transcribingState.mode, .transcribing)
        XCTAssertTrue(transcribingCommands.isEmpty)
    }

    func testStopRecordingOnlyTriggersFromRecordingMode() throws {
        let state = VoiceState()
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://stop-recording")))

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "stop")

        let idleState = VoiceState()
        let idleRouter = VoiceBarCommandRouter(voiceState: idleState)
        idleState.sendCommand = { commands.append($0) }
        try idleRouter.handle(
            url: XCTUnwrap(URL(string: "voicebar://stop-recording"))
        )
        XCTAssertEqual(commands.count, 1)
    }

    func testStopCancelsActiveTranscription() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .transcribing
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleStop()

        XCTAssertEqual(state.mode, .idle)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "cancel")
    }

    func testCancelURLCancelsActiveTranscription() throws {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .transcribing
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://cancel")))

        XCTAssertEqual(state.mode, .idle)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "cancel")
    }

    func testEscapeCancelsRecordingAndReturnsToIdle() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)
        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleEscape()

        XCTAssertEqual(state.mode, .idle)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "cancel")
    }

    func testEscapeStopsPlaybackAndReturnsToIdle() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .speaking
        let router = VoiceBarCommandRouter(voiceState: state)
        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleEscape()

        XCTAssertEqual(state.mode, .idle)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "stop")

        state.handleEvent(["type": "state", "state": "idle", "source": "playback"])

        XCTAssertEqual(state.mode, .idle)
    }

    func testSpeakingStopExitsLocallyAndClearsInterruptedTeleprompterWithoutDaemonIdle() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.handleEvent([
            "type": "state",
            "state": "speaking",
            "text": "The ask prompt must not remain stuck after stop",
        ])
        let router = VoiceBarCommandRouter(voiceState: state)
        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleStop()

        XCTAssertEqual(state.mode, .idle)
        XCTAssertNil(state.teleprompterText)
        XCTAssertFalse(state.isTeleprompterReadback)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "stop")
    }

    func testEscapeIsIgnoredWhileVoiceBarIsIdle() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        let router = VoiceBarCommandRouter(voiceState: state)
        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleEscape()

        XCTAssertEqual(state.mode, .idle)
        XCTAssertTrue(commands.isEmpty)
    }

    func testToggleLeavesUnscopedTranscriptionAlone() throws {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .transcribing
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://toggle")))

        XCTAssertEqual(state.mode, .transcribing)
        XCTAssertTrue(commands.isEmpty)
    }

    func testHotkeyHoldStartUsesPressToTalkRecording() {
        let state = VoiceState()
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyHoldStart()

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "record")
        XCTAssertEqual(commands.first?["press_to_talk"] as? Bool, true)
    }

    func testHotkeyHoldStartIgnoresNonIdleStates() {
        let state = VoiceState()
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyHoldStart()

        XCTAssertTrue(commands.isEmpty)
    }

    func testHotkeyHoldStartLeavesUnscopedTranscriptionAlone() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .transcribing
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyHoldStart()

        XCTAssertEqual(state.mode, .transcribing)
        XCTAssertTrue(commands.isEmpty)
    }

    func testPrimaryTapUsesPressToTalkRecording() {
        let state = VoiceState()
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handlePrimaryTap()

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "record")
        XCTAssertEqual(commands.first?["press_to_talk"] as? Bool, true)
    }

    func testHotkeyHoldEndStopsRecordingAfterShortHold() {
        let state = VoiceState()
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyHoldStart() // Physical key state survives capture settlement independently.
        router.handleHotkeyHoldEnd(holdDuration: 0.35)

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "stop")
    }

    func testHotkeyDoubleTapDoesNotToggleOrStopActiveRecording() {
        let state = VoiceState()
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyDoubleTap()

        XCTAssertTrue(commands.isEmpty)
    }

    func testHotkeyDoubleTapLocksActiveVADRecording() {
        let state = VoiceState()
        state.mode = .recording
        state.recordingMode = "vad"
        let router = VoiceBarCommandRouter(voiceState: state)
        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyDoubleTap()

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "set_recording_hold")
        XCTAssertEqual(commands.first?["engaged"] as? Bool, true)
        XCTAssertTrue(state.isRecordingHoldEngaged)
    }

    func testHotkeyDoubleTapDoesNotSendHoldForPTTRecording() {
        let state = VoiceState()
        state.mode = .recording
        state.recordingMode = "ptt"
        let router = VoiceBarCommandRouter(voiceState: state)
        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeyDoubleTap()

        XCTAssertTrue(commands.isEmpty)
        XCTAssertFalse(state.isRecordingHoldEngaged)
    }

    func testHotkeySingleTapStopsActiveRecording() {
        let state = VoiceState()
        state.mode = .recording
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeySingleTap()

        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "stop")
    }

    func testHotkeySingleTapLeavesActiveTranscriptionAlone() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .transcribing
        let router = VoiceBarCommandRouter(voiceState: state)

        var commands: [[String: Any]] = []
        state.sendCommand = { commands.append($0) }

        router.handleHotkeySingleTap()

        XCTAssertEqual(state.mode, .transcribing)
        XCTAssertTrue(commands.isEmpty)
    }

    func testCancelRunsGestureResetHookBeforeCancelIntent() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.mode = .recording
        var resetCount = 0
        var commands: [[String: Any]] = []
        let router = VoiceBarCommandRouter(voiceState: state, resetHotkeyState: {
            resetCount += 1
        })
        state.sendCommand = { commands.append($0) }

        router.handleCancel()

        XCTAssertEqual(resetCount, 1)
        XCTAssertEqual(state.mode, .idle)
        XCTAssertEqual(commands.count, 1)
        XCTAssertEqual(commands.first?["cmd"] as? String, "cancel")
    }

    func testEveryStopEntryPointRunsGestureResetBeforeStopIntent() throws {
        let stopRoutes: [(String, VoiceMode, (VoiceBarCommandRouter) throws -> Void)] = [
            ("stop", .recording, { $0.handleStop() }),
            ("escape", .speaking, { $0.handleEscape() }),
            ("single-tap", .recording, { $0.handleHotkeySingleTap() }),
            ("toggle", .recording, {
                try $0.handle(url: XCTUnwrap(URL(string: "voicebar://toggle")))
            }),
        ]

        for (name, mode, invoke) in stopRoutes {
            let state = VoiceState()
            state.mode = mode
            var resetCount = 0
            var commands: [[String: Any]] = []
            var events: [String] = []
            let router = VoiceBarCommandRouter(voiceState: state, resetHotkeyState: {
                resetCount += 1
                events.append("reset")
            })
            state.sendCommand = { command in
                commands.append(command)
                events.append(command["cmd"] as? String ?? "unknown")
            }

            try invoke(router)

            XCTAssertEqual(resetCount, 1, "route=\(name)")
            XCTAssertEqual(commands.count, 1, "route=\(name)")
            XCTAssertEqual(commands.first?["cmd"] as? String, "stop", "route=\(name)")
            XCTAssertEqual(events, ["reset", "stop"], "route=\(name)")
        }
    }

    func testMouseLockedStopThenPlainF5TapSettlesOneLogicalSequence() {
        let gesture = GestureStateMachine()
        gesture.handleMouseButtonDown()
        gesture.handleMouseButtonUp()
        XCTAssertEqual(gesture.state, .locked)

        let state = VoiceState()
        state.mode = .recording
        state.sendCommand = { _ in }
        let router = VoiceBarCommandRouter(
            voiceState: state,
            resetHotkeyState: { gesture.reset() }
        )
        router.handleStop()
        XCTAssertEqual(gesture.state, .idle)

        var phases: [HotkeyPhase] = []
        var singleTapCount = 0
        var holdStartCount = 0
        gesture.onLogicalPhaseChange = { phases.append($0) }
        gesture.onSingleTap = { singleTapCount += 1 }
        gesture.onHoldStart = { holdStartCount += 1 }

        gesture.handleKeyDown()
        gesture.handleKeyUp()
        runMainLoop(until: { phases.last == .idle && singleTapCount > 0 })

        XCTAssertEqual(gesture.state, .idle)
        XCTAssertEqual(phases, [.pressing, .awaitingSecondTap, .idle])
        XCTAssertEqual(singleTapCount, 1)
        XCTAssertEqual(holdStartCount, 0)
    }

    func testIgnoresUnknownOrNonVoiceBarUrls() throws {
        let state = VoiceState()
        let router = VoiceBarCommandRouter(voiceState: state)

        try router.handle(url: XCTUnwrap(URL(string: "https://example.com")))
        XCTAssertEqual(state.mode, .idle)

        try router.handle(url: XCTUnwrap(URL(string: "voicebar://unknown")))
        XCTAssertEqual(state.mode, .idle)
    }

    func testAppDelegateRoutesURLThroughInjectedRouterWithoutDirectStateMutation() throws {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = nil

        try app.application(NSApplication.shared, open: [
            XCTUnwrap(URL(string: "voicebar://toggle")),
        ])

        XCTAssertEqual(spyRouter.handledURLs.map(\.absoluteString), ["voicebar://toggle"])
        XCTAssertEqual(app.voiceState.mode, .idle)
    }

    func testAppDelegateAllowsExternalURLStartCommandsDuringLaunchGrace() throws {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = CFAbsoluteTimeGetCurrent() + 60
        app.voiceState.hotkeyEnabled = true

        app.voiceState.setHotkeyPhase(.holding)
        try app.application(NSApplication.shared, open: [
            XCTUnwrap(URL(string: "voicebar://start-recording")),
        ])

        app.voiceState.setHotkeyPhase(.holding)
        try app.application(NSApplication.shared, open: [
            XCTUnwrap(URL(string: "voicebar://toggle")),
        ])

        XCTAssertEqual(
            spyRouter.handledURLs.map(\.absoluteString),
            ["voicebar://start-recording", "voicebar://toggle"]
        )
        XCTAssertEqual(app.voiceState.hotkeyPhase, .holding)
    }

    func testAppDelegateSuppressesLaunchGraceLocalStartCommandsButAllowsStop() throws {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = CFAbsoluteTimeGetCurrent() + 60
        app.voiceState.hotkeyEnabled = true

        app.voiceState.setHotkeyPhase(.holding)
        app.handleLocalControlCommand(.startRecording)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .idle)

        app.voiceState.setHotkeyPhase(.holding)
        app.handleLocalControlCommand(.toggle)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .idle)

        XCTAssertTrue(spyRouter.handledURLs.isEmpty)
        XCTAssertEqual(spyRouter.holdStartCount, 0)

        app.voiceState.mode = .recording
        try app.application(NSApplication.shared, open: [
            XCTUnwrap(URL(string: "voicebar://stop-recording")),
        ])

        XCTAssertEqual(spyRouter.handledURLs.map(\.absoluteString), ["voicebar://stop-recording"])
    }

    /// W44: his own key reaches the router during the launch grace window, marked physical.
    func testLaunchGraceNativeKeyReachesHoldStartAsPhysical() {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = CFAbsoluteTimeGetCurrent() + 60
        app.hotkeyEnabled = true
        app.configureHotkeyCallbacksForTesting()

        app.handleHotkeyKeyDown(from: .native)
        runMainLoop(until: { spyRouter.holdStartCount == 1 })
        app.handleHotkeyKeyUp(from: .native)

        XCTAssertEqual(spyRouter.holdStartCount, 1)
        XCTAssertEqual(spyRouter.physicalHoldStarts, 1)
        XCTAssertEqual(spyRouter.holdEndCount, 1)
    }

    func testAppDelegateRoutesNativeHoldDuringLaunchGrace() {
        let app = launchGraceDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.voiceState.setHotkeyPhase(.holding)
        app.handleHotkeyHoldStart()
        XCTAssertEqual(spyRouter.holdStartCount, 1)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .holding)
    }

    private func launchGraceDelegate() -> AppDelegate {
        let app = AppDelegate()
        app.externalStartCommandGraceDeadline = CFAbsoluteTimeGetCurrent() + 60
        app.hotkeyEnabled = true
        app.voiceState.hotkeyEnabled = true
        app.voiceState.frontmostAppProvider = { nil }
        return app
    }

    func testLaunchGraceNativeKeyDownStartsOneHold() {
        let app = launchGraceDelegate()
        let router = SpyCommandRouter()
        app.commandRouter = router
        app.configureHotkeyCallbacksForTesting()

        app.handleHotkeyKeyDown(from: .native)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .pressing)
        runMainLoop(until: { router.holdStartCount == 1 })
        app.handleHotkeyKeyUp(from: .native)
        XCTAssertEqual(router.holdStartCount, 1)
        XCTAssertEqual(router.holdEndCount, 1)
    }

    func testLaunchGraceDictationSideButtonStartsOneHold() {
        let app = launchGraceDelegate()
        let router = SpyCommandRouter()
        app.commandRouter = router
        app.configureHotkeyCallbacksForTesting()

        app.handleHotkeyMouseDown(from: .native)
        runMainLoop(until: { router.holdStartCount == 1 })
        app.handleHotkeyMouseUp(from: .native)
        XCTAssertEqual(router.holdStartCount, 1)
        XCTAssertEqual(router.holdEndCount, 1)
    }

    func testLaunchGraceAlreadyHeldKeyIgnoresOrphanRepeats() {
        for keycode in HotkeyManager.defaultTargetKeycodes {
            var sequence = HotkeySequenceState()
            func down(repeatValue: Int64) -> HotkeyAction {
                sequenceAwareHotkeyAction(
                    type: .keyDown, keycode: keycode, flags: [], autorepeat: repeatValue,
                    targetKeycodes: HotkeyManager.defaultTargetKeycodes, useModifierMode: false,
                    currentModifierFlags: [], sequenceState: &sequence
                )
            }
            XCTAssertEqual(down(repeatValue: 1), .ignore)
            XCTAssertEqual(down(repeatValue: 1), .ignore)
            XCTAssertEqual(down(repeatValue: 0), .keyDown)
        }
    }

    func testLaunchGraceFailedPressDoesNotRecordOnReconnect() throws {
        let app = launchGraceDelegate()
        app.configureHotkeyCallbacksForTesting()
        let state = app.voiceState
        XCTAssertFalse(state.isConnected)
        var attempts: [[String: Any]] = []
        state.sendCommand = { command in
            if command["cmd"] as? String == "record" { attempts.append(command) }
        }

        app.handleHotkeyKeyDown(from: .native)
        runMainLoop(until: { app.commandRouter.hasWaitingPress })
        XCTAssertTrue(app.commandRouter.hasWaitingPress)
        XCTAssertTrue(attempts.isEmpty)
        state.setConnectionStatus(true)
        runMainLoop(until: { !attempts.isEmpty })
        state.handleCommandDeliveryFailure(try XCTUnwrap(attempts.first))
        XCTAssertEqual(state.errorMessage, "VoiceLayer is starting")
        XCTAssertNil(state.pendingIntent)
        XCTAssertEqual(state.hotkeyPhase, .idle)

        state.setConnectionStatus(false)
        state.setConnectionStatus(true)
        app.handleHotkeyKeyUp(from: .native)
        state.handleEvent(["type": "state", "state": "idle"])
        XCTAssertTrue(state.isConnected)
        XCTAssertEqual(attempts.count, 1)
        XCTAssertNil(state.queuedRecordingTakeID)
        XCTAssertNotEqual(state.mode, .recording)
    }

    func testAppDelegateRoutesHotkeyCallbacksThroughInjectedRouterWithoutDirectStateMutation() {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = nil

        app.handleHotkeyHoldStart()
        app.handleHotkeyDoubleTap()

        XCTAssertEqual(spyRouter.holdStartCount, 1)
        XCTAssertEqual(spyRouter.doubleTapCount, 1)
        XCTAssertEqual(app.voiceState.mode, .idle)
    }

    func testLocalControlCommandParsing() {
        XCTAssertEqual(
            VoiceBarLocalControlCommand(payload: ["type": "control", "command": "start-recording"]),
            .startRecording
        )
        XCTAssertEqual(
            VoiceBarLocalControlCommand(payload: ["type": "control", "command": "stop-recording"]),
            .stopRecording
        )
        XCTAssertEqual(
            VoiceBarLocalControlCommand(payload: ["type": "control", "command": "toggle"]),
            .toggle
        )
        XCTAssertEqual(
            VoiceBarLocalControlCommand(payload: ["type": "control", "command": "paste-last-transcript"]),
            .pasteLastTranscript
        )
        XCTAssertNil(VoiceBarLocalControlCommand(payload: ["type": "state", "command": "toggle"]))
        XCTAssertNil(VoiceBarLocalControlCommand(payload: ["type": "control", "command": "bogus"]))
    }

    func testRecordingHoldCommandPayloadRoundTripsStrictBooleanAndID() throws {
        let command = SetRecordingHoldCommand(engaged: true, id: "hold-123")

        let decoded = try XCTUnwrap(SetRecordingHoldCommand(payload: command.payload))

        XCTAssertEqual(decoded, command)
        XCTAssertEqual(command.payload["cmd"] as? String, "set_recording_hold")
        XCTAssertEqual(command.payload["engaged"] as? Bool, true)
        XCTAssertEqual(command.payload["id"] as? String, "hold-123")
    }

    func testRecordingHoldCommandRejectsNumericBooleanBridge() {
        XCTAssertNil(
            SetRecordingHoldCommand(payload: [
                "cmd": "set_recording_hold",
                "engaged": NSNumber(value: 1),
                "id": "hold-123",
            ])
        )
        XCTAssertNil(
            SetRecordingHoldCommand(payload: [
                "cmd": "set_recording_hold",
                "engaged": NSNumber(value: 0),
            ])
        )
    }

    func testRealGestureStartsN6AfterALockedTakeBeginsTranscribing() throws {
        let app = AppDelegate()
        app.externalStartCommandGraceDeadline = nil
        app.hotkeyEnabled = true
        app.configureHotkeyCallbacksForTesting()
        app.voiceState.isConnected = true
        app.voiceState.frontmostAppProvider = { nil }
        var commands: [[String: Any]] = []
        app.voiceState.sendCommand = { commands.append($0) }
        app.handleHotkeyKeyDown(from: .native)
        app.handleHotkeyKeyUp(from: .native)
        app.handleHotkeyKeyDown(from: .native)
        app.handleHotkeyKeyUp(from: .native)
        let a = try XCTUnwrap(commands.first?["take_id"] as? String)
        app.voiceState.pendingIntent = nil
        app.voiceState.handleEvent(["type": "state", "state": "transcribing", "source": "recording",
                                    "recording_jobs": [["take_id": a, "kind": "live", "phase": "processing"]], "mic_take_id": NSNull()])
        XCTAssertTrue(app.voiceState.canRecordDuringProcessing)
        app.handleHotkeyKeyDown(from: .native)
        runMainLoop(until: { commands.filter { $0["cmd"] as? String == "record" }.count == 2 }, timeout: 1)
        XCTAssertEqual(commands.filter { $0["cmd"] as? String == "record" }.count, 2)
        XCTAssertEqual(app.voiceState.mode, .recording)
        app.handleHotkeyKeyUp(from: .native)
    }

    func testLocalControlHoldUsesHotkeyGestureCallbacksInsteadOfDirectURLs() {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = nil
        app.hotkeyEnabled = true
        app.configureHotkeyCallbacksForTesting()

        app.handleLocalControlCommand(.startRecording)
        runMainLoop(until: { spyRouter.holdStartCount == 1 })
        app.handleLocalControlCommand(.stopRecording)

        XCTAssertEqual(spyRouter.holdStartCount, 1)
        XCTAssertEqual(spyRouter.holdEndCount, 1)
        XCTAssertEqual(spyRouter.doubleTapCount, 0)
        XCTAssertTrue(spyRouter.handledURLs.isEmpty)
    }

    func testLocalControlHoldEmitsKeyDownAndHoldStartTimingDiagnostics() throws {
        let app = AppDelegate()
        var diagnostics: [(event: String, details: [String: String])] = []
        app.voiceState.diagnosticLogger = { event, details in
            diagnostics.append((event, details))
        }
        app.externalStartCommandGraceDeadline = nil
        app.hotkeyEnabled = true
        app.configureHotkeyCallbacksForTesting()

        app.handleLocalControlCommand(.startRecording)
        runMainLoop(until: { diagnostics.contains { $0.event == "hotkey_hold_start" } })

        let keyDown = try XCTUnwrap(diagnostics.first { $0.event == "hotkey_key_down" })
        XCTAssertNotNil(try Int(XCTUnwrap(keyDown.details["hotkeyEventUptimeMs"])))
        XCTAssertEqual(keyDown.details["source"], "local_control")

        let holdStart = try XCTUnwrap(diagnostics.first { $0.event == "hotkey_hold_start" })
        XCTAssertNotNil(try Int(XCTUnwrap(holdStart.details["hotkeyEventUptimeMs"])))
        XCTAssertGreaterThanOrEqual(try Int(XCTUnwrap(holdStart.details["msSinceHotkeyKeyDown"])) ?? -1, 0)
        XCTAssertEqual(holdStart.details["source"], "local_control")
    }

    func testLocalControlDoubleTapUsesHotkeyGestureCallbacksInsteadOfDirectURLs() {
        let app = AppDelegate()
        let spyRouter = SpyCommandRouter()
        app.commandRouter = spyRouter
        app.externalStartCommandGraceDeadline = nil
        app.hotkeyEnabled = true
        app.configureHotkeyCallbacksForTesting()

        app.handleLocalControlCommand(.startRecording)
        app.handleLocalControlCommand(.stopRecording)
        app.handleLocalControlCommand(.startRecording)
        app.handleLocalControlCommand(.stopRecording)

        XCTAssertEqual(spyRouter.holdStartCount, 1)
        XCTAssertEqual(spyRouter.holdEndCount, 0)
        XCTAssertEqual(spyRouter.doubleTapCount, 1)
        XCTAssertTrue(spyRouter.handledURLs.isEmpty)
    }

    /// Pumps the main run loop until `condition` holds. The hold timer is 160 ms;
    /// a fixed 200 ms window lost that race on the macOS CI runner, so wait on
    /// the transition itself. The deadline is liveness only (2 s also ran out
    /// under a loaded background-QoS run).
    private func runMainLoop(until condition: () -> Bool, timeout: TimeInterval = 5) {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
    }
}
