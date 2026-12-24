import Foundation
import os

/// What the microphone delivers: rate and channels stay the ones reported at start, even if the device changes later.
struct PressRecorderFormat: Equatable {
    var sampleRate: Int
    var channels: Int
    /// How the input is attached (built-in, bluetooth, usb, ...). Never its name.
    var transport: String
}

/// The one microphone client of `PressRecorder`. `prepare`, `start` and `stop` are called on the recorder's queue only.
protocol PressRecorderDevice: AnyObject {
    /// Gets ready without opening the microphone.
    func prepare()
    /// `onAudio` may run on the audio thread: interleaved samples and the host time (ns) of the first one.
    func start(onAudio: @escaping (_ samples: [Int16], _ hostNanos: UInt64) -> Void,
               onLost: @escaping (_ reason: String) -> Void) throws -> PressRecorderFormat
    /// Returns once the microphone is closed.
    func stop()
}

/// Records from the moment the key goes down (w99). It lives beside main and the daemon, so neither has to be quick.
///
/// Sound exists only in this process's memory until a press has become a dictation (`claim`). It then leaves only over a
/// private socket, to the daemon that shows the take's token. A press nobody claims is wiped and the microphone closes.
/// The device is open exactly while some take wants sound; nothing is open between takes.
/// Model: `formal/press-recorder`.
final class PressRecorder: @unchecked Sendable {
    typealias PressID = UInt64

    struct Limits {
        /// A press nobody claimed, or a claimed take no daemon fetched: closed and wiped after this.
        /// 10 s matches the waiting press (w44), so a stalled main thread or daemon does not cost his words.
        var ownerless: TimeInterval = 10
        /// Sound kept after Stop, so the end of the last word is not clipped.
        var stopTail: TimeInterval = 0.25
        /// A daemon that stopped reading for this many bytes is gone; the take ends as a lost recorder.
        var heldBytes = 256 * 1024 * 1024
    }

    /// Everything about one take. Guarded by `lock` unless noted.
    private final class Take {
        let press: PressID
        let token = UUID().uuidString
        var takeID: String?
        var wantsSound = false
        var started = false
        var stopRequested = false
        var chunks: [[Int16]] = []
        var heldBytes = 0
        var capturedSamples = 0
        var format: PressRecorderFormat?
        /// Set once this take no longer uses the microphone.
        var ended: String?
        var connected = false
        /// Milestones in host nanoseconds.
        var origin: UInt64
        var fromKey: Bool
        var openCalled: UInt64?, opened: UInt64?, firstSample: UInt64?, firstDelivered: UInt64?
        var claimed: UInt64?, fetched: UInt64?
        let changed = DispatchSemaphore(value: 0)
        let formatReady = DispatchSemaphore(value: 0)

        init(press: PressID, origin: UInt64, fromKey: Bool) {
            self.press = press
            self.origin = origin
            self.fromKey = fromKey
        }

        func wipe() {
            for index in chunks.indices {
                chunks[index].withUnsafeMutableBytes { bytes in
                    if let base = bytes.baseAddress { _ = memset_s(base, bytes.count, 0, bytes.count) }
                }
            }
            chunks.removeAll()
            heldBytes = 0
        }
    }

    let socketPath: String
    private let device: PressRecorderDevice
    private let limits: Limits
    /// Checked on the recorder's queue right before the microphone opens.
    private let mayOpen: () -> Bool
    private let queue = DispatchQueue(label: "com.voicelayer.voicebar.press-recorder", qos: .userInteractive)
    private let lock = OSAllocatedUnfairLock()
    // Guarded by `lock`.
    private var takes: [Take] = []
    private var nextPress: PressID = 0
    private var isArmed = false
    private var shutDown = false
    // Touched only on `queue`.
    private var deviceFormat: PressRecorderFormat?
    private var server: PressRecorderServer?

    /// One line per take that never reached the daemon after it was claimed. The daemon logs the others.
    var log: (String) -> Void = { NSLog("[VoiceBar] %@", $0) }

    static func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

