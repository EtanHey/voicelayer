import AVFoundation
@testable import VoiceBarUI
import XCTest

final class AudioLevelMonitorTests: XCTestCase {
    /// #906 review (Codex P2): the real meter engine must never open the microphone from a test process.
    func testRealEngineRefusesInsideATestProcessAndSaysSo() {
        let savedReport = RealMicrophoneMeterGuard.report
        defer { RealMicrophoneMeterGuard.report = savedReport }
        var reports: [String] = []
        RealMicrophoneMeterGuard.report = { reports.append($0) }
        XCTAssertTrue(RealMicrophoneMeterGuard.runsInsideTests, "this process must be recognised as a test process")

        let engine = AVAudioLevelMonitoringEngine()
        var levels: [Double?] = []
        let delivered = expectation(description: "a refused start reports no level")
        delivered.assertForOverFulfill = false // stop() reports "no level" once more
        let monitor = AudioLevelMonitor(engine: engine, queue: nil) { levels.append($0); delivered.fulfill() }

        monitor.start()
        wait(for: [delivered], timeout: 2)

        XCTAssertEqual(reports, [RealMicrophoneMeterGuard.refusal], "one loud refusal per engine")
        XCTAssertFalse(engine.didBuildEngine, "a refused engine never builds AVAudioEngine")
        XCTAssertEqual(levels.count, 1)
        XCTAssertNil(levels.first ?? 1)
        XCTAssertThrowsError(try engine.start()) { XCTAssertTrue($0 is RealMicrophoneMeterRefused) }
        monitor.stop()
        XCTAssertFalse(engine.didBuildEngine)
    }

    /// The guard is a test-process rule only: outside one, the real engine takes its normal path.
    func testRealEngineIsNotRefusedOutsideATestProcess() {
        let savedProbe = RealMicrophoneMeterGuard.isTestProcess
        let savedReport = RealMicrophoneMeterGuard.report
        defer { RealMicrophoneMeterGuard.isTestProcess = savedProbe; RealMicrophoneMeterGuard.report = savedReport }
        var reports = 0
        RealMicrophoneMeterGuard.report = { _ in reports += 1 }
        RealMicrophoneMeterGuard.isTestProcess = { false }

        let engine = AVAudioLevelMonitoringEngine()
        engine.stop() // the only call that is safe without a device: it must not build the engine or refuse

        XCTAssertEqual(reports, 0)
        XCTAssertFalse(engine.didBuildEngine)
    }

    func testPrepareWarmsEngineWithoutStartingIt() {
        let engine = AudioLevelMonitorEngineSpy()
        let monitor = AudioLevelMonitor(engine: engine, queue: nil) { _ in }

        monitor.prepare()

        XCTAssertEqual(engine.inputNodeAccessCount, 1)
        XCTAssertEqual(engine.prepareCallCount, 1)
        XCTAssertEqual(engine.startCallCount, 0)
    }

    func testStartReusesPreparedEngineAndInstallsTapOnce() {
        let engine = AudioLevelMonitorEngineSpy()
        let monitor = AudioLevelMonitor(engine: engine, queue: nil) { _ in }

        monitor.prepare()
        monitor.start()

        XCTAssertEqual(engine.inputNodeAccessCount, 1)
        XCTAssertEqual(engine.prepareCallCount, 1)
        XCTAssertEqual(engine.startCallCount, 1)
        XCTAssertEqual(engine.inputNode.installTapCallCount, 1)
    }

    func testStopRemovesTapAndStopsEngine() {
        let engine = AudioLevelMonitorEngineSpy()
        let monitor = AudioLevelMonitor(engine: engine, queue: nil) { _ in }

        monitor.start()
        let removeTapCountAfterStart = engine.inputNode.removeTapCallCount
        XCTAssertEqual(engine.inputNode.installTapCallCount, 1)
        XCTAssertEqual(engine.startCallCount, 1)

        monitor.stop()
        // stop() adds one more removeTap call
        XCTAssertEqual(engine.inputNode.removeTapCallCount, removeTapCountAfterStart + 1)
        XCTAssertEqual(engine.stopCallCount, 1)
    }

