import Foundation

/// The private socket the daemon fetches a take from: this user only, one connection per take.
/// VoiceBar sends one JSON header line, then frames: a type byte, a little-endian length, the payload.
/// The daemon sends JSON lines: `{"token": …, "reads_tail": true}` first, then `{"cmd": "stop"}` or `{"cmd": "close"}`.
final class PressRecorderServer {
    private let path: String
    private let onConnection: (PressRecorderConnection) -> Void
    private let queue = DispatchQueue(label: "com.voicelayer.voicebar.press-recorder.accept", qos: .userInteractive)
    private var source: DispatchSourceRead?

    init(path: String, onConnection: @escaping (PressRecorderConnection) -> Void) {
        self.path = path
        self.onConnection = onConnection
    }

    /// One listener per app process, so a second VoiceBar never takes over this one's takes.
    static func path(in directory: String, pid: Int32 = getpid()) -> String { "\(directory)/rec-\(pid).sock" }

    /// Sockets of VoiceBars that no longer run.
    static func sweepStale(in directory: String) {
        for name in (try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? [] {
            guard name.hasPrefix("rec-"), name.hasSuffix(".sock"), let pid = Int32(name.dropFirst(4).dropLast(5)),
                  kill(pid, 0) != 0, errno == ESRCH else { continue }
            unlink("\(directory)/\(name)")
        }
    }

    /// A first install has no state folder yet, so it is made here.
    func start() -> Bool {
        try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent,
                                                 withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = path.utf8CString
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { return false }
        withUnsafeMutableBytes(of: &address.sun_path) { target in bytes.withUnsafeBytes { target.copyMemory(from: $0) } }
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { return false }
        unlink(path)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, chmod(path, 0o600) == 0, listen(listener, 8) == 0 else {
            close(listener)
            return false
        }
        _ = fcntl(listener, F_SETFD, FD_CLOEXEC)
        let source = DispatchSource.makeReadSource(fileDescriptor: listener, queue: queue)
        source.setEventHandler { [onConnection] in
            let client = accept(listener, nil, nil)
            guard client >= 0 else { return }
            let connection = PressRecorderConnection(client)
            var uid = uid_t(), gid = gid_t()
            guard getpeereid(client, &uid, &gid) == 0, uid == getuid() else { return }
            Thread.startUserInteractive("VoiceBar.PressRecorder.Send") { onConnection(connection) }
        }
        source.setCancelHandler { close(listener) }
        source.resume()
        self.source = source
        return true
    }

    func stop() {
        source?.cancel()
        source = nil
        unlink(path)
    }
}

private extension Thread {
    static func startUserInteractive(_ name: String, _ body: @escaping () -> Void) {
        let thread = Thread(block: body)
        thread.name = name
        thread.qualityOfService = .userInteractive
        thread.start()
    }
}

/// One daemon connection. Writes block, on a thread of their own, so a stalled daemon costs memory and never sound.
/// The descriptor closes when the last user of this object is done with it.
final class PressRecorderConnection: @unchecked Sendable {
    enum Frame: UInt8 { case ready = 0x52, sound = 0x41, end = 0x45 } // R, A, E

    private let descriptor: Int32
    private var pending = Data()

    init(_ descriptor: Int32) {
        self.descriptor = descriptor
        var on: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
        _ = fcntl(descriptor, F_SETFL, fcntl(descriptor, F_GETFL) & ~O_NONBLOCK)
    }

    deinit { close(descriptor) }

    /// Nil on a timeout, the end of the connection, or anything that is not one short JSON object.
    func readMessage(timeout: Int) -> [String: Any]? {
        setReadTimeout(timeout)
        defer { setReadTimeout(0) }
        return nextMessage()
    }

    /// Delivers every message, then nil once when the daemon's end is gone.
    func readMessages(_ handle: @escaping ([String: Any]?) -> Void) {
        Thread.startUserInteractive("VoiceBar.PressRecorder.Receive") { [self] in
            while let message = nextMessage() { handle(message) }
            handle(nil)
        }
    }

    func writeLine(_ object: [String: Any]) -> Bool {
        guard var data = try? JSONSerialization.data(withJSONObject: object) else { return false }
        data.append(0x0A)
        return write(data)
    }

    func writeFrame(_ type: Frame, _ object: [String: Any]) -> Bool {
        guard let body = try? JSONSerialization.data(withJSONObject: object) else { return false }
        return write(Self.head(type, body.count) + body)
    }

    func writeSound(_ samples: [Int16]) -> Bool {
        var data = Self.head(.sound, samples.count * 2)
        samples.withUnsafeBytes { data.append(contentsOf: $0) } // Every Mac is little-endian.
        return write(data)
    }

    /// Everything written still arrives; the daemon then sees the end.
    func finish() { shutdown(descriptor, SHUT_WR) }

    private static func head(_ type: Frame, _ count: Int) -> Data {
        var data = Data([type.rawValue])
        withUnsafeBytes(of: UInt32(count).littleEndian) { data.append(contentsOf: $0) }
        return data
    }

    private func write(_ data: Data) -> Bool {
        data.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let count = Darwin.write(descriptor, bytes.baseAddress! + sent, bytes.count - sent)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { return false }
                sent += count
            }
            return true
        }
    }

    private func nextMessage() -> [String: Any]? {
        while true {
            if let newline = pending.firstIndex(of: 0x0A) {
                guard newline - pending.startIndex <= 4096 else { return nil }
                let line = pending[pending.startIndex ..< newline]
                pending = Data(pending[pending.index(after: newline)...])
                return (try? JSONSerialization.jsonObject(with: line)) as? [String: Any]
            }
            guard pending.count < 4096 else { return nil }
            var chunk = [UInt8](repeating: 0, count: 1024)
            let count = read(descriptor, &chunk, chunk.count)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { return nil }
            pending.append(contentsOf: chunk[0 ..< count])
        }
    }

    private func setReadTimeout(_ seconds: Int) {
        var limit = timeval(tv_sec: seconds, tv_usec: 0)
        setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
    }
}
