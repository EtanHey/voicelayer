import CoreGraphics
import Foundation
import VoiceBarUI

/// Connects a physical press to `PressRecorder`. The key thread starts and drops sound; main decides whose it is.
/// Without a recorder (`VOICELAYER_RECORDER=sox`) it still tells main how long a key was really held.
final class PressCapture: PressRecording {
    let recorder: PressRecorder?

    init(recorder: PressRecorder?) { self.recorder = recorder }

    // MARK: Key thread only

    private var keyDownAt: UInt64?
    private var keyPress: PressRecorder.PressID?
    private var keyIsSecondTap = false
    private var lastTapReleasedAt: UInt64?
    private var buttonDownAt: UInt64?
    private var buttonPress: PressRecorder.PressID?

    /// The microphone starts here, before anything reaches main. A mouse button always starts a dictation, so its
    /// press is never thrown away for being short.
    func down(at nanos: UInt64, isKey: Bool) -> PressRecorder.PressID? {
        let press = recorder?.pressDown(at: nanos)
        guard isKey else { buttonDownAt = nanos; buttonPress = press; return press }
        let window = UInt64(GestureStateMachine.doubleTapWindowMs) * 1_000_000
        keyIsSecondTap = lastTapReleasedAt.map { nanos >= $0 && nanos - $0 <= window } ?? false
        keyDownAt = nanos
        keyPress = press
        return press
    }

    /// How long the key or button was really down, in milliseconds. A tap of the key is not a dictation: its sound goes
    /// now, even if main is stalled. The second tap of a double-tap is one, so main decides about that.
    func up(at nanos: UInt64, isKey: Bool) -> Int? {
        guard let downAt = isKey ? keyDownAt : buttonDownAt else { return nil }
        let held = nanos > downAt ? Int((nanos - downAt) / 1_000_000) : 0
        let isTap = held < GestureStateMachine.holdThresholdMs
        guard isKey else {
            buttonDownAt = nil
            if !isTap, let buttonPress { recorder?.released(buttonPress) } // A click locks.
            return held
        }
        keyDownAt = nil
        lastTapReleasedAt = isTap && !keyIsSecondTap ? nanos : nil
        if !keyIsSecondTap, let keyPress { isTap ? recorder?.discard(keyPress) : recorder?.released(keyPress) }
        return held
    }

    var hasUndecidedPress: Bool { recorder?.hasUnclaimedPress ?? false }

    func escape() { recorder?.discardUnclaimed() }

    /// `CGEvent.timestamp` is documented as nanoseconds since startup; Apple silicon has been seen to give ticks.
    static func nanos(of event: CGEvent, now: UInt64 = DispatchTime.now().uptimeNanoseconds) -> UInt64 {
        var timebase = mach_timebase_info_data_t()
        mach_timebase_info(&timebase)
        let stamp = event.timestamp
        let ticks = stamp.multipliedReportingOverflow(by: UInt64(timebase.numer))
        let converted = ticks.overflow ? 0 : ticks.partialValue / UInt64(max(1, timebase.denom))
        for nanos in [stamp, converted] where nanos <= now && now - nanos < 5_000_000_000 { return nanos }
        return now
    }

    // MARK: Main only

    /// The newest press main has been told about, and what its gesture may still claim.
    private var delivered: PressRecorder.PressID?

    func deliver(_ press: PressRecorder.PressID?) {
        if let press { delivered = press }
    }

    /// The gesture is decided: a press that did not become a dictation is not one.
    func settle() {
        guard let press = delivered else { return }
        delivered = nil
        recorder?.discardUnclaimed(upTo: press)
    }

    func claim(takeID: String, keepsEarlySound: Bool) -> [String: Any]? {
        recorder?.claim(press: delivered, takeID: takeID, keepEarlySound: keepsEarlySound)
    }

    func finish(takeID: String, keepsTail: Bool) { recorder?.stop(takeID: takeID, keepTail: keepsTail) }
    func keep(takeID: String, cancelled: Bool) -> Bool? { recorder?.keep(takeID: takeID, cancelled: cancelled) }
    func keepUnfetched() -> [String: PressRecordingEnd] { recorder?.keepUnfetched() ?? [:] }
    func keepUnfetched(except awaited: Set<String>) -> [String: Bool] { recorder?.keepUnfetched(except: awaited) ?? [:] }
    func holds(takeID: String) -> Bool { recorder?.holds(takeID: takeID) ?? false }
    func pause(takeID: String, _ paused: Bool) -> Int? { recorder?.pause(takeID: takeID, paused) }
    func undoPause(takeID: String) { recorder?.undoPause(takeID: takeID) }
}
