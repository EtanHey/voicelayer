import AVFoundation
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// w94: the waveform's microphone client takes 100 ms and more to open. The press must reach the recorder first.
@MainActor final class PressBeforeWaveformTests: XCTestCase {
    private func openGate() throws -> (gate: NativeUpdateGate, admissions: () throws -> Int) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let path = root.appendingPathComponent("gate").path
        try Data(#"{"version":1,"kind":"OPEN","generation":0,"released":null}"#.utf8).write(to: URL(fileURLWithPath: path))
        try FileManager.default.createDirectory(atPath: path + ".admissions", withIntermediateDirectories: false)
        return (NativeUpdateGate(path: path), { try FileManager.default.contentsOfDirectory(atPath: path + ".admissions").count })
    }

    func testRecordIsSentWhileTheWaveformClientIsStillOpening() throws {
        let gate = try openGate().gate, engine = SlowLevelEngine(), app = AppDelegate()
        app.configureAudioLevelMonitoringForTesting(engine: engine, queue: AudioLevelMonitor.makeQueue())
        let state = VoiceState()
        state.mode = .idle
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        state.onModeChange = { if $0 == .recording { app.startAudioLevelMonitoring(gate: gate) } }
        state.sendCommand = { if $0["cmd"] as? String == "record" { engine.recordSent.signal() } }

        state.record(pressToTalk: true)

        XCTAssertEqual(engine.opened.wait(timeout: .now() + 5), .success, "the waveform client still opens")
        XCTAssertTrue(engine.sawRecordBeforeOpening, "`record` waited for the waveform's microphone client")
        XCTAssertFalse(engine.openedOnMainThread)
        app.stopAudioLevelMonitoring()
    }

    func testTheUpdateAdmissionIsHeldUntilTheClientIsReallyClosed() throws {
        let (gate, admissions) = try openGate()
        let engine = SlowLevelEngine(), app = AppDelegate()
        engine.recordSent.signal()
        app.configureAudioLevelMonitoringForTesting(engine: engine, queue: AudioLevelMonitor.makeQueue())
        app.startAudioLevelMonitoring(gate: gate)
        XCTAssertEqual(engine.opened.wait(timeout: .now() + 5), .success)

        app.stopAudioLevelMonitoring()
        XCTAssertEqual(try admissions(), 1, "an update must not see a free microphone while the client is open")
        engine.mayClose.signal()
        let deadline = Date().addingTimeInterval(5)
        while try admissions() != 0, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        XCTAssertEqual(try admissions(), 0)
        XCTAssertFalse(engine.isOpen)
    }