    func testDeinitCleansUpRunningEngine() {
        let engine = AudioLevelMonitorEngineSpy()
        var monitor: AudioLevelMonitor? = AudioLevelMonitor(engine: engine, queue: nil) { _ in }
        monitor?.start()

        let removeTapCountAfterStart = engine.inputNode.removeTapCallCount
        XCTAssertEqual(engine.inputNode.installTapCallCount, 1)
        XCTAssertEqual(engine.startCallCount, 1)

        // Deallocate without calling stop()
        monitor = nil

        // deinit should have cleaned up
        XCTAssertEqual(engine.inputNode.removeTapCallCount, removeTapCountAfterStart + 1)
        XCTAssertEqual(engine.stopCallCount, 1)
    }

    func testDeinitReleasesPreparedInputEvenWhenNotRunning() {
        let engine = AudioLevelMonitorEngineSpy()
        var monitor: AudioLevelMonitor? = AudioLevelMonitor(engine: engine, queue: nil) { _ in }
        monitor?.prepare()

        monitor = nil

        XCTAssertEqual(engine.inputNode.removeTapCallCount, 1)
        XCTAssertEqual(engine.stopCallCount, 1)
    }

    func testShutdownReleasesAPreparedButIdleInputAndAllowsFreshPreparation() {
        let engine = AudioLevelMonitorEngineSpy()
        let monitor = AudioLevelMonitor(engine: engine, queue: nil) { _ in }

        monitor.prepare()
        monitor.shutdown()
        monitor.prepare()

        XCTAssertEqual(engine.inputNode.removeTapCallCount, 1)
        XCTAssertEqual(engine.stopCallCount, 1)
        XCTAssertEqual(engine.inputNodeAccessCount, 2)
        XCTAssertEqual(engine.prepareCallCount, 2)
    }

    func testStartFailureRemovesTapAndStopsEngineDefensively() {
        let engine = AudioLevelMonitorEngineSpy()
        engine.shouldThrowOnStart = true
        let monitor = AudioLevelMonitor(engine: engine, queue: nil) { _ in }

        monitor.start()

        XCTAssertEqual(engine.inputNode.installTapCallCount, 1)
        XCTAssertEqual(engine.inputNode.removeTapCallCount, 2)
        XCTAssertEqual(engine.stopCallCount, 1)
    }

    /// w94: opening the client takes 100 ms and more, so the product's monitor must never do it on the caller's thread.
    func testTheDefaultMonitorOpensOffTheCallersThread() {
        let engine = AudioLevelMonitorEngineSpy()
        let opened = expectation(description: "opened")
        engine.onStart = { XCTAssertFalse(Thread.isMainThread); opened.fulfill() }
        let monitor = AudioLevelMonitor(engine: engine) { _ in }
        monitor.start()
        wait(for: [opened], timeout: 2)
        monitor.shutdown()
        XCTAssertEqual(engine.stopCallCount, 1, "shutdown closes the client before it returns")
    }

    func testAStopThatOvertakesTheStartNeverOpensTheMicrophone() {
        let engine = AudioLevelMonitorEngineSpy(), queue = AudioLevelMonitor.makeQueue()
        let monitor = AudioLevelMonitor(engine: engine, queue: queue) { _ in }
        queue.suspend()
        monitor.start()
        monitor.stop()
        queue.resume()
        queue.sync {}
        XCTAssertEqual(engine.startCallCount, 0)

        monitor.start()
        queue.sync {}
        XCTAssertEqual(engine.startCallCount, 1, "the next press opens it again")
        monitor.shutdown()
    }

    /// The open is held until shutdown has queued its close behind it: a shutdown that gives up waiting proves both.
    func testShutdownDuringAnOpenLeavesNoMicrophoneOpen() {
        let savedWait = AudioLevelMonitor.shutdownWait
        defer { AudioLevelMonitor.shutdownWait = savedWait }
        AudioLevelMonitor.shutdownWait = 0.05
        let engine = AudioLevelMonitorEngineSpy(), queue = AudioLevelMonitor.makeQueue()
        let opening = expectation(description: "opening"), mayOpen = DispatchSemaphore(value: 0)
        engine.onStart = { opening.fulfill(); _ = mayOpen.wait(timeout: .now() + 10) }
        let monitor = AudioLevelMonitor(engine: engine, queue: queue) { _ in }
        monitor.start()
        wait(for: [opening], timeout: 5)

        XCTAssertFalse(monitor.shutdown(), "an open still in flight is not a confirmed close")
        XCTAssertEqual(engine.stopCallCount, 0, "the open still blocks the close")
        mayOpen.signal()
        queue.sync {}
        XCTAssertEqual(engine.lastCall, "stop")
    }

