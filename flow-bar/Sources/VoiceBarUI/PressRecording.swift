import Foundation

/// VoiceBar's own recorder, as `VoiceState` sees it: sound that was already running when a press became a dictation.
/// Every call is on main and returns at once.
public protocol PressRecording: AnyObject {
    /// `takeID` is a dictation now. Returns the fields the daemon needs to fetch its sound; nil leaves it to sox.
    /// Without `keepsEarlySound` (something was audible) nothing is recorded before the daemon has made it quiet.
    func claim(takeID: String, keepsEarlySound: Bool) -> [String: Any]?
    /// The microphone closes (after the usual tail); what was said stays for the daemon.
    func finish(takeID: String, keepsTail: Bool)
    /// The daemon will not ask for this sound. What was said still reaches the archive, as a file.
    func keep(takeID: String, cancelled: Bool)
    /// Samples recorded so far over all channels, or nil when this take is not VoiceBar's own recording.
    func capturedSamples(takeID: String) -> Int?
}