    init(device: PressRecorderDevice, socketPath: String, limits: Limits = Limits(), mayOpen: @escaping () -> Bool) {
        self.device = device
        self.socketPath = socketPath
        self.limits = limits
        self.mayOpen = mayOpen
    }

    /// False when the private socket cannot be opened: the caller then leaves recording to sox.
    func start() -> Bool {
        let server = PressRecorderServer(path: socketPath) { [weak self] in self?.serve($0) }
        guard server.start() else { return false }
        queue.async { self.server = server; self.device.prepare() }
        return true
    }

    /// Main keeps this: true only while a press now would start a dictation.
    var armed: Bool {
        get { lock.withLockUnchecked { isArmed } }
        set { lock.withLockUnchecked { isArmed = newValue } }
    }

    // MARK: Key thread

    /// Never waits: the microphone opens on the recorder's own queue. Nil when a press now is not a dictation.
    func pressDown(at hostNanos: UInt64) -> PressID? {
        let take = lock.withLockUnchecked { () -> Take? in
            guard isArmed, !shutDown else { return nil }
            nextPress += 1
            let take = Take(press: nextPress, origin: hostNanos, fromKey: true)
            take.wantsSound = true
            takes.append(take)
            return take
        }
        guard let take else { return nil }
        openSoon(take)
        expire(take, after: limits.ownerless) { $0.takeID == nil }
        return take.press
    }

    /// Throws an unclaimed press away. A claimed one is untouched, so a late caller cannot end a dictation.
    func discard(_ press: PressID) {
        drop { $0.press == press && $0.takeID == nil }
    }

    /// The same for every press main has heard of; a newer one may still be on its way to main.
    func discardUnclaimed(upTo press: PressID) { drop { $0.press <= press && $0.takeID == nil } }

    func discardUnclaimed() { drop { $0.takeID == nil } }

    var hasUnclaimedPress: Bool { lock.withLockUnchecked { takes.contains { $0.takeID == nil } } }

    // MARK: Main thread

    /// The press became the dictation `takeID`. Returns what the daemon needs to fetch the sound.
    /// `keepEarlySound` is false while something is audible: then nothing opens before the daemon has made it quiet.
    func claim(press: PressID?, takeID: String, keepEarlySound: Bool) -> [String: Any]? {
        if !keepEarlySound, let press { discard(press) }
        let (take, isNew) = lock.withLockUnchecked { () -> (Take?, Bool) in
            guard !shutDown else { return (nil, false) }
            if keepEarlySound, let press, let take = takes.first(where: { $0.press == press && $0.takeID == nil }) {
                take.takeID = takeID
                take.claimed = Self.now()
                return (take, false)
            }
            nextPress += 1
            let take = Take(press: nextPress, origin: Self.now(), fromKey: false)
            take.takeID = takeID
            take.claimed = take.origin
            take.wantsSound = keepEarlySound
            takes.append(take)
            return (take, true)
        }
        guard let take else { return nil }
        if isNew, keepEarlySound { openSoon(take) }
        expire(take, after: limits.ownerless) { !$0.connected }
        return ["path": socketPath, "token": take.token]
    }

    /// Keeps the tail, then closes. The sound stays for the daemon, however late it is.
    func stop(takeID: String, keepTail: Bool = true) {
        guard let take = find({ $0.takeID == takeID }) else { return }
        // A take the daemon has yet to open has no sound of its own to end; the daemon's stop reaches it here later.
        let first = lock.withLockUnchecked { () -> Bool in
            guard take.wantsSound, !take.stopRequested else { return false }
            take.stopRequested = true
            return true
        }
        guard first else { return }
        queue.asyncAfter(deadline: .now() + (keepTail ? limits.stopTail : 0)) { self.end(take, reason: "stopped") }
    }

    /// The daemon refused the take, or it was never sent.
    func drop(takeID: String) { drop { $0.takeID == takeID } }

    func dropAll() { drop { _ in true } }

