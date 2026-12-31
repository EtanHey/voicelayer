import Foundation
import VoiceBarUI

class VoiceBarCommandRouter: BarCommandRouting {
    private var physicalKeyDown = false
    private var physicalCaptureTakeID: String?
    private var hotkeyLocked = false
    /// W44: his own press made while no daemon is connected. Only a press: no take id, mode, intent or meter.
    /// It starts through the ordinary connected path if the gesture is still active when the daemon connects.
    private var waitingPressGeneration: Int?
    private var nextWaitingPressGeneration = 0
    var waitingPressTimeout: TimeInterval = 10
    var hasWaitingPress: Bool { waitingPressGeneration != nil }
    private let voiceState: VoiceState
    private let resetHotkeyState: () -> Void
    /// W44: whether his own press still owns the gesture right now (held or locked, native source).
    private let physicalGestureOwnsPress: () -> Bool
    private let showVoiceBar: () -> Void
    private let openSettings: (SettingsTab?) -> Void

    init(
        voiceState: VoiceState,
        resetHotkeyState: @escaping () -> Void = {},
        physicalGestureOwnsPress: @escaping () -> Bool = { true },
        showVoiceBar: @escaping () -> Void = {},
        openSettings: @escaping (SettingsTab?) -> Void = { _ in }
    ) {
        self.voiceState = voiceState
        self.resetHotkeyState = resetHotkeyState
        self.physicalGestureOwnsPress = physicalGestureOwnsPress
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
    var canStartRecording: Bool {
        !voiceState.hasWaitingTake && (voiceState.canRecordBehindDrain || voiceState.mode == .idle || voiceState.mode == .error ||
            voiceState.isPlaybackPaused || (voiceState.mode == .transcribing && voiceState.canRecordDuringProcessing))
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
        if hasWaitingPress { abandonWaitingPress(reportUnavailable: false); resetHotkeyState(); return }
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
        if hasWaitingPress { abandonWaitingPress(reportUnavailable: true); return }
        // The take he unlocks may be one the bar has lost sight of. It ends, and nothing else does.
        if let takeID = physicalCaptureTakeID, takeID != voiceState.activeCaptureTakeID || voiceState.mode != .recording,
           voiceState.endTake(takeID) {
            physicalCaptureTakeID = nil
            resetHotkeyState()
            return
        }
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

    func handleHotkeyHoldStart(physical: Bool = false) {
        physicalKeyDown = true
        hotkeyLocked = false
        if physical, !voiceState.isConnected, !voiceState.isHidden {
            physicalCaptureTakeID = nil
            beginWaitingPress()
            return
        }
        startPressToTalk()
    }

    /// The daemon's command client connected: a still-active waiting press starts now, exactly once.
    func handleDaemonConnected() {
        guard hasWaitingPress else { return }
        guard physicalGestureOwnsPress() else {
            NSLog("[VoiceBar] Waiting press no longer owns the gesture at connect; not starting")
            abandonWaitingPress(reportUnavailable: true)
            return
        }
        waitingPressGeneration = nil
        startPressToTalk()
    }

    /// A gesture reset or Hide ends the wait in the same turn; nothing can open after he let go.
    func cancelWaitingPress() {
        guard hasWaitingPress else { return }
        abandonWaitingPress(reportUnavailable: false)
    }

    private func beginWaitingPress() {
        nextWaitingPressGeneration += 1
        let generation = nextWaitingPressGeneration
        waitingPressGeneration = generation
        NSLog("[VoiceBar] Physical press waiting for the daemon to connect")
        DispatchQueue.main.asyncAfter(deadline: .now() + waitingPressTimeout) { [weak self] in
            guard let self, waitingPressGeneration == generation else { return }
            abandonWaitingPress(reportUnavailable: true)
            resetHotkeyState() // The next press is a fresh gesture.
        }
    }

    /// Released, second press, Escape or expiry before connect: nothing was sent and nothing opens later.
    private func abandonWaitingPress(reportUnavailable: Bool) {
        waitingPressGeneration = nil
        physicalKeyDown = false
        hotkeyLocked = false
        physicalCaptureTakeID = nil
        if reportUnavailable { voiceState.reportRecordStartUnavailable() }
    }

    private func startPressToTalk() {
        defer { physicalCaptureTakeID = voiceState.activeCaptureTakeID }
        if voiceState.canRecordBehindDrain, voiceState.queuedRecordingTakeID == nil { voiceState.record(pressToTalk: true); return }
        if voiceState.isPlaybackPaused {
            voiceState.record(pressToTalk: true)
            return
        }
        switch voiceState.mode {
        case .idle, .error, .speaking:
            voiceState.record(pressToTalk: true)
        case .transcribing:
            voiceState.record(pressToTalk: true) // Refuses what it cannot record, and says so.
        default:
            return
        }
    }

    func handleHotkeyHoldEnd(holdDuration: TimeInterval) {
        if hasWaitingPress { abandonWaitingPress(reportUnavailable: true); return }
        let wasDown = physicalKeyDown
        let captureID = physicalCaptureTakeID
        physicalKeyDown = false
        physicalCaptureTakeID = nil
        guard wasDown, holdDuration > 0, !hotkeyLocked else { return }
        // A queued press owns its release even before the command client replays state.
        if let captureID, captureID == voiceState.queuedRecordingTakeID {
            resetHotkeyState()
            voiceState.stop(physicalPress: true)
            return
        }
        guard voiceState.mode == .recording, captureID == voiceState.activeCaptureTakeID else {
            // The bar shows something else, or nothing. The take he held still ends, whatever happened to its daemon.
            if let captureID { voiceState.endTake(captureID) }
            return
        }
        handlePhysicalPressStop()
    }

    /// The bar shows no recording. Whether the take he locked goes on all the same, so his next press is what ends it.
    var lockedTakeStillRecords: Bool { physicalCaptureTakeID.map(voiceState.stillRecords) ?? false }

    /// The locked gesture is over without a press of his. If a daemon still has that take, it is told.
    func endLockedTake() {
        guard let takeID = physicalCaptureTakeID else { return }
        physicalCaptureTakeID = nil
        voiceState.endTake(takeID)
    }

    func handleHotkeyDoubleTap() {
        physicalKeyDown = true
        hotkeyLocked = true
        if hasWaitingPress { return } // Locked while waiting; the take starts on connect.
        if voiceState.mode == .speaking { voiceState.record(pressToTalk: true) }
        // The first tap already sent the record intent. Double-tap only locks
        // the gesture state so releasing F5 does not stop the active recording.
        // For an active VAD ask, also suspend the daemon's automatic stops.
        // VoiceState gates this command to VAD; PTT remains gesture-only.
        voiceState.setRecordingHold(true)
    }

    func handleHotkeySingleTap() {
        hotkeyLocked = false
        if voiceState.canRecordBehindDrain, voiceState.queuedRecordingTakeID == nil { voiceState.record(pressToTalk: true); return }
        if voiceState.isPlaybackPaused { voiceState.record(pressToTalk: true); return }
        switch voiceState.mode {
        case .recording:
            handleStop()
        case .speaking:
            voiceState.record(pressToTalk: true)
        case .transcribing:
            voiceState.record(pressToTalk: true) // Refuses what it cannot record, and says so.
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
