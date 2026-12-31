import Foundation

/// Why a dictation no daemon has fetched yet stopped recording by itself.
public enum PressRecordingEnd {
    /// The microphone went away. What was said still waits for the daemon.
    case lost
    /// Nobody came for it in time. It is a file for the archive now.
    case kept
    /// The same, but not one sample had come, so there is no file.
    case silent
    /// The same for a dictation he had cancelled. Its sound is a file too, and he is not told.
    case cancelled
    /// The microphone never opened.
    case nothing
}

/// VoiceBar's own recorder, as `VoiceState` sees it: sound that was already running when a press became a dictation.
/// Every call is on main and returns at once.
public protocol PressRecording: AnyObject {
    /// `takeID` is a dictation now. Returns the fields the daemon needs to fetch its sound; nil leaves it to sox.
    /// Without `keepsEarlySound` (something was audible) nothing is recorded before the daemon has made it quiet.
    func claim(takeID: String, keepsEarlySound: Bool) -> [String: Any]?
    /// The microphone closes (after the usual tail); what was said stays for the daemon.
    func finish(takeID: String, keepsTail: Bool)
    /// The daemon will not ask for this sound. What was said still reaches the archive, as a file.
    /// Returns whether it had any sound, or nil when there was nothing here to keep.
    @discardableResult
    func keep(takeID: String, cancelled: Bool) -> Bool?
    /// The daemon is gone: every dictation it had not fetched ends here and is kept. Returns what became of each.
    func keepUnfetched() -> [String: PressRecordingEnd]
    /// The same for every dictation still going on but these. Returns the kept ones, and whether each had any sound.
    func keepUnfetched(except awaited: Set<String>) -> [String: Bool]
    /// The recorder still has this take, so it will say what becomes of it or the daemon reads it.
    func holds(takeID: String) -> Bool
    /// Pause or Resume, now. Returns the samples recorded so far over all channels, which is where the daemon cuts too,
    /// or nil when this take is not VoiceBar's own recording. `undoPause` when the daemon refused it.
    func pause(takeID: String, _ paused: Bool) -> Int?
    func undoPause(takeID: String)
}
