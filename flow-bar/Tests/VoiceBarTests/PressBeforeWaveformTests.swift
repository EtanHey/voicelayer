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
}

/// Opens only after `record` was sent, or after two seconds; closes only when told to.
private final class SlowLevelEngine: AudioLevelMonitoringEngine, AudioLevelMonitoringInputNode, @unchecked Sendable {
    let recordSent = DispatchSemaphore(value: 0), opened = DispatchSemaphore(value: 0), mayClose = DispatchSemaphore(value: 0)
    private(set) var sawRecordBeforeOpening = false, openedOnMainThread = false, isOpen = false
    var monitoringInputNode: AudioLevelMonitoringInputNode { self }
    func inputFormat() -> AVAudioFormat? { nil }
    func installTap(bufferSize _: AVAudioFrameCount, format _: AVAudioFormat?,
                    block _: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void) {}
    func removeTap() {}
    func prepare() {}
    func start() throws {
        openedOnMainThread = Thread.isMainThread
        sawRecordBeforeOpening = recordSent.wait(timeout: .now() + 2) == .success
        isOpen = true
        opened.signal()
    }
    func stop() {
        guard isOpen else { return }
        _ = mayClose.wait(timeout: .now() + 2)
        isOpen = false
    }
}