    /// w98: `record` shows recording at once, and the daemon's acknowledgement reports the same mode again.
    func testTheWaveformStillMovesAfterTheDaemonAcknowledgesThePress() throws {
        let gate = try openGate().gate, engine = SlowLevelEngine(), app = AppDelegate(), queue = AudioLevelMonitor.makeQueue()
        engine.recordSent.signal()
        engine.mayClose.signal()
        app.configureAudioLevelMonitoringForTesting(engine: engine, queue: queue)
        let state = app.voiceState
        state.mode = .idle
        state.isConnected = true
        state.frontmostAppProvider = { nil }
        var starts = 0, takeID: Any?
        state.onModeChange = { if $0 == .recording { starts += 1; app.startAudioLevelMonitoring(gate: gate) } }
        state.sendCommand = { if $0["cmd"] as? String == "record" { takeID = $0["take_id"] } }

        state.record(pressToTalk: true)
        queue.sync {}
        state.handleEvent(["type": "state", "state": "recording", "mode": "ptt", "bar_owned": true, "take_id": try XCTUnwrap(takeID)])
        queue.sync {}
        XCTAssertEqual(starts, 2, "this must be the real press-then-acknowledge sequence")
        XCTAssertNil(state.audioLevel)

        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 64))
        buffer.frameLength = 64
        for index in 0 ..< 64 { buffer.floatChannelData?[0][index] = 0.5 }
        try XCTUnwrap(engine.tap)(buffer, AVAudioTime(hostTime: 1))
        let main = expectation(description: "main")
        DispatchQueue.main.async { main.fulfill() }
        wait(for: [main], timeout: 5)
        XCTAssertGreaterThan(state.audioLevel ?? 0, 0.5, "the acknowledgement froze the waveform")
        app.stopAudioLevelMonitoring()
    }

    /// w98: both AppKit termination callbacks run the cleanup. A close stuck in CoreAudio is waited for once, and its
    /// admission is not given back by a process that cannot say the microphone is closed.
    func testAStuckCloseAtQuitIsWaitedForOnceAndKeepsItsAdmission() throws {
        let savedWait = AudioLevelMonitor.shutdownWait
        defer { AudioLevelMonitor.shutdownWait = savedWait }
        AudioLevelMonitor.shutdownWait = 0.05
        let (gate, admissions) = try openGate()
        let engine = SlowLevelEngine(), app = AppDelegate(), queue = AudioLevelMonitor.makeQueue()
        engine.recordSent.signal()
        app.configureAudioLevelMonitoringForTesting(engine: engine, queue: queue)
        app.voiceState.mode = .idle
        app.startAudioLevelMonitoring(gate: gate)
        queue.sync {}
        XCTAssertEqual(try admissions(), 1)

        XCTAssertEqual(app.applicationShouldTerminate(.shared), .terminateNow)
        app.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
        XCTAssertTrue(engine.isOpen, "the close must still be stuck here")
        XCTAssertEqual(try admissions(), 1, "released without a confirmed close")

        engine.mayClose.signal()
        queue.sync {}
        XCTAssertFalse(engine.isOpen)
        XCTAssertEqual(engine.stopCalls, 1, "the second callback queued and waited for another close")
        app.startAudioLevelMonitoring(gate: gate)
        queue.sync {}
        XCTAssertFalse(engine.isOpen, "nothing may open the microphone after the teardown")
    }

    func testAConfirmedCloseAtQuitReturnsEveryAdmission() throws {
        let (gate, admissions) = try openGate()
        let engine = SlowLevelEngine(), app = AppDelegate()
        engine.recordSent.signal(); engine.recordSent.signal()
        engine.mayClose.signal(); engine.mayClose.signal()
        app.configureAudioLevelMonitoringForTesting(engine: engine, queue: AudioLevelMonitor.makeQueue())
        app.voiceState.mode = .idle
        app.startAudioLevelMonitoring(gate: gate)
        app.stopAudioLevelMonitoring() // its close is confirmed only through main, which quits first
        app.startAudioLevelMonitoring(gate: gate)
        XCTAssertEqual(try admissions(), 2)

        XCTAssertEqual(app.applicationShouldTerminate(.shared), .terminateNow)
        XCTAssertEqual(try admissions(), 0)
        XCTAssertFalse(engine.isOpen)
    }
}

/// Opens only after `record` was sent, or after two seconds; closes only when told to.
private final class SlowLevelEngine: AudioLevelMonitoringEngine, AudioLevelMonitoringInputNode, @unchecked Sendable {
    let recordSent = DispatchSemaphore(value: 0), opened = DispatchSemaphore(value: 0), mayClose = DispatchSemaphore(value: 0)
    private(set) var sawRecordBeforeOpening = false, openedOnMainThread = false, isOpen = false, stopCalls = 0
    private(set) var tap: ((AVAudioPCMBuffer, AVAudioTime) -> Void)?
    var monitoringInputNode: AudioLevelMonitoringInputNode { self }
    func inputFormat() -> AVAudioFormat? { nil }
    func installTap(bufferSize _: AVAudioFrameCount, format _: AVAudioFormat?,
                    block: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void) { tap = block }
    func removeTap() {}
    func prepare() {}
    func start() throws {
        openedOnMainThread = Thread.isMainThread
        sawRecordBeforeOpening = recordSent.wait(timeout: .now() + 2) == .success
        isOpen = true
        opened.signal()
    }
    func stop() {
        stopCalls += 1
        guard isOpen else { return }
        _ = mayClose.wait(timeout: .now() + 10)
        isOpen = false
    }
}
