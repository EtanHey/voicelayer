import AVFoundation
import Foundation

public protocol AudioLevelMonitoringInputNode {
    func inputFormat() -> AVAudioFormat?
    func installTap(
        bufferSize: AVAudioFrameCount,
        format: AVAudioFormat?,
        block: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void
    )
    func removeTap()
}

public protocol AudioLevelMonitoringEngine {
    var monitoringInputNode: AudioLevelMonitoringInputNode { get }
    func prepare()
    func start() throws
    func stop()
}

/// The real meter engine opens this Mac's microphone input, so it refuses to work inside a test process: a test
/// must inject a fake (`AudioLevelMonitor(engine:)`, `configureAudioLevelMonitoringForTesting`). Until 2026-11-13 a
/// test that forgot to opened the microphone on every suite run (#906). The refusal is loud: the default reporter
/// raises, which XCTest records as that test's failure.
public enum RealMicrophoneMeterGuard {
    /// True only where XCTest itself is loaded or the process is a test runner (`xctest`, or SwiftPM's
    /// `swiftpm-testing-helper`, which runs Swift Testing suites and need not load XCTest). Deliberately NOT the
    /// `XCTestConfigurationFilePath` environment variable: a child process can inherit it, and an app launched
    /// from a test runner must keep its real meter (Codex review of #909, claim 3).
    static let runsInsideTests: Bool =
        NSClassFromString("XCTestCase") != nil
            || ["xctest", "swiftpm-testing-helper"].contains(ProcessInfo.processInfo.processName)

    static let refusal =
        "AudioLevelMonitor: the real AVAudioEngine meter refuses to start inside a test process. Inject a fake engine."

    /// Test seam: what "inside a test process" means, and how a refusal is reported.
    public static var isTestProcess: () -> Bool = { runsInsideTests }
    static var report: (String) -> Void = { reason in
        NSException(name: .internalInconsistencyException, reason: reason).raise()
    }
}

struct RealMicrophoneMeterRefused: Error {}

final class AVAudioLevelMonitoringEngine: AudioLevelMonitoringEngine {
    /// Built on first real use only, so a refused engine never touches the audio device.
    private(set) var didBuildEngine = false
    private lazy var engine: AVAudioEngine = {
        didBuildEngine = true
        return AVAudioEngine()
    }()
    private lazy var inputNode = AVAudioLevelMonitoringInputNode(node: engine.inputNode)
    private var didReportRefusal = false

    /// True inside a test process; reports the refusal once per engine.
    private var refuses: Bool {
        guard RealMicrophoneMeterGuard.isTestProcess() else { return false }
        if !didReportRefusal {
            didReportRefusal = true
            RealMicrophoneMeterGuard.report(RealMicrophoneMeterGuard.refusal)
        }
        return true
    }

    var monitoringInputNode: AudioLevelMonitoringInputNode {
        refuses ? RefusedAudioLevelMonitoringInputNode() : inputNode
    }

    func prepare() {
        guard !refuses else { return }
        engine.prepare()
    }

    func start() throws {
        guard !refuses else { throw RealMicrophoneMeterRefused() }
        try engine.start()
    }

    func stop() {
        guard didBuildEngine else { return }
        engine.stop()
    }
}

/// Stands in for the input node of a refused real engine: no format, no tap, no device.
private struct RefusedAudioLevelMonitoringInputNode: AudioLevelMonitoringInputNode {
    func inputFormat() -> AVAudioFormat? { nil }
    func installTap(
        bufferSize _: AVAudioFrameCount,
        format _: AVAudioFormat?,
        block _: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void
    ) {}
    func removeTap() {}
}

private final class AVAudioLevelMonitoringInputNode: AudioLevelMonitoringInputNode {
    private let node: AVAudioInputNode
    private let bus: AVAudioNodeBus = 0

    init(node: AVAudioInputNode) {
        self.node = node
    }

    func inputFormat() -> AVAudioFormat? {
        node.inputFormat(forBus: bus)
    }

    func installTap(
        bufferSize: AVAudioFrameCount,
        format: AVAudioFormat?,
        block: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void
    ) {
        node.installTap(onBus: bus, bufferSize: bufferSize, format: format, block: block)
    }

    func removeTap() {
        node.removeTap(onBus: bus)
    }
}

/// The waveform's own microphone client. Opening one takes 100 ms and more (w94: up to 212 ms on an M1), so by default
/// every engine call runs on this monitor's serial queue: a press must reach the recorder without waiting for its
/// waveform. Calls keep their order, and a start that a later stop overtook never opens the microphone.
public final class AudioLevelMonitor {
    private let engine: AudioLevelMonitoringEngine
    private let onLevel: (Double?) -> Void
    /// Nil runs every engine call on the caller's thread (tests that count calls).
    private let queue: DispatchQueue?
    private let lock = NSLock()
    /// One meter session. Only a stop or a shutdown ends it: a second start (the press, then the daemon's
    /// acknowledgement) belongs to the running one, whose tap keeps delivering. Guarded by `lock`.
    private var session = 0
    // Touched only by engine work, which `queue` serialises.
    private var inputNode: AudioLevelMonitoringInputNode?
    private var isPrepared = false
    private var isRunning = false

