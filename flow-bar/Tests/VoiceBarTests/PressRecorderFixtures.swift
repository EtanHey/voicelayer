import Darwin
import Foundation
@testable import VoiceBar

/// A wait that ends on time. macOS lets an ordinary sleep end late, to wake up less often: up to 150 ms for a process it
/// runs at low priority, as GitHub's Macs do with the tests. `taskpolicy -c utility` shows it on any Mac.
func waitExactly(_ seconds: TimeInterval) {
    guard seconds > 0 else { return }
    let over = DispatchSemaphore(value: 0)
    let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .global(qos: .userInteractive))
    timer.setEventHandler { over.signal() }
    timer.schedule(deadline: .now() + seconds, leeway: .nanoseconds(0))
    timer.resume()
    over.wait()
    timer.cancel()
}

/// A microphone that takes its time to open and then delivers 10 ms buffers at the pace of the clock. Every sample
/// carries its own number, so a lost, repeated or moved sample shows; `marker` is a sound at one moment in the room.
final class PacedMicrophone: PressRecorderDevice, @unchecked Sendable {
    static let rate = 16000
    static let markerValue: Int16 = -20000
    let openDelay: TimeInterval
    /// Host time of a 10 ms sound in the room.
    var marker: UInt64?
    /// What the room sounds like, by sample since the microphone opened, instead of the counted samples.
    var room: [Int16]?
    private let lock = NSLock()
    private var opened = 0, open = false, handedOut = 0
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
    /// Samples handed out since the device was opened last: the next one carries this number.
    var delivered: Int { lock.withLock { handedOut } }
    func lose(_ reason: String) { lock.withLock { onLost }?(reason) }

    func prepare() {}

