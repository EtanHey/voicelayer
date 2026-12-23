import Foundation
import VoiceBarUI

class VoiceBarCommandRouter: BarCommandRouting {
    private var physicalKeyDown = false
    private var physicalCaptureTakeID: String?
    private var hotkeyLocked = false
    private let voiceState: VoiceState
    private let resetHotkeyState: () -> Void
    private let showVoiceBar: () -> Void
    private let openSettings: (SettingsTab?) -> Void

    init(
        voiceState: VoiceState,
        resetHotkeyState: @escaping () -> Void = {},
        showVoiceBar: @escaping () -> Void = {},
        openSettings: @escaping (SettingsTab?) -> Void = { _ in }
    ) {
        self.voiceState = voiceState
        self.resetHotkeyState = resetHotkeyState
        self.showVoiceBar = showVoiceBar
        self.openSettings = openSettings
    }

    func handle(url: URL) {
        guard url.scheme == "voicebar" else {
            NSLog("[VoiceBar] URL scheme mismatch: %@", url.absoluteString)
            return
        }

        let command = url.host ?? ""
        NSLog("[VoiceBar] URL command received: %@ (mode: %@)", command, voiceState.mode.rawValue)

        switch command {
        case "toggle":
            handleToggle()
        case "start-recording":
            handleStartRecording()
        case "stop-recording":
            handleStop()
        case "cancel":
            handleCancel()
        case "show":
            handleShowVoiceBar()
        case "settings":
            // voicebar://settings opens Settings; voicebar://settings/<tab> opens that tab. An unknown
            // tab still opens Settings rather than doing nothing.
            openSettings(url.pathComponents.dropFirst().first.flatMap(SettingsTab.init(urlComponent:)))
        default:
            NSLog("[VoiceBar] Unknown URL command: %@", command)
        }
    }

    func handle(controlCommand command: SocketControlCommand) {
        NSLog("[VoiceBar] Socket control command received: %@ (mode: %@)", command.rawValue, voiceState.mode.rawValue)

        switch command {
        case .toggle:
            handleToggle()
        case .startRecording:
            handleStartRecording()
        case .stopRecording:
            handleStop()
        case .cancel:
            handleCancel()
        case .replay:
            handleReplay()
        }
    }

    /// P16: a parked read is silent, so it routes like idle: F5 records and the read stays parked.
    private var canStartRecording: Bool {
        (voiceState.isRecordingDrainPending && voiceState.queuedRecordingTakeID == nil) || voiceState.mode == .idle || voiceState.mode == .error || voiceState.isPlaybackPaused ||
            (voiceState.mode == .transcribing && voiceState.canRecordDuringProcessing)
    }

    func handlePrimaryTap() {
        guard canStartRecording else { return }
        voiceState.record(pressToTalk: true)
    }

    func handleCancel() {
        resetHotkeyState()
        voiceState.cancel()
    }

    var shouldHandleEscape: Bool {
        voiceState.shouldHandleHotkeyEscape
    }

    /// One owned Escape interrupts either direction through existing commands.
    /// Playback uses stop so the teleprompter remains visible until the daemon
    /// confirms playback idle; recording uses cancel to discard the capture.
    func handleEscape() {
        if voiceState.queuedRecordingTakeID != nil { handleCancel(); return }
        switch voiceState.mode {
        case .speaking:
            handleStop()
        case .recording, .transcribing:
            resetHotkeyState()
            voiceState.cancel(bypassingProcessingGuard: true)
        default:
            return
        }
    }

    func handleStop() {
        switch voiceState.mode {
        case .recording, .speaking:
            resetHotkeyState()
            voiceState.stop()
        case .transcribing:
            handleCancel()
        default:
            return
        }
    }

    func handlePhysicalPressStop() {
        guard voiceState.mode == .recording else { return }
        resetHotkeyState()
        voiceState.stop(physicalPress: true)
    }

    func handleReplay() {
        guard voiceState.mode == .idle || voiceState.mode == .speaking else { return }
        voiceState.replay()
    }

    func handleRetranscribeHistoryEntry(recordingPath: String) {
        guard voiceState.mode == .idle else { return }
        voiceState.retranscribeHistoryEntry(recordingPath: recordingPath)
    }

    func handleShowVoiceBar() {
        showVoiceBar()
    }

    func handleHotkeyHoldStart() {
        physicalKeyDown = true
        hotkeyLocked = false
        defer { physicalCaptureTakeID = voiceState.activeCaptureTakeID }
        // W44: a physical press before the daemon connects is held and sent on connect, never dropped.
        if voiceState.isRecordingDrainPending, voiceState.queuedRecordingTakeID == nil { voiceState.record(pressToTalk: true, waitForDaemon: true); return }
        if voiceState.isPlaybackPaused {
            voiceState.record(pressToTalk: true, waitForDaemon: true)
            return
        }
        switch voiceState.mode {
        case .idle, .error, .speaking:
            voiceState.record(pressToTalk: true, waitForDaemon: true)
        case .disconnected:
            if !voiceState.isConnected { voiceState.record(pressToTalk: true, waitForDaemon: true) }
        case .transcribing:
            if voiceState.canRecordDuringProcessing { voiceState.record(pressToTalk: true, waitForDaemon: true) }
        default:
            return
        }
    }

    func handleHotkeyHoldEnd(holdDuration: TimeInterval) {
        let wasDown = physicalKeyDown
        let captureID = physicalCaptureTakeID
        physicalKeyDown = false
        physicalCaptureTakeID = nil
        guard wasDown, holdDuration > 0, voiceState.mode == .recording, !hotkeyLocked,
              captureID == voiceState.activeCaptureTakeID else { return }
        handlePhysicalPressStop()
    }

    func handleHotkeyDoubleTap() {
        physicalKeyDown = true
        hotkeyLocked = true
        if voiceState.mode == .speaking { voiceState.record(pressToTalk: true) }
        // The first tap already sent the record intent. Double-tap only locks
        // the gesture state so releasing F5 does not stop the active recording.
        // For an active VAD ask, also suspend the daemon's automatic stops.
        // VoiceState gates this command to VAD; PTT remains gesture-only.
        voiceState.setRecordingHold(true)
    }

    func handleHotkeySingleTap() {
        hotkeyLocked = false
        if voiceState.isRecordingDrainPending, voiceState.queuedRecordingTakeID == nil { voiceState.record(pressToTalk: true); return }
        if voiceState.isPlaybackPaused { voiceState.record(pressToTalk: true); return }
        switch voiceState.mode {
        case .recording:
            handleStop()
        case .speaking:
            voiceState.record(pressToTalk: true)
        case .transcribing:
            if voiceState.canRecordDuringProcessing { voiceState.record(pressToTalk: true) }
        default:
            return
        }
    }

    private func handleToggle() {
        if canStartRecording {
            voiceState.record(pressToTalk: true)
        } else if voiceState.mode == .recording {
            handleStop()
        }
    }

    private func handleStartRecording() {
        guard canStartRecording else { return }
        voiceState.record(pressToTalk: true)
    }
}
