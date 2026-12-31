import Foundation

/// Decides from the sound itself how long the microphone stays open after he lets go of the key (w146).
///
/// It ends early only after 200 ms without a break that are as quiet as this room gets and far below his own voice. In
/// doubt it waits as long as the fixed wait did, and while he still speaks it waits longer. There is no fixed level: a
/// quiet microphone or a loud room never looks like silence, it only means the full wait.
/// It keeps levels, never sound. The idea of a wait set by the sound is from Hex; the rule and the code are not.
struct ReleaseTail {
    /// Sound that is always kept after the release, and the wait when the sound does not decide.
    static let shortest = 0.08, normal = 0.25
    /// The longest wait, while he still speaks.
    static let longest = 0.6

    private enum Verdict { case quiet, speaking, unsure }

    /// 20 ms, in dB below full scale. `high` is the upper part of the sound alone: a soft "s" hides under a low hum.
    private struct Frame {
        var from: UInt64, until: UInt64
        var level: Float, high: Float
        /// The same upper part in steps of 5 ms.
        var steps: SIMD4<Float>
    }

    private static let pauseFrames = 10, historyFrames = 500
    /// How far above the room's floor is still quiet, and how far below his voice it has to be.
    private static let roomMargin: Float = 9, voiceDistance: Float = 20
    private static let speechMargin: Float = 12

    private var frames: [Frame] = []

    init() { frames.reserveCapacity(Self.historyFrames + 101) } // The audio thread fills it.

    // The frame that is being filled.
    private var from: UInt64 = 0, next: UInt64 = 0
    private var steps = SIMD4<Float>(), stepsDone = 0
    private var count = 0, sum: Float = 0, squares: Float = 0, highSquares: Float = 0
    private var stepCount = 0, stepSquares: Float = 0
    private var last: Float = 0

    // MARK: Sound

    /// Interleaved samples and the host time of the first one, in order.
    mutating func hear(_ samples: [Int16], at hostNanos: UInt64, rate: Int, channels: Int) {
        guard rate >= 8000, channels > 0 else { return }
        // About 16 kHz and one channel: what the recognizer hears.
        let group = max(1, rate / 16000), perStep = max(1, rate / group / 200), width = group * channels
        func time(_ sample: Int) -> UInt64 { hostNanos + UInt64(sample / channels) * 1_000_000_000 / UInt64(rate) }
        // Missing sound is not silence: the frame begins anew and the hole shows in the times.
        if count > 0, hostNanos > next + 30_000_000 { clear() }
        var index = 0
        while index + width <= samples.count {
            var value: Float = 0
            for offset in index ..< index + width { value += Float(samples[offset]) }
            value /= Float(width) * 32768
            if count == 0 { from = time(index) }
            let rise = value - last
            last = value
            count += 1; sum += value; squares += value * value; highSquares += rise * rise
            stepCount += 1; stepSquares += rise * rise
            index += width
            if stepCount == perStep {
                steps[stepsDone] = Self.decibels(stepSquares / Float(stepCount))
                stepsDone += 1
                stepCount = 0; stepSquares = 0
            }
            if stepsDone == 4 {
                let mean = sum / Float(count)
                frames.append(Frame(from: from, until: time(index), level: Self.decibels(squares / Float(count) - mean * mean),
                                    high: Self.decibels(highSquares / Float(count)), steps: steps))
                clear()
            }
        }
        next = time(samples.count)
        if frames.count > Self.historyFrames + 100 { frames.removeFirst(100) }
    }

    private mutating func clear() {
        stepsDone = 0; count = 0; sum = 0; squares = 0; highSquares = 0; stepCount = 0; stepSquares = 0
    }

    private static func decibels(_ energy: Float) -> Float { 10 * log10(max(energy, 1e-10)) }

    // MARK: Decision

    /// Whether the microphone may close now.
    func isOver(releasedAt release: UInt64, now: UInt64) -> Bool {
        let waited = now > release ? Double(now - release) / 1e9 : 0
        switch verdict(releasedAt: release) {
        case .quiet: return true
        case .speaking: return waited >= Self.longest
        case .unsure: return waited >= Self.normal
        }
    }