    /// Samples captured so far, over all channels: Pause cuts where he clicked, not where the daemon has read to.
    func capturedSamples(takeID: String) -> Int? {
        lock.withLockUnchecked { takes.first { $0.takeID == takeID && $0.started }?.capturedSamples }
    }

    /// Closes the microphone before it returns, or gives up after two seconds and leaves it to the process exit.
    func shutdown() {
        lock.withLockUnchecked { shutDown = true }
        dropAll()
        let done = DispatchSemaphore(value: 0)
        queue.async {
            self.server?.stop()
            self.server = nil
            done.signal()
        }
        if done.wait(timeout: .now() + 2) == .timedOut { log("press recorder was still busy at shutdown") }
    }

    // MARK: Microphone

    private func find(_ matches: (Take) -> Bool) -> Take? { lock.withLockUnchecked { takes.first(where: matches) } }

    private func openSoon(_ take: Take) { queue.async { self.open(take) } }

    /// On `queue`.
    private func open(_ take: Take) {
        dispatchPrecondition(condition: .onQueue(queue))
        let wanted = lock.withLockUnchecked { take.wantsSound && !take.started && take.ended == nil }
        guard wanted else { return }
        guard mayOpen() else { return remove(take) }
        lock.withLockUnchecked { take.openCalled = Self.now(); take.started = true }
        if deviceFormat == nil {
            do {
                deviceFormat = try device.start(
                    onAudio: { [weak self] in self?.receive($0, hostNanos: $1) },
                    onLost: { [weak self] reason in
                        guard let self else { return }
                        queue.async { self.lose(reason) }
                    }
                )
            } catch {
                log("press recorder could not open the microphone: \(error)")
                device.stop()
                return remove(take)
            }
        }
        lock.withLockUnchecked { take.format = deviceFormat; take.opened = Self.now() }
        take.formatReady.signal()
        take.changed.signal()
        closeIfUnused() // A press thrown away while the microphone was opening.
    }

    /// On the audio thread. The lock is only ever held for a few assignments.
    private func receive(_ samples: [Int16], hostNanos: UInt64) {
        guard !samples.isEmpty else { return }
        let delivered = Self.now()
        lock.withLockUnchecked {
            for take in takes where take.wantsSound && take.started {
                if take.firstSample == nil { take.firstSample = hostNanos; take.firstDelivered = delivered }
                take.chunks.append(samples)
                take.heldBytes += samples.count * 2
                take.capturedSamples += samples.count
                if take.heldBytes > limits.heldBytes { take.wantsSound = false; queue.async { self.end(take, reason: "reader-stalled") } }
                take.changed.signal()
            }
        }
    }

    /// On `queue`: the microphone went away under every take that was using it.
    private func lose(_ reason: String) {
        let affected = lock.withLockUnchecked { takes.filter { $0.started && $0.ended == nil } }
        affected.forEach { end($0, reason: reason) }
    }

    /// On `queue`. The end is announced only once the microphone is closed (or in use by another take only).
    private func end(_ take: Take, reason: String) {
        dispatchPrecondition(condition: .onQueue(queue))
        lock.withLockUnchecked { take.wantsSound = false }
        closeIfUnused()
        lock.withLockUnchecked { if take.ended == nil { take.ended = reason } }
        take.changed.signal()
    }

    /// On `queue`.
    private func closeIfUnused() {
        guard deviceFormat != nil, !lock.withLockUnchecked({ takes.contains { $0.wantsSound && $0.started } }) else { return }
        device.stop()
        deviceFormat = nil
        device.prepare()
    }

    /// Stops listening at once, wipes, then closes the microphone on the recorder's queue.
    private func drop(_ matches: @escaping (Take) -> Bool) {
        let dropped = lock.withLockUnchecked { () -> [Take] in
            let dropped = takes.filter(matches)
            guard !dropped.isEmpty else { return [] }
            takes.removeAll(where: matches)
            for take in dropped { take.wantsSound = false; take.wipe() }
            return dropped
        }
        guard !dropped.isEmpty else { return }
        queue.async { dropped.forEach { self.finishDropped($0) } }
    }

