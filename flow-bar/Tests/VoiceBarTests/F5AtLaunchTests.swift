@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// W44: his own press made before the daemon's command client connects waits as a press, not a take. Every test
/// orders press, release, Escape, read and connect explicitly; `setConnectionStatus(true)` is the gate.
@MainActor
final class F5AtLaunchTests: XCTestCase {
    private var commands: [[String: Any]] = []

    private func takeCommands() -> [[String: Any]] {
        commands.filter { ["record", "stop", "cancel"].contains($0["cmd"] as? String ?? "") }
    }

    private func records() -> [[String: Any]] { commands.filter { $0["cmd"] as? String == "record" } }

    /// The production AppDelegate with hotkey callbacks, a device-free meter observed through mode changes,
    /// and no daemon connected (launch).
    private func makeApp(graceWindow: Bool = true) -> (AppDelegate, UIE2ENoDeviceLevelEngine) {
        let app = AppDelegate()
        let meter = UIE2ENoDeviceLevelEngine()
        let gatePath = FileManager.default.temporaryDirectory
            .appendingPathComponent("w44-\(UUID().uuidString)/update-gate.json").path
        app.configureAudioLevelMonitoringForTesting(engine: meter, gate: NativeUpdateGate(path: gatePath))
        app.voiceState.onModeChange = { [weak app] in app?.handleVoiceModeChangeForTesting($0) }
        app.voiceState.frontmostAppProvider = { nil }
        app.voiceState.sendCommand = { [weak self] in self?.commands.append($0) }
        app.externalStartCommandGraceDeadline = graceWindow ? CFAbsoluteTimeGetCurrent() + 60 : nil
        app.hotkeyEnabled = true
        app.voiceState.hotkeyEnabled = true
        app.configureHotkeyCallbacksForTesting()
        XCTAssertFalse(app.voiceState.isConnected)
        return (app, meter)
    }

    private func makeRouter() -> (VoiceState, VoiceBarCommandRouter) {
        let state = VoiceState()
        state.frontmostAppProvider = { nil }
        state.sendCommand = { [weak self] in self?.commands.append($0) }
        let router = VoiceBarCommandRouter(voiceState: state)
        state.onDaemonConnected = { [weak router] in router?.handleDaemonConnected() }
        return (state, router)
    }

    private func micOpened(_ state: VoiceState) throws {
        let takeID = try XCTUnwrap(records().last?["take_id"] as? String)
        state.handleEvent(["type": "state", "state": "recording", "mode": "ptt", "bar_owned": true, "take_id": takeID])
    }

    private func assertStartingShown(_ state: VoiceState, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(state.mode, .error, file: file, line: line)
        XCTAssertEqual(state.errorMessage, "VoiceLayer is starting", file: file, line: line)
    }

    // MARK: - Held across connect

    func testHeldKeyWaitsWithoutATakeThenStartsOnceAndReleaseStops() throws {
        let (app, meter) = makeApp()
        app.handleHotkeyKeyDown(from: .native)
        runMainLoop(until: { app.commandRouter.hasWaitingPress })

        XCTAssertTrue(app.commandRouter.hasWaitingPress, "the launch grace window no longer drops his key")
        XCTAssertTrue(takeCommands().isEmpty)
        XCTAssertEqual(app.voiceState.mode, .idle, "a waiting press is not a take")
        XCTAssertNil(app.voiceState.activeCaptureTakeID)
        XCTAssertNil(app.voiceState.pendingIntent)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .holding, "the existing held-key sign")
        XCTAssertEqual(meter.starts, 0, "no microphone meter while nothing was sent")

        app.voiceState.setConnectionStatus(true)

        XCTAssertEqual(records().count, 1)
        XCTAssertEqual(records().first?["press_to_talk"] as? Bool, true)
        XCTAssertFalse(app.commandRouter.hasWaitingPress)
        XCTAssertEqual(meter.starts, 1, "the ordinary connected take starts the meter as on main")
        try micOpened(app.voiceState)

        app.handleHotkeyKeyUp(from: .native)

