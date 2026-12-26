import Darwin
import Foundation
@testable import VoiceBar

/// A microphone that takes its time to open and then delivers 10 ms buffers at the pace of the clock. Every sample
/// carries its own number, so a lost, repeated or moved sample shows; `marker` is a sound at one moment in the room.
final class PacedMicrophone: PressRecorderDevice, @unchecked Sendable {
    static let rate = 16000
    static let markerValue: Int16 = -20000
    let openDelay: TimeInterval
    /// Host time of a 10 ms sound in the room.
    var marker: UInt64?
    private let lock = NSLock()
    private var opened = 0, open = false
    /// The device cannot be opened.
    var refuses = false
    /// How long the device takes to close.
    var closeDelay: TimeInterval = 0
    private var onLost: ((String) -> Void)?
    /// One per opening, so a test can deliver a report that comes late.
    private(set) var lossReports: [(String) -> Void] = []
    private var running: DispatchSemaphore?
    private var stopping = false

    init(openDelay: TimeInterval = 0.04) { self.openDelay = openDelay }

    var opens: Int { lock.withLock { opened } }
    var isOpen: Bool { lock.withLock { open } }
    func lose(_ reason: String) { lock.withLock { onLost }?(reason) }

    func prepare() {}

    func start(onAudio: @escaping ([Int16], UInt64) -> Void, onLost: @escaping (String) -> Void) throws -> PressRecorderFormat {
        if refuses { throw CocoaError(.featureUnsupported) }
        let done = DispatchSemaphore(value: 0)
        lock.withLock { opened += 1; open = true; stopping = false; self.onLost = onLost; lossReports.append(onLost); running = done }
        Thread.sleep(forTimeInterval: openDelay)
        let began = DispatchTime.now().uptimeNanoseconds, count = Self.rate / 100
        let thread = Thread { [self] in
            var buffer = 0
            while !lock.withLock({ stopping }) {
                let start = began + UInt64(buffer) * 10_000_000, due = start + 10_000_000
                let now = DispatchTime.now().uptimeNanoseconds
                if due > now { Thread.sleep(forTimeInterval: Double(due - now) / 1e9) }
                if lock.withLock({ stopping }) { break }
                let sounding = marker.map { start <= $0 && $0 < due } ?? false
                onAudio((0 ..< count).map { sounding ? Self.markerValue : Self.value(buffer * count + $0) }, start)
                buffer += 1
            }
            done.signal()
        }
        thread.qualityOfService = .userInteractive
        thread.start()
        return PressRecorderFormat(sampleRate: Self.rate, channels: 1, transport: "fake")
    }

    func stop() {
        let done = lock.withLock { () -> DispatchSemaphore? in stopping = true; defer { running = nil }; return running }
        _ = done?.wait(timeout: .now() + 2)
        if done != nil { Thread.sleep(forTimeInterval: closeDelay) }
        lock.withLock { open = false; onLost = nil }
    }

    static func value(_ index: Int) -> Int16 { Int16(index % 16000) }

    /// Nil when every sample follows the one before it, else where it breaks.
    static func gap(in samples: [Int16]) -> Int? {
        guard let anchor = samples.firstIndex(where: { $0 != markerValue }) else { return nil }
        let offset = Int(samples[anchor]) - anchor % 16000 + 16000
        return samples.indices.first { samples[$0] != markerValue && samples[$0] != value(offset + $0) }
    }
}

/// A dictation VoiceBar wrote for the archive.
struct KeptFile {
    let name: String, samples: [Int16], permissions: Int
    var channels = 0, rate = 0

    static func all(beside socketPath: String) -> [KeptFile] {
        let directory = KeptTake.directory(in: (socketPath as NSString).deletingLastPathComponent)
        return ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? []).sorted().compactMap { name in
            guard name.hasSuffix(".wav"), let data = FileManager.default.contents(atPath: "\(directory)/\(name)"), data.count >= 44 else { return nil }
            func number(_ at: Int, _ size: Int) -> Int { (0 ..< size).reduce(0) { $0 | Int(data[at + $1]) << (8 * $1) } }
            guard number(40, 4) == data.count - 44 else { return nil }
            let mode = (try? FileManager.default.attributesOfItem(atPath: "\(directory)/\(name)"))?[.posixPermissions] as? Int
            let samples = data.dropFirst(44).withUnsafeBytes { bytes in (0 ..< bytes.count / 2).map { bytes.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self) } }
            return KeptFile(name: name, samples: samples, permissions: mode ?? 0, channels: number(22, 2), rate: number(24, 4))
        }
    }
}

/// The daemon's end of the recorder socket.
final class RecorderReader {
    private let descriptor: Int32
    private(set) var header: [String: Any] = [:]
    private(set) var ready: [String: Any]?
    private(set) var reason: String?
    private(set) var samples: [Int16] = []

    /// Nil when VoiceBar refuses the token or nobody listens.
    init?(_ source: Any?, token: String? = nil) {
        guard let source = source as? [String: Any], let path = source["path"] as? String,
              let token = token ?? source["token"] as? String else { return nil }
        descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        var on: Int32 = 1, limit = timeval(tv_sec: 8, tv_usec: 0)
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { target in path.utf8CString.withUnsafeBytes { target.copyMemory(from: $0) } }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard connected == 0 else { return nil }
        send(["token": token])
        var line = Data()
        while let byte = read(1), byte[0] != 0x0A { line.append(byte) }
        guard let header = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { return nil }
        self.header = header
    }

    deinit { close(descriptor) }

    func send(_ message: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(0x0A)
        _ = data.withUnsafeBytes { Darwin.write(descriptor, $0.baseAddress, $0.count) }
    }

    /// Reads frames until `enough` says so, the end frame, or eight seconds without a byte.
    @discardableResult
    func readFrames(until enough: (RecorderReader) -> Bool = { _ in false }) -> RecorderReader {
        while reason == nil, !enough(self), let head = read(5) {
            let count = head.dropFirst().enumerated().reduce(0) { $0 | Int($1.element) << (8 * $1.offset) }
            guard let body = read(count) else { break }
            switch head[0] {
            case 0x41: body.withUnsafeBytes { samples.append(contentsOf: $0.bindMemory(to: Int16.self)) }
            case 0x52: ready = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
            default: reason = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["reason"] as? String
            }
        }
        return self
    }

    var firstSampleMs: Double? { ready?["first_sample_ms"] as? Double }

    private func read(_ count: Int) -> Data? {
        var data = Data(count: count), got = 0
        while got < count {
            let part = data.withUnsafeMutableBytes { Darwin.read(descriptor, $0.baseAddress! + got, count - got) }
            if part < 0, errno == EINTR { continue }
            guard part > 0 else { return nil }
            got += part
        }
        return data
    }
}