    /// How long the final teardown waits for an engine call that is still inside CoreAudio.
    /// Tests shorten it.
    static var shutdownWait: TimeInterval = 2

    public static func makeQueue() -> DispatchQueue {
        DispatchQueue(label: "com.voicelayer.voicebar.level-meter", qos: .userInitiated)
    }

    public init(
        engine: AudioLevelMonitoringEngine,
        queue: DispatchQueue? = AudioLevelMonitor.makeQueue(),
        onLevel: @escaping (Double?) -> Void
    ) {
        self.engine = engine
        self.queue = queue
        self.onLevel = onLevel
    }

    public convenience init(onLevel: @escaping (Double?) -> Void) {
        self.init(engine: AVAudioLevelMonitoringEngine(), onLevel: onLevel)
    }

    /// The pending work holds the monitor, so `deinit` never runs beside an engine call.
    private func perform(_ work: @escaping () -> Void) {
        if let queue { queue.async(execute: work) } else { work() }
    }

    private func currentSession() -> Int {
        lock.lock(); defer { lock.unlock() }
        return session
    }

    private func endSession() -> Int {
        lock.lock(); defer { lock.unlock() }
        session += 1
        return session
    }

    /// A level from an ended session is dropped: it belongs to a take that already ended.
    private func report(_ level: Double?, for session: Int) {
        DispatchQueue.main.async {
            guard self.currentSession() == session else { return }
            self.onLevel(level)
        }
    }

    public func prepare() {
        perform { self.prepareEngine() }
    }

    private func prepareEngine() {
        guard !isPrepared else { return }
        inputNode = engine.monitoringInputNode
        _ = inputNode?.inputFormat()
        engine.prepare()
        isPrepared = true
    }

    public func start() {
        let session = currentSession()
        perform {
            guard self.currentSession() == session else { return }
            self.startEngine(session)
        }
    }

    private func startEngine(_ session: Int) {
        guard !isRunning else { return }
        prepareEngine()

        guard let inputNode else { return }
        let format = inputNode.inputFormat()

        inputNode.removeTap()
        inputNode.installTap(bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.report(Self.level(from: buffer), for: session)
        }

        do {
            try engine.start()
            isRunning = true
        } catch {
            inputNode.removeTap()
            engine.stop()
            report(nil, for: session)
            NSLog("[VoiceBar] AudioLevelMonitor failed to start: %@", String(describing: error))
        }
    }

    /// `closed` runs once the microphone client is really closed: on the main queue, or before this returns when the
    /// monitor has no queue.
    public func stop(closed: (() -> Void)? = nil) {
        let session = endSession()
        perform {
            if self.isRunning {
                self.inputNode?.removeTap()
                self.engine.stop()
                self.isRunning = false
            }
            self.report(nil, for: session)
            guard let closed else { return }
            if self.queue == nil { closed() } else { DispatchQueue.main.async(execute: closed) }
        }
    }

    /// Final teardown releases even a prepared-but-not-running input node, before it returns. An engine call stuck in
    /// CoreAudio cannot hold up a quit for longer than `shutdownWait`; the process exit closes the client then.
    /// True only when the client is confirmed closed.
    @discardableResult
    public func shutdown() -> Bool {
        let session = endSession()
        let done = DispatchSemaphore(value: 0)
        perform {
            self.inputNode?.removeTap()
            self.engine.stop()
            self.inputNode = nil
            self.isRunning = false
            self.isPrepared = false
            self.report(nil, for: session)
            done.signal()
        }
        guard done.wait(timeout: .now() + Self.shutdownWait) == .success else {
            NSLog("[VoiceBar] AudioLevelMonitor was still busy at shutdown")
            return false
        }
        return true
    }

    deinit {
        if isRunning || isPrepared {
            inputNode?.removeTap()
            engine.stop()
        }
    }

    public func restart() {
        stop()
        start()
    }

    public static func normalizeAveragePower(_ averagePower: Float) -> Double {
        let clamped = max(-120, min(0, averagePower))
        return Double((clamped + 120) / 120)
    }

    private static func level(from buffer: AVAudioPCMBuffer) -> Double {
        guard let channelData = buffer.floatChannelData?[0] else { return 0 }
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return 0 }

        var sum: Float = 0
        for index in 0 ..< frameLength {
            let sample = channelData[index]
            sum += sample * sample
        }

        let rms = sqrt(sum / Float(frameLength))
        guard rms > 0 else { return 0 }
        let averagePower = 20 * log10(rms)
        return normalizeAveragePower(averagePower)
    }
}
