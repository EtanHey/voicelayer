import Foundation
import os
import VoiceBarUI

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
/// Sound exists only in this process's memory until a press has become a dictation (`claim`). It then leaves over a
/// private socket, to the daemon that shows the take's token, or as a file for the archive (`KeptTake`) when no daemon
/// takes it: a dictation is never thrown away. A press nobody claims is wiped and the microphone closes.
/// The device is open exactly while some take wants sound; nothing is open between takes. Every sample belongs to one
/// take: the newest one it can belong to.
/// Model: `formal/press-recorder`.
final class PressRecorder: @unchecked Sendable {
    typealias PressID = UInt64

    struct Limits {
        /// A press nobody claimed is wiped after this. A dictation no daemon fetched is kept as a file this long after
        /// its end, never while he still speaks. 10 s matches the waiting press (w44).
        var ownerless: TimeInterval = 10
        /// Sound kept after a Pause click: the daemon's `RECORDING_PAUSE_TAIL_MS`.
        var pauseTail: TimeInterval = 0.2
        /// A daemon that stopped reading for this many bytes is gone; the take ends as a lost recorder.
        var heldBytes = 256 * 1024 * 1024
        /// A dictation that could not be written to disk stays in memory and is tried again after this.
        var keepRetry: TimeInterval = 30
    }

    /// Sound of an older take that belongs to a newer press if that one becomes a dictation.
    private struct Undecided { var samples: [Int16]; var until: UInt64; var presses: Set<PressID> }

    /// Paused speech, counted in the take's own samples. It exists in memory only, never in a file.
    private struct Pause { var from: Int; var to: Int }

    /// Everything about one take. Guarded by `lock` unless noted.
    private final class Take {
        let press: PressID
        let token = UUID().uuidString
        var takeID: String?
        var wantsSound = false
        var started = false
        var stopRequested = false
        /// He has ended it, also when it had yet to open.
        var isOver = false
        var isCancelled = false
        /// Not yet sent.
        var chunks: [[Int16]] = []
        /// After `chunks`, in order.
        var undecided: [Undecided] = []
        var heldBytes = 0
        var capturedSamples = 0
        var sentSamples = 0
        var pauses: [Pause] = []
        var pausesBefore: [Pause] = []
        var format: PressRecorderFormat?
        /// Why this take stopped using the microphone.
        var ending: String?
        /// The same, once the microphone is closed and all its sound is decided: nothing can follow.
        var ended: String?
        /// Set in the same step that finds the take ownerless. From then on nobody can fetch it: it becomes a file.
        var keptAs: Kept?
        var connected = false
        let startedAt = Date()
        /// Milestones in host nanoseconds.
        var origin: UInt64
        var fromKey: Bool
        var openCalled: UInt64?, opened: UInt64?, firstSample: UInt64?, firstDelivered: UInt64?
        var claimed: UInt64?, fetched: UInt64?
        /// When he ended it, and the end of its last sound.
        var releasedAt: UInt64?, heardUntil: UInt64 = 0
        /// The sound at the release was his voice, so nothing of it may be taken for the key's click. Nil: not known.
        var spokeOn: Bool?
        /// The daemon that reads this take knows how to treat a wait that is not 250 ms (`reads_tail`).
        var readsTail = false
        let changed = DispatchSemaphore(value: 0)
        let formatReady = DispatchSemaphore(value: 0)

        init(press: PressID, origin: UInt64, fromKey: Bool) {
            self.press = press
            self.origin = origin
            self.fromKey = fromKey
        }

        /// Every sample, in order. What a newer undecided press may still get waits.
        func add(_ samples: [Int16], until: UInt64, newer presses: Set<PressID>) {
            heldBytes += samples.count * 2
            undecided.append(Undecided(samples: samples, until: until, presses: presses))
            flush()
        }

        func giveUp(to press: PressID) {
            for part in undecided where part.presses.contains(press) { heldBytes -= part.samples.count * 2 }
            undecided.removeAll { $0.presses.contains(press) }
        }

        func flush() {
            let decided = undecided.prefix { $0.presses.isEmpty }
            guard !decided.isEmpty else { return }
            for part in decided { chunks.append(part.samples); capturedSamples += part.samples.count; heardUntil = part.until }
            undecided.removeFirst(decided.count)
        }