    private func remove(_ take: Take) {
        lock.withLockUnchecked { takes.removeAll { $0 === take }; take.wantsSound = false; take.wipe() }
        finishDropped(take)
    }

    private func finishDropped(_ take: Take) {
        closeIfUnused()
        lock.withLockUnchecked { if take.ended == nil { take.ended = "closed" } }
        take.formatReady.signal()
        take.changed.signal()
    }

    /// Runs on the recorder's queue, so a stalled main thread cannot hold the microphone open.
    private func expire(_ take: Take, after limit: TimeInterval, if ownerless: @escaping (Take) -> Bool) {
        queue.asyncAfter(deadline: .now() + limit) {
            let line = self.lock.withLockUnchecked { () -> String?? in
                guard self.takes.contains(where: { $0 === take }), ownerless(take) else { return nil }
                return .some(take.takeID == nil ? nil : Self.summary(take))
            }
            guard let line else { return }
            if let line { self.log("press_to_ready \(line) outcome=never-fetched") }
            self.remove(take)
        }
    }

    // MARK: Daemon

    /// Runs on the connection's own thread. Raw sound only after the token matched a claimed take, and only once.
    private func serve(_ connection: PressRecorderConnection) {
        guard let hello = connection.readMessage(timeout: 2), let token = hello["token"] as? String,
              let take = lock.withLockUnchecked({ () -> Take? in
                  guard let take = takes.first(where: { $0.token == token && $0.takeID != nil && !$0.connected }) else { return nil }
                  take.connected = true
                  take.fetched = Self.now()
                  take.wantsSound = take.wantsSound || !take.started
                  return take
              }) else { return }
        openSoon(take)
        if !lock.withLockUnchecked({ take.format != nil }) { _ = take.formatReady.wait(timeout: .now() + 5) }
        let header = lock.withLockUnchecked { () -> [String: Any]? in
            guard let format = take.format else { return nil }
            return ["v": 1, "rate": format.sampleRate, "channels": format.channels, "transport": format.transport,
                    "held_bytes": take.heldBytes]
        }
        guard let header, connection.writeLine(header) else { return drop { $0 === take } }

        connection.readMessages { [weak self] message in
            guard let self else { return }
            guard let message else { return drop { $0 === take } } // The daemon is gone: nobody owns this sound.
            switch message["cmd"] as? String {
            case "stop": if let takeID = lock.withLockUnchecked({ take.takeID }) { stop(takeID: takeID) }
            case "close": drop { $0 === take }
            default: break
            }
        }

        var announced = false
        while true {
            take.changed.wait()
            let (chunks, ended, stages) = lock.withLockUnchecked { () -> ([[Int16]], String?, [String: Any]?) in
                let chunks = take.chunks
                take.chunks = []
                take.heldBytes = 0
                return (chunks, take.ended, announced || take.firstSample == nil ? nil : Self.stages(take))
            }
            if let stages { announced = true; guard connection.writeFrame(.ready, stages) else { break } }
            var alive = true
            for chunk in chunks where alive { alive = connection.writeSound(chunk) }
            guard alive else { break }
            if let ended {
                _ = connection.writeFrame(.end, ["reason": ended])
                break
            }
        }
        drop { $0 === take }
        connection.finish()
    }

    // MARK: Timing

    /// Milliseconds since the key went down (or since the take was asked for, without a key).
    private static func stages(_ take: Take) -> [String: Any] {
        func since(_ mark: UInt64?) -> Any {
            guard let mark else { return NSNull() }
            return (Double(Int64(bitPattern: mark &- take.origin)) / 1e5).rounded() / 10
        }
        return ["from": take.fromKey ? "key" : "record", "transport": take.format?.transport ?? "unknown",
                "open_call_ms": since(take.openCalled), "open_return_ms": since(take.opened),
                "first_sample_ms": since(take.firstSample), "first_delivered_ms": since(take.firstDelivered),
                "decided_ms": since(take.claimed), "fetched_ms": since(take.fetched)]
    }

    private static func summary(_ take: Take) -> String {
        stages(take).sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " ")
    }
}