    /// w98: the press starts the meter and the daemon's acknowledgement starts it again.
    func testASecondStartKeepsTheRunningTapAndOnlyAStopRetiresIt() throws {
        let engine = AudioLevelMonitorEngineSpy(), queue = AudioLevelMonitor.makeQueue()
        var levels: [Double?] = []
        let monitor = AudioLevelMonitor(engine: engine, queue: queue) { levels.append($0) }
        let buffer = try XCTUnwrap(loudBuffer())
        func settle() { queue.sync {}; let main = expectation(description: "main"); DispatchQueue.main.async { main.fulfill() }; wait(for: [main], timeout: 5) }

        monitor.start()
        queue.sync {}
        let firstTap = try XCTUnwrap(engine.inputNode.tap)
        monitor.start()
        queue.sync {}
        XCTAssertEqual(engine.inputNode.installTapCallCount, 1, "the running tap is the only one")
        firstTap(buffer, AVAudioTime(hostTime: 1))
        settle()
        XCTAssertEqual(levels.compactMap { $0 }.count, 1, "the acknowledgement silenced the waveform")

        monitor.stop()
        monitor.start()
        settle()
        XCTAssertEqual(engine.inputNode.installTapCallCount, 2)
        levels = []
        firstTap(buffer, AVAudioTime(hostTime: 2))
        settle()
        XCTAssertEqual(levels.count, 0, "a retired tap must not draw into the next take")
        try XCTUnwrap(engine.inputNode.tap)(buffer, AVAudioTime(hostTime: 3))
        settle()
        XCTAssertEqual(levels.compactMap { $0 }.count, 1)
        monitor.shutdown()
    }

    private func loudBuffer() -> AVAudioPCMBuffer? {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 64) else { return nil }
        buffer.frameLength = 64
        for index in 0 ..< 64 { buffer.floatChannelData?[0][index] = 0.5 }
        return buffer
    }

    func testNormalizePowerClampsAndMapsIntoWaveformRange() {
        XCTAssertEqual(AudioLevelMonitor.normalizeAveragePower(-120), 0, accuracy: 0.001)
        XCTAssertEqual(AudioLevelMonitor.normalizeAveragePower(-10), 0.917, accuracy: 0.01)
        XCTAssertEqual(AudioLevelMonitor.normalizeAveragePower(10), 1, accuracy: 0.001)
    }
}

private final class AudioLevelMonitorEngineSpy: AudioLevelMonitoringEngine {
    let inputNode = AudioLevelMonitorInputNodeSpy()
    private(set) var inputNodeAccessCount = 0
    private(set) var prepareCallCount = 0
    private(set) var startCallCount = 0
    private(set) var stopCallCount = 0
    private(set) var lastCall = ""
    var shouldThrowOnStart = false
    var onStart: () -> Void = {}

    var monitoringInputNode: AudioLevelMonitoringInputNode {
        inputNodeAccessCount += 1
        return inputNode
    }

    func prepare() {
        prepareCallCount += 1
    }

    func start() throws {
        startCallCount += 1
        onStart()
        lastCall = "start"
        if shouldThrowOnStart {
            throw NSError(domain: "AudioLevelMonitorEngineSpy", code: 1)
        }
    }

    func stop() {
        stopCallCount += 1
        lastCall = "stop"
    }
}

private final class AudioLevelMonitorInputNodeSpy: AudioLevelMonitoringInputNode {
    private(set) var installTapCallCount = 0
    private(set) var removeTapCallCount = 0
    private(set) var tap: ((AVAudioPCMBuffer, AVAudioTime) -> Void)?

    func inputFormat() -> AVAudioFormat? {
        nil
    }

    func installTap(
        bufferSize _: AVAudioFrameCount,
        format _: AVAudioFormat?,
        block: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void
    ) {
        installTapCallCount += 1
        tap = block
    }

    func removeTap() {
        removeTapCallCount += 1
    }
}