        let stops = takeCommands().filter { $0["cmd"] as? String == "stop" }
        XCTAssertEqual(stops.count, 1)
        XCTAssertEqual(stops.first?["physical_press"] as? Bool, true)
        XCTAssertEqual(stops.first?["take_id"] as? String, records().first?["take_id"] as? String)
        XCTAssertEqual(records().count, 1)
    }

    func testReleaseBeforeConnectEndsThePressAndNothingOpensLater() {
        let (app, meter) = makeApp()
        app.handleHotkeyKeyDown(from: .native)
        runMainLoop(until: { app.commandRouter.hasWaitingPress })

        app.handleHotkeyKeyUp(from: .native)

        XCTAssertFalse(app.commandRouter.hasWaitingPress)
        assertStartingShown(app.voiceState)
        app.voiceState.setConnectionStatus(true)
        XCTAssertTrue(takeCommands().isEmpty)
        XCTAssertEqual(meter.starts, 0)
    }

    // MARK: - Locked and side button

    func testSideButtonClickWaitsLockedThenSecondClickStopsTheStartedTake() throws {
        let (app, meter) = makeApp()
        app.handleHotkeyMouseDown(from: .native)
        app.handleHotkeyMouseUp(from: .native)
        XCTAssertTrue(app.commandRouter.hasWaitingPress, "a click is hands-free and waits")
        XCTAssertEqual(meter.starts, 0)

        app.voiceState.setConnectionStatus(true)
        XCTAssertEqual(records().count, 1)
        try micOpened(app.voiceState)

        app.handleHotkeyMouseDown(from: .native)

        let stop = try XCTUnwrap(takeCommands().last)
        XCTAssertEqual(stop["cmd"] as? String, "stop")
        XCTAssertEqual(stop["physical_press"] as? Bool, true)
    }

    func testSecondClickBeforeConnectEndsTheLockedWait() {
        let (app, _) = makeApp()
        app.handleHotkeyMouseDown(from: .native)
        app.handleHotkeyMouseUp(from: .native)

        app.handleHotkeyMouseDown(from: .native)

        XCTAssertFalse(app.commandRouter.hasWaitingPress)
        assertStartingShown(app.voiceState)
        app.voiceState.setConnectionStatus(true)
        XCTAssertTrue(takeCommands().isEmpty)
    }

    func testDoubleTapLockWaitsAcrossReleaseThenStartsOnConnect() throws {
        let (state, router) = makeRouter()
        router.handleHotkeyHoldStart(physical: true)
        router.handleHotkeyDoubleTap()
        XCTAssertTrue(router.hasWaitingPress)
        XCTAssertTrue(takeCommands().isEmpty)

        state.setConnectionStatus(true)
        XCTAssertEqual(records().count, 1)
        try micOpened(state)
        router.handleHotkeyHoldEnd(holdDuration: 1) // A locked release never stops.
        XCTAssertEqual(takeCommands().count, 1)
        router.handlePhysicalPressStop()
        XCTAssertEqual(takeCommands().last?["physical_press"] as? Bool, true)
    }

    func testWaitExpiresVisiblyAndTheNextPressIsFresh() {
        let (app, _) = makeApp()
        app.commandRouter.waitingPressTimeout = 0.02
        app.handleHotkeyMouseDown(from: .native)
        app.handleHotkeyMouseUp(from: .native)

        runMainLoop(until: { !app.commandRouter.hasWaitingPress })

        assertStartingShown(app.voiceState)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .idle)
        app.voiceState.setConnectionStatus(true)
        XCTAssertTrue(takeCommands().isEmpty, "an expired press never starts later")

        app.voiceState.dismissError()
        app.handleHotkeyMouseDown(from: .native)
        app.handleHotkeyMouseUp(from: .native)
        XCTAssertEqual(records().count, 1, "the gesture was reset: this click starts, it does not stop")
    }

    func testEscapeWhileWaitingDropsThePressSilently() {
        let (app, _) = makeApp()
        app.handleHotkeyMouseDown(from: .native)
        app.handleHotkeyMouseUp(from: .native)

        app.commandRouter.handleEscape()

        XCTAssertFalse(app.commandRouter.hasWaitingPress)
        XCTAssertEqual(app.voiceState.mode, .idle)
        XCTAssertNil(app.voiceState.errorMessage)
        app.voiceState.setConnectionStatus(true)
        XCTAssertTrue(takeCommands().isEmpty)
    }

    // MARK: - Independent presses and reads

    func testASecondPressAfterAReleasedOneIsIndependent() throws {
        let (state, router) = makeRouter()
        router.handleHotkeyHoldStart(physical: true)
        router.handleHotkeyHoldEnd(holdDuration: 0.5)
        state.dismissError()
        router.handleHotkeyHoldStart(physical: true)

        state.setConnectionStatus(true)

        XCTAssertEqual(records().count, 1)
        XCTAssertFalse(takeCommands().contains { $0["cmd"] as? String == "stop" }, "B is still held")
        try micOpened(state)
        router.handleHotkeyHoldEnd(holdDuration: 1)
        XCTAssertEqual(takeCommands().last?["cmd"] as? String, "stop")
    }

    func testAReadArrivingWhileWaitingCannotTakeTheRelease() {
        let (state, router) = makeRouter()
        router.handleHotkeyHoldStart(physical: true)
        state.handleEvent(["type": "state", "state": "speaking", "text": "Read", "playback_id": "read", "generation": 1])
        XCTAssertEqual(state.mode, .speaking)

        router.handleHotkeyHoldEnd(holdDuration: 0.5)

        XCTAssertFalse(router.hasWaitingPress)
        XCTAssertEqual(state.mode, .speaking, "over a read the message is a notice, the read stays")
        state.setConnectionStatus(true)
        XCTAssertTrue(records().isEmpty)
    }

    func testAPressHeldOverAReadStartsFromTheReadOnConnect() {
        let (state, router) = makeRouter()
        router.handleHotkeyHoldStart(physical: true)
        state.handleEvent(["type": "state", "state": "speaking", "text": "Read", "playback_id": "read", "generation": 1])

        state.setConnectionStatus(true)

        XCTAssertEqual(records().count, 1)
        XCTAssertEqual(state.mode, .recording)
    }

    func testAPressAfterTheDaemonDroppedWaitsUntilItReturns() {
        let (state, router) = makeRouter()
        state.setConnectionStatus(true)
        state.setConnectionStatus(false)
        XCTAssertEqual(state.mode, .disconnected)

        router.handleHotkeyHoldStart(physical: true)
        XCTAssertTrue(router.hasWaitingPress)
        state.setConnectionStatus(true)

        XCTAssertEqual(records().count, 1)
    }

    /// Main's own path (B2 recheck): a daemon lost after the send does not wedge the next press.
    func testDaemonLostAfterTheSendDoesNotBlockTheNextPress() {
        let (state, router) = makeRouter()
        router.handleHotkeyHoldStart(physical: true)
        state.setConnectionStatus(true)
        XCTAssertEqual(records().count, 1)

        state.setConnectionStatus(false)
        state.setConnectionStatus(true)
        router.handleHotkeyHoldEnd(holdDuration: 1)
        router.handleHotkeyHoldStart(physical: true)

        XCTAssertEqual(records().count, 2)
    }

    // MARK: - Origin and suppressed socket starts

    func testOnlyHisOwnPressWaits() {
        let (app, _) = makeApp(graceWindow: false)
        app.handleLocalControlCommand(.startRecording)
        runMainLoop(until: { !self.records().isEmpty })

        XCTAssertFalse(app.commandRouter.hasWaitingPress)
        XCTAssertEqual(records().count, 1, "a socket start keeps today's send-and-reject path")

        let (state, router) = makeRouter()
        router.handleHotkeyHoldStart() // URL, pill and socket callers pass no physical origin.
        XCTAssertFalse(router.hasWaitingPress)
        XCTAssertEqual(records().count, 2)
        XCTAssertFalse(state.isConnected)
    }

    func testSuppressedSocketStartBeforeTheThresholdLeavesTheKeyGestureAlone() {
        let (app, _) = makeApp()
        app.handleHotkeyKeyDown(from: .native)
        app.handleLocalControlCommand(.startRecording)
        app.handleLocalControlCommand(.toggle)

        runMainLoop(until: { app.commandRouter.hasWaitingPress })
        XCTAssertTrue(app.commandRouter.hasWaitingPress, "the key still reached its hold start")
        app.handleHotkeyKeyUp(from: .native)
        assertStartingShown(app.voiceState)
    }

    func testSuppressedSocketStartAfterTheThresholdLeavesTheReleaseWithTheKey() {
        let (app, _) = makeApp()
        app.handleHotkeyKeyDown(from: .native)
        runMainLoop(until: { app.commandRouter.hasWaitingPress })

        app.handleLocalControlCommand(.startRecording)
        XCTAssertTrue(app.commandRouter.hasWaitingPress)
        XCTAssertEqual(app.voiceState.hotkeyPhase, .holding)

        app.handleHotkeyKeyUp(from: .native)
        assertStartingShown(app.voiceState)
    }

    func testSuppressedSocketStartDuringASideButtonPressLeavesItAlone() {
        let (app, _) = makeApp()
        app.handleHotkeyMouseDown(from: .native)
        app.handleLocalControlCommand(.startRecording)
        app.handleHotkeyMouseUp(from: .native)

        XCTAssertTrue(app.commandRouter.hasWaitingPress)
        app.voiceState.setConnectionStatus(true)
        XCTAssertEqual(records().count, 1)
    }

    private func runMainLoop(until condition: () -> Bool, timeout: TimeInterval = 5) {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
    }
}