    /// What the sound so far says about a release at this host time.
    private func verdict(releasedAt release: UInt64) -> Verdict {
        guard let scale = Scale(frames), let newest = frames.last else { return .unsure }
        let recent = Array(frames.suffix(60)), quiet = recent.map(scale.isQuiet)
        if newest.until >= release + UInt64(Self.shortest * 1e9) {
            if Self.holds(recent), quiet.suffix(Self.pauseFrames).allSatisfy({ $0 }) { return .quiet }
            if let sound = afterPause(recent, quiet, release), sound.isKey, sound.quietSince >= 3 { return .quiet }
        }
        // He speaks: five frames of it with no gap longer than inside a word, the last of them within 160 ms.
        var run = 0, gap = 0
        for (back, frame) in recent.reversed().enumerated() {
            if scale.isSpeech(frame) { run += 1; gap = 0 } else { gap += 1 }
            if run == 5 { return .speaking }
            if gap > 2 { run = 0 }
            if run == 0, back >= 7 { return .unsure }
        }
        return .unsure
    }

    /// Whether the sound at the release is his and not the key's: he spoke on past the normal wait, or after a pause
    /// something began there that is no click. Nil when the wait ran out before it was quiet: then nobody knows.
    func spokeOn(releasedAt release: UInt64, now: UInt64) -> Bool? {
        if now > release + UInt64(Self.normal * 1e9) + 20_000_000 { return true } // Only his voice makes it wait that long.
        guard let scale = Scale(frames) else { return nil }
        let recent = Array(frames.suffix(60))
        if let sound = afterPause(recent, recent.map(scale.isQuiet), release), !sound.isKey { return true }
        return verdict(releasedAt: release) == .quiet ? false : nil
    }

    /// What broke a pause of 200 ms, from 60 ms before the release on.
    private func afterPause(_ recent: [Frame], _ quiet: [Bool], _ release: UInt64) -> (isKey: Bool, quietSince: Int)? {
        var run = 0
        for (index, isQuiet) in quiet.enumerated() {
            if isQuiet { run += 1; continue }
            defer { run = 0 }
            guard run >= Self.pauseFrames, recent[index].until + 60_000_000 > release else { continue }
            let rest = quiet[index...], sound = rest.prefix { !$0 }.count, after = rest.dropFirst(sound)
            let window = Array(recent[(index - Self.pauseFrames)...])
            let isKey = after.allSatisfy { $0 } && Self.holds(window)
                && Self.isClick(recent[index ..< index + sound], at: release)
            return (isKey, after.count)
        }
        return nil
    }

    /// A key's click comes with the release and has fallen by 20 dB after 25 ms. The breath of a "t" or "k" has not.
    private static func isClick(_ sound: ArraySlice<Frame>, at release: UInt64) -> Bool {
        guard sound.count <= 3, let start = sound.first?.from else { return false }
        let steps = sound.flatMap { frame in (0 ..< 4).map { frame.steps[$0] } }, peak = steps.max() ?? 0
        guard let first = steps.firstIndex(where: { $0 > peak - 20 }), let last = steps.lastIndex(where: { $0 > peak - 20 }) else { return false }
        let began = start + UInt64(first) * 5_000_000
        return last - first < 5 && began + 30_000_000 >= release && began <= release + 20_000_000
    }

    /// No hole in the last frames that count as a pause.
    private static func holds(_ frames: [Frame]) -> Bool {
        guard frames.count >= pauseFrames else { return false }
        let last = frames.suffix(pauseFrames)
        return zip(last, last.dropFirst()).allSatisfy { $1.from <= $0.until + 30_000_000 }
    }

    /// The room and his voice, both from this recording.
    private struct Scale {
        let room: (level: Float, high: Float), voice: Float

        /// Nil while there is too little sound to tell them apart. The newest 200 ms are what is being judged, so they do
        /// not say how quiet the room is.
        init?(_ frames: [Frame]) {
            // A microphone gives zeros while it wakes up.
            let known = frames.dropLast(ReleaseTail.pauseFrames).drop { $0.level <= -99 }
            guard known.count >= 25 else { return nil }
            let levels = known.map(\.level).sorted(), highs = known.map(\.high).sorted()
            room = (levels[4], highs[4]) // For 100 ms it was no louder than this.
            voice = levels[levels.count - 15] // For 300 ms it was at least this loud.
        }

        func isQuiet(_ frame: Frame) -> Bool {
            frame.level <= min(room.level + ReleaseTail.roomMargin, voice - ReleaseTail.voiceDistance)
                && frame.high <= room.high + ReleaseTail.roomMargin
        }

        func isSpeech(_ frame: Frame) -> Bool {
            frame.level >= max(room.level + ReleaseTail.speechMargin, voice - ReleaseTail.voiceDistance)
        }
    }
}