    func start(onAudio: @escaping ([Int16], UInt64) -> Void, onLost: @escaping (String) -> Void) throws -> PressRecorderFormat {
        if refuses { throw CocoaError(.featureUnsupported) }
        let done = DispatchSemaphore(value: 0)
        lock.withLock { opened += 1; open = true; stopping = false; handedOut = 0; self.onLost = onLost; lossReports.append(onLost); running = done }
        waitExactly(openDelay)
        let began = DispatchTime.now().uptimeNanoseconds, count = Self.rate / 100
        let thread = Thread { [self] in
            var buffer = 0
            while !lock.withLock({ stopping }) {
                let start = began + UInt64(buffer) * 10_000_000, due = start + 10_000_000
                let now = DispatchTime.now().uptimeNanoseconds
                if due > now { waitExactly(Double(due - now) / 1e9) }
                if lock.withLock({ stopping }) { break }
                let sounding = marker.map { start <= $0 && $0 < due } ?? false
                onAudio((0 ..< count).map {
                    let index = buffer * count + $0
                    return sounding ? Self.markerValue : room.map { index < $0.count ? $0[index] : 0 } ?? Self.value(index)
                }, start)
                buffer += 1
                lock.withLock { handedOut = buffer * count }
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
        if done != nil { waitExactly(closeDelay) }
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
    private(set) var tailMs: Int?
    private(set) var spokeOn: Bool?
    private(set) var samples: [Int16] = []

    /// Nil when VoiceBar refuses the token or nobody listens.
    /// `readsTail` false is a daemon from before w146.
    init?(_ source: Any?, token: String? = nil, readsTail: Bool = true) {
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
        send(readsTail ? ["token": token, "reads_tail": true] : ["token": token])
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
            default:
                let last = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
                reason = last?["reason"] as? String
                tailMs = last?["tail_ms"] as? Int
                spokeOn = last?["spoke_on"] as? Bool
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

/// Reads a take on a thread of its own, as a daemon that is alive does, while main goes on.
final class DrainingReader: @unchecked Sendable {
    private let reader: RecorderReader
    private let lock = NSLock()
    private var count = 0, finished = false

    init(_ reader: RecorderReader) {
        self.reader = reader
        let thread = Thread { [self] in
            reader.readFrames { [self] in let got = $0.samples.count; lock.withLock { count = got }; return false }
            lock.withLock { count = reader.samples.count; finished = true }
        }
        thread.start()
    }

    var received: Int { lock.withLock { count } }
    var isDone: Bool { lock.withLock { finished } }
    /// Only once `isDone`.
    var reason: String? { isDone ? reader.reason : nil }
    var samples: [Int16] { isDone ? reader.samples : [] }
}

/// A daemon at the end of VoiceBar's command socket: says hello, reads its commands on a thread of its own, sends events.
final class CommandClient: @unchecked Sendable {
    private let descriptor: Int32
    private var closed = false
    private let lock = NSLock()
    private var received: [[String: Any]] = []

    init?(path: String, pid: Int) {
        descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        var on: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { target in path.utf8CString.withUnsafeBytes { target.copyMemory(from: $0) } }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard connected == 0 else { close(descriptor); return nil }
        let thread = Thread { [self] in
            defer { lock.withLock { closed = true; Darwin.close(descriptor) } }
            var line = Data(), byte: UInt8 = 0
            while true {
                let got = Darwin.read(descriptor, &byte, 1)
                if got < 0, errno == EINTR { continue }
                guard got == 1 else { return }
                guard byte == 0x0A else { line.append(byte); continue }
                if let command = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                    lock.withLock { self.received.append(command) }
                }
                line = Data()
            }
        }
        thread.start()
        send(["type": "client_hello", "role": "mcp-daemon", "pid": pid, "accepts_commands": true, "press_recorder": 1])
    }

    /// Wake the reader. Only it closes the descriptor, after the last read.
    func hangUp() { lock.withLock { if !closed { shutdown(descriptor, SHUT_RDWR) } } }

    func commands(_ name: String) -> [[String: Any]] { lock.withLock { received.filter { $0["cmd"] as? String == name } } }

    func send(_ message: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(0x0A)
        data.withUnsafeBytes { bytes in
            var at = 0
            while at < bytes.count {
                let wrote = Darwin.write(descriptor, bytes.baseAddress! + at, bytes.count - at)
                if wrote < 0, errno == EINTR { continue }
                guard wrote > 0 else { return }
                at += wrote
            }
        }
    }

    func accept(_ record: [String: Any]) {
        send(["type": "ack", "command": "record", "outcome": "accept", "id": record["id"] ?? ""])
    }

    /// What `publishRecordingJobs` sends: every job, and which one has the microphone.
    func sendJobs(_ jobs: [(id: String, phase: String)]) {
        let microphone = jobs.first { ["capturing", "draining"].contains($0.phase) }?.id
        send(["type": "state", "source": "recording", "state": microphone != nil ? "recording" : jobs.isEmpty ? "idle" : "transcribing",
              "mic_take_id": microphone ?? NSNull(), "processing_count": 0,
              "recording_jobs": jobs.map { ["take_id": $0.id, "kind": "live", "phase": $0.phase] }])
    }

    /// Its microphone is open for this take.
    func sendOpened(_ id: String) {
        send(["type": "state", "state": "recording", "mode": "ptt", "bar_owned": true, "take_id": id, "job_kind": "live",
              "mic_take_id": id, "recording_jobs": [["take_id": id, "kind": "live", "phase": "capturing"]]])
    }

    func sendText(_ text: String, of id: String) {
        send(["type": "transcription", "take_id": id, "job_kind": "live", "delivery_id": id, "text": text])
    }
}

/// Made-up sound at 16 kHz: "words" of noise bursts over a steady room. Levels are dB below full scale.
struct MadeUpSound {
    static let rate = 16000
    private(set) var samples: [Float] = []
    private var seed: UInt32 = 7
    var room: Float
    /// A low hum of this level, beside the room's noise.
    var hum: Float = -200
    init(room: Float) { self.room = room }

    var ms: Int { samples.count / 16 }
    var pcm: [Int16] { samples.map { Int16(max(-1, min(1, $0)) * 32767) } }

    private mutating func noise() -> Float {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        return Float(seed >> 8) / Float(1 << 24) * 2 - 1
    }
    /// White noise has all its parts; `bright` leaves the low ones out, like an "s".
    mutating func add(_ milliseconds: Int, _ level: Float?, bright: Bool = false) {
        let quiet = pow(10, room / 20) * sqrt(Float(3)), loud = level.map { pow(10, $0 / 20) * sqrt(Float(3)) } ?? 0
        let low = pow(10, hum / 20) * sqrt(Float(2))
        var before: Float = 0
        for _ in 0 ..< milliseconds * 16 {
            let value = noise(), shaped = bright ? (value - before) / sqrt(Float(2)) : value
            before = value
            samples.append(noise() * quiet + shaped * loud + low * sin(Float(samples.count) * 2 * .pi * 100 / 16000))
        }
    }
    /// Syllables of 200 ms with 60 ms between them.
    mutating func speak(_ milliseconds: Int, _ level: Float) {
        var left = milliseconds
        while left > 0 {
            add(min(200, left), level); left -= 200
            if left > 0 { add(min(60, left), nil); left -= 60 }
        }
    }
    /// The key: gone after 15 ms.
    mutating func click(_ level: Float) {
        for index in 0 ..< 320 { samples.append(noise() * pow(10, level / 20) * exp(-Float(index) / 40)) }
    }
}
