@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// W44: a physical press before the daemon's command client connects is held, not dropped. Each test orders the
/// press, release/Escape and connect events explicitly on the main actor; the connect call is the gate.
final class F5AtLaunchTests: XCTestCase {
    private func makeState() -> (VoiceState, () -> [[String: Any]]) {
        let state = VoiceState()
        state.frontmostAppProvider = { nil }
        var sent: [[String: Any]] = []
        state.sendCommand = { sent.append($0) }
        return (state, { sent })
    }

    private func records(_ commands: [[String: Any]]) -> [[String: Any]] {
        commands.filter { $0["cmd"] as? String == "record" }
    }

    func testPressBeforeDaemonConnectsIsHeldThenStartsOnConnect() throws {
        let (state, sent) = makeState()
        let router = VoiceBarCommandRouter(voiceState: state)
        XCTAssertFalse(state.isConnected)

        router.handleHotkeyHoldStart()

        XCTAssertTrue(sent().isEmpty, "nothing is sent while no daemon can receive it")
        let held = try XCTUnwrap(state.queuedRecordingTakeID)
        XCTAssertEqual(state.mode, .recording, "the existing booting wing shows the press was taken")
        XCTAssertFalse(state.captureLive, "not live until the recorder delivers audio")
        XCTAssertNil(state.errorMessage)

        state.setConnectionStatus(true)

        let record = try XCTUnwrap(records(sent()).first)
        XCTAssertEqual(records(sent()).count, 1)
        XCTAssertEqual(record["take_id"] as? String, held)
        XCTAssertEqual(record["press_to_talk"] as? Bool, true)
        XCTAssertNil(state.queuedRecordingTakeID)
        XCTAssertEqual(state.mode, .recording)

        // A connect snapshot afterwards does not send a second record.
        state.setConnectionStatus(true)
        XCTAssertEqual(records(sent()).count, 1)
    }

    func testReleaseWhileHeldStopsTheTakeOnceItOpens() throws {
        let (state, sent) = makeState()
        let router = VoiceBarCommandRouter(voiceState: state)

        router.handleHotkeyHoldStart()
        router.handleHotkeyHoldEnd(holdDuration: 0.5)
        XCTAssertTrue(sent().isEmpty)

        state.setConnectionStatus(true)
        let takeID = try XCTUnwrap(records(sent()).first?["take_id"] as? String)
        XCTAssertFalse(sent().contains { $0["cmd"] as? String == "stop" }, "stop waits for the take to open")

        state.handleEvent(["type": "state", "state": "recording", "mode": "ptt", "bar_owned": true, "take_id": takeID])

        let stop = try XCTUnwrap(sent().last)
        XCTAssertEqual(stop["cmd"] as? String, "stop")
        XCTAssertEqual(stop["take_id"] as? String, takeID)
        XCTAssertEqual(stop["physical_press"] as? Bool, true)
    }

    func testEscapeWhileHeldDropsThePressAndSendsNothing() {
        let (state, sent) = makeState()
        let router = VoiceBarCommandRouter(voiceState: state)

        router.handleHotkeyHoldStart()
        router.handleEscape()

        XCTAssertNil(state.queuedRecordingTakeID)
        XCTAssertEqual(state.mode, .idle)
        state.setConnectionStatus(true)
        XCTAssertTrue(records(sent()).isEmpty)
        XCTAssertFalse(sent().contains { $0["cmd"] as? String == "cancel" })
    }

    func testHeldPressFailsVisiblyWhenTheDaemonNeverConnects() {
        let (state, sent) = makeState()
        state.daemonWaitRecordTimeout = .milliseconds(20)
        let router = VoiceBarCommandRouter(voiceState: state)

        router.handleHotkeyHoldStart()
        runMainLoop(until: { state.mode == .error })

        XCTAssertEqual(state.mode, .error)
        XCTAssertEqual(state.errorMessage, "VoiceLayer is starting")
        XCTAssertNil(state.queuedRecordingTakeID)
        state.setConnectionStatus(true)
        XCTAssertTrue(records(sent()).isEmpty, "an expired press never starts later")
    }

    func testPressAfterTheDaemonDroppedIsHeldUntilItReturns() throws {
        let (state, sent) = makeState()
        state.setConnectionStatus(true)
        state.setConnectionStatus(false)
        XCTAssertEqual(state.mode, .disconnected)
        let router = VoiceBarCommandRouter(voiceState: state)

        router.handleHotkeyHoldStart()
        let held = try XCTUnwrap(state.queuedRecordingTakeID)
        XCTAssertTrue(sent().isEmpty)

        state.setConnectionStatus(true)
        XCTAssertEqual(records(sent()).first?["take_id"] as? String, held)
    }

    func testEscapeWhileHeldAfterADropReturnsToDisconnected() {
        let (state, _) = makeState()
        state.setConnectionStatus(true)
        state.setConnectionStatus(false)
        let router = VoiceBarCommandRouter(voiceState: state)

        router.handleHotkeyHoldStart()
        router.handleEscape()

        XCTAssertEqual(state.mode, .disconnected)
    }

    func testConnectedPressStillSendsImmediately() {
        let (state, sent) = makeState()
        state.setConnectionStatus(true)
        VoiceBarCommandRouter(voiceState: state).handleHotkeyHoldStart()
        XCTAssertEqual(records(sent()).count, 1)
        XCTAssertNil(state.queuedRecordingTakeID)
    }

    func testNonPhysicalStartsAreNotHeld() {
        let (state, sent) = makeState()
        state.record(pressToTalk: true)
        XCTAssertEqual(records(sent()).count, 1, "URL/socket/tap starts keep today's send-and-reject path")
        XCTAssertNil(state.queuedRecordingTakeID)
    }

    private func runMainLoop(until condition: () -> Bool, timeout: TimeInterval = 5) {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
    }
}
