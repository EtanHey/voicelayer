import Foundation

public enum IntentCommand: String {
    case stop
    case cancel
    case replay
    case seek
    case retranscribeLast = "retranscribe_last"
    case retranscribeRecording = "retranscribe_recording"
    case toggle
    case record
    case setRecordingHold = "set_recording_hold"
    case setRecordingPause = "set_recording_pause"
    case setWhisperEffort = "set_whisper_effort"
    case setWhisperResidency = "set_whisper_residency"
    case cloneEngine = "clone_engine"
    case setTTSSetting = "set_tts_setting"
    case previewTTSProfile = "preview_tts_profile"
    case setProcessingSetting = "set_processing_setting"
}

public enum VoiceBarPerformanceEffort: String, CaseIterable, Identifiable, Sendable {
    case fast
    case balanced
    case accurate

    public var id: String {
        rawValue
    }

    public var displayName: String {
        switch self {
        case .fast:
            "Fast"
        case .balanced:
            "Balanced"
        case .accurate:
            "Accurate"
        }
    }
}

public enum IntentOutcome: String {
    case accept
    case noop
    case reject
    case loading
}

public struct PendingIntent {
    public let id: String
    public let command: IntentCommand
    /// The dictation a `record` asked for.
    public let takeID: String?

    public init(id: String, command: IntentCommand, takeID: String? = nil) {
        self.id = id
        self.command = command
        self.takeID = takeID
    }
}

public struct SocketAckEvent {
    public let command: IntentCommand
    public let outcome: IntentOutcome
    public let id: String
    public let reason: String?

    public init?(event: [String: Any]) {
        guard let commandRaw = event["command"] as? String,
              let command = IntentCommand(rawValue: commandRaw),
              let outcomeRaw = event["outcome"] as? String,
              let outcome = IntentOutcome(rawValue: outcomeRaw),
              let id = event["id"] as? String,
              !id.isEmpty
        else {
            return nil
        }

        self.command = command
        self.outcome = outcome
        self.id = id
        reason = event["reason"] as? String
    }
}

public enum CommandModeApplyResult: Equatable {
    case axVerified(String)
    case clipboardFallback(String)
    case failed(String)
}

public protocol BarCommandRouting {
    func handlePrimaryTap()
    func handleCancel()
    func handleStop()
    func handleReplay()
    func handleRetranscribeHistoryEntry(recordingPath: String)
}

public enum HotkeyPermission: Equatable {
    case inputMonitoring
    case accessibility
    case microphone
}