        /// What may reach the disk of the sound no daemon has.
        var unpausedChunks: [[Int16]] {
            var at = sentSamples
            return chunks.compactMap { chunk in
                let start = at
                at += chunk.count
                var kept: [Int16] = [], next = start
                for pause in pauses where pause.to > next && pause.from < at {
                    if pause.from > next { kept += chunk[next - start ..< pause.from - start] }
                    next = min(pause.to, at)
                }
                kept += chunk[(next - start)...]
                return kept.isEmpty ? nil : kept
            }
        }
    }

    private enum Kept { case cancelled, captured }

    let socketPath: String
    private let device: PressRecorderDevice
    private let limits: Limits
    /// Checked right before the microphone opens, and before a dictation is offered to the daemon.
    private let mayOpen: () -> Bool
    private let queue = DispatchQueue(label: "com.voicelayer.voicebar.press-recorder", qos: .userInteractive)
    private let lock = OSAllocatedUnfairLock()
    // Guarded by `lock`.
    private var takes: [Take] = []
    private var nextPress: PressID = 0
    /// The microphone did not open for this one.
    private var failedPress: PressID?
    private var isArmed = false
    private var shutDown = false
    /// Set while the microphone is open. Cleared before it closes, so a press never joins one that is closing.
    private var deviceFormat: PressRecorderFormat?
    /// How loud it has been since the microphone opened.
    private var releaseTail = ReleaseTail()
    // Touched only on `queue`.
    private var opening = 0
    private var server: PressRecorderServer?
    /// Writes and wipes, away from the key thread and the microphone.
    private let keptQueue = DispatchQueue(label: "com.voicelayer.voicebar.press-recorder.kept", qos: .userInitiated)
    private let keptDirectory: String

    /// One line per take that never reached the daemon after it was claimed. The daemon logs the others.
    var log: (String) -> Void = { NSLog("[VoiceBar] %@", $0) }
    /// A dictation was written to disk for the archive. On a queue of its own.
    var onKept: () -> Void = {}
    /// A dictation no daemon has fetched is no longer recording, and nobody asked for its end. On a queue of its own.
    var onEnded: (_ takeID: String, PressRecordingEnd) -> Void = { _, _ in }

    static func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

    init(device: PressRecorderDevice, socketPath: String, limits: Limits = Limits(), mayOpen: @escaping () -> Bool) {
        self.device = device
        self.socketPath = socketPath
        self.limits = limits
        self.mayOpen = mayOpen
        keptDirectory = KeptTake.directory(in: (socketPath as NSString).deletingLastPathComponent)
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
            join(take)
            return take
        }
        guard let take else { return nil }
        openSoon(take)
        expire(take, after: limits.ownerless) { $0.takeID == nil }
        return take.press
    }

    /// Throws an unclaimed press away. A claimed one is untouched, so a late caller cannot end a dictation.
    func discard(_ press: PressID) { discardPresses { $0.press == press } }

    /// The same for every press main has heard of; a newer one may still be on its way to main.
    func discardUnclaimed(upTo press: PressID) { discardPresses { $0.press <= press } }

    func discardUnclaimed() { discardPresses { _ in true } }

    /// He let go of a hold. Main ends the dictation; if it cannot, this limit does.
    func released(_ press: PressID) {
        guard let take = find({ $0.press == press }) else { return }
        expire(take, after: limits.ownerless) { !$0.connected }
    }

    var hasUnclaimedPress: Bool { lock.withLockUnchecked { takes.contains { $0.takeID == nil } } }

    // MARK: Main thread

    /// The press became the dictation `takeID`. Returns what the daemon needs to fetch the sound, or nil when this
    /// recorder cannot record it: only then does the daemon use its own.
    /// `keepEarlySound` is false while something is audible: then nothing opens before the daemon has made it quiet.
    func claim(press: PressID?, takeID: String, keepEarlySound: Bool) -> [String: Any]? {
        let can = mayOpen()
        if !can || !keepEarlySound, let press { discard(press) }
        guard can else { return nil }
        let (take, isNew) = lock.withLockUnchecked { () -> (Take?, Bool) in
            guard !shutDown, press == nil || press != failedPress else { return (nil, false) }
            if keepEarlySound, let press, let take = takes.first(where: { $0.press == press && $0.takeID == nil }) {
                take.takeID = takeID
                take.claimed = Self.now()
                takeOver(take)
                return (take, false)
            }
            nextPress += 1
            let take = Take(press: nextPress, origin: Self.now(), fromKey: false)
            take.takeID = takeID
            take.claimed = take.origin
            take.wantsSound = keepEarlySound
            join(take)
            if keepEarlySound { takeOver(take) }
            return (take, true)
        }
        guard let take else { return nil }
        if isNew, keepEarlySound { openSoon(take) }
        queue.async {
            self.settle()
            // The microphone was lost before the press was decided.
            // An opening failure already removed the take and reported its outcome.
            if let reason = self.lock.withLockUnchecked({ self.takes.contains { $0 === take } ? take.ending : nil }) {
                self.end(take, reason: reason)
            }
        }
        return ["path": socketPath, "token": take.token]
    }

    /// Closes once his last word is over (`ReleaseTail`), or at once without a tail: then he has cancelled it. The sound
    /// stays for the daemon, however late it is. A daemon that has not come yet, or does not know `ReleaseTail`, gets the
    /// fixed 250 ms.
    func stop(takeID: String, keepTail: Bool = true) {
        guard let take = find({ $0.takeID == takeID }) else { return }
        // If opening is still queued, a late fetch gets an empty answer even if it has already connected.
        let first = lock.withLockUnchecked { () -> Bool in
            take.isOver = true
            if !keepTail { take.isCancelled = true }
            if !take.started && take.openCalled == nil {
                take.wantsSound = false
                take.formatReady.signal()
                return false
            }
            guard take.wantsSound, !take.stopRequested else { return false }
            take.stopRequested = true
            take.releasedAt = Self.now()
            return true
        }
        guard first else { return expire(take, after: limits.ownerless) { !$0.connected } }
        queue.async { keepTail ? self.endAfterLastWord(take) : self.end(take, reason: "stopped") }
    }

    /// On `queue`. Looks every 10 ms: about as often as there is new sound.
    private func endAfterLastWord(_ take: Take) {
        let isOver = lock.withLockUnchecked { () -> Bool in
            guard take.ending == nil, let release = take.releasedAt else { return true } // A newer take, or no microphone.
            let now = Self.now()
            let isOver = take.readsTail ? releaseTail.isOver(releasedAt: release, now: now)
                : now >= release + UInt64(ReleaseTail.normal * 1e9)
            guard take.isCancelled || isOver else { return false }
            take.spokeOn = releaseTail.spokeOn(releasedAt: release, now: now)
            return true
        }
        if isOver { end(take, reason: "stopped") } else { queue.asyncAfter(deadline: .now() + 0.01) { self.endAfterLastWord(take) } }
    }

    /// The daemon refused the take, or it was never sent: the microphone closes and what was said becomes a file.
    @discardableResult
    func keep(takeID: String, cancelled: Bool) -> Bool? {
        let hadSound = lock.withLockUnchecked { () -> Bool? in
            guard let take = takes.first(where: { $0.takeID == takeID && $0.keptAs == nil }) else { return nil }
            let hadSound = take.heldBytes > 0
            leave(take, as: cancelled ? .cancelled : .captured)
            return hadSound
        }
        if hadSound != nil { queue.async { self.closeIfUnused(); self.settle() } }
        return hadSound
    }

    /// The daemon is gone. Nobody will fetch what it had not fetched yet. Returns what became of each.
    func keepUnfetched() -> [String: PressRecordingEnd] {
        let kept = lock.withLockUnchecked { () -> [String: PressRecordingEnd] in
            var kept: [String: PressRecordingEnd] = [:]
            for take in takes where !take.connected && take.keptAs == nil {
                guard let takeID = take.takeID else { continue }
                kept[takeID] = take.isCancelled ? .cancelled : take.heldBytes > 0 ? .kept : .silent
                leave(take, as: take.isCancelled ? .cancelled : .captured)
            }
            return kept
        }
        if !kept.isEmpty { queue.async { self.closeIfUnused(); self.settle() } }
        return kept
    }

    /// Every dictation still going on that no daemon has fetched, but these, closes its microphone and is kept. One he
    /// has ended has its own limit: a daemon that is only late still gets it. Returns the kept ones, and whether each
    /// had any sound.
    func keepUnfetched(except awaited: Set<String>) -> [String: Bool] {
        let (kept, lines) = lock.withLockUnchecked { () -> ([String: Bool], [String]) in
            var kept: [String: Bool] = [:], lines: [String] = []
            for take in takes where !take.connected && !take.isOver && take.keptAs == nil {
                guard let takeID = take.takeID, !awaited.contains(takeID) else { continue }
                kept[takeID] = take.heldBytes > 0
                lines.append(Self.summary(take))
                leave(take, as: .captured)
            }
            return (kept, lines)
        }
        if !kept.isEmpty { queue.async { self.closeIfUnused(); self.settle() } }
        lines.forEach { log("press_to_ready \($0) outcome=not-awaited") }
        return kept
    }

    func holds(takeID: String) -> Bool { find { $0.takeID == takeID } != nil }

    /// Pause and Resume cut where he clicked, in the daemon's archive and in a file of ours alike. Returns that place:
    /// samples captured so far, over all channels. Nil when this take is not recorded here.
    func pause(takeID: String, _ paused: Bool) -> Int? {
        lock.withLockUnchecked {
            guard let take = takes.first(where: { $0.takeID == takeID && $0.started }), let format = take.format else { return nil }
            take.pausesBefore = take.pauses
            let tail = Int(limits.pauseTail * Double(format.sampleRate)) * format.channels
            if paused { take.pauses.append(Pause(from: take.capturedSamples + tail, to: .max)) }
            else if let last = take.pauses.indices.last { take.pauses[last].to = max(take.pauses[last].from, take.capturedSamples) }
            return take.capturedSamples
        }
    }

    /// The daemon refused that Pause or Resume.
    func undoPause(takeID: String) {
        lock.withLockUnchecked {
            guard let take = takes.first(where: { $0.takeID == takeID }) else { return }
            take.pauses = take.pausesBefore
        }
    }

    /// Samples captured so far, over all channels.
    func capturedSamples(takeID: String) -> Int? {
        lock.withLockUnchecked { takes.first { $0.takeID == takeID && $0.started }?.capturedSamples }
    }

    /// Closes the microphone and writes every dictation no daemon has, or gives up after two seconds.
    func shutdown() {
        discardUnclaimed()
        lock.withLockUnchecked {
            shutDown = true
            for take in takes where take.keptAs == nil { leave(take, as: .captured) }
        }
        let done = DispatchSemaphore(value: 0)
        queue.async {
            self.closeIfUnused()
            self.settle()
            self.server?.stop()
            self.server = nil
            self.keptQueue.async { done.signal() }
        }
        if done.wait(timeout: .now() + 2) == .timedOut { log("press recorder was still busy at shutdown") }
    }

    // MARK: Microphone

    private func find(_ matches: (Take) -> Bool) -> Take? {
        lock.withLockUnchecked { takes.first { $0.keptAs == nil && matches($0) } }
    }

    private func openSoon(_ take: Take) { queue.async { self.open(take) } }

    /// Under the lock. A microphone that is already open for an older take is this one's too, from this moment.
    private func join(_ take: Take) {
        if take.wantsSound, let deviceFormat { take.format = deviceFormat; take.started = true }
        takes.append(take)
    }

    /// Under the lock. From this dictation's first sample on, the sound is its own: an older take ends there and does
    /// not come back for the rest of its tail if this one is shorter.
    private func takeOver(_ take: Take) {
        for older in takes.prefix(while: { $0 !== take }) {
            older.giveUp(to: take.press)
            guard older.takeID != nil, older.wantsSound else { continue }
            older.wantsSound = false
            if older.ending == nil { older.ending = "stopped" }
        }
    }

    /// Under the lock. Nobody can fetch or stop the take after this; `settle` writes it.
    private func leave(_ take: Take, as kept: Kept) {
        take.keptAs = kept
        take.wantsSound = false
        if take.ending == nil { take.ending = "kept" }
    }

    /// On `queue`.
    private func open(_ take: Take) {
        dispatchPrecondition(condition: .onQueue(queue))
        let wanted = lock.withLockUnchecked { () -> Bool in
            guard take.wantsSound, take.openCalled == nil, takes.contains(where: { $0 === take }) else { return false }
            take.openCalled = Self.now()
            return true
        }
        guard wanted else { return }
        guard mayOpen() else {
            let takeID = lock.withLockUnchecked { () -> String? in
                forget(take) // A concurrent claim must either precede removal or find no press.
                return take.takeID
            }
            finishForgotten([take])
            if let takeID { onEnded(takeID, .nothing) }
            return
        }
        var format = lock.withLockUnchecked { () -> PressRecorderFormat? in
            take.started = true
            if take.takeID != nil { takeOver(take) }
            return deviceFormat
        }
        if format == nil {
            opening += 1
            let number = opening
            do {
                format = try device.start(
                    onAudio: { [weak self] in self?.receive($0, hostNanos: $1) },
                    onLost: { [weak self] reason in
                        guard let self else { return }
                        queue.async { if self.opening == number { self.lose(reason) } } // Never a later opening's.
                    }
                )
            } catch {
                log("press recorder could not open the microphone: \(error)")
                device.stop()
                let takeID = lock.withLockUnchecked { () -> String? in failedPress = take.press; return take.takeID }
                remove(take)
                if let takeID { onEnded(takeID, .nothing) }
                return
            }
        }
        lock.withLockUnchecked {
            if deviceFormat == nil { releaseTail = ReleaseTail() }
            deviceFormat = format; take.format = format; take.opened = Self.now()
        }
        take.formatReady.signal()
        take.changed.signal()
        closeIfUnused() // A press thrown away while the microphone was opening.
        settle() // An older take that ended where this one began.
    }

    /// On the audio thread. The lock is only ever held for a few assignments.
    private func receive(_ samples: [Int16], hostNanos: UInt64) {
        guard !samples.isEmpty else { return }
        let delivered = Self.now()
        lock.withLockUnchecked {
            var until = hostNanos
            if let format = deviceFormat {
                releaseTail.hear(samples, at: hostNanos, rate: format.sampleRate, channels: format.channels)
                until += UInt64(samples.count / format.channels) * 1_000_000_000 / UInt64(format.sampleRate)
            }
            // One take gets it: the newest dictation. A press nobody has decided about yet gets it too, for now.
            var undecided: Set<PressID> = []
            for take in takes.reversed() where take.wantsSound && take.started {
                if take.firstSample == nil { take.firstSample = hostNanos; take.firstDelivered = delivered }
                take.add(samples, until: until, newer: undecided)
                if take.heldBytes > limits.heldBytes { take.wantsSound = false; queue.async { self.end(take, reason: "reader-stalled") } }
                take.changed.signal()
                if take.takeID != nil { break }
                undecided.insert(take.press)
            }
        }
    }

    /// On `queue`: the microphone went away under every take that was using it.
    private func lose(_ reason: String) {
        let affected = lock.withLockUnchecked { takes.filter { $0.started && $0.ending == nil } }
        affected.forEach { end($0, reason: reason) }
    }

    /// On `queue`.
    private func end(_ take: Take, reason: String) {
        dispatchPrecondition(condition: .onQueue(queue))
        let (unfetched, asked) = lock.withLockUnchecked { () -> (String?, Bool) in
            take.wantsSound = false
            if take.ending == nil { take.ending = reason }
            return (take.connected || take.keptAs != nil ? nil : take.takeID, take.stopRequested)
        }
        closeIfUnused()
        settle()
        guard let unfetched else { return }
        if !asked { onEnded(unfetched, .lost) }
        expire(take, after: limits.ownerless) { !$0.connected }
    }

    /// On `queue`.
    private func closeIfUnused() {
        let close = lock.withLockUnchecked { () -> Bool in
            guard deviceFormat != nil, !takes.contains(where: { $0.wantsSound && $0.started }) else { return false }
            deviceFormat = nil
            return true
        }
        guard close else { return }
        device.stop()
        device.prepare()
    }

    /// On `queue`, after `closeIfUnused`: a take that no longer uses the microphone and whose last sound is decided is
    /// complete. Its end is announced to the daemon, or it is written for the archive.
    private func settle() {
        dispatchPrecondition(condition: .onQueue(queue))
        var written: [(Kept, Take, [[Int16]])] = []
        lock.withLockUnchecked {
            for take in takes where take.ending != nil && take.ended == nil && take.undecided.isEmpty {
                take.ended = take.ending
            }
            for take in takes where take.ended != nil {
                guard let kept = take.keptAs else { continue }
                written.append((kept, take, take.unpausedChunks))
                take.chunks = []
            }
            takes.removeAll { $0.ended != nil && $0.keptAs != nil }
            for take in takes where take.ended != nil { take.formatReady.signal(); take.changed.signal() }
        }
        for (kept, take, chunks) in written {
            take.formatReady.signal()
            take.changed.signal()
            guard !chunks.isEmpty, let format = take.format, let takeID = take.takeID else { continue }
            let sent = Double(take.sentSamples) / Double(format.sampleRate * format.channels)
            write(KeptTake(takeID: takeID, startedAt: take.startedAt.addingTimeInterval(sent), cancelled: kept == .cancelled,
                           format: format, chunks: chunks))
        }
    }

    private func write(_ take: KeptTake) {
        keptQueue.async {
            do {
                try take.write(to: self.keptDirectory)
                self.onKept()
            } catch {
                self.log("a dictation could not be written yet, it stays in memory: \(error.localizedDescription)")
                self.keptQueue.asyncAfter(deadline: .now() + self.limits.keepRetry) { self.write(take) }
            }
        }
    }

    private static func wipe(_ chunks: inout [[Int16]]) {
        for index in chunks.indices {
            chunks[index].withUnsafeMutableBytes { bytes in
                if let base = bytes.baseAddress { _ = memset_s(base, bytes.count, 0, bytes.count) }
            }
        }
    }

    /// Presses that are no dictation: found and taken out in one step, so none can become one meanwhile. They stop
    /// listening at once; the microphone closes and the sound is wiped on other queues than the caller's.
    private func discardPresses(_ matches: (Take) -> Bool) {
        let dropped = lock.withLockUnchecked { () -> [Take] in
            let dropped = takes.filter { $0.takeID == nil && matches($0) }
            dropped.forEach(forget)
            return dropped
        }
        if !dropped.isEmpty { finishForgotten(dropped) }
    }

    /// A take the daemon is done with, or one that never had sound.
    private func remove(_ take: Take) {
        lock.withLockUnchecked { forget(take) }
        finishForgotten([take])
    }

    /// Under the lock. What this press might have had goes back to the older takes.
    private func forget(_ take: Take) {
        takes.removeAll { $0 === take }
        take.wantsSound = false
        if take.ending == nil { take.ending = "closed" }
        for older in takes {
            for index in older.undecided.indices { older.undecided[index].presses.remove(take.press) }
            older.flush()
            older.changed.signal()
        }
    }

    private func finishForgotten(_ gone: [Take]) {
        queue.async {
            self.closeIfUnused()
            self.lock.withLockUnchecked { for take in gone where take.ended == nil { take.ended = take.ending } }
            self.settle()
            for take in gone { take.formatReady.signal(); take.changed.signal() }
            self.keptQueue.async {
                for take in gone {
                    var sound = self.lock.withLockUnchecked { () -> [[Int16]] in
                        defer { take.chunks = []; take.undecided = [] }
                        return take.chunks + take.undecided.map(\.samples)
                    }
                    Self.wipe(&sound)
                }
            }
        }
    }

    /// Runs on the recorder's queue, so a stalled main thread cannot hold the microphone open. Checked and taken in one
    /// step: a daemon that asks at this moment gets either the whole take or nothing, and then the file has it.
    private func expire(_ take: Take, after limit: TimeInterval, if ownerless: @escaping (Take) -> Bool) {
        queue.asyncAfter(deadline: .now() + limit) {
            var line: String?, end = PressRecordingEnd.kept
            let expired = self.lock.withLockUnchecked { () -> Bool in
                guard take.keptAs == nil, self.takes.contains(where: { $0 === take }), ownerless(take) else { return false }
                if take.takeID == nil { self.forget(take) } else {
                    line = Self.summary(take)
                    end = take.isCancelled ? .cancelled : take.heldBytes > 0 ? .kept : .silent
                    self.leave(take, as: take.isCancelled ? .cancelled : .captured)
                }
                return true
            }
            guard expired else { return }
            if let line {
                self.closeIfUnused()
                self.settle()
                self.log("press_to_ready \(line) outcome=never-fetched")
                if let takeID = take.takeID { self.onEnded(takeID, end) }
            } else { self.finishForgotten([take]) }
        }
    }

    // MARK: Daemon

    /// Runs on the connection's own thread. Raw sound only after the token matched a claimed take, and only once.
    /// The connection ends only after the microphone is closed for this take.
    private func serve(_ connection: PressRecorderConnection) {
        guard let hello = connection.readMessage(timeout: 2), let token = hello["token"] as? String,
              let take = lock.withLockUnchecked({ () -> Take? in
                  guard let take = takes.first(where: { $0.token == token && $0.takeID != nil && !$0.connected && $0.keptAs == nil }) else { return nil }
                  take.connected = true
                  take.readsTail = hello["reads_tail"] as? Bool == true
                  take.fetched = Self.now()
                  if !take.started && !take.isOver && take.ending == nil { take.wantsSound = true }
                  return take
              }) else { return queue.sync { closeIfUnused() } }
        openSoon(take)
        // From the start: a daemon may stop, or go away, while the microphone is still opening.
        connection.readMessages { [weak self] message in
            guard let self else { return }
            guard let message else { return abandon(take) }
            switch message["cmd"] as? String {
            case "stop": if let takeID = lock.withLockUnchecked({ take.takeID }) { stop(takeID: takeID) }
            case "close": remove(take)
            default: break
            }
        }
        send(take, over: connection)
        queue.sync { closeIfUnused() }
        connection.finish()
    }

    private func send(_ take: Take, over connection: PressRecorderConnection) {
        take.formatReady.wait()
        let header = lock.withLockUnchecked { () -> [String: Any]? in
            guard let format = take.format else { return nil }
            return ["v": 1, "rate": format.sampleRate, "channels": format.channels, "transport": format.transport,
                    "held_bytes": take.heldBytes]
        }
        guard let header else { return remove(take) } // Nothing was recorded.
        guard connection.writeLine(header) else { return abandon(take) }

        var announced = false
        while true {
            take.changed.wait()
            let (chunks, ended, gone, stages) = lock.withLockUnchecked { () -> ([[Int16]], String?, Bool, [String: Any]?) in
                (take.chunks, take.ended, take.keptAs != nil || !takes.contains { $0 === take },
                 announced || take.firstSample == nil ? nil : Self.stages(take))
            }
            if gone { return }
            if let stages { announced = true; guard connection.writeFrame(.ready, stages) else { return abandon(take) } }
            var sent = 0
            for chunk in chunks { guard connection.writeSound(chunk) else { break }; sent += 1 }
            // Only what was sent leaves the memory; the rest is still his.
            lock.withLockUnchecked {
                guard take.keptAs == nil else { return }
                let gone = take.chunks.prefix(sent).reduce(0) { $0 + $1.count }
                take.chunks.removeFirst(min(sent, take.chunks.count))
                take.heldBytes -= gone * 2
                take.sentSamples += gone
            }
            guard sent == chunks.count else { return abandon(take) }
            if let ended {
                _ = connection.writeFrame(.end, lock.withLockUnchecked { Self.last(take, ended) })
                return remove(take)
            }
        }
    }

    /// The daemon went away without a word. What it did not get is kept.
    private func abandon(_ take: Take) {
        let left = lock.withLockUnchecked { () -> Bool in
            guard take.keptAs == nil, takes.contains(where: { $0 === take }) else { return false }
            leave(take, as: .captured)
            return true
        }
        if left { queue.async { self.closeIfUnused(); self.settle() } }
    }

    // MARK: Timing

    /// Why the take ended, and how much of its sound is from after he let go.
    private static func last(_ take: Take, _ reason: String) -> [String: Any] {
        guard let released = take.releasedAt else { return ["reason": reason] }
        let tail = take.heardUntil > released ? Int((take.heardUntil - released) / 1_000_000) : 0
        return ["reason": reason, "tail_ms": tail, "spoke_on": take.spokeOn.map { $0 as Any } ?? NSNull()]
    }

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
