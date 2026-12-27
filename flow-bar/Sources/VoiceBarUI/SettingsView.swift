import Combine
import Foundation
import SwiftUI

/// The Settings tabs in on-screen order. The `.speech` case keeps its original identity for Narration.
public enum SettingsTab: Hashable, CaseIterable, Identifiable {
    case general
    case speech
    case dictionary
    case transcription
    case history

    public var id: Self {
        self
    }

    public var title: String {
        switch self {
        case .history: "History"
        case .speech: "Narration"
        case .dictionary: "Dictionary"
        case .transcription: "Transcription"
        case .general: "General"
        }
    }

    /// Case-insensitive `voicebar://settings/<tab>` routing by title. Permanent aliases: `models` (Transcription),
    /// `speech` (Narration) and `dictation` (History), so links written before a rename keep opening their tab.
    public init?(urlComponent: String) {
        let component = urlComponent.lowercased()
        if let alias = Self.urlAliases[component] {
            self = alias
            return
        }
        guard let tab = Self.allCases.first(where: { $0.title.lowercased() == component }) else { return nil }
        self = tab
    }

    static let urlAliases: [String: SettingsTab] = ["models": .transcription, "speech": .speech, "dictation": .history]

    public var systemImage: String {
        switch self {
        case .history: "clock.arrow.circlepath"
        case .speech: "speaker.wave.2"
        case .dictionary: "text.book.closed"
        case .transcription: "waveform"
        case .general: "gearshape"
        }
    }
}

/// Asks an open Settings window to show `tab`. The app swaps the hosting controller's root view and
/// SwiftUI keeps `@State` across that swap, so `initialTab` cannot switch a live window; a new `id` makes
/// a repeat request for the same tab fire again, and an unchanged request never overrides the user.
public struct SettingsTabRequest: Equatable {
    public let tab: SettingsTab
    public let focus: SettingsFocus?
    /// History only: the dictation to select, by its audio path (a notch History row click, 2.3 U4). When it isn't
    /// on the loaded page the list keeps its usual selection.
    public let historyRecordingID: String?
    public let historyDestination: SettingsHistoryDestination?
    public let id: Int

    public init(tab: SettingsTab, focus: SettingsFocus? = nil, historyRecordingID: String? = nil, historyDestination: SettingsHistoryDestination? = nil, id: Int) {
        self.tab = tab
        self.focus = focus
        self.historyRecordingID = historyRecordingID
        self.historyDestination = historyDestination
        self.id = id
    }
}

/// A section a Settings request scrolls to after switching tab.
public enum SettingsFocus: String, Equatable, Hashable {
    /// General › Microphone priority, where the default microphone is chosen (D2 "Change…").
    case microphonePriority = "settings-general-microphone-priority"
    /// General › Setup, at its first broken step: where the notch gear's setup badge leads (2.3 U2). Permissions
    /// are Setup steps since U3a (R2), so the case keeps U2's name and raw value.
    case permissions = "settings-general-permissions"
}

/// History scopes in on-screen order; Dictations remains the default.
public enum SettingsHistoryScope: String, Hashable, CaseIterable, Sendable {
    case recording
    case ask
    case speech

    public var title: String {
        switch self {
        case .recording: "Dictations"
        case .ask: "Ask"
        case .speech: "Narration"
        }
    }
}

enum SettingsHistoryPartRole: Hashable {
    case recording
    case question
    case response
    case speech
}

enum SettingsHistoryAction: Hashable {
    case play
    case copy
    case paste
    case retranscribe
    case finder
}

/// The shared presentation unit for one independently actionable piece of retained History media.
/// Recording rows contain one unlabeled part; Ask rows preserve two ordered, labeled parts.
struct SettingsHistoryMediaPart: Equatable {
    let role: SettingsHistoryPartRole
    let displayText: String
    let isPlaceholder: Bool
    let actionableText: String?
    let audioPath: URL?
    let durationLabel: String?
    let transcribedDurationLabel: String?
    /// ≈ speech time with pauses left out; when present it replaces `transcribedDurationLabel` (F1: no third
    /// number).
    var spokenDurationLabel: String?
    /// "1.2 s processing", the same figure as the last-dictation card.
    var processingLabel: String?
    /// MICDROP2: "Mic disconnected at 0:42" when the input device was lost mid-recording.
    var micDisconnectLabel: String?
    /// c8-M3: the system dropped audio during this take, so the transcript may be missing words.
    var audioLossLabel: String? = nil
    var playbackQueue: [URL] = []

    var label: String? {
        switch role {
        case .recording: nil
        case .question: "Question"
        case .response: "Response"
        case .speech: nil
        }
    }

    var systemImage: String? {
        switch role {
        case .recording: nil
        case .question: "speaker.wave.2.fill"
        case .response: "mic.fill"
        case .speech: "speaker.wave.2.fill"
        }
    }

    var accessibilityNoun: String {
        switch role {
        case .recording: "recording audio"
        case .question: "question audio"
        case .response: "response audio"
        case .speech: "narration audio"
        }
    }

    var actions: [SettingsHistoryAction] {
        switch role {
        case .recording:
            [.play, .copy, .paste, .retranscribe, .finder]
        case .speech:
            [.play, .copy, .finder]
        case .question:
            [.play]
        case .response:
            // Ask-safe Re-transcribe is deliberately deferred to B2.
            [.play, .copy, .paste, .finder]
        }
    }

    func isEnabled(_ action: SettingsHistoryAction) -> Bool {
        guard actions.contains(action) else { return false }
        return switch action {
        case .play, .retranscribe, .finder:
            audioPath != nil
        case .copy, .paste:
            actionableText != nil
        }
    }
}

/// Whether a History action shows, and if it is blocked for now, why (UI pass #10: a disabled button with no
/// reason looks broken).
enum SettingsHistoryActionStyle {
    /// On top of the system's own dimming of a disabled button.
    static let disabledOpacity = 0.4
}

enum SettingsHistoryActionAvailability: Equatable {
    case available
    /// Can never apply to this part (no transcript to copy, no audio to play): not shown at all.
    case hidden
    /// Blocked for now; the reason is the tooltip and the VoiceOver hint.
    case unavailable(String)
}

/// One production admission result for archive controls in the drawer, window and latest menu.
public enum HistoryRetranscriptionAvailability: Equatable {
    case available
    case unavailable(String)
    public var reason: String? { if case let .unavailable(reason) = self { return reason }; return nil }
    public var isEnabled: Bool { self == .available }
}

struct SettingsHistoryActionEnablement: Equatable {
    let isRetranscribing: Bool
    let isRecording: Bool
    let isTranscribing: Bool
    /// The recording being re-transcribed, so its own Re-transcribe says so instead of "Another…".
    var retranscribingPath: String?
    var isVoiceBusy: Bool = false
    var archiveAdmission: HistoryRetranscriptionAvailability?

    func isEnabled(
        _ action: SettingsHistoryAction,
        for part: SettingsHistoryMediaPart
    ) -> Bool {
        guard part.isEnabled(action) else { return false }
        if action == .retranscribe, let archiveAdmission { return archiveAdmission.isEnabled }

        if action == .play, isRecording || isTranscribing || isVoiceBusy {
            return false
        }
        if action == .retranscribe, isRetranscribing || isRecording || isTranscribing {
            return false
        }
        if isRetranscribing, action == .copy || action == .paste {
            return false
        }
        return true
    }

    func availability(
        _ action: SettingsHistoryAction,
        for part: SettingsHistoryMediaPart
    ) -> SettingsHistoryActionAvailability {
        guard part.isEnabled(action) else { return .hidden }
        if action == .retranscribe, let archiveAdmission {
            return archiveAdmission.reason.map(SettingsHistoryActionAvailability.unavailable) ?? .available
        }
        guard !isEnabled(action, for: part) else { return .available }
        switch action {
        case .play, .retranscribe:
            if action == .play,
               isVoiceBusy { return .unavailable(SettingsHistoryCopy.playBusy) }
            if isRecording { return .unavailable("Unavailable while recording") }
            // AIDEV-NOTE: a re-transcription also puts the daemon in "transcribing", so this must be checked first
            // or every blocked button said "Unavailable while transcribing" (QA 2.2.25 C6, 04:52).
            if isRetranscribing {
                if action == .play { return .unavailable("Wait for the re-transcription to finish") }
                if let path = part.audioPath?.path, path == retranscribingPath {
                    return .unavailable("Re-transcribing this recording")
                }
                return .unavailable("Another re-transcription is running")
            }
            if isTranscribing { return .unavailable("Unavailable while transcribing") }
            return .unavailable("Unavailable right now")
        case .copy, .paste:
            return .unavailable("Wait for the re-transcription to finish")
        case .finder:
            return .unavailable("Unavailable right now")
        }
    }
}

struct SettingsHistoryRowModel: Equatable {
    let timestamp: String
    let parts: [SettingsHistoryMediaPart]
    var buildLabel: String? = nil

    static func recording(_ entry: SettingsHistoryEntry) -> SettingsHistoryRowModel {
        // F1: spoken length (≤ the trimmed length) replaces the trimmed one; entries archived before it was
        // measured keep the trimmed label.
        let hasSpokenLength = entry.spokenDurationMs != nil
        let durationLabels = durationLabels(
            durationMs: entry.durationMs,
            transcribedDurationMs: hasSpokenLength ? entry.spokenDurationMs : entry.transcribedDurationMs
        )
        return SettingsHistoryRowModel(
            timestamp: entry.timestamp(),
            parts: [
                SettingsHistoryMediaPart(
                    role: .recording,
                    displayText: entry.displayTranscript,
                    isPlaceholder: !entry.hasTranscript,
                    actionableText: entry.hasTranscript ? entry.transcript : nil,
                    audioPath: entry.audioPath,
                    durationLabel: durationLabels.audio,
                    transcribedDurationLabel: hasSpokenLength ? nil : durationLabels.transcribed,
                    spokenDurationLabel: hasSpokenLength ? durationLabels.transcribed : nil,
                    processingLabel: processingLabel(entry.processingDurationMs),
                    micDisconnectLabel: [entry.micDisconnectNote, entry.deliveryNote].compactMap { $0 }.joined(separator: " · ").settingsArchiveNilIfEmpty
                        ?? entry.micDisconnectedAtMs.map(MicDisconnectFeedback.historyNote(atMs:)),
                    audioLossLabel: entry.captureOverrunNote
                ),
            ]
        )
    }

    static func processingLabel(_ milliseconds: Int?) -> String? {
        guard let milliseconds, milliseconds > 0 else { return nil }
        return String(format: "%.1f s processing", Double(milliseconds) / 1000)
    }

    static func ask(_ entry: SettingsAskHistoryEntry) -> SettingsHistoryRowModel {
        let durationLabels = durationLabels(
            durationMs: entry.responseDurationMs,
            transcribedDurationMs: entry.responseTranscribedDurationMs
        )
        return SettingsHistoryRowModel(
            timestamp: entry.timestamp(),
            parts: [
                SettingsHistoryMediaPart(
                    role: .question,
                    displayText: entry.displayQuestionText,
                    isPlaceholder: !entry.hasQuestionText,
                    actionableText: nil,
                    audioPath: entry.questionAudioPath,
                    durationLabel: nil,
                    transcribedDurationLabel: nil
                ),
                SettingsHistoryMediaPart(
                    role: .response,
                    displayText: entry.displayResponseTranscript,
                    isPlaceholder: !entry.hasResponseTranscript,
                    actionableText: entry.hasResponseTranscript ? entry.responseTranscript : nil,
                    audioPath: entry.responseAudioPath,
                    durationLabel: durationLabels.audio,
                    transcribedDurationLabel: durationLabels.transcribed
                ),
            ], buildLabel: entry.appBuild?.label
        )
    }

    /// Applies Recording's existing clock and one-second-difference rule to either domain model.
    private static func durationLabels(
        durationMs: Int?,
        transcribedDurationMs: Int?
    ) -> (audio: String?, transcribed: String?) {
        let audio = SettingsHistoryEntry.clockLabel(durationMs)
        guard let durationMs, let transcribedDurationMs else {
            return (audio, nil)
        }
        let difference = transcribedDurationMs.subtractingReportingOverflow(durationMs)
        guard difference.overflow || difference.partialValue.magnitude >= 1000 else {
            return (audio, nil)
        }
        return (audio, SettingsHistoryEntry.clockLabel(transcribedDurationMs))
    }
}

private enum DictEditorField: Hashable {
    case search
    /// The term list itself, so Delete/Backspace and the arrow keys act on the selected row.
    case list
}

private enum DictionaryCardLayout {
    static let headerHeight: CGFloat = 24
    /// UI pass #19: the pencil and trash were 10–12 pt targets.
    static let actionTarget: CGFloat = 24
    /// Optical lift for the pencil glyph only; its hit target stays where it is.
    static let pencilOpticalLift: CGFloat = -1
}

/// Etan QA 1203 (VB-3, VB-4): one text column for the Dictionary pane. The search glyph, the group chevrons and
/// nothing else live in the glyph column; the query, the group titles and every term start on `textInset`.
enum DictionaryListMetrics {
    /// The field well's own leading padding (`NotchFieldWell`), which the chevrons repeat.
    static let glyphLeading: CGFloat = 8
    static let glyphColumn: CGFloat = 16
    static let glyphSpacing: CGFloat = 6
    static var textInset: CGFloat { glyphLeading + glyphColumn + glyphSpacing }
    static let rowTrailing: CGFloat = 6
    /// Equal space above and below a row's content inside its band.
    static let bandPadding: CGFloat = 4
    /// The list fades into the drawer's bottom edge over this height, like History's list.
    static let bottomFade: CGFloat = 12
}

/// The one highlight a Dictionary row draws, following the macOS table convention: the selection shows while the
/// list (or one of its row actions) has focus, the pointer gives a lighter hover, and nothing stays behind once
/// both leave. A highlighted band hides the dividers on both its edges so it never rests on a line.
enum DictionaryRowHighlight: Equatable {
    case none, hover, selection

    init(selected: Bool, listFocused: Bool, hovered: Bool) {
        self = selected && listFocused ? .selection : hovered ? .hover : .none
    }

    var hidesNeighbouringDividers: Bool { self != .none }

    /// Hover is half the selection's fill, so the focused selection still reads as the stronger state.
    var fill: AnyShapeStyle {
        switch self {
        case .none: AnyShapeStyle(Color.clear)
        case .hover: AnyShapeStyle(NotchInk.selection.opacity(0.5))
        case .selection: AnyShapeStyle(NotchInk.selection)
        }
    }
}

/// Whether the Dictionary list shows its selection, from focus the view reports. The selection shows only while
/// focus is on the list or one of a row's action stops AND the user put it there (click, arrow, Delete, or the
/// focus return after a delete they confirmed). Focus AppKit assigns on its own, or focus coming back to the list
/// after it left, shows nothing (round 2, VB-3 item 2). The view reports moves on the next run-loop turn, so a hop
/// between two stops never reads as focus leaving (review round 1, finding 1).
public struct DictionaryListFocus: Equatable {
    public enum Stop: Equatable { case list, action, elsewhere }

    public private(set) var stop: Stop = .elsewhere
    public private(set) var userDriven = false

    public init(stop: Stop = .elsewhere, userDriven: Bool = false) {
        self.stop = stop
        self.userDriven = userDriven
    }

    public mutating func userWorkedList() { userDriven = true }

    public mutating func focusMoved(to newStop: Stop) {
        stop = newStop
        if newStop == .elsewhere { userDriven = false }
    }

    /// The confirmation held focus while the user decided; deleting puts focus back on the list as their own act
    /// (review round 1, finding 2).
    public mutating func returnedToListAfterDelete() {
        stop = .list
        userDriven = true
    }

    /// Backing out of the confirmation (Cancel, Space on Cancel, Escape) is the user's act too: focus and the band
    /// come back to the row they chose to keep (Bugbot on #1023).
    public mutating func returnedToListAfterCancel() { returnedToListAfterDelete() }

    /// The hosting window resigned key (another window or app came forward). Focus there is no longer the user's
    /// hold on the list: when the window comes back on its own, nothing shows until they work the list again
    /// (review round 2, finding 2). A window that never became key never resigns, so the non-key notch drawer
    /// keeps its band.
    public mutating func windowResignedKey() { userDriven = false }

    public var showsSelection: Bool { userDriven && stop != .elsewhere }
}

/// Calls `onResignKey` when the window hosting this view resigns key, and only for that window. A window that
/// never becomes key (the notch drawer's panel, usually) never posts it.
struct HostWindowResignKeyObserver: NSViewRepresentable {
    let onResignKey: () -> Void

    func makeNSView(context: Context) -> Probe { Probe() }
    func updateNSView(_ view: Probe, context: Context) { view.onResignKey = onResignKey }

    final class Probe: NSView {
        var onResignKey: () -> Void = {}
        private var observer: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let observer { NotificationCenter.default.removeObserver(observer) }
            observer = nil
            guard let window else { return }
            observer = NotificationCenter.default.addObserver(
                forName: NSWindow.didResignKeyNotification, object: window, queue: .main
            ) { [weak self] _ in self?.onResignKey() }
        }

        deinit {
            if let observer { NotificationCenter.default.removeObserver(observer) }
        }
    }
}

/// A Dictionary row: the term on the left, its actions on the right, both centred on the title's capital line, and
/// the pair centred in the row so the band has equal space above and below (VB-3). `SettingsRowLayout` placed the
/// text at the row's top and drew the actions above their reserved slot, which left both about 4 pt high.
/// A wrapped (multi-line) term keeps its first line on the actions' centre and grows downwards.
struct DictionaryRowLayout: Layout {
    var spacing: CGFloat = 8
    var textMinWidth: CGFloat = SettingsRowLabel.textMinWidth

    private struct Plan { let wraps: Bool; let textSize: CGSize; let textY: CGFloat; let controls: CGSize
        let controlsY: CGFloat; let height: CGFloat; let width: CGFloat }

    private func plan(width proposed: CGFloat?, subviews: Subviews) -> Plan {
        let controls = subviews[1].sizeThatFits(.unspecified)
        let width = proposed ?? (subviews[0].sizeThatFits(.unspecified).width + spacing + controls.width)
        let wraps = SettingsRowLayout.wrapsControls(width: width, controlsWidth: controls.width, spacing: spacing,
                                                    textMinWidth: textMinWidth)
        let textWidth = wraps ? width : width - controls.width - spacing
        let dimensions = subviews[0].dimensions(in: ProposedViewSize(width: textWidth, height: nil))
        let size = CGSize(width: textWidth, height: dimensions.height)
        if wraps {
            return Plan(wraps: true, textSize: size, textY: 0, controls: controls,
                        controlsY: size.height + spacing / 2, height: size.height + spacing / 2 + controls.height,
                        width: width)
        }
        let cap = dimensions[.settingsTitleCapCentre]
        let below = size.height - cap
        // One line: the band is symmetric about the capital line. More lines: the first line still meets the
        // actions' centre, and the extra lines extend the row downwards.
        let singleLine = below <= cap + 4
        let centre = max(cap, controls.height / 2, singleLine ? below : 0)
        let height = singleLine ? 2 * centre : max(centre + below, centre + controls.height / 2)
        return Plan(wraps: false, textSize: size, textY: centre - cap, controls: controls,
                    controlsY: centre - controls.height / 2, height: height, width: width)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count == 2 else { return .zero }
        let plan = plan(width: proposal.width, subviews: subviews)
        return CGSize(width: plan.width, height: plan.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 2 else { return }
        let plan = plan(width: bounds.width, subviews: subviews)
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.minY + plan.textY), anchor: .topLeading,
                          proposal: ProposedViewSize(width: plan.textSize.width, height: nil))
        let x = plan.wraps ? bounds.minX : bounds.maxX - plan.controls.width
        subviews[1].place(at: CGPoint(x: x, y: bounds.minY + plan.controlsY), anchor: .topLeading,
                          proposal: ProposedViewSize(plan.controls))
    }
}

struct SettingsVocabularyRevisionObserver: ViewModifier {
    let revision: UInt64
    let onRefresh: () -> Void

    func body(content: Content) -> some View {
        content.onChange(of: revision) {
            onRefresh()
        }
    }
}

struct SettingsHistoryLoadFence {
    private var generation = 0

    mutating func begin() -> Int {
        generation &+= 1
        return generation
    }

    mutating func cancel() {
        generation &+= 1
    }

    func accepts(_ candidate: Int) -> Bool {
        candidate == generation
    }
}

public enum SettingsShortcutCheck {
    static let readyMessage = "Shortcut ready: F5 listener and relay are active."

    static func waitingMessage(key: String) -> String { "Waiting for a press of \(key)." }

    /// `key` is the bound dictation key (L105). The 🎤 relay feeds F5 only, so it counts only while F5 is the key.
    public static func message(
        hotkeyEnabled: Bool,
        missingPermissions: [HotkeyPermission],
        relayReady: Bool,
        relaySummary: String,
        key: String = "F5",
        observedPress: Bool = false
    ) -> String {
        let relayApplies = key == "F5"
        if hotkeyEnabled, missingPermissions.isEmpty {
            guard observedPress else { return waitingMessage(key: key) }
            if relayReady || !relayApplies {
                return relayApplies ? readyMessage : "Shortcut ready: \(key) listener is active."
            }
        }
        var problems: [String] = []
        if !hotkeyEnabled { problems.append("\(key) listener unavailable") }
        if !missingPermissions.isEmpty { problems.append("Required permissions missing") }
        if relayApplies, !relayReady { problems.append(relaySummary) }
        return "Shortcut needs attention: \(problems.joined(separator: "; "))."
    }

    /// R4 UI pass #15: pressing Check changed nothing on screen. The line now says when the check ran and
    /// marks a pass, e.g. "Checked ✓ just now · Shortcut ready: …".
    public static func feedback(
        message: String,
        checkedAt: Date,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> String {
        let when = VoiceBarRelativeTime.label(checkedAt, now: now, calendar: calendar) ?? "Just now"
        // Only the relative words read mid-sentence in lower case; a date keeps its capitalisation
        // (#163 review: "Checked sep 18").
        let phrase = ["Just now", "Yesterday"].contains(when) ? when.lowercased() : when
        return "\(message.hasPrefix("Shortcut ready") ? "Checked ✓" : "Checked") \(phrase) · \(message)"
    }
}

/// A Settings window can leave General while a check is pending. Its feedback and
/// disabled state always belong to the key generation that started the check.
struct SettingsShortcutCheckState {
    struct Feedback {
        let message: String
        let checkedAt: Date
    }

    private var generation: Int?
    private var result: Feedback?

    mutating func start(for generation: Int) {
        self.generation = generation
        result = nil
    }

    mutating func finish(_ message: String, for started: Int, current: Int, at now: Date = Date()) {
        guard started == current, generation == started else { return }
        result = Feedback(message: message, checkedAt: now)
    }

    func isRunning(for current: Int) -> Bool { generation == current && result == nil }

    func feedback(for current: Int) -> Feedback? { generation == current ? result : nil }
}

/// R4 UI pass #14: "Hidden" didn't say when VoiceBar comes back.
/// The dot beside a Settings status: green when ready, red when something is wrong, gray when it is a choice.
public enum SettingsStatusTone: Equatable {
    case ready
    case attention
    case neutral
}

public enum SettingsVisibility {
    /// Hidden by choice isn't broken (#163 review), so it gets the neutral dot, not red.
    public static func tone(isHidden: Bool) -> SettingsStatusTone {
        isHidden ? .neutral : .ready
    }

    public static func hiddenStatus(until: Date?, calendar: Calendar = .current) -> String {
        guard let until else { return "Hidden" }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.locale = calendar.locale ?? .current
        formatter.setLocalizedDateFormatFromTemplate("jmm")
        return "Hidden until \(formatter.string(from: until))"
    }
}

public struct SettingsView: View {
    public let hotkeyEnabled: Bool
    public let missingPermissions: [HotkeyPermission]
    public let availableDevices: () -> [MicrophoneDevice]
    public let selectedDeviceID: () -> String?
    public let prioritySnapshot: () -> MicrophonePrioritySnapshot
    public let onReorderPriority: ([String]) -> Void
    public let polishDegradation: () -> STTPolishDegradation?
    public let onDismissPolishDegradation: () -> Void
    public let performanceEffort: () -> VoiceBarPerformanceEffort
    public let performanceEffortNotice: () -> String?
    public let onSelectPerformanceEffort: (VoiceBarPerformanceEffort) -> Void
    public let modelsStatus: () -> ModelsSettingsState
    public let tabRequest: SettingsTabRequest?
    /// Tells the app which tab is showing, so a Settings window rebuilt after a close reopens on it.
    public let onSelectedTabChange: (SettingsTab) -> Void
    public let onRefreshModelsStatus: () -> Void
    public let residencyNotice: () -> String?
    public let onSelectResidency: ((VoiceModelResidency) -> Void)?
    public let recognizerStatus: () -> RecognizerPickerState
    public let onManageRecognizer: ((RecognizerPickerEngine, RecognizerManagementAction) -> Void)?
    public let onSelectRecognizer: ((RecognizerPickerEngine) -> Void)?
    public let onSetUnloadWhenIdle: ((Bool) -> Void)?
    public let speechControls: () -> SpeechControlsState?
    public let speechConnected: () -> Bool
    public let speechBusyReason: () -> String?
    public let speechPending: () -> [String: SpeechValue]
    public let speechNotice: () -> String?
    public let onChangeSpeech: ((String, SpeechValue) -> Void)?
    public let onSelectSpeechEngine: ((SpeechProfile, String, String) -> Void)?
    public let onPreviewSpeech: ((SpeechProfile) -> Void)?
    /// V10 clone-engine row (Speech). The app feeds it `clone_engine` events and acks; nil reads "Unavailable".
    public let cloneEngineControl: CloneEngineControlViewModel?
    public let onReadClipboard: (() -> Void)?
    public let processingPending: () -> [ProcessingKey: Bool]
    public let processingNotice: () -> String?
    public let onToggleProcessing: ((ProcessingKey, Bool) -> Void)?
    public let vocabularyPreview: () -> STTVocabularyPreview
    private let hasInitialDictionaryPreview: Bool
    public let vocabularyRevision: () -> UInt64
    public let onRequestVocabularySnapshot: () -> Void
    public let onAddVocabularyAlias: (String, String) -> Void
    public let onRemoveVocabularyAlias: (STTVocabularyAliasPreview) -> Void
    public let onAddPromptTerm: (String) -> Void
    public let onRemovePromptTerm: (String) -> Void
    public let isHotkeyRemapActive: () -> Bool
    /// C12: when the latest left-mouse press happened (system uptime), from the app's event source. It tells one
    /// drag session from the next; nil means unknown. VoiceBarUI stays presentation-only, so the app reads it.
    public let lastMousePressUptime: () -> TimeInterval?
    public let onCheckShortcut: (@escaping (String) -> Void) -> Void
    /// Starts the F5 listener again after permissions were granted post-launch; the app refuses while recording.
    public let onRestartHotkeyListener: () -> HotkeyListenerRestartOutcome
    /// Read live, like the wizard's row: a never-asked microphone has to be requested before System Settings lists
    /// VoiceBar in its Microphone pane.
    public let microphoneAuthorization: () -> SetupMicrophoneAuthorization
    /// The wizard's request path (`AVCaptureDevice.requestAccess`); calls back on main once the prompt is answered.
    public let onRequestMicrophone: (@escaping () -> Void) -> Void
    public let onOpenPermissionURL: (URL) -> Void
    public let isVoiceBarHidden: () -> Bool
    public let hideVoiceBarDisabledReason: () -> String?
    public let voiceBarHiddenUntil: () -> Date?
    public let onHideVoiceBar: () -> Void
    public let onShowVoiceBar: () -> Void
    public let onRunRelaySetup: (@escaping (SettingsRelaySetupResult) -> Void) -> Void
    public let lastDictationEntry: () -> RecentTranscriptionEntry?
    public let lastDictationInsertionStatus: () -> DictationInsertionStatus
    public let onCopyLastDictation: (String) -> Bool
    public let historyPage: @Sendable (Int) async -> SettingsHistoryPage
    public let askHistoryPage: @Sendable (Int) async -> SettingsAskHistoryPage
    /// H1-c: a page of matches for a non-blank query, paged and cached by the index like the unfiltered pages.
    public let historySearchPage: @Sendable (Int, String) async -> SettingsHistoryPage
    public let askHistorySearchPage: @Sendable (Int, String) async -> SettingsAskHistoryPage
    /// Warms the search text in the background once History has its pages (lead add-on).
    public let searchPrewarm: @Sendable () async -> Void
    /// Returns nil when the copy handler is unavailable.
    public let onCopyHistoryTranscript: (String) -> Bool?
    public let onPasteHistoryTranscript: (String) -> Void
    public let onRetranscribeHistoryEntry: (String) -> Void
    public let historyRunLog: () -> SettingsHistoryRunLog
    public let historyDiagnostics: @Sendable (URL) async -> SettingsHistoryDiagnostics
    public let historyAttempts: SettingsHistoryAttemptLogReader
    public let historyRetranscriptionAvailability: () -> HistoryRetranscriptionAvailability?
    public let isHistoryRetranscribing: (String) -> Bool
    public let isAnyHistoryRetranscribing: () -> Bool
    public let microphonePriorityDisabledReason: () -> String?
    public let isRecordingActive: () -> Bool
    public let isTranscribingActive: () -> Bool
    public let onRevealHistoryFile: (URL) -> Void
    public let footerPresentation: () -> VoiceBarFooterPresentation
    /// Setup's "Speaking voice" step; nil (not wired yet) leaves the step out.
    public let speakingVoiceStatus: () -> SettingsSetupVoiceStatus?
    /// Nil until the app exposes these: the rows then carry no switch.
    public let openAtLogin: SettingsToggleInput?
    public let mouseSideButtons: SettingsToggleInput?
    /// L105: the one shared dictation key and mouse role state (every surface reads the same model); nil keeps the
    /// read-only F5 row (fixtures, older hosts).
    public let hotkeyBindings: HotkeyBindingsModel?
    /// Transcription › Language and the K-ui last-dictation note; nil (not wired yet) hides them.
    public let transcriptionLanguage: SettingsChoiceInput?
    public let lastDictationNote: () -> SettingsLastDictationNote?
    /// Sidebar footer: the running bundle's version and release commit.
    public let installedVersion: VoiceBarInstalledVersion
    /// Nil (tests, the UI E2E host) means no network check; the row then shows the version only.
    public let versionCheck: VoiceBarVersionCheck?
    public let onVersionStatusChange: (VoiceBarVersionStatus) -> Void

    private let latestHistoryAnchorID = "settings-history-latest-anchor"
    private let latestAskHistoryAnchorID = "settings-ask-history-latest-anchor"
    private static let historyPageSize = SettingsHistoryArchive.defaultPageSize
    /// QA 0510 R2/N1: embed the Settings pane in the notch. A non-nil value
    /// renders only this tab's own pane, without the window's sidebar and title, for the notch Settings drawer. The
    /// window keeps nil. History is not embedded: the drawer reuses the notch's own History rows for that tab.
    private var notchEmbeddedTab: SettingsTab?

    @State private var selectedTab: SettingsTab
    @State private var hotkeyListenerRestartLine: HotkeyListenerRestartLine?
    @State private var permissionsRefreshTick = 0
    /// C9-N item 3: where "Change…" lands Microphone priority's title (below the drawer's top fade).
    @State private var microphonePriorityLanding = SettingsScrollLanding()
    /// C9-N round 2 (F2): the top inset the drawer's General form needs for that landing to clear the fade.
    @State private var drawerLandingInset: CGFloat = 0
    @State private var localVoiceBarHidden: Bool
    @State private var historyDayGroups: [SettingsHistoryDayGroup]
    @State private var historyLoadedEntryCount: Int
    @State private var historyLoadedEntryLimit: Int
    @State private var historyHasMore: Bool
    /// QA-06: selection, scroll target and details state for Dictations, kept across tab changes.
    @State private var historyMemory: SettingsHistoryRecordingMemory
    /// QA-06: where the Dictations list and detail pane were scrolled; not observed, so scrolling is free.
    @State private var historyScroll = SettingsHistoryScrollMemory()
    private var selectedHistoryEntryID: String? { historyMemory.selectedID }
    @State private var isHistoryLoading = false
    @State private var historyLoadFence = SettingsHistoryLoadFence()
    @State private var historyRefreshTask: Task<Void, Never>?
    @State private var historyChangesDuringLoad = SettingsHistoryArchiveChanges()
    private let historyDetailsInitiallyExpanded: Bool
    private let speechHistoryRoot: URL
    @State private var speechLoading = SettingsSpeechHistoryLoading()
    @State private var speechEntries: [SettingsSpeechHistoryEntry] = []
    @State private var selectedSpeechID: String?
    @State private var selectedAskID: String?
    @State private var pendingAskScrollID: String?
    @State private var pendingSpeechScrollID: String?
    @Environment(\.settingsHistoryDestinationObserver) private var destinationObserver
    @State private var speechReload = SettingsSpeechHistoryReloadRequest()
    @State private var selectedHistoryScope: SettingsHistoryScope
    @State private var askHistoryDayGroups: [SettingsAskHistoryDayGroup]
    @State private var askHistoryLoadedEntryCount: Int
    @State private var askHistoryLoadedEntryLimit: Int
    @State private var askHistoryHasMore: Bool
    @State private var isAskHistoryLoading = false
    @State private var askHistoryLoadFence = SettingsHistoryLoadFence()
    @State private var askHistoryRefreshTask: Task<Void, Never>?
    @State private var askChangesDuringLoad = SettingsHistoryArchiveChanges()
    @State private var hasPrefetchedAskHistory = false
    /// History scopes shown at least once in this Settings session; they stay mounted (lane E).
    @State private var mountedHistoryScopes: Set<SettingsHistoryScope> = []
    @State private var searchPrewarmTask: Task<Void, Never>?
    @State private var historyPlayback = SettingsAudioPlayback.system()
    @State private var dictionarySearch = ""
    @State private var historySearch = ""
    @State private var askHistorySearch = ""
    @State private var includedTermsExpanded = false
    /// M27 design: personal entries form an expandable section, initially open.
    @State private var yourTermsExpanded = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    /// UI pass #18: after Add/Edit the saved term is scrolled to, selected and flashed.
    @State private var selectedTermRowID: String?
    @State private var flashingTermRowID: String?
    @State private var pendingScrollRowID: String?
    @State private var dictionaryLoading = false
    @State private var hasLoadedDictionaryOnce: Bool
    @State private var dictionaryReloadQueued = false
    @State private var dictionaryReloadGate = DictionaryReloadGate()
    @State private var localEntries: [STTDictionaryEntry]
    @State private var dictionaryDisplayIndex: STTDictionaryDisplayIndex
    /// The one Add/Edit sheet (nil = closed). Etan's 2.2.24 review #3: no inline box, no per-term misheard row.
    @State private var termSheet: DictionaryTermEdit?
    /// Snapshot fixtures only: the sheet a render opens with. Production passes nil, so arriving closes the editor.
    private let initialTermSheet: DictionaryTermEdit?
    /// A term deleted from Your terms that Undo can still put back (4 s; spec Dictionary).
    @State private var pendingDeletion: DictionaryPendingDeletion?
    // Keep the deadline, keyboard Undo and deferred commit on the same clock in hosted tests.
    var deletionNow: () -> Date = { Date() }
    var deletionSleep: (TimeInterval) async throws -> Void = { delay in
        try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
    }
    @State private var hoveredTermRowID: String?
    /// True once the user works the list (click, arrow, Delete) and until focus leaves the list and its row actions.
    /// Focus AppKit assigns on its own (the key-view loop, a window ordering front) never shows the selection
    /// (round 2: macOS 27.2.1 handed the list focus at open and a remembered row drew a band, VB-3 item 2).
    @State private var listFocus = DictionaryListFocus()
    private struct TermRemoval {
        let canonical: String
        let rowID: String
    }
    @State private var termRemoval: TermRemoval?
    @State private var removalEscapeClaim = UUID()
    @FocusState private var removalCancelFocused: Bool
    private struct DictionaryGroupExpansion {
        let your: Bool
        let included: Bool
    }
    @State private var groupsBeforeSearch: DictionaryGroupExpansion?
    @FocusState private var focusedTermAction: String?
    /// The last Set up / Reinstall: which one ran, and its result (nil while it runs).
    @State private var relaySetupFeedback: (
        action: SettingsRelaySetupFeedback.Action,
        result: SettingsRelaySetupResult?
    )?
    @State private var relaySetupRunning = false
    @State private var shortcutCheck = SettingsShortcutCheckState()
    private var shortcutCheckGeneration: Int { hotkeyBindings?.keyGeneration ?? 0 }
    private var shortcutCheckRunning: Bool { shortcutCheck.isRunning(for: shortcutCheckGeneration) }
    private var shortcutCheckFeedback: SettingsShortcutCheckState.Feedback? {
        shortcutCheck.feedback(for: shortcutCheckGeneration)
    }
    @State private var isAdvancedExpanded = false
    @State private var hoveredMicrophoneIndex: Int?
    @Environment(\.settingsHoverPreview) private var settingsHoverPreview
    @State private var setupHighlight = SettingsArrivalHighlight()
    @State private var setupRepairFeedback = SettingsSetupRepairFeedback()
    @State private var previousGeneralSetup: SettingsGeneralSetup?
    @FocusState private var focusedSetupFix: SettingsSetupStepID?
    @State private var microphoneSnapshot = MicrophonePrioritySnapshot.unavailable
    @State private var microphoneDrag: MicrophoneDragState
    /// Nil until Settings first appears with a checker; then checking, then the result.
    @State private var versionStatus: VoiceBarVersionStatus?
    @FocusState private var focusedEditorField: DictEditorField?

    public init(
        hotkeyEnabled: Bool,
        missingPermissions: [HotkeyPermission],
        availableDevices: @escaping () -> [MicrophoneDevice],
        selectedDeviceID: @escaping () -> String?,
        prioritySnapshot: @escaping () -> MicrophonePrioritySnapshot = { .unavailable },
        onReorderPriority: @escaping ([String]) -> Void = { _ in },
        polishDegradation: @escaping () -> STTPolishDegradation? = { nil },
        onDismissPolishDegradation: @escaping () -> Void = {},
        performanceEffort: @escaping () -> VoiceBarPerformanceEffort = { .accurate },
        performanceEffortNotice: @escaping () -> String? = { nil },
        onSelectPerformanceEffort: @escaping (VoiceBarPerformanceEffort) -> Void = { _ in },
        modelsStatus: @escaping () -> ModelsSettingsState,
        onRefreshModelsStatus: @escaping () -> Void,
        residencyNotice: @escaping () -> String? = { nil },
        onSelectResidency: ((VoiceModelResidency) -> Void)? = nil,
        recognizerStatus: @escaping () -> RecognizerPickerState = { .unavailable },
        onSelectRecognizer: ((RecognizerPickerEngine) -> Void)? = nil,
        onManageRecognizer: ((RecognizerPickerEngine, RecognizerManagementAction) -> Void)? = nil,
        onSetUnloadWhenIdle: ((Bool) -> Void)? = nil,
        speechControls: @escaping () -> SpeechControlsState? = { nil },
        speechConnected: @escaping () -> Bool = { false },
        speechBusyReason: @escaping () -> String? = { nil },
        speechPending: @escaping () -> [String: SpeechValue] = { [:] },
        speechNotice: @escaping () -> String? = { nil },
        onChangeSpeech: ((String, SpeechValue) -> Void)? = nil,
        onSelectSpeechEngine: ((SpeechProfile, String, String) -> Void)? = nil,
        onPreviewSpeech: ((SpeechProfile) -> Void)? = nil,
        cloneEngineControl: CloneEngineControlViewModel? = nil,
        onReadClipboard: (() -> Void)? = nil,
        processingPending: @escaping () -> [ProcessingKey: Bool] = { [:] },
        processingNotice: @escaping () -> String? = { nil },
        onToggleProcessing: ((ProcessingKey, Bool) -> Void)? = nil,
        vocabularyPreview: @escaping () -> STTVocabularyPreview = {
            STTVocabularyPreview(updatedAt: nil, promptTerms: [], aliases: [])
        },
        vocabularyRevision: @escaping () -> UInt64,
        onRequestVocabularySnapshot: @escaping () -> Void = {},
        onAddVocabularyAlias: @escaping (String, String) -> Void = { _, _ in },
        onRemoveVocabularyAlias: @escaping (STTVocabularyAliasPreview) -> Void = { _ in },
        onAddPromptTerm: @escaping (String) -> Void = { _ in },
        onRemovePromptTerm: @escaping (String) -> Void = { _ in },
        isHotkeyRemapActive: @escaping () -> Bool = { false },
        lastMousePressUptime: @escaping () -> TimeInterval? = { nil },
        onCheckShortcut: @escaping (@escaping (String) -> Void) -> Void = { $0("Shortcut check unavailable.") },
        onRestartHotkeyListener: @escaping () -> HotkeyListenerRestartOutcome = { .failed(missing: []) },
        microphoneAuthorization: @escaping () -> SetupMicrophoneAuthorization = { .granted },
        onRequestMicrophone: @escaping (@escaping () -> Void) -> Void = { $0() },
        onOpenPermissionURL: @escaping (URL) -> Void = { NSWorkspace.shared.open($0) },
        isVoiceBarHidden: @escaping () -> Bool = { false },
        hideVoiceBarDisabledReason: @escaping () -> String? = { nil },
        voiceBarHiddenUntil: @escaping () -> Date? = { nil },
        onHideVoiceBar: @escaping () -> Void = {},
        onShowVoiceBar: @escaping () -> Void = {},
        onRunRelaySetup: @escaping (@escaping (SettingsRelaySetupResult) -> Void) -> Void = { completion in
            completion(SettingsRelaySetupResult(outcome: .failed(reason: "not available here"), finishedAt: Date()))
        },
        lastDictationEntry: @escaping () -> RecentTranscriptionEntry? = { nil },
        lastDictationInsertionStatus: @escaping () -> DictationInsertionStatus = { .unverified },
        onCopyLastDictation: @escaping (String) -> Bool = { _ in false },
        historyPage: @escaping @Sendable (Int) async -> SettingsHistoryPage = { limit in
            await SettingsArchiveIndex.shared.dictationPage(limit: limit)
        },
        historyGroups: (@Sendable () -> [SettingsHistoryDayGroup])? = nil,
        initialHistoryPage: SettingsHistoryPage? = nil,
        askHistoryPage: @escaping @Sendable (Int) async -> SettingsAskHistoryPage = { limit in
            await SettingsArchiveIndex.shared.askPage(limit: limit)
        },
        historySearchPage: @escaping @Sendable (Int, String) async -> SettingsHistoryPage = { limit, query in
            await SettingsArchiveIndex.shared.dictationPage(limit: limit, matching: query)
        },
        askHistorySearchPage: @escaping @Sendable (Int, String) async -> SettingsAskHistoryPage = { limit, query in
            await SettingsArchiveIndex.shared.askPage(limit: limit, matching: query)
        },
        searchPrewarm: @escaping @Sendable () async -> Void = {
            await SettingsArchiveIndex.shared.prewarmSearchText()
        },
        initialAskHistoryPage: SettingsAskHistoryPage? = nil,
        onCopyHistoryTranscript: @escaping (String) -> Bool? = { _ in nil },
        onPasteHistoryTranscript: @escaping (String) -> Void = { _ in },
        onRetranscribeHistoryEntry: @escaping (String) -> Void = { _ in },
        historyRunLog: @escaping () -> SettingsHistoryRunLog = { SettingsHistoryRunLog() },
        historyDiagnostics: @escaping @Sendable (URL) async -> SettingsHistoryDiagnostics = { url in
            await Task.detached(priority: .utility) {
                SettingsHistoryDiagnostics.load(audioPath: url, root: SettingsHistoryArchive.defaultRoot)
            }.value
        },
        historyAttempts: @escaping SettingsHistoryAttemptLogReader = { _ in nil },
        historyRetranscriptionAvailability: @escaping () -> HistoryRetranscriptionAvailability? = { nil },
        isHistoryRetranscribing: @escaping (String) -> Bool = { _ in false },
        isAnyHistoryRetranscribing: @escaping () -> Bool = { false },
        microphonePriorityDisabledReason: @escaping () -> String? = { nil },
        isRecordingActive: @escaping () -> Bool = { false },
        isTranscribingActive: @escaping () -> Bool = { false },
        onRevealHistoryFile: @escaping (URL) -> Void = { _ in },
        footerPresentation: @escaping () -> VoiceBarFooterPresentation = {
            .resolve(
                isConnected: false,
                mode: .disconnected,
                captureLive: false,
                errorMessage: nil,
                remoteSTTConfigured: nil
            )
        },
        speakingVoiceStatus: @escaping () -> SettingsSetupVoiceStatus? = { nil },
        openAtLogin: SettingsToggleInput? = nil,
        mouseSideButtons: SettingsToggleInput? = nil,
        hotkeyBindings: HotkeyBindingsModel? = nil,
        transcriptionLanguage: SettingsChoiceInput? = nil,
        lastDictationNote: @escaping () -> SettingsLastDictationNote? = { nil },
        initialTab: SettingsTab = .general,
        tabRequest: SettingsTabRequest? = nil,
        initialHistoryScope: SettingsHistoryScope = .recording,
        historyDetailsInitiallyExpanded: Bool = false,
        speechHistoryRoot: URL = SettingsHistoryArchive.defaultRoot,
        initialSpeechEntryID: String? = nil,
        initialDictionarySearch: String = "",
        initialHistorySearch: String = "",
        initialAskHistorySearch: String = "",
        initialAdvancedExpanded: Bool = false,
        initialRelaySetupFeedback: (action: SettingsRelaySetupFeedback.Action,
                                    result: SettingsRelaySetupResult?)? = nil,
        initialMicrophoneDrag: MicrophoneDragState = MicrophoneDragState(),
        initialHotkeyListenerRestart: HotkeyListenerRestartOutcome? = nil,
        initialDictionaryPreview: STTVocabularyPreview? = nil,
        initialIncludedTermsExpanded: Bool = false,
        initialYourTermsExpanded: Bool = true,
        initialSelectedTermRowID: String? = nil,
        initialListFocus: DictionaryListFocus = DictionaryListFocus(),
        initialTermSheet: DictionaryTermEdit? = nil,
        onSelectedTabChange: @escaping (SettingsTab) -> Void = { _ in },
        historyPlayback: SettingsAudioPlayback? = nil,
        installedVersion: VoiceBarInstalledVersion = .current(),
        versionCheck: VoiceBarVersionCheck? = nil,
        onVersionStatusChange: @escaping (VoiceBarVersionStatus) -> Void = { _ in }
    ) {
        self.hotkeyEnabled = hotkeyEnabled
        self.missingPermissions = missingPermissions
        self.availableDevices = availableDevices
        self.selectedDeviceID = selectedDeviceID
        self.prioritySnapshot = prioritySnapshot
        self.onReorderPriority = onReorderPriority
        self.polishDegradation = polishDegradation
        self.onDismissPolishDegradation = onDismissPolishDegradation
        self.performanceEffort = performanceEffort
        self.performanceEffortNotice = performanceEffortNotice
        self.onSelectPerformanceEffort = onSelectPerformanceEffort
        self.modelsStatus = modelsStatus
        self.onRefreshModelsStatus = onRefreshModelsStatus
        self.residencyNotice = residencyNotice
        self.onSelectResidency = onSelectResidency
        self.recognizerStatus = recognizerStatus
        self.onManageRecognizer = onManageRecognizer
        self.onSelectRecognizer = onSelectRecognizer
        self.onSetUnloadWhenIdle = onSetUnloadWhenIdle
        self.speechControls = speechControls
        self.speechConnected = speechConnected
        self.speechBusyReason = speechBusyReason
        self.speechPending = speechPending
        self.speechNotice = speechNotice
        self.onChangeSpeech = onChangeSpeech
        self.onSelectSpeechEngine = onSelectSpeechEngine
        self.onPreviewSpeech = onPreviewSpeech
        self.cloneEngineControl = cloneEngineControl
        self.onReadClipboard = onReadClipboard
        self.processingPending = processingPending
        self.processingNotice = processingNotice
        self.onToggleProcessing = onToggleProcessing
        self.vocabularyPreview = vocabularyPreview
        hasInitialDictionaryPreview = initialDictionaryPreview != nil
        self.vocabularyRevision = vocabularyRevision
        self.onRequestVocabularySnapshot = onRequestVocabularySnapshot
        self.onAddVocabularyAlias = onAddVocabularyAlias
        self.onRemoveVocabularyAlias = onRemoveVocabularyAlias
        self.onAddPromptTerm = onAddPromptTerm
        self.onRemovePromptTerm = onRemovePromptTerm
        self.isHotkeyRemapActive = isHotkeyRemapActive
        self.lastMousePressUptime = lastMousePressUptime
        self.onCheckShortcut = onCheckShortcut
        self.onRestartHotkeyListener = onRestartHotkeyListener
        self.microphoneAuthorization = microphoneAuthorization
        self.onRequestMicrophone = onRequestMicrophone
        self.onOpenPermissionURL = onOpenPermissionURL
        self.isVoiceBarHidden = isVoiceBarHidden
        self.hideVoiceBarDisabledReason = hideVoiceBarDisabledReason
        self.voiceBarHiddenUntil = voiceBarHiddenUntil
        self.onHideVoiceBar = onHideVoiceBar
        self.onShowVoiceBar = onShowVoiceBar
        self.onRunRelaySetup = onRunRelaySetup
        self.lastDictationEntry = lastDictationEntry
        self.lastDictationInsertionStatus = lastDictationInsertionStatus
        self.onCopyLastDictation = onCopyLastDictation
        if let historyGroups {
            self.historyPage = { limit in
                let groups = Self.newestFirstHistoryGroups(historyGroups())
                let limitedGroups = Self.limitHistoryGroups(groups, to: limit)
                return SettingsHistoryPage(
                    groups: limitedGroups,
                    loadedEntryCount: limitedGroups.reduce(0) { $0 + $1.entries.count },
                    hasMore: groups.reduce(0) { $0 + $1.entries.count } > limit
                )
            }
        } else {
            self.historyPage = historyPage
        }
        self._selectedSpeechID = State(initialValue: initialSpeechEntryID)
        self.historyDetailsInitiallyExpanded = historyDetailsInitiallyExpanded
        self.speechHistoryRoot = speechHistoryRoot
        self.askHistoryPage = askHistoryPage
        self.historySearchPage = historySearchPage
        self.askHistorySearchPage = askHistorySearchPage
        self.searchPrewarm = searchPrewarm
        self.onCopyHistoryTranscript = onCopyHistoryTranscript
        self.onPasteHistoryTranscript = onPasteHistoryTranscript
        self.onRetranscribeHistoryEntry = onRetranscribeHistoryEntry
        self.historyRunLog = historyRunLog
        self.historyDiagnostics = historyDiagnostics
        self.historyAttempts = historyAttempts
        self.historyRetranscriptionAvailability = historyRetranscriptionAvailability
        self.isHistoryRetranscribing = isHistoryRetranscribing
        self.isAnyHistoryRetranscribing = isAnyHistoryRetranscribing
        self.microphonePriorityDisabledReason = microphonePriorityDisabledReason
        self.isRecordingActive = isRecordingActive
        self.isTranscribingActive = isTranscribingActive
        self.onRevealHistoryFile = onRevealHistoryFile
        self.footerPresentation = footerPresentation
        self.speakingVoiceStatus = speakingVoiceStatus
        self.openAtLogin = openAtLogin
        self.mouseSideButtons = mouseSideButtons
        self.hotkeyBindings = hotkeyBindings
        self.transcriptionLanguage = transcriptionLanguage
        self.lastDictationNote = lastDictationNote
        self.installedVersion = installedVersion
        self.versionCheck = versionCheck
        self.onVersionStatusChange = onVersionStatusChange
        self.tabRequest = tabRequest
        self.onSelectedTabChange = onSelectedTabChange
        _selectedTab = State(initialValue: tabRequest?.tab ?? initialTab)
        _dictionarySearch = State(initialValue: initialDictionarySearch)
        _historySearch = State(initialValue: initialHistorySearch)
        _askHistorySearch = State(initialValue: initialAskHistorySearch)
        _isAdvancedExpanded = State(initialValue: initialAdvancedExpanded)
        _relaySetupFeedback = State(initialValue: initialRelaySetupFeedback)
        _hotkeyListenerRestartLine = State(initialValue: initialHotkeyListenerRestart
            .map { HotkeyListenerRestartLine(outcome: $0, listener: "dictation listener") })
        _microphoneDrag = State(initialValue: initialMicrophoneDrag)
        // The list is there on the first frame instead of flashing "No known input devices" until onAppear.
        _microphoneSnapshot = State(initialValue: prioritySnapshot())
        _includedTermsExpanded = State(initialValue: initialIncludedTermsExpanded || !Self.dictionaryQuery(initialDictionarySearch).isEmpty)
        _yourTermsExpanded = State(initialValue: initialYourTermsExpanded || !Self.dictionaryQuery(initialDictionarySearch).isEmpty)
        _groupsBeforeSearch = State(initialValue: Self.dictionaryQuery(initialDictionarySearch).isEmpty ? nil
            : DictionaryGroupExpansion(your: initialYourTermsExpanded, included: initialIncludedTermsExpanded))
        _selectedTermRowID = State(initialValue: initialSelectedTermRowID)
        _listFocus = State(initialValue: initialListFocus)
        _termSheet = State(initialValue: initialTermSheet)
        self.initialTermSheet = initialTermSheet
        _selectedHistoryScope = State(initialValue: initialHistoryScope)
        if let historyPlayback {
            _historyPlayback = State(initialValue: historyPlayback)
        }
        _askHistoryDayGroups = State(initialValue: initialAskHistoryPage?.groups ?? [])
        _askHistoryLoadedEntryCount = State(initialValue: initialAskHistoryPage?.loadedEntryCount ?? 0)
        _askHistoryLoadedEntryLimit = State(
            initialValue: max(Self.historyPageSize, initialAskHistoryPage?.loadedEntryCount ?? 0)
        )
        _askHistoryHasMore = State(initialValue: initialAskHistoryPage?.hasMore ?? false)
        _localVoiceBarHidden = State(initialValue: isVoiceBarHidden())
        let initialHistoryLimit = max(Self.historyPageSize, initialHistoryPage?.loadedEntryCount ?? 0)
        _historyDayGroups = State(initialValue: initialHistoryPage?.groups ?? [])
        _historyLoadedEntryCount = State(initialValue: initialHistoryPage?.loadedEntryCount ?? 0)
        var historyMemory = SettingsHistoryRecordingMemory(
            initialPage: initialHistoryPage.map { $0.groups.flatMap(\.entries).map(\.id) })
        if tabRequest?.tab == .history, let recording = tabRequest?.historyRecordingID {
            historyMemory.request(recording)
            _selectedHistoryScope = State(initialValue: .recording)
        }
        if tabRequest?.tab == .history, let destination = tabRequest?.historyDestination {
            _selectedHistoryScope = State(initialValue: destination.scope)
            switch destination.scope {
            case .recording: historyMemory.request(destination.entryID)
            case .ask:
                _selectedAskID = State(initialValue: destination.entryID)
                _pendingAskScrollID = State(initialValue: destination.entryID)
                _askHistorySearch = State(initialValue: "")
            case .speech:
                _selectedSpeechID = State(initialValue: destination.entryID)
                _pendingSpeechScrollID = State(initialValue: destination.entryID)
            }
        }
        _historyMemory = State(initialValue: historyMemory)
        _historyLoadedEntryLimit = State(initialValue: initialHistoryLimit)
        _historyHasMore = State(initialValue: initialHistoryPage?.hasMore ?? false)
        _localEntries = State(initialValue: initialDictionaryPreview?.entries ?? [])
        _hasLoadedDictionaryOnce = State(initialValue: initialDictionaryPreview != nil)
        _dictionaryDisplayIndex = State(initialValue: initialDictionaryPreview
            .map(STTDictionaryDisplayIndex.init(preview:))
            ?? STTDictionaryDisplayIndex(entries: [], bundledRowsKnown: false))
    }

    /// The same view, showing only `tab`'s pane for the notch Settings drawer (no sidebar, no title, no minimum size).
    public func notchDrawerPane(_ tab: SettingsTab) -> SettingsView {
        var copy = self
        copy.notchEmbeddedTab = tab
        return copy
    }

    public var body: some View {
        withHotkeyBindings { bindings, model in
            Group {
                if let notchEmbeddedTab {
                    notchPane(notchEmbeddedTab)
                } else {
                    windowBody
                }
            }
            .onChange(of: model?.observedKey) { _, key in
                if key == bindings.key,
                   shortcutCheckFeedback?.message == SettingsShortcutCheck.waitingMessage(key: bindings.keyLabel) {
                    perform(.checkF5)
                }
            }
        }
    }

    @ViewBuilder
    private func notchPaneContent(_ tab: SettingsTab) -> some View {
        switch tab {
        case .general: generalTab
        case .transcription: transcriptionTab
        case .dictionary: dictionaryTab
        case .speech: speechPane
        case .history: EmptyView()
        }
    }

    /// Each pane scrolls inside itself (a grouped Form, or the dictionary's list), so the drawer only gives it a
    /// frame. The window's background is hidden: the notch's glass is the background.
    private func notchPane(_ tab: SettingsTab) -> some View {
        notchPaneContent(tab)
            .scrollContentBackground(.hidden)
            // Reported 2026-11-11: nested margins made drawer gutters excessive. A grouped Form insets cards 20 pt
            // inside the drawer's own 8 pt, and `contentMargins` does not move them (measured on macOS 26.5). The
            // drawer widens a Form pane by that inset, so its cards line up with the tab bar's edges (lane S
            // DESIGN.md §1), and moves the overlay scroller back inside the visible pane.
            .modifier(NotchGroupedFormGutter(isGroupedForm: tab.notchUsesGroupedForm))
            .environment(\.settingsRowWrapsFully, true)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .modifier(
                SettingsVocabularyRevisionObserver(
                    revision: vocabularyRevision(),
                    onRefresh: { loadDictionaryPreview() }
                )
            )
            .task(id: tab) {
                guard tab == .dictionary else { return }
                onRequestVocabularySnapshot()
                if !hasInitialDictionaryPreview { loadDictionaryPreview() }
            }
    }

    private var speechPane: some View {
        SpeechSettingsView(controls: speechControls(), connected: speechConnected(),
                           busy: speechBusyReason() != nil, busyReason: speechBusyReason(), pending: speechPending(), notice: speechNotice(),
                           onChange: onChangeSpeech, onSelectEngine: onSelectSpeechEngine, onPreview: onPreviewSpeech,
                           cloneEngine: cloneEngineControl)
            .onAppear { onRefreshModelsStatus() }
    }

    private var windowBody: some View {
        SettingsNavigationShell(
            selection: $selectedTab, footer: footerPresentation(),
            installedVersion: installedVersion, versionStatus: versionStatus
        ) {
            switch selectedTab {
            case .dictionary:
                dictionaryTab
            case .history:
                settingsPage(
                    title: SettingsTab.history.title,
                    subtitle: "Your recordings and conversations"
                ) { historyTab }
            case .speech:
                settingsPage(title: SettingsTab.speech.title) { speechPane }
            case .transcription:
                settingsPage(title: "Transcription") { transcriptionTab }
            case .general:
                settingsPage(title: "General") { generalTab }
            }
        }
        .frame(minWidth: 780, maxWidth: .infinity, minHeight: 620, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
        .modifier(
            SettingsVocabularyRevisionObserver(
                revision: vocabularyRevision(),
                onRefresh: { loadDictionaryPreview() }
            )
        )
        .onChange(of: tabRequest) { _, request in
            if let request { selectedTab = request.tab }
            if request?.tab == .history, let recording = request?.historyRecordingID {
                selectedHistoryScope = .recording
                historyMemory.request(recording)
                historyMemory.applyPage(historyDayGroups.flatMap(\.entries).map(\.id))
            }
            if request?.tab == .history, let destination = request?.historyDestination {
                selectedHistoryScope = destination.scope
                switch destination.scope {
                case .recording:
                    historyMemory.request(destination.entryID)
                    historyMemory.applyPage(historyDayGroups.flatMap(\.entries).map(\.id))
                case .ask:
                    askHistorySearch = ""
                    selectedAskID = destination.entryID
                    pendingAskScrollID = destination.entryID
                case .speech:
                    selectedSpeechID = destination.entryID
                    pendingSpeechScrollID = destination.entryID
                }
            }
        }
        // A view built on a requested tab sets it in init, where no onChange fires; report it here too.
        .onAppear { onSelectedTabChange(selectedTab) }
        // Once per Settings open; the checker retains its six-hour cache across windows.
        .task {
            guard let versionCheck, versionStatus == nil else { return }
            versionStatus = .checking
            let status = await versionCheck.status(installed: installedVersion.version)
            versionStatus = status
            onVersionStatusChange(status)
        }
        .task(id: selectedTab) {
            guard selectedTab == .dictionary else { return }
            // UXP-1: the bundled rows come only from the daemon's reply; ask again if they never arrived.
            onRequestVocabularySnapshot()
            if !hasInitialDictionaryPreview { loadDictionaryPreview() }
        }
        .onChange(of: selectedTab) { _, tab in
            onSelectedTabChange(tab)
            if tab != .dictionary { resetDictionaryEditors() }
            if tab == .history {
                switch selectedHistoryScope {
                case .recording:
                    // QA-06: the reload keeps the remembered row; it no longer jumps to the newest.
                    if !isHistoryLoading {
                        requestHistoryReload()
                    }
                case .speech:
                    break // The mounted Speech view reloads on appearance.
                case .ask:
                    if !isAskHistoryLoading {
                        requestAskHistoryReload()
                    }
                }
            } else {
                stopHistoryPlayback()
            }
        }
        .onDisappear {
            cancelHistoryLoads()
            stopHistoryPlayback()
        }
        .onChange(of: isRecordingActive() || isTranscribingActive()) { _, active in
            if active { historyPlayback.stop() }
        }
    }

    /// Window and scope changes end only playback requested by Settings.
    func stopHistoryPlayback() {
        historyPlayback.stop(ownedBy: nil)
    }

    private func settingsPage(
        title: String,
        subtitle: String? = nil,
        @ViewBuilder content: () -> some View
    ) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.title2.weight(.semibold))
                if let subtitle {
                    Text(subtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 22)
            .padding(.top, 19)
            .padding(.bottom, 14)

            Divider()
            content()
        }
    }

    // MARK: - General Tab

    /// The General pane alone, for the V12 row-width snapshots at 720 and 390 pt (the window has a 780 pt minimum).
    var generalPaneForSnapshots: some View {
        settingsPage(title: "General") { generalTab }
    }

    private var generalTab: some View {
        withHotkeyBindings { _, _ in
            ScrollViewReader { proxy in
                generalForm
                    .contentMargins(.top, drawerLandingInset, for: .scrollContent)
                    .onAppear { scrollToRequestedFocus(proxy, animated: false) }
                    .onChange(of: tabRequest) { _, _ in scrollToRequestedFocus(proxy, animated: true) }
            }
        }
    }

    /// "Change…" from the menu or popover lands here with the Microphone priority list in view (D2).
    private func scrollToRequestedFocus(_ proxy: ScrollViewProxy, animated: Bool) {
        guard let focus = tabRequest?.focus, tabRequest?.tab == .general else { return }
        DispatchQueue.main.async {
            if focus == .permissions, generalSetup.firstBroken != nil { return arriveAtSetup(proxy) }
            if focus == .microphonePriority { return landAtMicrophonePriority(proxy, animated: animated) }
            if animated {
                withAnimation { proxy.scrollTo(focus, anchor: .top) }
            } else {
                proxy.scrollTo(focus, anchor: .top)
            }
        }
    }

    /// C9-N item 3: the title lands fully below the top fade. An already laid-out title is scrolled to in one
    /// move; otherwise `scrollTo` brings it into view first and the landing corrects it on the next turn.
    private func landAtMicrophonePriority(_ proxy: ScrollViewProxy, animated: Bool) {
        let inDrawer = notchEmbeddedTab != nil
        let lead = SettingsScrollLanding.lead(inDrawer: inDrawer)
        let landing = microphonePriorityLanding
        func land(animated: Bool) -> SettingsScrollLanding.Outcome {
            let outcome = landing.land(lead: lead, fromScrollViewTop: inDrawer, animated: animated)
            // Round 2 (F2): a first section cannot scroll down to the lead; the drawer's form gets the shortfall as
            // top inset, then the title lands again on the next turn, once that inset is laid out.
            guard inDrawer, case let .short(missing) = outcome else { return outcome }
            drawerLandingInset += missing
            DispatchQueue.main.async { _ = landing.land(lead: lead, fromScrollViewTop: true, animated: false) }
            return outcome
        }
        if land(animated: animated && !reduceMotion) != .notLaidOut { return }
        proxy.scrollTo(SettingsFocus.microphonePriority, anchor: .top)
        DispatchQueue.main.async { _ = land(animated: false) }
    }

    private var generalSetup: SettingsGeneralSetup {
        // Reading the tick re-reads the providers once the microphone prompt is answered.
        let _ = permissionsRefreshTick
        return SettingsGeneralSetup(
            permissions: permissionRowModels,
            hotkeyListenerActive: hotkeyEnabled,
            f5CheckedAt: shortcutCheckFeedback?.message.hasPrefix("Shortcut ready") == true
                ? shortcutCheckFeedback?.checkedAt : nil,
            voice: speakingVoiceStatus()
        )
    }

    private var generalForm: some View {
        Form {
            setupSection
            microphonePrioritySection
            dictationSection
            shortcutsSection
            voiceBarSection

            SettingsDisclosureRow("Advanced", isExpanded: $isAdvancedExpanded) {
                VStack(alignment: .leading, spacing: 8) {
                    SettingsRow(title: SettingsGeneralCopy.relayTitle, description: relayHelperDescription) {
                        Button(isHotkeyRemapActive() ? "Reinstall" : "Set up") {
                            runRelaySetup()
                        }
                        .disabled(relaySetupRunning)
                    }
                    .help(VoiceBarHotkeyContract.remapExplanation)
                    // C13: the last Set up / Reinstall sits right under its button, with a check or a warning.
                    if let feedback = relaySetupFeedback {
                        let action = feedback.action
                        if let result = feedback.result {
                            Label {
                                Text(SettingsRelaySetupFeedback.line(for: result, action: action))
                                    .foregroundStyle(result.succeeded ? Color.primary : Color.red)
                            } icon: {
                                Image(systemName: result.succeeded ? "checkmark.circle.fill"
                                    : "exclamationmark.triangle.fill")
                                    .foregroundStyle(result.succeeded ? Color.green : Color.red)
                            }
                            .font(.callout)
                            SettingsCopyButton(text: result.failureCopyText, label: "F5 setup error")
                        } else {
                            Label {
                                Text(SettingsRelaySetupFeedback.running(action))
                                    .foregroundStyle(.secondary)
                            } icon: {
                                ProgressView().controlSize(.small)
                            }
                            .font(.callout)
                        }
                    }
                    if isHotkeyRemapActive() {
                        Text(VoiceBarHotkeyContract.remapPlainSummary)
                            .font(.caption).foregroundStyle(SettingsPanePalette.helper)
                    }
                    Divider()
                    // S1: the version lives once, in the sidebar footer. This row only copies the diagnostic summary.
                    SettingsRow(title: "Diagnostic summary", description: SettingsGeneralCopy.diagnosticDescription) {
                        SettingsCopyButton(text: SettingsDiagnosticSummary.build(models: modelsStatus()),
                                           label: "build and diagnostic summary")
                    }
                }
                .padding(.top, 6)
            }
        }
        .formStyle(.grouped)
        .onChange(of: generalSetup, initial: true) { _, current in
            let previous = previousGeneralSetup
            previousGeneralSetup = current
            if current.isHealthy { hotkeyListenerRestartLine = nil }
            guard let previous,
                  setupRepairFeedback.observe(from: previous, to: current, at: Date()) else { return }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(SettingsSetupRepairFeedback.duration))
                setupRepairFeedback.expire(at: Date())
            }
        }
        .onAppear(perform: refreshMicrophoneSnapshot)
        .onReceive(Timer.publish(every: 3, on: .main, in: .common).autoconnect()) { _ in
            refreshMicrophoneSnapshot()
        }
    }

    private var relayHelperDescription: String {
        SettingsGeneralCopy.relayDescription(installed: isHotkeyRemapActive(), listenerActive: hotkeyEnabled)
    }

    // MARK: - General setup (R2)

    /// Shows actionable problems and briefly keeps a repaired row in place for its done mark.
    @ViewBuilder
    private var setupSection: some View {
        let setup = generalSetup
        // Keep the same row identity in the first render of a repaired snapshot, before onChange starts the timer.
        let visibleSteps = setupRepairFeedback.visibleSteps(in: setup, transitioningFrom: previousGeneralSetup, at: Date())
        if !visibleSteps.isEmpty {
            Section {
                ForEach(visibleSteps, id: \.id) { step in
                    setupStepRow(step)
                }
                if let hotkeyListenerRestartLine = setup.visibleRestartLine(hotkeyListenerRestartLine) {
                    HStack(alignment: .top) {
                        HotkeyListenerRestartLineView(line: hotkeyListenerRestartLine)
                        if !hotkeyListenerRestartLine.succeeded {
                            SettingsCopyButton(text: hotkeyListenerRestartLine.text, label: "dictation listener error")
                        }
                    }
                }
            } header: {
                Text(setup.header ?? "Setup")
                    .id(SettingsFocus.permissions)
            }
        }
    }

    private func setupStepRow(_ step: SettingsSetupStep) -> some View {
        SettingsRow(title: step.title, description: step.description, lead: { SettingsSetupMark(kind: step.markKind) }) {
            if let fix = step.fix {
                Button(fix.title) { perform(fix) }
                    .buttonStyle(.bordered)
                    .disabled(fix == .checkF5 && shortcutCheckRunning)
                    .focused($focusedSetupFix, equals: step.id)
                    .accessibilityLabel("\(fix.title): \(step.title)")
            }
        }
        .padding(.horizontal, 4)
        .background(
            RoundedRectangle(cornerRadius: 6)
                .fill(SettingsArrivalHighlight.color.opacity(setupHighlight.step == step.id ? 0.35 : 0))
                .allowsHitTesting(false)
        )
        .id(step.id)
    }

    private func perform(_ fix: SettingsSetupFix) {
        switch fix {
        case let .permission(action):
            SettingsPermissionActions.perform(
                action,
                openURL: onOpenPermissionURL,
                requestMicrophone: onRequestMicrophone,
                refresh: { permissionsRefreshTick &+= 1 }
            )
        case .checkF5:
            guard hotkeyBindings?.isApplying != true else { return }
            let generation = shortcutCheckGeneration
            shortcutCheck.start(for: generation)
            onCheckShortcut { result in
                shortcutCheck.finish(result, for: generation, current: shortcutCheckGeneration)
            }
        case .restartF5Listener:
            hotkeyListenerRestartLine = HotkeyListenerRestartLine(
                outcome: onRestartHotkeyListener(), listener: "dictation listener"
            )
        case .manageVoice, .startVoiceEngine:
            selectedTab = .speech
        }
    }

    /// Arriving at Setup (the notch's orange dot) scrolls to the first broken step, flashes it amber for 1.6 s
    /// (not under Reduce Motion) and moves focus to its fix.
    private func arriveAtSetup(_ proxy: ScrollViewProxy) {
        guard let step = generalSetup.firstBroken else { return }
        proxy.scrollTo(step, anchor: .center)
        focusedSetupFix = step
        setupHighlight.arrive(at: step, reduceMotion: reduceMotion)
        guard setupHighlight.step == step else { return }
        DispatchQueue.main.async {
            withAnimation(.easeOut(duration: SettingsArrivalHighlight.duration)) { setupHighlight.expire(step) }
        }
    }

    // MARK: - General dictation and VoiceBar

    private var dictationSection: some View {
        Section("Dictation") {
            withHotkeyBindings { bindings, model in
                SettingsRow(title: SettingsGeneralCopy.dictationKeyTitle,
                            description: dictationKeyDescription(model),
                            controlsFollowTitleCentre: true) {
                    // The key itself; how macOS remaps it lives under Advanced › F5 key helper.
                    let key = bindings.keyLabel
                    HStack(spacing: 8) {
                        if let model {
                            // L105: choose the key; only which key feeds the unchanged gestures changes.
                            Picker("Dictation key", selection: Binding(
                                get: { model.bindings.key },
                                set: { key in model.update { $0.key = key } }
                            )) {
                                ForEach(VoiceBarHotkeyBindings.Key.allCases, id: \.self) { Text($0.label).tag($0) }
                            }
                            .pickerStyle(.menu).labelsHidden().fixedSize()
                            .disabled(model.isApplying || model.disabledReason() != nil)
                            .help(model.disabledReason() ?? "The key that starts dictation")
                            .accessibilityLabel("Dictation key: \(key)")
                            .accessibilityIdentifier("settings-dictation-key-picker")
                            .settingsControlFrame("dictation-key-cap")
                        } else {
                            Text(key)
                                .font(.system(size: 12, weight: .medium, design: .rounded))
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(RoundedRectangle(cornerRadius: 5).strokeBorder(.tertiary))
                                .settingsControlFrame("dictation-key-cap")
                                .accessibilityLabel("Dictation key: \(key)")
                        }
                        // The F5 check moved here from the healthy F5 setup row, which permission health no longer
                        // shows. L105: the check names the bound key (it read "Test F5" with F6 bound).
                        Button("Test " + key) { perform(.checkF5) }
                            .buttonStyle(.bordered)
                            .settingsControlFrame("dictation-key-check")
                            .disabled(shortcutCheckRunning || model?.isApplying == true)
                            .accessibilityLabel("Test \(key) shortcut")
                    }
                }
                // L105 (Codex r1 on #980): a switch the tap could not make is said here; the key stays as it was.
                if let error = model?.error {
                    SettingsRowLabel(title: SettingsGeneralCopy.rebindFailedTitle, description: error)
                        .accessibilityIdentifier("settings-dictation-key-error")
                }
            }
            if let shortcutCheckFeedback {
                HStack(alignment: .top) {
                    SettingsShortcutCheckLine(message: shortcutCheckFeedback.message,
                                              checkedAt: shortcutCheckFeedback.checkedAt)
                    SettingsCopyButton(text: shortcutCheckFeedback.message, label: "shortcut check result")
                }
            }
            withHotkeyBindings { _, model in
                if let model {
                    mouseRoleRow(SettingsGeneralCopy.forwardButtonTitle, model, role: \.forward,
                                 identifier: "settings-forward-button-role")
                    mouseRoleRow(SettingsGeneralCopy.backButtonTitle, model, role: \.back,
                                 identifier: "settings-back-button-role")
                } else {
                    SettingsRow(title: SettingsGeneralCopy.mouseTitle, description: SettingsGeneralCopy.mouseDescription) {
                        if let mouseSideButtons {
                            Toggle("Mouse side buttons", isOn: Binding(get: mouseSideButtons.isOn, set: mouseSideButtons.set))
                                .labelsHidden().toggleStyle(.settingsSwitch)
                        }
                    }
                }
            }
        }
    }

    private func dictationKeyDescription(_ model: HotkeyBindingsModel?) -> String {
        if let model, let pending = model.pendingKey {
            return "Press \(pending.label) to confirm. \(model.confirmedKey.label) still starts dictation."
        }
        if let model, model.hasChangedKeySelection, hotkeyEnabled {
            return "\(model.confirmedKey.label) is active. " + SettingsGeneralCopy.dictationKeyDescription
        }
        return SettingsGeneralCopy.dictationKeyDescription
    }

    /// Reported 2026-11-11: gesture rows were hard to scan inside Advanced, with
    /// labels left and grey descriptions right-aligned and wrapping under them, with Read Clipboard alone below.
    /// They are now their own section of ordinary rows: the key as the title, what it does as the description, and
    /// Read Clipboard as a row whose button sits in the trailing column.
    private var shortcutsSection: some View {
        Section(SettingsGeneralCopy.shortcutsHeader) {
            withHotkeyBindings { selection, model in
                let active = VoiceBarHotkeyBindings(key: model?.confirmedKey ?? selection.key)
                SettingsRow(title: "Tap " + active.keyLabel,
                            description: VoiceBarHotkeyContract.singleTapDescription) { EmptyView() }
                SettingsRow(title: active.repasteLabel,
                            description: VoiceBarHotkeyContract.repasteDescription) { EmptyView() }
                SettingsRow(title: active.speakSelectionLabel,
                            description: VoiceBarHotkeyContract.speakSelectionDescription) { EmptyView() }
            }
            SettingsRow(title: SettingsGeneralCopy.readClipboardTitle,
                        description: VoiceBarHotkeyContract.readClipboardDescription) {
                Button(VoiceBarHotkeyContract.readClipboardActionLabel) { onReadClipboard?() }
                    .accessibilityLabel(VoiceBarHotkeyContract.readClipboardActionLabel)
                    .disabled(onReadClipboard == nil)
            }
        }
    }

    /// L105: rows that show the bindings observe the one shared model, so every surface shows (and edits) the same
    /// latest value. Without a model (fixtures) they show today's F5 wiring.
    @ViewBuilder
    private func withHotkeyBindings<Content: View>(
        @ViewBuilder _ content: @escaping (VoiceBarHotkeyBindings, HotkeyBindingsModel?) -> Content
    ) -> some View {
        if let hotkeyBindings {
            HotkeyBindingsReader(model: hotkeyBindings) { content($0.bindings, $0) }
        } else {
            content(.defaults, nil)
        }
    }

    /// One mouse side button: dictation, Return, or nothing. A dictation button works like the existing mouse
    /// gesture (click for hands-free, click again to stop, hold to talk), which its description says.
    private func mouseRoleRow(_ title: String, _ model: HotkeyBindingsModel,
                              role: WritableKeyPath<VoiceBarHotkeyBindings, VoiceBarHotkeyBindings.MouseRole>,
                              identifier: String) -> some View {
        let current = model.bindings[keyPath: role]
        return SettingsRow(title: title,
                           description: current == .dictation ? SettingsGeneralCopy.mouseDictationDescription : nil,
                           controlsFollowTitleCentre: true) {
            Picker(title, selection: Binding(
                get: { model.bindings[keyPath: role] },
                set: { value in model.update { $0[keyPath: role] = value } }
            )) {
                ForEach(VoiceBarHotkeyBindings.MouseRole.allCases, id: \.self) {
                    Text(model.bindings.roleTitle($0)).tag($0)
                }
            }
            .pickerStyle(.menu).labelsHidden().fixedSize()
            .disabled(model.isApplying || model.disabledReason() != nil)
            .help(model.disabledReason() ?? title)
            .accessibilityLabel("\(title): \(model.bindings.roleTitle(current))")
            .accessibilityIdentifier(identifier)
        }
    }

    private var voiceBarSection: some View {
        Section("VoiceBar") {
            if let openAtLogin {
                SettingsRow(title: SettingsGeneralCopy.openAtLoginTitle) {
                    Toggle("Open at login", isOn: Binding(get: openAtLogin.isOn, set: openAtLogin.set))
                        .labelsHidden().toggleStyle(.settingsSwitch)
                }
            }
            SettingsRow(title: SettingsGeneralCopy.hideTitle,
                        description: localVoiceBarHidden
                            ? SettingsVisibility.hiddenStatus(until: voiceBarHiddenUntil()) + ". VoiceBar keeps working."
                            : hideVoiceBarDisabledReason() ?? SettingsGeneralCopy.hideDescription) {
                if localVoiceBarHidden {
                    Button("Show VoiceBar") {
                        onShowVoiceBar()
                        localVoiceBarHidden = isVoiceBarHidden()
                    }
                    .buttonStyle(.borderedProminent)
                } else {
                    Button("Hide for 1 hour") {
                        onHideVoiceBar()
                        localVoiceBarHidden = isVoiceBarHidden()
                    }
                    .disabled(hideVoiceBarDisabledReason() != nil)
                    .help(hideVoiceBarDisabledReason() ?? "Hide VoiceBar for 1 hour")
                }
            }
        }
        .onAppear {
            localVoiceBarHidden = isVoiceBarHidden()
        }
    }

    // MARK: - General microphone priority

    private var microphoneEditReason: String? {
        microphonePriorityDisabledReason() ?? (isRecordingActive() ? "Finish recording to change microphones" : nil)
    }

    private var microphonePrioritySection: some View {
        Section {
            if let visibleFirst = microphoneSnapshot.visibleFirstUIDs {
                SettingsRow(title: "Next dictation: \(microphoneSnapshot.nextVisibleDeviceName ?? "Unavailable")",
                            description: "A hidden system or virtual device would be used next.") {
                    Button("Use visible microphones first") {
                        guard microphoneEditReason == nil else { return }
                        onReorderPriority(visibleFirst)
                        refreshMicrophoneSnapshot()
                    }
                    .disabled(microphoneEditReason != nil)
                    .background(PillControlTooltip(text: microphoneEditReason ?? "This puts your microphones ahead of it."))
                    .accessibilityHint(microphoneEditReason ?? "This puts your microphones ahead of it.")
                }
            }

            if microphoneSnapshot.visibleRows.isEmpty {
                Text("No known input devices")
                    .foregroundStyle(.secondary)
            }
            let visibleRows = microphoneSnapshot.visibleRows
            ForEach(Array(visibleRows.enumerated()), id: \.offset) { index, row in
                microphonePriorityRow(row, at: index, visibleCount: visibleRows.count)
            }
            if !visibleRows.isEmpty {
                Label(SettingsGeneralCopy.microphoneNote, systemImage: "info.circle")
                    .font(.system(size: 11.5))
                    .foregroundStyle(NotchInk.note)
                    .help(SettingsGeneralCopy.microphoneNoteDetail)
                    .accessibilityLabel(SettingsGeneralCopy.microphoneNoteDetail)
            }
        } header: {
            Text("Microphone priority")
                .id(SettingsFocus.microphonePriority)
                .background(SettingsScrollLandingProbe(landing: microphonePriorityLanding))
        }
    }

    /// Etan's 2.2.24 review #5: one click makes a microphone the default, and rows drag to reorder. The
    /// arrows are gone; VoiceOver keeps Make default / Move up / Move down as named actions.
    @ViewBuilder
    private func microphonePriorityRow(_ row: MicrophonePriorityRow, at index: Int, visibleCount: Int) -> some View {
        let isUsed = SettingsMicrophoneRowPresentation.isUsedForDictation(row, snapshot: microphoneSnapshot)
        let isHovered = hoveredMicrophoneIndex == index || settingsHoverPreview.microphoneRow == index
        // Reported 2026-11-11: status and dictation-use indicator share the second line; Make
        // default is the row's only trailing control. Nothing appears under the row and hovering moves nothing.
        let content = SettingsRow(title: row.label, description: SettingsMicrophoneRowPresentation.status(row),
                                  badge: isUsed ? SettingsMicrophoneRowPresentation.usedBadge : nil,
                                  controlsFollowStatus: true, lead: {
            Image(systemName: "line.3.horizontal")
                .foregroundStyle(NotchInk.note)
                .opacity(row.canPrioritize ? 1 : 0)
                .accessibilityHidden(true)
        }) {
            // Review R1 #736: the pill and Make default are independent. The mic in use can still sit below a
            // disconnected one, and promoting it keeps it first when that one reconnects.
            if SettingsMicrophoneRowPresentation.offersMakeDefault(row, at: index) {
                // Hover reveals it in space it always holds; VoiceOver and the keyboard keep the named action below.
                // 2.4.6 track T (review rev-T): the notch capsule instead of a stock system button on the glass.
                NotchCapsuleButton(title: "Make default", palette: NotchPaneInk(colorScheme: colorScheme).palette,
                                  isEnabled: microphoneEditReason == nil) {
                    makeMicrophoneDefault(at: index)
                }
                .background(GeometryReader { proxy in
                    Color.clear.preference(key: SettingsControlFrameKey.self,
                        value: ["microphone-default-\(index)": proxy.frame(in: .global)])
                })
                .disabled(microphoneEditReason != nil)
                .opacity(isHovered ? 1 : 0)
                .animation(.easeOut(duration: 0.12), value: isHovered)
            }
        }
        // 2.4.6 track T: a disconnected microphone reads at the palette's note tier instead of a 0.55 opacity, which
        // measured 3.17:1 (title) and 2.00:1 (status) on the darkest light glass (rgb 185), under the 4.5:1 floor.
        .foregroundStyle(row.isConnected ? NotchInk.primary : NotchInk.note)
        .onHover { hovering in
            if hovering { hoveredMicrophoneIndex = index } else if hoveredMicrophoneIndex == index { hoveredMicrophoneIndex = nil }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .background(PillControlTooltip(text: microphoneEditReason))
        .accessibilityHint(microphoneEditReason ?? "Drag to reorder microphones")
        .accessibilityActions {
            if microphoneEditReason == nil {
                if SettingsMicrophoneRowPresentation.offersMakeDefault(row, at: index) {
                    Button("Make default") { makeMicrophoneDefault(at: index) }
                }
                if microphoneSnapshot.reorderedVisibleUIDs(moving: index, by: -1) != nil {
                    Button("Move up") { moveMicrophone(at: index, by: -1) }
                }
                if microphoneSnapshot.reorderedVisibleUIDs(moving: index, by: 1) != nil {
                    Button("Move down") { moveMicrophone(at: index, by: 1) }
                }
            }
        }
        if let uid = row.uid, row.canPrioritize, microphoneEditReason == nil {
            // C12: while a drag hovers this row, an insertion line marks where the mic will land, and the row
            // being dragged dims. The drop itself still reads the dragged UID from the payload.
            let edge = microphoneDrag.targetIndex == index
                ? microphoneSnapshot.dropEdge(dragging: microphoneDrag.sourceUID, onto: index) : nil
            content
                .opacity(microphoneDrag.targetIndex != nil && microphoneDrag.sourceUID == uid ? 0.45 : 1)
                .overlay(alignment: edge == .bottom ? .bottom : .top) {
                    if edge != nil {
                        Capsule()
                            .fill(Color.accentColor)
                            .frame(height: 3)
                            .offset(y: edge == .bottom ? Self.dropLineOffset : -Self.dropLineOffset)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .onDrag {
                    microphoneDrag = .started(dragging: uid, pressedAt: lastMousePressUptime())
                    return NSItemProvider(object: uid as NSString)
                } preview: {
                    content // the row lifts, as with .draggable
                }
                .dropDestination(for: String.self) { uids, _ in
                    microphoneDrag = MicrophoneDragState()
                    return dropMicrophone(uids.first, onto: index)
                } isTargeted: { targeted in
                    if targeted {
                        microphoneDrag.hover(index, pressedAt: lastMousePressUptime())
                    } else {
                        microphoneDrag.leave(index)
                    }
                }
        } else {
            content
        }
    }

    /// Half the 3 pt stroke plus clearance: stay just outside this row, independent of Form gaps or text height.
    private static let dropLineOffset: CGFloat = 2

    private func makeMicrophoneDefault(at index: Int) {
        guard microphoneEditReason == nil, let uids = microphoneSnapshot.makingDefaultUIDs(at: index) else { return }
        onReorderPriority(uids)
        refreshMicrophoneSnapshot()
    }

    /// Dropping onto a row lands the dragged mic in that row's place: below it when dragged down, above it
    /// when dragged up (SwiftUI onMove indices), exactly where the insertion line was drawn.
    private func dropMicrophone(_ uid: String?, onto index: Int) -> Bool {
        guard microphoneEditReason == nil, let uid, let uids = microphoneSnapshot.droppingVisibleUIDs(uid, onto: index) else { return false }
        onReorderPriority(uids)
        refreshMicrophoneSnapshot()
        return true
    }

    private func refreshMicrophoneSnapshot() {
        let latest = prioritySnapshot()
        if latest != microphoneSnapshot {
            microphoneSnapshot = latest
        }
    }

    private func moveMicrophone(at index: Int, by offset: Int) {
        guard microphoneEditReason == nil, let uids = microphoneSnapshot.reorderedVisibleUIDs(moving: index, by: offset) else { return }
        onReorderPriority(uids)
        refreshMicrophoneSnapshot()
    }

    private var transcriptionTab: some View {
        VStack(spacing: 0) {
            ModelsSettingsView(
                state: modelsStatus(),
                notice: performanceEffortNotice(),
                residencyNotice: residencyNotice(),
                onSelectResidency: onSelectResidency,
                degradation: polishDegradation(),
                onDismissDegradation: onDismissPolishDegradation,
                processingPending: processingPending(),
                processingNotice: processingNotice(),
                onToggleProcessing: onToggleProcessing,
                recognizerState: recognizerStatus(),
                onSelectRecognizer: onSelectRecognizer, onManageRecognizer: onManageRecognizer,
                onSetUnloadWhenIdle: onSetUnloadWhenIdle,
                language: transcriptionLanguage,
                lastDictationNote: lastDictationNote()
            )
            VStack(alignment: .leading, spacing: 4) {
                if let failure = SettingsCopyPayload.nonempty(residencyNotice()) {
                    HStack { Text("Recognizer error"); SettingsCopyButton(text: failure, label: "recognizer error") }
                }
                if modelsStatus().availability == .available,
                   modelsStatus().polishControls != nil,
                   let failure = SettingsCopyPayload.nonempty(processingNotice()) {
                    HStack { Text("Processing error"); SettingsCopyButton(text: failure, label: "processing error") }
                }
                if let degradation = polishDegradation() {
                    HStack {
                        Text("Punctuation warning")
                        SettingsCopyButton(text: degradation.reason + "\n" + degradation.hint, label: "punctuation warning")
                    }
                }
            }.font(.caption).padding(.horizontal).padding(.bottom, 8)
        }
        .onAppear {
            onRefreshModelsStatus()
        }
    }

    // MARK: - History Tab

    private var historyNoticeKind: SettingsHistoryNotice.Kind? {
        SettingsHistoryNotice.Kind(isVoiceBusy: historyPlayback.isVoiceBusy, failureMessage: historyPlayback.requestOwner == nil ? historyPlayback.failureMessage : nil)
    }

    private var historyTab: some View {
        VStack(alignment: .leading, spacing: 0) {
            historyScopePicker
            SettingsHistoryNoticeSlot(kind: historyNoticeKind)
                .padding(.horizontal, 18)
                .padding(.bottom, 8)

            // AIDEV-NOTE: lane E (QA 2.2.25 C10). A `switch` here tore down and rebuilt the whole list on every
            // Dictations ↔ Ask click; on the 11k archive that rebuild was most of the switch's main-thread time.
            // Each scope mounts the first time it is shown and then stays; the hidden one is fully inert (not
            // drawn, not hit-testable, not focusable, hidden from VoiceOver).
            ZStack(alignment: .topLeading) {
                if mountedHistoryScopes.contains(.recording) || selectedHistoryScope == .recording {
                    recordingHistoryScope
                        .historyScopeVisibility(selectedHistoryScope == .recording)
                }
                if mountedHistoryScopes.contains(.speech) || selectedHistoryScope == .speech {
                    speechHistoryScope
                        .historyScopeVisibility(selectedHistoryScope == .speech)
                }
                if mountedHistoryScopes.contains(.ask) || selectedHistoryScope == .ask {
                    askHistoryScope
                        .historyScopeVisibility(selectedHistoryScope == .ask)
                }
            }
            // The glass pill owns the spring; retained scope content swaps without an inherited fade.
            .transaction { $0.animation = nil }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: historyNoticeKind)
        // AIDEV-NOTE: A scope not yet mounted in this History visit is out of the view hierarchy, so its
        // `.onReceive(voiceBarHistoryArchiveDidChange)` never fired — it reloads when first shown. Once mounted it
        // stays mounted (hidden) and keeps itself current, so switching back to it does not reload (lane E).
        // Leaving the History tab unmounts both, so the set resets in `.onDisappear`.
        // H1-c: a new query starts from the first page again; typing is debounced by the load itself.
        .onChange(of: SettingsHistorySearch(historySearch)) { _, _ in
            historyLoadedEntryLimit = Self.historyPageSize
            requestHistoryReload(debounce: true, scrollToLatest: false)
        }
        .onChange(of: SettingsHistorySearch(askHistorySearch)) { _, _ in
            askHistoryLoadedEntryLimit = Self.historyPageSize
            requestAskHistoryReload(debounce: true, scrollToLatest: false)
        }
        .onAppear { mountedHistoryScopes.insert(selectedHistoryScope) }
        .onChange(of: selectedHistoryScope) { _, scope in
            if scope != .ask { selectedAskID = nil; pendingAskScrollID = nil }
            if scope != .speech { pendingSpeechScrollID = nil }
            stopHistoryPlayback()
            // A scope that stayed mounted kept its own `.onReceive(voiceBarHistoryArchiveDidChange)` and search
            // reloads while hidden, so its list is current: showing it again needs no reload (lane E). A scope
            // shown for the first time since History appeared loads as before.
            guard mountedHistoryScopes.insert(scope).inserted else { return }
            switch scope {
            case .recording:
                requestHistoryReload()
            case .speech:
                break
            case .ask:
                requestAskHistoryReload()
            }
        }
        .onDisappear {
            cancelHistoryLoads()
            stopHistoryPlayback()
            mountedHistoryScopes = []
        }
    }

    // AIDEV-NOTE: Recording is deliberately first (left) and the default scope — the F5 list is
    // unchanged by the Ask tab, and ask exchanges never appear in it.
    private var speechHistoryScope: some View {
        ScrollViewReader { proxy in
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(speechEntries.isEmpty && speechLoading.isLoading ? "Loading…" : "\(speechEntries.count) narration record\(speechEntries.count == 1 ? "" : "s")").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Refresh") { selectedSpeechID = nil; speechReload.refresh() }
            }.padding(.horizontal, 18).padding(.vertical, 10)
            Divider()
            if speechEntries.isEmpty, speechLoading.isLoading {
                VStack(spacing: 8) {
                    if speechLoading.showSpinner {
                        ProgressView().controlSize(.small).accessibilityLabel("Loading narration history")
                        Text("Loading narration history…").font(.caption).foregroundStyle(.secondary)
                    }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
                .task(id: speechReload.taskID) {
                    speechLoading.showSpinner = false
                    try? await Task.sleep(for: .milliseconds(200))
                    guard !Task.isCancelled else { return }
                    speechLoading.showSpinner = true
                }
            } else if speechEntries.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "speaker.wave.2").font(.system(size: 28)).foregroundStyle(.secondary)
                    Text("No narration yet").font(.headline)
                    Text("Spoken outputs will appear here.").font(.caption).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        ForEach(speechEntries) { entry in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(entry.createdAt, style: .relative)
                                    Text(entry.voice)
                                    Spacer()
                                    Text(entry.statusLabel).padding(.horizontal, 8).padding(.vertical, 2)
                                        .background(Capsule().fill(Color.secondary.opacity(0.12)))
                                }.font(.caption).foregroundStyle(.secondary)
                                historyMediaPartRow(entry.mediaPart)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(10)
                                    .background(Color(nsColor: .controlBackgroundColor))
                                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                if entry.audioPath == nil || entry.missingAudioCount > 0 {
                                    Text(entry.audioPath == nil ? "Audio unavailable" : "Some audio unavailable").font(.caption).foregroundStyle(.secondary)
                                }
                                Button(selectedSpeechID == entry.id ? "Hide details" : "Details") {
                                    pendingSpeechScrollID = nil
                                    selectedSpeechID = selectedSpeechID == entry.id ? nil : entry.id
                                }.buttonStyle(.plain).font(.caption).foregroundStyle(Color.accentColor)
                                if selectedSpeechID == entry.id {
                                    HStack(alignment: .top, spacing: 16) {
                                        if entry.textsDiffer {
                                            speechTextDetail("Requested text", text: entry.originalText)
                                        }
                                        speechTextDetail("Generated narration text", text: entry.spokenText)
                                    }
                                    if let sentence = entry.reasonSentence {
                                        Text(sentence).font(.caption).foregroundStyle(.secondary)
                                            .help(entry.reason ?? "")
                                    }
                                }
                            }
                            .id(entry.id)
                            .accessibilityIdentifier("history-speech-\(entry.id)")
                            .accessibilityAddTraits(entry.id == selectedSpeechID ? .isSelected : [])
                        }
                        if speechEntries.count >= speechReload.limit {
                            Button("Load older") { speechReload.loadOlder() }
                        }
                    }.padding(18)
                }
            }
        }
        .onChange(of: pendingSpeechScrollID) { _, _ in scrollToPendingSpeech(using: proxy) }
        .onChange(of: speechEntries) { _, _ in scrollToPendingSpeech(using: proxy) }
        .onAppear { scrollToPendingSpeech(using: proxy) }
        .task(id: speechReload.taskID) {
            let invocation = speechLoading.begin()
            defer { speechLoading.finish(invocation) }
            let limit = speechReload.limit
            let root = speechHistoryRoot
            let debounce = speechReload.takeDebounce()
            await SettingsSpeechHistoryReload.reload(debounce: debounce, load: {
                SettingsSpeechHistoryArchive.load(from: root, limit: limit)
            }, apply: { speechEntries = $0 })
        }
        .onReceive(NotificationCenter.default.publisher(for: .voiceBarHistoryArchiveDidChange)) { notification in
            guard !(notification.object is SettingsHistoryArchiveChange) else { return }
            speechReload.archiveChanged()
        }
        }
    }

    private func scrollToPendingSpeech(using proxy: ScrollViewProxy) {
        guard let id = pendingSpeechScrollID, speechEntries.contains(where: { $0.id == id }) else { return }
        pendingSpeechScrollID = nil
        proxy.scrollTo(id, anchor: .top)
        destinationObserver?(.speech, id)
    }

    private func scrollToPendingAsk(using proxy: ScrollViewProxy) {
        guard let id = pendingAskScrollID,
              askHistoryDayGroups.contains(where: { $0.entries.contains(where: { $0.id == id }) }) else { return }
        pendingAskScrollID = nil
        proxy.scrollTo(id, anchor: .top)
        destinationObserver?(.ask, id)
    }

    private func clearAskDestination(selecting id: String) {
        if id != selectedAskID { selectedAskID = nil; pendingAskScrollID = nil }
    }

    private func speechTextDetail(_ title: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Text(text.isEmpty ? "No text stored" : text).textSelection(.enabled)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var historyScopePicker: some View {
        SettingsHistoryScopePicker(selection: $selectedHistoryScope)
        .padding(.horizontal, 18)
        .padding(.top, 14)
        .padding(.bottom, 10)
        .accessibilityLabel("History scope")
    }

    private var recordingHistoryScope: some View {
        ScrollViewReader { proxy in
            VStack(alignment: .leading, spacing: 0) {
                historyToolbar(proxy: proxy)
                Divider()

                if historyDayGroups.isEmpty, isHistoryLoading {
                    VStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text(SettingsHistorySearch(historySearch).isActive ? "Searching…" : "Loading history…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if historyDayGroups.isEmpty, SettingsHistorySearch(historySearch).isActive {
                    historyNoMatches(SettingsHistorySearch(historySearch).query)
                } else if historyDayGroups.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "clock.arrow.circlepath")
                            .font(.system(size: 28))
                            .foregroundStyle(.secondary)
                        Text(SettingsHistoryRecordingCopy.emptyTitle)
                            .font(.headline)
                        Text(SettingsHistoryRecordingCopy.emptyHint)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        SettingsHistoryWorkspace {
                            ScrollView(.vertical) {
                                LazyVStack(alignment: .leading, spacing: 2, pinnedViews: [.sectionHeaders]) {
                                    Color.clear.frame(height: 0).id(latestHistoryAnchorID)
                                    ForEach(historyDayGroups) { group in
                                        Section {
                                            ForEach(group.entries) { entry in
                                                Button { historyMemory.select(entry.id) } label: {
                                                    recordingHistoryListRow(entry)
                                                }.buttonStyle(.plain)
                                            }
                                        } header: { historyDayHeader(group.dayTitle(), coversAbove: 0) }
                                    }
                                    if historyHasMore {
                                        Button(SettingsHistoryRecordingCopy.loadMoreTitle(isLoading: isHistoryLoading)) { loadOlderHistory() }
                                            .disabled(isHistoryLoading)
                                            .controlSize(.small)
                                            .frame(maxWidth: .infinity)
                                            .padding(.top, 8)
                                    }
                                }.padding([.horizontal, .bottom], 12)
                                .background(SettingsHistoryScrollKeeper(memory: historyScroll, key: .list))
                            }
                            // V27: the top inset sits outside the scroll view, so a pinned day header needs no
                            // cover above it, and an unpinned one never paints over the previous day's last row.
                            .padding(.top, 12)
                            .clipped()
                        } detail: {
                            if let entry = selectedHistoryEntry {
                                SettingsHistoryAttemptDetailPane(entry: entry, load: historyDiagnostics,
                                    loadAttempts: historyAttempts, runs: historyRunLog().runs(for: entry.audioPath.path),
                                    omittedCount: historyRunLog().omittedCount,
                                    detailsExpanded: historyMemory.detailsExpanded(for: entry.id),
                                    scrollMemory: historyScroll,
                                    onDetailsExpandedChange: { historyMemory.rememberDetailsExpanded($0, for: entry.id) }) {
                                        EmptyView() // QA-16: the list highlight already says which row is shown.
                                } content: { displayedEntry in
                                    recordingHistoryDetail(displayedEntry)
                                } actions: { displayedEntry in
                                    recordingHistoryActions(displayedEntry)
                                }
                                .id(entry.id)
                            } else {
                                Text(SettingsHistoryRecordingCopy.noSelection)
                                    .foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                            }
                        }
                        Divider()
                        HStack {
                            Text(SettingsHistorySearch(historySearch).isActive
                                ? "\(historyLoadedEntryCount) matches shown"
                                : "\(historyLoadedEntryCount) saved shown").foregroundStyle(.secondary)
                            Spacer()
                        }.font(.caption).padding(.horizontal, 18).padding(.vertical, 10)
                    }

                }
            }
            .onAppear {
                // A preloaded page is unfiltered, so an active query must still search (#165 Macroscope).
                if historyDayGroups.isEmpty || SettingsHistorySearch(historySearch).isActive, !isHistoryLoading {
                    requestHistoryReload(scrollProxy: proxy, animated: false)
                } // Otherwise the list's SettingsHistoryScrollKeeper puts back where it was left (QA-06).
            }
            .onReceive(NotificationCenter.default.publisher(for: .voiceBarHistoryArchiveDidChange)) { notification in
                if let change = notification.object as? SettingsHistoryArchiveChange {
                    historyChangesDuringLoad.receive(change, duringLoad: isHistoryLoading, apply: applyHistoryChange)
                } else {
                    requestHistoryReload(scrollProxy: proxy, debounce: true, scrollToLatest: false)
                }
            }
        }
    }

    private var selectedHistoryEntry: SettingsHistoryEntry? {
        historyDayGroups.lazy.flatMap(\.entries).first { $0.id == selectedHistoryEntryID }
    }

    private func recordingHistoryListRow(_ entry: SettingsHistoryEntry) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "waveform")
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 3) {
                Text(entry.displayTranscript)
                    .lineLimit(1)
                Text(entry.createdAt.formatted(date: .abbreviated, time: .shortened))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if let duration = entry.durationLabel {
                Text(duration)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            entry.id == selectedHistoryEntryID
                ? Color.accentColor.opacity(0.13)
                : Color.clear
        )
        .clipShape(RoundedRectangle(cornerRadius: 7))
        // UI pass #7: one element, one concise label; the children each repeated the transcript.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(SettingsHistoryAccessibility.rowLabel(entry))
        .accessibilityAddTraits(entry.id == selectedHistoryEntryID ? .isSelected : [])
    }

    private func recordingHistoryDetail(_ entry: SettingsHistoryEntry) -> some View {
        SettingsHistoryTranscriptDetail(entry: entry, initiallyExpanded: historyDetailsInitiallyExpanded)
    }

    private func recordingHistoryActions(_ entry: SettingsHistoryEntry) -> some View {
        let part = SettingsHistoryRowModel.recording(entry).parts[0]
        let retranscribing = isHistoryRetranscribing(entry.audioPath.path)
        let enablement = SettingsHistoryActionEnablement(
            isRetranscribing: isAnyHistoryRetranscribing(), isRecording: isRecordingActive(),
            isTranscribing: isTranscribingActive(), retranscribingPath: retranscribing ? entry.audioPath.path : nil,
            isVoiceBusy: historyPlayback.isVoiceBusy, archiveAdmission: historyRetranscriptionAvailability())
        return VStack(alignment: .leading, spacing: 6) {
            historyMediaPartStats(part)
            historyMediaPartActions(part, isRetranscribing: retranscribing, enablement: enablement)
            // Etan, 2026-11-05: a Re-transcribe that produced the same words said nothing. Now it says so here.
            if !retranscribing,
               let note = SettingsHistoryDiagnosticsCopy.latestRequestNote(runs: historyRunLog().runs(for: entry.audioPath.path)) {
                Label(note, systemImage: "equal.circle")
                    .font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("history-retranscribe-unchanged")
            }
            if historyPlayback.playingURL == part.audioPath {
                SettingsPlaybackScrubBar(playback: historyPlayback, url: entry.audioPath, accessibilityNoun: part.accessibilityNoun)
            }
        }
    }

    // MARK: - History Tab (Ask scope)

    private var askHistoryScope: some View {
        ScrollViewReader { proxy in
            VStack(alignment: .leading, spacing: 0) {
                askHistoryToolbar()
                Divider()

                if askHistoryDayGroups.isEmpty, isAskHistoryLoading {
                    VStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text(SettingsHistorySearch(askHistorySearch).isActive ? "Searching…" : "Loading ask history…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if askHistoryDayGroups.isEmpty, SettingsHistorySearch(askHistorySearch).isActive {
                    historyNoMatches(SettingsHistorySearch(askHistorySearch).query)
                } else if askHistoryDayGroups.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 28))
                            .foregroundStyle(.secondary)
                        Text("No ask exchanges yet")
                            .font(.headline)
                        Text("Questions VoiceLayer asks will appear here with your answer.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(
                            alignment: .leading,
                            spacing: 18,
                            pinnedViews: [.sectionHeaders]
                        ) {
                            ForEach(askHistoryDayGroups) { group in
                                historyDaySection(title: group.dayTitle()) {
                                    ForEach(group.entries) { entry in
                                        historyEntryRow(SettingsHistoryRowModel.ask(entry))
                                            .id(entry.id)
                                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(
                                                entry.id == selectedAskID ? Color.accentColor : .clear, lineWidth: 2))
                                            .simultaneousGesture(TapGesture().onEnded { clearAskDestination(selecting: entry.id) })
                                            .accessibilityAction { clearAskDestination(selecting: entry.id) }
                                            .accessibilityIdentifier("history-ask-\(entry.id)")
                                            .accessibilityAddTraits(entry.id == selectedAskID ? .isSelected : [])
                                    }
                                }
                            }

                            if askHistoryHasMore {
                                Button {
                                    loadOlderAskHistory()
                                } label: {
                                    if isAskHistoryLoading {
                                        HStack(spacing: 6) {
                                            ProgressView()
                                                .controlSize(.small)
                                            Text("Loading older")
                                        }
                                    } else {
                                        Label("Load older", systemImage: "chevron.down")
                                    }
                                }
                                .buttonStyle(.bordered)
                                .disabled(isAskHistoryLoading)
                                .frame(maxWidth: .infinity)
                                .help("Load older ask history")
                                .accessibilityLabel("Load older ask history")
                            }
                        }
                        // UI pass #10: the scroll anchor sits behind the stack, not in it, so no stack spacing
                        // follows it; with the old in-stack anchor the first date sat ~50 pt down.
                        .background(alignment: .top) {
                            Color.clear.frame(height: 0).id(latestAskHistoryAnchorID)
                        }
                        .padding(.horizontal, 18)
                        .padding(.bottom, 18)
                        .padding(.top, SettingsHistoryLayout.askListTopInset)
                    }
                }
            }
            .onChange(of: pendingAskScrollID) { _, _ in scrollToPendingAsk(using: proxy) }
            .onChange(of: askHistoryDayGroups) { _, _ in scrollToPendingAsk(using: proxy) }
            .onAppear {
                scrollToPendingAsk(using: proxy)
                if askHistoryDayGroups.isEmpty || SettingsHistorySearch(askHistorySearch).isActive,
                   !isAskHistoryLoading {
                    requestAskHistoryReload(scrollProxy: proxy, animated: false)
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .voiceBarHistoryArchiveDidChange)) { notification in
                if let change = notification.object as? SettingsHistoryArchiveChange {
                    askChangesDuringLoad.receive(change, duringLoad: isAskHistoryLoading, apply: applyAskHistoryChange)
                } else {
                    requestAskHistoryReload(scrollProxy: proxy, debounce: true, scrollToLatest: false)
                }
            }
        }
    }

    private func askHistoryToolbar(proxy: ScrollViewProxy? = nil) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Ask")
                    .font(.title3.weight(.semibold))
                Text(Self.historyCountLabel(
                    askHistoryLoadedEntryCount,
                    hasMore: askHistoryHasMore,
                    noun: "exchanges",
                    searching: SettingsHistorySearch(askHistorySearch).isActive,
                    loading: isAskHistoryLoading
                ))
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer()
            historySearchField("Search questions and answers", text: $askHistorySearch)
            if isAskHistoryLoading {
                ProgressView()
                    .controlSize(.small)
            }
            SettingsIconButton(spec: .refreshAskHistory) {
                requestAskHistoryReload(scrollProxy: proxy)
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
    }

    private func historyToolbar(proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Dictations")
                    .font(.title3.weight(.semibold))
                Text(Self.historyCountLabel(
                    historyLoadedEntryCount,
                    hasMore: historyHasMore,
                    noun: "transcripts",
                    searching: SettingsHistorySearch(historySearch).isActive,
                    loading: isHistoryLoading
                ))
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer()
            historySearchField("Search transcripts", text: $historySearch)
            if isHistoryLoading {
                ProgressView()
                    .controlSize(.small)
            }
            SettingsIconButton(spec: .refreshHistory) {
                requestHistoryReload(scrollProxy: proxy)
            }

            SettingsIconButton(spec: .jumpToLatest) {
                scrollToLatest(proxy)
            }
            .disabled(historyDayGroups.isEmpty)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
    }

    private func historySearchField(_ prompt: String, text: Binding<String>) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
            TextField(prompt, text: text)
                .textFieldStyle(.plain)
            if !text.wrappedValue.isEmpty {
                // Inside the field: the 24 pt target overhangs its 14 pt glyph instead of growing the field.
                SettingsIconButton(spec: .clearSearch, layoutInset: 5) {
                    text.wrappedValue = ""
                }
                .foregroundStyle(.secondary)
            }
        }
        .font(.callout)
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color(nsColor: .textBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
        .frame(maxWidth: 240)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(prompt)
    }

    private func historyNoMatches(_ query: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 28))
                .foregroundStyle(.secondary)
            Text("No matches for \u{201C}\(query)\u{201D}")
                .font(.headline)
            Text("Search looks through the whole archive, not just the loaded page.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// "12 transcripts", or while searching "3 matches" / "100+ matches" (more load with Load more), and
    /// "Searching…" while a search is still loading.
    static func historyCountLabel(
        _ count: Int,
        hasMore: Bool,
        noun: String,
        searching: Bool,
        loading: Bool = false
    ) -> String {
        guard searching else { return "\(count) \(noun)" }
        guard !loading else { return "Searching…" }
        let shown = hasMore ? "\(count)+" : "\(count)"
        return "\(shown) \(count == 1 && !hasMore ? "match" : "matches")"
    }

    private func historyDaySection(
        title: String,
        @ViewBuilder content: () -> some View
    ) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                content()
            }
        } header: {
            historyDayHeader(title)
        }
    }

    // AIDEV-NOTE: both scope stacks pin this same Section header. Its opaque background keeps
    // Recording's existing behavior and prevents tall Ask cards from scrolling through it.
    /// A pinned day header is opaque so rows scroll under it. `coversAbove` extends that cover over the list's own
    /// top padding while pinned, and must never exceed the stack spacing above the header: past it, an unpinned
    /// header paints over the previous day's final row (V27 QA). The Ask list spaces sections 18 pt apart; the
    /// Dictations list spaces rows 2 pt apart and keeps its top inset outside the scroll view instead.
    private func historyDayHeader(_ title: String, coversAbove: CGFloat = 18) -> some View {
        Text(title)
            .font(.caption)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 4)
            .accessibilityHidden(true) // the cover below is the header's one accessibility element
            .background(
                Rectangle()
                    .fill(Color(nsColor: .windowBackgroundColor))
                    .padding(.horizontal, -18)
                    .padding(.top, -coversAbove)
                    // The header's accessibility element is the cover itself, so its frame is the painted area
                    // including `coversAbove`: UI tests can prove it never reaches over the row above (V27).
                    .accessibilityElement()
                    .accessibilityLabel(title)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier(Self.historyDayHeaderCoverIdentifier)
            )
    }

    static let historyDayHeaderCoverIdentifier = "history.dayHeader.cover"

    private func historyEntryRow(_ row: SettingsHistoryRowModel) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(row.timestamp)
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
                .frame(width: 64, alignment: .leading)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(row.parts.enumerated()), id: \.element.role) { index, part in
                    if index > 0 {
                        Divider()
                    }
                    historyMediaPartRow(part)
                }
                if let build = row.buildLabel { Text("Built from \(build)").font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func historyMediaPartRow(_ part: SettingsHistoryMediaPart) -> some View {
        let isRetranscribing = part.actions.contains(.retranscribe)
            && part.audioPath.map { isHistoryRetranscribing($0.path) } == true
        let enablement = SettingsHistoryActionEnablement(
            isRetranscribing: isAnyHistoryRetranscribing(),
            isRecording: isRecordingActive(),
            isTranscribing: isTranscribingActive(),
            retranscribingPath: isRetranscribing ? part.audioPath?.path : nil,
            isVoiceBusy: historyPlayback.isVoiceBusy, archiveAdmission: historyRetranscriptionAvailability()
        )

        VStack(alignment: .leading, spacing: 6) {
            if let label = part.label, let systemImage = part.systemImage {
                HStack(spacing: 6) {
                    Image(systemName: systemImage)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }

            Text(part.displayText)
                .font(.body)
                .foregroundStyle(part.isPlaceholder ? .secondary : .primary)
                .textSelection(.enabled)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)

            historyMediaPartStats(part)

            historyMediaPartActions(
                part,
                isRetranscribing: isRetranscribing,
                enablement: enablement
            )

            if let audioPath = historyPlayback.playingURL,
               part.audioPath == audioPath || part.playbackQueue.contains(audioPath) {
                SettingsPlaybackScrubBar(
                    playback: historyPlayback,
                    url: audioPath,
                    accessibilityNoun: part.accessibilityNoun
                )
            }
        }
    }

    // AIDEV-NOTE: these remain two separate facts: waveform is mic-on time, while
    // text.viewfinder is the meaningfully shorter slice sent to speech-to-text.
    @ViewBuilder
    private func historyMediaPartStats(_ part: SettingsHistoryMediaPart) -> some View {
        let audioLabel = part.durationLabel
        let heardLabel = part.transcribedDurationLabel
        let spokenLabel = part.spokenDurationLabel
        let processingLabel = part.processingLabel
        let micDisconnectLabel = part.micDisconnectLabel

        if audioLabel != nil || heardLabel != nil || spokenLabel != nil || processingLabel != nil
            || micDisconnectLabel != nil || part.audioLossLabel != nil
        {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { historyStatLabels(part) }
                VStack(alignment: .leading, spacing: 4) { historyStatLabels(part) }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
            .labelStyle(.titleAndIcon)
        }
    }

    @ViewBuilder
    private func historyStatLabels(_ part: SettingsHistoryMediaPart) -> some View {
        let audioLabel = part.durationLabel
        let heardLabel = part.transcribedDurationLabel
        let spokenLabel = part.spokenDurationLabel
        let processingLabel = part.processingLabel
        let micDisconnectLabel = part.micDisconnectLabel
        if let audioLabel {
            Label(audioLabel, systemImage: "waveform")
                .help(part.role == .speech ? "Retained narration duration; playback time when generated duration is unavailable" : "Audio length: how long the mic was on")
                .accessibilityLabel("Audio length \(audioLabel)")
        }
        if let heardLabel {
            Label(heardLabel, systemImage: "text.viewfinder")
                .help(
                    "Transcribed: the audio VoiceBar transcribed, after cutting the silence at the end"
                )
                .accessibilityLabel("Transcribed length \(heardLabel)")
        }
        if let spokenLabel {
            Label(spokenLabel, systemImage: "waveform.path")
                .help("Spoken: speaking time without pauses, estimated in quarter-second steps")
                .accessibilityLabel("Spoken length about \(spokenLabel)")
        }
        if let processingLabel {
            Label(processingLabel, systemImage: "timer")
                .help("Processing: from the end of recording to the finished transcript")
                .accessibilityLabel("Processing time \(processingLabel)")
        }
        if let micDisconnectLabel {
            Label(micDisconnectLabel, systemImage: "mic.slash")
                .foregroundStyle(.orange)
                .help("The microphone signal was lost here; the whole recording is kept, and only the audio before it was transcribed")
                .accessibilityLabel(micDisconnectLabel)
        }
        if let audioLossLabel = part.audioLossLabel {
            Label(audioLossLabel, systemImage: "exclamationmark.triangle")
                .foregroundStyle(.orange)
                .help("macOS discarded microphone audio before VoiceBar received it, so words from those moments are not in this transcript or the saved audio")
                .accessibilityLabel(audioLossLabel)
                .accessibilityIdentifier("history-audio-loss")
        }
    }

    private func historyMediaPartActions(
        _ part: SettingsHistoryMediaPart,
        isRetranscribing: Bool,
        enablement: SettingsHistoryActionEnablement
    ) -> some View {
        HistoryActionRow { copyFeedback in
            ForEach(part.actions.filter { enablement.availability($0, for: part) != .hidden }, id: \.self) { action in
                historyActionButton(
                    action,
                    for: part,
                    isRetranscribing: isRetranscribing,
                    enablement: enablement,
                    copyFeedback: copyFeedback
                )
            }
        }
    }

    // AIDEV-NOTE: the in-flight Re-transcribe icon turns off the clock (HistorySpinningSymbol), never an implicit
    // animation. It used `.animation(.repeatForever, value: isSpinning)`: that only started on a false→true flip,
    // so an entry already re-transcribing when shown sat still (QA 2.2.25 C8), and once started it animated every
    // later layout move too, so the icon animated from stale positions or disappeared (C7, C9). Fixed 28 pt slot.
    private func historyActionLabel(
        _ title: String,
        systemImage: String,
        isEnabled: Bool,
        isSpinning: Bool = false
    ) -> some View {
        Label {
            Text(title)
        } icon: {
            if isSpinning {
                HistorySpinningSymbol(systemName: systemImage)
            } else {
                Image(systemName: systemImage)
            }
        }
        .labelStyle(.iconOnly)
        .frame(width: 28, height: 28)
        .contentShape(Rectangle())
        // The system dims a disabled borderless button too little to read as blocked (QA 2.2.25 C6, 04:55). The
        // spinning icon is the entry's status, so it keeps full strength.
        .opacity(isEnabled || isSpinning ? 1 : SettingsHistoryActionStyle.disabledOpacity)
    }

    @ViewBuilder
    private func historyActionButton(
        _ action: SettingsHistoryAction,
        for part: SettingsHistoryMediaPart,
        isRetranscribing: Bool,
        enablement: SettingsHistoryActionEnablement,
        copyFeedback: Binding<CopyFeedback>
    ) -> some View {
        let disabled = !enablement.isEnabled(action, for: part)
        let reason: String? = if case let .unavailable(why) = enablement.availability(action, for: part) {
            why
        } else {
            nil
        }
        let isPlaying = part.audioPath.map(historyPlayback.isPlaying) ?? false

        switch action {
        case .play:
            Button {
                guard let audioPath = part.audioPath else { return }
                guard !isRecordingActive(), !isTranscribingActive() else {
                    historyPlayback.stop()
                    return
                }
                if part.playbackQueue.isEmpty {
                    historyPlayback.toggle(audioPath)
                } else {
                    historyPlayback.toggle(part.playbackQueue)
                }
            } label: {
                historyActionLabel(
                    isPlaying ? "Stop" : "Play",
                    systemImage: isPlaying ? "stop.fill" : "play.fill",
                    isEnabled: !disabled
                )
            }
            .disabled(disabled)
            .help(reason ?? (isPlaying ? "Stop" : "Play"))
            .accessibilityHint(reason ?? "")
            .accessibilityLabel("\(isPlaying ? "Stop" : "Play") \(part.accessibilityNoun)")

        case .copy:
            CopyFeedbackButton("Copy transcript", feedback: copyFeedback, targetSize: 28, showsNativeTooltip: false) {
                guard let text = part.actionableText else { return false }
                return onCopyHistoryTranscript(text) == true
            }
            .opacity(disabled ? SettingsHistoryActionStyle.disabledOpacity : 1)
            .disabled(disabled)
            .help(reason ?? "Copy transcript") // QA-03: says which copy this is.
            .accessibilityHint(reason ?? "")
            .accessibilityLabel("Copy transcript")

        case .paste:
            Button {
                guard let text = part.actionableText else { return }
                onPasteHistoryTranscript(text)
            } label: {
                historyActionLabel("Paste", systemImage: VoiceBarActionSymbol.paste, isEnabled: !disabled)
            }
            .disabled(disabled)
            .help(reason ?? "Paste")
            .accessibilityHint(reason ?? "")
            .accessibilityLabel("Paste transcript")

        case .retranscribe:
            Button {
                guard let audioPath = part.audioPath else { return }
                guard historyRetranscriptionAvailability()?.isEnabled != false else { return }
                onRetranscribeHistoryEntry(audioPath.path)
            } label: {
                historyActionLabel(
                    "Re-transcribe",
                    systemImage: "arrow.triangle.2.circlepath",
                    isEnabled: !disabled,
                    isSpinning: isRetranscribing
                )
            }
            .disabled(disabled)
            .help(reason ?? "Re-transcribe")
            .accessibilityHint(reason ?? "")
            .accessibilityLabel(
                isRetranscribing ? "Re-transcribing stored audio" : "Re-transcribe stored audio"
            )

        case .finder:
            Button {
                guard let audioPath = part.audioPath else { return }
                onRevealHistoryFile(audioPath)
            } label: {
                historyActionLabel("Open in Finder", systemImage: "folder", isEnabled: !disabled)
            }
            .disabled(disabled)
            .help(reason ?? "Open in Finder")
            .accessibilityHint(reason ?? "")
            .accessibilityLabel("Open stored audio in Finder")
        }
    }

    // MARK: - Dictionary Tab

    private var dictionaryTab: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                // The notch drawer's tab already says Dictionary, and it carries no explanatory prose (0510 N2).
                if notchEmbeddedTab == nil {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Dictionary").font(.title2.weight(.semibold))
                        Text("Used on every dictation").font(.subheadline).foregroundStyle(NotchInk.note)
                    }
                }
                // Reported 2026-11-11, video 299.8 s: search and Add term share one toolbar row.
                HStack(alignment: .center, spacing: 8) {
                    searchRow
                    NotchCapsuleButton(title: "Add term", palette: NotchPaneInk(colorScheme: colorScheme).palette,
                                      isEnabled: Self.addTermEnabled(loaded: hasLoadedDictionaryOnce),
                                      systemImage: "plus") {
                        termSheet = DictionaryTermEdit()
                    }
                    .fixedSize()
                    .help("Add a term to your dictionary")
                }
            }
            // In the drawer the search field and lists start on the tab bar's edge, like the Form cards (lane S).
            .padding(.horizontal, notchEmbeddedTab == nil ? 22 : 0)
            .padding(.top, notchEmbeddedTab == nil ? 19 : 8)
            .padding(.bottom, notchEmbeddedTab == nil ? 14 : 8)
            DictionaryHairline()
            ScrollViewReader { proxy in
                ScrollView {
                    let isSearching = !Self.dictionaryQuery(dictionarySearch).isEmpty
                    let personal = dictionaryDisplayIndex.entries(source: "personal", matching: dictionarySearch)
                    let included = dictionaryDisplayIndex.entries(source: "bundled", matching: dictionarySearch)
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if let query = DictionarySearchPresentation.addSuggestion(
                            search: dictionarySearch, loaded: hasLoadedDictionaryOnce,
                            personalMatches: personal.count, includedMatches: included.count
                        ) {
                            dictionaryNoMatches(query)
                        }
                        let yourTermsTitle = Self.dictionarySectionTitle(
                            "Your terms", count: dictionaryDisplayIndex.personalCount,
                            matches: isSearching ? personal.count : nil,
                            loaded: hasLoadedDictionaryOnce
                        )
                        // VB-12 item 7: while searching, a group with no matches is not drawn at all.
                        let showsYourTerms = !isSearching || !personal.isEmpty
                        if showsYourTerms {
                            SettingsDisclosureHeader(yourTermsTitle, isExpanded: $yourTermsExpanded,
                                                     glyphColumn: Self.dictionaryGlyphColumn)
                                .font(Self.dictionaryGroupFont)
                                .foregroundStyle(NotchInk.primary)
                                .help(yourTermsExpanded ? "Collapse your terms" : "Show your terms")
                        }
                        if yourTermsExpanded && showsYourTerms {
                            switch Self.dictionaryPlaceholder(
                                loaded: hasLoadedDictionaryOnce, personalIsEmpty: personal.isEmpty,
                                searching: isSearching
                            ) {
                            case .loading:
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    SettingsRowLabel(title: "Loading…", description: nil)
                                }
                                .padding(.leading, DictionaryListMetrics.textInset).padding(.vertical, 12)
                            case .empty:
                                SettingsRowLabel(title: "No terms yet",
                                                 description: "Add names, products, and other preferred spellings.")
                                    .padding(.leading, DictionaryListMetrics.textInset).padding(.vertical, 12)
                            case nil:
                                EmptyView()
                            }
                            dictionaryRows(personal.map { ($0.entry, $0.rowID) }, isEditable: true)
                        }
                        let includedHeader = Self.includedTermsHeader(
                            index: dictionaryDisplayIndex,
                            matches: isSearching ? included.count : nil,
                            loaded: hasLoadedDictionaryOnce
                        )
                        // Nothing to open while loading, or for a list the daemon reports empty (UXP-1).
                        if !isSearching || !included.isEmpty {
                            SettingsDisclosureHeader(
                                includedHeader.title, isExpanded: $includedTermsExpanded,
                                isEnabled: includedHeader.showsChevron, hint: "Built-in terms are read-only",
                                glyphColumn: Self.dictionaryGlyphColumn
                            ) {
                                includedTermsHeaderLabel(includedHeader)
                            }
                            .font(Self.dictionaryGroupFont)
                            .foregroundStyle(NotchInk.primary)
                            .help(includedTermsExpanded ? "Collapse included terms" : "Show included terms")
                            .padding(.top, showsYourTerms ? 18 : 0)
                            if includedHeader.showsChevron, includedTermsExpanded, !isSearching {
                                includedTermsSummary(expanded: includedTermsExpanded)
                            }
                            if includedTermsExpanded {
                                dictionaryRows(included.map { ($0.entry, $0.rowID) }, isEditable: false)
                            }
                        }
                    }
                    .padding(notchEmbeddedTab == nil ? EdgeInsets(top: 18, leading: 18, bottom: 18, trailing: 18)
                             : EdgeInsets(top: NotchSettingsDrawerPresentation.scrollEdgeFade + 2, leading: 0,
                                          bottom: DictionaryListMetrics.bottomFade + 4, trailing: 0))
                }
                // In the drawer, rows fade out under the toolbar instead of being cut through (lane S PR 3), and
                // fade into the drawer's bottom edge above the grip instead of being cut there (VB-4).
                .modifier(NotchScrollEdgeFade(isActive: notchEmbeddedTab != nil,
                                              bottom: DictionaryListMetrics.bottomFade))
                // GO-1126 W1: the rows span the toolbar's width, centred in the drawer (no legacy scroller gutter).
                .scrollIndicators(notchEmbeddedTab != nil ? .never : .automatic)
                .background { if notchEmbeddedTab != nil { NotchOverlayScroller() } }
                // The list takes key focus like a macOS table: arrows move the selection, Delete/Backspace removes
                // the selected term of your own (with Undo). The search field keeps its own text editing.
                .focusable()
                .focused($focusedEditorField, equals: .list)
                .focusEffectDisabled()
                .onMoveCommand { direction in
                    let offset = direction == .up ? -1 : direction == .down ? 1 : 0
                    guard offset != 0 else { return }
                    listFocus.userWorkedList()
                    selectedTermRowID = DictionaryDeletion.selection(
                        movingFrom: selectedTermRowID, by: offset, in: visibleTermRowIDs
                    )
                    if let rowID = selectedTermRowID { proxy.scrollTo(rowID) }
                }
                .onDeleteCommand { deleteSelectedTerm() }
                .onChange(of: focusedEditorField) { reportListFocus() }
                // Review round 2: another window coming forward ends the user's hold on the list.
                .background { HostWindowResignKeyObserver { listFocus.windowResignedKey() } }
                .onChange(of: focusedTermAction) { reportListFocus() }
                .onChange(of: pendingScrollRowID) { _, rowID in
                    guard let rowID else { return }
                    // The saved row lands in the list on the same update; scroll once it has been laid out.
                    DispatchQueue.main.async {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.25)) {
                            proxy.scrollTo(rowID, anchor: .center)
                        }
                        pendingScrollRowID = nil
                    }
                }
            }
            if let removal = termRemoval {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Delete term?").font(.system(size: 13, weight: .semibold)).foregroundStyle(NotchInk.primary)
                    Text("Remove “\(removal.canonical)” from your dictionary?")
                        .font(SettingsRowLabel.descriptionFont).foregroundStyle(NotchInk.note)
                    HStack(spacing: 6) {
                        Spacer()
                        let removalInk = NotchPaneInk(colorScheme: colorScheme)
                        NotchCapsuleButton(title: "Cancel", palette: removalInk.palette) { cancelTermRemoval() }
                            .keyboardShortcut(.cancelAction)
                            .focusable(interactions: .edit)
                            .focused($removalCancelFocused)
                            .onKeyPress(.space) { cancelTermRemoval(); return .handled }
                        // Destructive: the palette's errorText on the prominent capsule, never system red on glass.
                        NotchCapsuleButton(title: "Delete", palette: removalInk.palette, prominent: true,
                                          ink: removalInk.error) {
                            confirmTermRemoval()
                        }
                        .focusable(interactions: .edit)
                        .onKeyPress(.space) { confirmTermRemoval(); return .handled }
                        .accessibilityHint("Removes the term from your dictionary")
                    }
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(NotchInk.bar)
                .overlay(alignment: .top) { DictionaryHairline() }
                .onAppear {
                    removalCancelFocused = true
                    if notchEmbeddedTab != nil {
                        NotchEscapeOwnership.shared.claim(removalEscapeClaim) { cancelTermRemoval() }
                    }
                }
                .onDisappear {
                    removalCancelFocused = false
                    NotchEscapeOwnership.shared.release(removalEscapeClaim)
                }
                .onExitCommand { cancelTermRemoval() }
                .accessibilityIdentifier("dictionary-delete-confirmation")
            }
            if let pendingDeletion {
                dictionaryUndoBar(pendingDeletion)
                    .transition(reduceMotion
                        ? AnyTransition.opacity
                        : AnyTransition.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .animation(reduceMotion ? .easeOut(duration: 0.15) : .easeOut(duration: 0.2), value: pendingDeletion)
        .task(id: pendingDeletion?.deadline) {
            guard let deadline = pendingDeletion?.deadline else { return }
            let delay = deadline.timeIntervalSince(deletionNow())
            if delay > 0 { try? await deletionSleep(delay) }
            guard !Task.isCancelled else { return }
            DictionaryDeletion.commitIfExpired(now: deletionNow(), pending: &pendingDeletion, commit: commitDeletion)
        }
        .modifier(DictionaryTermEditorPresentation(edit: $termSheet, inDrawer: notchEmbeddedTab != nil) { edit in
            DictionaryAddSheetView(edit: edit, existingEntries: localEntries, onSave: { saved in
                saveTermSheet(saved)
            }, onCancel: { termSheet = nil })
        })
        .onChange(of: dictionarySearch) { _, search in
            if !Self.dictionaryQuery(search).isEmpty {
                if groupsBeforeSearch == nil {
                    groupsBeforeSearch = DictionaryGroupExpansion(your: yourTermsExpanded, included: includedTermsExpanded)
                }
                yourTermsExpanded = true
                includedTermsExpanded = true
            } else {
                restoreDictionaryGroupsAfterSearch()
            }
        }
        .onChange(of: termSheet) { _, sheet in
            // A save could re-add the very term waiting for its Undo window; send that removal first.
            if sheet != nil { DictionaryDeletion.commitNow(pending: &pendingDeletion, commit: commitDeletion) }
            // The editor covers the list in the drawer without disabling it: drop search/list focus so keys cannot
            // reach the hidden search field (#968 CodeRabbit).
            if sheet != nil { focusedEditorField = nil }
        }
        .onAppear {
            resetDictionaryEditors()
        }
        .onDisappear {
            termRemoval = nil
            DictionaryDeletion.commitNow(pending: &pendingDeletion, commit: commitDeletion)
        }
        .onChange(of: hasPendingDictionaryEdit) { _, pending in
            if !pending, dictionaryReloadGate.editEnded() { loadDictionaryPreview() }
        }
        .onChange(of: localEntries) { _, entries in
            let bundled = dictionaryDisplayIndex.sortedEntries.filter { !$0.isPersonal }
            dictionaryDisplayIndex = STTDictionaryDisplayIndex(
                entries: bundled + entries.map { STTDictionaryDisplayEntry(source: "personal", entry: $0) },
                bundledRowsKnown: dictionaryDisplayIndex.bundledRowsKnown
            )
        }
    }

    private func includedTermsHeaderLabel(_ header: IncludedTermsHeader) -> some View {
        Text(header.title)
    }

    /// Included terms use the same counted header and rows as Your terms. No second chip layout while closed.
    private func includedTermsSummary(expanded: Bool) -> some View {
        Text(DictionarySearchPresentation.includedExplanation)
            .font(SettingsRowLabel.descriptionFont)
            .foregroundStyle(NotchInk.note)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 6).padding(.vertical, 8)
    }

    private func dictionaryNoMatches(_ query: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("No terms match \u{201C}\(query)\u{201D}.")
                .font(SettingsRowLabel.titleFont)
                .foregroundStyle(NotchInk.primary)
                .lineLimit(2)
            Button {
                termSheet = DictionaryTermEdit(correct: query)
            } label: {
                Label(DictionarySearchPresentation.addSuggestionTitle(query), systemImage: "plus")
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .help(DictionarySearchPresentation.addSuggestionTitle(query))
            .accessibilityIdentifier("dictionary-add-search-query")
        }
        .padding(.horizontal, 6)
        .padding(.bottom, 14)
    }

    private func dictionaryUndoBar(_ deletion: DictionaryPendingDeletion) -> some View {
        HStack(spacing: 12) {
            Text(DictionaryDeletion.undoMessage(deletion))
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 8)
            Button("Undo") { undoDeletion() }
                .keyboardShortcut(focusedEditorField == .search ? nil : KeyboardShortcut("z", modifiers: .command))
                .accessibilityHint("Puts the term back")
        }
        .font(.callout)
        .foregroundStyle(NotchInk.primary)
        .padding(.horizontal, 22)
        .padding(.vertical, 10)
        .background(NotchInk.bar)
        .overlay(alignment: .top) { DictionaryHairline() }
        .accessibilityElement(children: .contain)
    }

    private var searchRow: some View {
        HStack(spacing: DictionaryListMetrics.glyphSpacing) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(NotchInk.note)
                .frame(width: DictionaryListMetrics.glyphColumn)
            // The search is a plain TextField: normal macOS editing, Edit menu ⌘V, and P1's paste integration reach it
            // through `focusedEditorField == .search`. No paste path of its own.
            // Track D: the placeholder reads at the rows' note tier (drawn by dictionaryTextField, see its note).
            TextField("", text: $dictionarySearch)
                .dictionaryTextField(placeholder: "Search terms and variants", isEmpty: dictionarySearch == "")
                .focused($focusedEditorField, equals: .search)
                .onExitCommand { dictionarySearch = "" }
                .accessibilityLabel("Search your dictionary")
                .accessibilityIdentifier(DictionarySearchPresentation.searchFieldIdentifier)
            // QA-27: the same clear (X) the History search has. It follows the raw field, not the trimmed query:
            // a lone space is not a search, but it is still text the X should clear.
            if dictionarySearch != "" {
                SettingsIconButton(spec: .clearSearch, layoutInset: 5) {
                    dictionarySearch = ""
                    focusedEditorField = .search
                }
                .foregroundStyle(NotchInk.note)
            }
        }
        .dictionaryFieldContainer()
        .contentShape(Rectangle())
        .onTapGesture {
            focusedEditorField = .search
        }
    }

    private func dictionaryEntryCard(
        _ entry: STTDictionaryEntry,
        rowID: String,
        isEditable: Bool = true
    ) -> some View {
        let highlight = rowHighlight(rowID)
        return dictionaryEntryHeader(entry, rowID: rowID, isEditable: isEditable)
            .padding(.vertical, DictionaryListMetrics.bandPadding)
            .padding(.leading, DictionaryListMetrics.textInset)
            .padding(.trailing, DictionaryListMetrics.rowTrailing)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(flashingTermRowID == rowID ? AnyShapeStyle(NotchInk.flash) : highlight.fill)
            )
            .animation(reduceMotion ? nil : .easeOut(duration: 0.6), value: flashingTermRowID)
            .contentShape(Rectangle())
            .onHover { inside in
                if inside { hoveredTermRowID = rowID } else if hoveredTermRowID == rowID { hoveredTermRowID = nil }
            }
            .onTapGesture(count: 2) {
                if isEditable { termSheet = DictionaryTermEdit(original: entry) }
            }
            .onTapGesture {
                selectedTermRowID = rowID
                focusedEditorField = .list
                listFocus.userWorkedList()
            }
            .accessibilityAddTraits(selectedTermRowID == rowID ? .isSelected : [])
    }

    /// Reports where focus is now to `listFocus`, one run-loop turn later: SwiftUI can deliver a move between two
    /// stops as two changes, and the intermediate "nowhere" must not end the user's hold on the list.
    private func reportListFocus() {
        DispatchQueue.main.async {
            let stop: DictionaryListFocus.Stop = focusedEditorField == .list ? .list
                : focusedTermAction != nil ? .action : .elsewhere
            listFocus.focusMoved(to: stop)
        }
    }

    /// VB-3: the band a row draws now. A selection made earlier stays selected for the arrow keys and Delete, but
    /// it only shows while the list or one of its row actions has focus.
    private func rowHighlight(_ rowID: String) -> DictionaryRowHighlight {
        DictionaryRowHighlight(selected: selectedTermRowID == rowID,
                               listFocused: listFocus.showsSelection,
                               hovered: hoveredTermRowID == rowID)
    }

    /// VB-4: rows with a divider between neighbours only, never after the last row, and none on either edge of a
    /// highlighted band. A hidden divider keeps its point so the row pitch never moves.
    private func dictionaryRows(_ rows: [(entry: STTDictionaryEntry, rowID: String)], isEditable: Bool) -> some View {
        ForEach(Array(rows.enumerated()), id: \.element.rowID) { index, row in
            dictionaryEntryCard(row.entry, rowID: row.rowID, isEditable: isEditable)
                .id(row.rowID)
            if index < rows.count - 1 {
                let hidden = rowHighlight(row.rowID).hidesNeighbouringDividers
                    || rowHighlight(rows[index + 1].rowID).hidesNeighbouringDividers
                DictionaryHairline().opacity(hidden ? 0 : 1)
            }
        }
    }

    /// The group chevrons sit in the search glyph's column, so group titles start on the query's text edge.
    static let dictionaryGlyphColumn = SettingsDisclosureGlyphColumn(
        leading: DictionaryListMetrics.glyphLeading, width: DictionaryListMetrics.glyphColumn,
        spacing: DictionaryListMetrics.glyphSpacing
    )

    /// A term's misheard spellings, as the row's description, only when it has some.
    static func variantSummary(_ variants: [String]) -> String {
        "Also heard as " + variants.joined(separator: ", ")
    }

    /// Group headers ("Your terms", "Included terms") in the section-header role (lane S DESIGN.md §6).
    static let dictionaryGroupFont = Font.system(size: 13, weight: .semibold)

    /// Keep the canonical spelling and first variant complete, wrapping at narrow widths. Editing and
    /// accessibility retain every variant, including fragments, without modifying the dictionary data.
    static func dictionaryTermLine(_ entry: STTDictionaryEntry) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            ClippingAwareText(text: entry.canonical, font: SettingsRowLabel.titleFont, lineLimit: nil)
                .alignmentGuide(.settingsTitleCapCentre) { $0[.firstTextBaseline] - SettingsRowLabel.titleNSFont.capHeight / 2 }
                .foregroundStyle(NotchInk.primary).layoutPriority(1)
            // Track D: the first misheard spelling in note ink with no "also heard as" prose (the hint, tooltip and
            // edit sheet still say it); the overflow count stays, quieter again.
            if let first = entry.variants.first {
                ClippingAwareText(text: first, font: SettingsRowLabel.descriptionFont, lineLimit: nil)
                    .foregroundStyle(NotchInk.note)
                if entry.variants.count > 1 {
                    Text("\(entry.variants.count - 1) more").font(SettingsRowLabel.descriptionFont)
                        .foregroundStyle(NotchInk.note).fixedSize()
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(entry.canonical)
        .accessibilityHint(entry.variants.isEmpty ? "" : variantSummary(entry.variants))
        .help(entry.variants.isEmpty ? entry.canonical : "\(entry.canonical). \(variantSummary(entry.variants))")
    }

    private func dictionaryEntryHeader(
        _ entry: STTDictionaryEntry,
        rowID: String,
        isEditable: Bool
    ) -> some View {
        let isSelected = selectedTermRowID == rowID
        let label = Self.dictionaryTermLine(entry)
            .frame(minWidth: SettingsRowLabel.textMinWidth, maxWidth: .infinity, alignment: .leading)
        return DictionaryRowLayout {
            label
            HStack(spacing: 2) {
                if isEditable {
                    Button { termSheet = DictionaryTermEdit(original: entry) } label: {
                        // The pencil's ink sits low in its own box (a full point lower on macOS 26 than on 27), so
                        // it is lifted one point to meet the title's capital centre; the ellipsis already does.
                        Image(systemName: "pencil")
                            .offset(y: DictionaryCardLayout.pencilOpticalLift)
                            .frame(width: DictionaryCardLayout.actionTarget, height: DictionaryCardLayout.actionTarget)
                    }
                    .buttonStyle(.borderless)
                    .foregroundStyle(NotchInk.note)
                    .focusable(isSelected, interactions: .edit)
                    // Both action stops report focus, so moving list → pencil → ellipsis keeps the row's band.
                    .focused($focusedTermAction, equals: "edit:" + rowID)
                    .onKeyPress(.space) {
                        guard isSelected else { return .ignored }
                        termSheet = DictionaryTermEdit(original: entry)
                        return .handled
                    }
                    .help("Edit term")
                    .accessibilityLabel("Edit term \(entry.canonical)")
                }
                // Only the selected row contributes action stops. Delete stays behind this menu and confirmation.
                Menu {
                    SettingsCopyButton(text: entry.canonical, label: "term \(entry.canonical)", showsTitle: true)
                    if isEditable {
                        Divider()
                        Button("Delete…", role: .destructive) { requestTermRemoval(entry.canonical, rowID: rowID) }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .frame(width: DictionaryCardLayout.actionTarget, height: DictionaryCardLayout.actionTarget)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .foregroundStyle(NotchInk.note)
                .fixedSize()
                .focusable(isSelected, interactions: .edit)
                .focused($focusedTermAction, equals: rowID)
                .accessibilityLabel("Actions for term \(entry.canonical)")
                .help(isEditable ? "Copy or delete term" : "Copy included term")
            }
            .fixedSize()
        }
        .frame(minHeight: DictionaryCardLayout.headerHeight)
    }

    private func confirmTermRemoval() {
        guard let removal = termRemoval else { return }
        termRemoval = nil
        deleteTerm(removal.canonical, rowID: removal.rowID)
    }

    /// The user kept the term: give the list back with its band, as a confirmed delete does (Bugbot on #1023). The
    /// confirmation held focus, so without this the kept row would sit unmarked and keys might land nowhere.
    private func cancelTermRemoval() {
        guard termRemoval != nil else { return }
        termRemoval = nil
        if focusedEditorField != .search {
            focusedEditorField = .list
            listFocus.returnedToListAfterCancel()
        }
    }

    private func requestTermRemoval(_ canonical: String, rowID: String) {
        guard termRemoval == nil else { return }
        termRemoval = TermRemoval(canonical: canonical, rowID: rowID)
    }

    /// The rows arrow keys move through, in display order.
    private var visibleTermRowIDs: [String] {
        var rows: [String] = []
        if yourTermsExpanded {
            rows += dictionaryDisplayIndex.entries(source: "personal", matching: dictionarySearch).map(\.rowID)
        }
        if includedTermsExpanded {
            rows += dictionaryDisplayIndex.entries(source: "bundled", matching: dictionarySearch).map(\.rowID)
        }
        return rows
    }

    /// Delete/Backspace: only a selected term of your own; an included row has nothing to delete.
    private func deleteSelectedTerm() {
        // Only the Delete key reaches this: the user is working the list.
        listFocus.userWorkedList()
        guard let rowID = selectedTermRowID,
              let row = dictionaryDisplayIndex.entries(source: "personal", matching: dictionarySearch)
                  .first(where: { $0.rowID == rowID })
        else { return }
        requestTermRemoval(row.entry.canonical, rowID: rowID)
    }

    private func deleteTerm(_ canonical: String, rowID: String) {
        let rows = dictionaryDisplayIndex.entries(source: "personal", matching: dictionarySearch).map(\.rowID)
        let nextSelection = DictionaryDeletion.selection(afterRemoving: rowID, from: rows)
        guard DictionaryDeletion.begin(
            canonical, localEntries: &localEntries, pending: &pendingDeletion, now: deletionNow(), commit: commitDeletion
        ) != nil else { return }
        if selectedTermRowID == rowID { selectedTermRowID = nextSelection }
        if hoveredTermRowID == rowID { hoveredTermRowID = nil }
        // Keep keyboard focus in the list so the next Delete or ⌘Z lands where the user is.
        if focusedEditorField != .search {
            focusedEditorField = .list
            listFocus.returnedToListAfterDelete()
        }
    }

    private func undoDeletion() {
        guard let entry = DictionaryDeletion.undo(localEntries: &localEntries, pending: &pendingDeletion, now: deletionNow())
        else { return }
        selectedTermRowID = STTDictionaryDisplayEntry(source: "personal", entry: entry).rowID
        pendingScrollRowID = selectedTermRowID
    }

    /// The removal reaches the daemon only here, when the Undo window has closed.
    private func commitDeletion(_ entry: STTDictionaryEntry) {
        onRemovePromptTerm(entry.canonical)
        dictionaryReloadGate.mutationSent()
    }

    // MARK: - Helpers

    private func requestHistoryReload(
        scrollProxy: ScrollViewProxy? = nil,
        debounce: Bool = false,
        scrollToLatest shouldScrollToLatest: Bool = true,
        animated: Bool = true
    ) {
        let limit = historyLoadedEntryLimit
        loadHistory(
            limit: limit,
            scrollProxy: scrollProxy,
            debounce: debounce,
            scrollToLatest: shouldScrollToLatest,
            animated: animated
        )
    }

    private func loadOlderHistory() {
        let nextLimit = historyLoadedEntryLimit + Self.historyPageSize
        historyLoadedEntryLimit = nextLimit
        loadHistory(limit: nextLimit, scrollToLatest: false)
    }

    private func loadHistory(
        limit: Int,
        scrollProxy: ScrollViewProxy? = nil,
        debounce: Bool = false,
        scrollToLatest shouldScrollToLatest: Bool = true,
        animated: Bool = true
    ) {
        let generation = historyLoadFence.begin()
        let search = SettingsHistorySearch(historySearch)
        let pageLoader = historyPage
        let searchLoader = historySearchPage
        let loader: @Sendable (Int) async -> SettingsHistoryPage
        if search.isActive {
            let query = search.query
            loader = { limit in await searchLoader(limit, query) }
        } else {
            loader = pageLoader
        }
        isHistoryLoading = true
        historyRefreshTask?.cancel()
        historyRefreshTask = Task.detached(priority: .utility) {
            if debounce {
                try? await Task.sleep(for: .milliseconds(300))
            }
            guard !Task.isCancelled else { return }
            let page = await loader(limit)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard historyLoadFence.accepts(generation), !Task.isCancelled else { return }
                historyChangesDuringLoad.publish(page, applyPage: applyHistoryPage, applyChange: applyHistoryChange)
                isHistoryLoading = false
                prefetchAskHistoryIfNeeded()
                if shouldScrollToLatest, let scrollProxy {
                    scrollToLatest(scrollProxy, animated: animated)
                }
            }
        }
    }

    private func applyHistoryPage(_ page: SettingsHistoryPage) {
        historyDayGroups = Self.newestFirstHistoryGroups(page.groups)
        historyMemory.applyPage(historyDayGroups.flatMap(\.entries).map(\.id))
        historyLoadedEntryCount = page.loadedEntryCount
        historyHasMore = page.hasMore
    }

    private func applyHistoryChange(_ change: SettingsHistoryArchiveChange) {
        let current = SettingsHistoryPage(groups: historyDayGroups, hasMore: historyHasMore)
        let updated = change.applying(to: current, matching: historySearch)
        guard updated != current else { return }
        historyDayGroups = updated.groups
        historyLoadedEntryCount = updated.loadedEntryCount
        historyLoadedEntryLimit = max(historyLoadedEntryLimit, updated.loadedEntryCount)
        // Keep the selection unless this row stopped matching the active search (then the newest row).
        historyMemory.applyPage(updated.groups.flatMap(\.entries).map(\.id))
    }

    private func applyAskHistoryChange(_ change: SettingsHistoryArchiveChange) {
        let current = SettingsAskHistoryPage(groups: askHistoryDayGroups, hasMore: askHistoryHasMore)
        let updated = change.applying(to: current, matching: askHistorySearch)
        guard updated != current else { return }
        askHistoryDayGroups = updated.groups
        askHistoryLoadedEntryCount = updated.loadedEntryCount
        askHistoryLoadedEntryLimit = max(askHistoryLoadedEntryLimit, updated.loadedEntryCount)
    }

    /// Cancels both in-flight archive loads and clears their loading flags.
    ///
    /// AIDEV-NOTE: The flag must be cleared with the cancel. A scope reopens without reloading when
    /// it already has entries, so a stranded `true` leaves the spinner up and "Load older" disabled
    /// for the rest of the session.
    private func cancelHistoryLoads() {
        historyRefreshTask?.cancel()
        historyRefreshTask = nil
        historyLoadFence.cancel()
        isHistoryLoading = false
        _ = historyChangesDuringLoad.takePending()
        askHistoryRefreshTask?.cancel()
        askHistoryRefreshTask = nil
        askHistoryLoadFence.cancel()
        isAskHistoryLoading = false
        _ = askChangesDuringLoad.takePending()
        searchPrewarmTask?.cancel()
        searchPrewarmTask = nil
    }

    /// #153 review MUST-FIX 2: the first switch to Ask walked that scope cold (~2.5x the Dictations page,
    /// 304.7 ms on an 11k archive). Once the Dictations page has landed, load the Ask page in the background so
    /// the switch finds the index warm.
    ///
    /// AIDEV-NOTE: This runs from the Dictations load's completion on purpose. Started alongside it, the two
    /// detached loads race for the index actor and the prefetch can delay the page the user is looking at.
    /// A switch while it is in flight cancels it, and the walk keeps what it already decoded.
    private func prefetchAskHistoryIfNeeded() {
        guard !hasPrefetchedAskHistory, askHistoryDayGroups.isEmpty, !isAskHistoryLoading else { return }
        hasPrefetchedAskHistory = true
        requestAskHistoryReload(scrollToLatest: false)
    }

    /// Lead add-on: the first search of a Settings session read ~11k text files (2.3–3.2 s). Once the Ask page
    /// has landed (after the Dictations page and its prefetch), warm the search text in the background so a search
    /// typed a couple of seconds later is served from memory.
    ///
    /// AIDEV-NOTE: Background priority, and the index yields between chunks, so it never delays a page the user
    /// asked for. `cancelHistoryLoads()` cancels it when History goes away; closing Settings drops this view and
    /// releases the index, which also stops a prewarm mid-walk.
    private func startSearchPrewarmIfNeeded() {
        guard searchPrewarmTask == nil else { return }
        let prewarm = searchPrewarm
        searchPrewarmTask = Task.detached(priority: .background) {
            await prewarm()
        }
    }

    private func requestAskHistoryReload(
        scrollProxy: ScrollViewProxy? = nil,
        debounce: Bool = false,
        scrollToLatest shouldScrollToLatest: Bool = true,
        animated: Bool = true
    ) {
        loadAskHistory(
            limit: askHistoryLoadedEntryLimit,
            scrollProxy: scrollProxy,
            debounce: debounce,
            scrollToLatest: shouldScrollToLatest,
            animated: animated
        )
    }

    private func loadOlderAskHistory() {
        let nextLimit = askHistoryLoadedEntryLimit + Self.historyPageSize
        askHistoryLoadedEntryLimit = nextLimit
        loadAskHistory(limit: nextLimit, scrollToLatest: false)
    }

    private func loadAskHistory(
        limit: Int,
        scrollProxy: ScrollViewProxy? = nil,
        debounce: Bool = false,
        scrollToLatest shouldScrollToLatest: Bool = true,
        animated: Bool = true
    ) {
        let generation = askHistoryLoadFence.begin()
        let search = SettingsHistorySearch(askHistorySearch)
        let pageLoader = askHistoryPage
        let searchLoader = askHistorySearchPage
        let loader: @Sendable (Int) async -> SettingsAskHistoryPage
        if search.isActive {
            let query = search.query
            loader = { limit in await searchLoader(limit, query) }
        } else {
            loader = pageLoader
        }
        isAskHistoryLoading = true
        askHistoryRefreshTask?.cancel()
        askHistoryRefreshTask = Task.detached(priority: .utility) {
            if debounce {
                try? await Task.sleep(for: .milliseconds(300))
            }
            guard !Task.isCancelled else { return }
            let page = await loader(limit)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard askHistoryLoadFence.accepts(generation), !Task.isCancelled else { return }
                askChangesDuringLoad.publish(page, applyPage: applyAskHistoryPage, applyChange: applyAskHistoryChange)
                isAskHistoryLoading = false
                startSearchPrewarmIfNeeded()
                if shouldScrollToLatest, let scrollProxy {
                    scrollToLatestAsk(scrollProxy, animated: animated)
                }
            }
        }
    }

    private func applyAskHistoryPage(_ page: SettingsAskHistoryPage) {
        askHistoryDayGroups = page.groups
        askHistoryLoadedEntryCount = page.loadedEntryCount
        askHistoryHasMore = page.hasMore
    }

    private func scrollToLatestAsk(_ proxy: ScrollViewProxy, animated: Bool = true) {
        guard !askHistoryDayGroups.isEmpty else { return }
        DispatchQueue.main.async {
            if animated {
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo(latestAskHistoryAnchorID, anchor: .top)
                }
            } else {
                proxy.scrollTo(latestAskHistoryAnchorID, anchor: .top)
            }
        }
    }

    private func scrollToLatest(_ proxy: ScrollViewProxy, animated: Bool = true) {
        guard !historyDayGroups.isEmpty else { return }
        DispatchQueue.main.async {
            if animated {
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo(latestHistoryAnchorID, anchor: .top)
                }
            } else {
                proxy.scrollTo(latestHistoryAnchorID, anchor: .top)
            }
        }
    }

    private static func newestFirstHistoryGroups(
        _ groups: [SettingsHistoryDayGroup]
    ) -> [SettingsHistoryDayGroup] {
        groups
            .sorted { lhs, rhs in
                if lhs.date == rhs.date {
                    return lhs.dayKey > rhs.dayKey
                }
                return lhs.date > rhs.date
            }
            .map { group in
                SettingsHistoryDayGroup(
                    dayKey: group.dayKey,
                    date: group.date,
                    entries: group.entries.sorted { lhs, rhs in
                        if lhs.createdAt == rhs.createdAt {
                            return lhs.recordingID > rhs.recordingID
                        }
                        return lhs.createdAt > rhs.createdAt
                    }
                )
            }
    }

    private static func limitHistoryGroups(
        _ groups: [SettingsHistoryDayGroup],
        to limit: Int
    ) -> [SettingsHistoryDayGroup] {
        var remaining = max(0, limit)
        var limitedGroups: [SettingsHistoryDayGroup] = []
        for group in newestFirstHistoryGroups(groups) where remaining > 0 {
            let entries = Array(group.entries.prefix(remaining))
            guard !entries.isEmpty else { continue }
            limitedGroups.append(SettingsHistoryDayGroup(
                dayKey: group.dayKey,
                date: group.date,
                entries: entries
            ))
            remaining -= entries.count
        }
        return limitedGroups
    }

    var showsHotkeyListenerRestart: Bool {
        HotkeyListenerRestartLine.showsRestart(listenerActive: hotkeyEnabled)
    }

    var permissionRowModels: [SetupPermissionRow] {
        // The wizard's rows (F3 step 1): a never-asked microphone offers "Allow…", a denied one "Open".
        SetupPermissionsStep(snapshot: SetupPermissionSnapshot(
            microphone: microphoneAuthorization(),
            accessibilityGranted: !missingPermissions.contains(.accessibility),
            inputMonitoringGranted: !missingPermissions.contains(.inputMonitoring),
            hotkeyListenerActive: hotkeyEnabled
        )).rows
    }

    private func runRelaySetup() {
        guard !relaySetupRunning else { return }
        relaySetupRunning = true
        let action: SettingsRelaySetupFeedback.Action = isHotkeyRemapActive() ? .reinstall : .setUp
        relaySetupFeedback = (action, nil)
        onRunRelaySetup { result in
            relaySetupFeedback = (action, result)
            relaySetupRunning = false
        }
    }

    struct DictionaryFocus: Equatable {
        let rowID: String
        let clearsSearch: Bool
    }

    /// Where the list goes after a save (UI pass #18): the saved term's row, and the search cleared if it
    /// would hide that term.
    /// The one trimmed search every Dictionary check uses; matching already trims (#148 Macroscope).
    static func dictionaryQuery(_ search: String) -> String {
        search.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func dictionaryFocus(afterSaving canonical: String, variants: [String] = [],
                                search: String) -> DictionaryFocus {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return DictionaryFocus(
            rowID: STTDictionaryDisplayEntry(
                source: "personal",
                entry: STTDictionaryEntry(canonical: canonical, variants: [])
            ).rowID,
            // The list matches misheard spellings too, so a search that still shows the term through one is kept.
            clearsSearch: !query.isEmpty && !([canonical] + variants).contains {
                $0.localizedCaseInsensitiveContains(query)
            }
        )
    }

    /// Fold-3 review S2: a load that finishes while an edit is open must not overwrite the list, and must not be
    /// lost either. It is remembered and re-run when the edit ends.
    struct DictionaryReloadGate: Equatable {
        private(set) var reloadWhenEditEnds = false

        /// True when the finished load may be applied now.
        mutating func loadFinished(duringEdit: Bool) -> Bool {
            reloadWhenEditEnds = duringEdit
            return !duringEdit
        }

        /// A save or delete went to the daemon as the edit ended: its revision bump reloads with fresh data, so a
        /// deferred load must not run first and briefly undo the edit (#151 CodeRabbit).
        mutating func mutationSent() {
            reloadWhenEditEnds = false
        }

        /// True (once) when a deferred reload must run now that the edit ended.
        mutating func editEnded() -> Bool {
            defer { reloadWhenEditEnds = false }
            return reloadWhenEditEnds
        }
    }

    private var hasPendingDictionaryEdit: Bool {
        termSheet != nil || pendingDeletion != nil
    }

    /// Arriving on the tab never finds an editor already open (UI pass #17: the first row was).
    private func resetDictionaryEditors() {
        termSheet = initialTermSheet
        termRemoval = nil
        removalCancelFocused = false
    }

    private func restoreDictionaryGroupsAfterSearch() {
        guard let previous = groupsBeforeSearch else { return }
        yourTermsExpanded = previous.your
        includedTermsExpanded = previous.included
        groupsBeforeSearch = nil
    }

    private func saveTermSheet(_ edit: DictionaryTermEdit) {
        guard edit.variantWarning(in: localEntries) == nil else { return }
        let entriesBefore = localEntries
        let saved = SettingsDictionaryMutations.apply(
            edit,
            localEntries: &localEntries,
            onAddPromptTerm: onAddPromptTerm,
            onRemovePromptTerm: onRemovePromptTerm,
            onAddVocabularyAlias: onAddVocabularyAlias,
            onRemoveVocabularyAlias: onRemoveVocabularyAlias
        )
        if localEntries != entriesBefore { dictionaryReloadGate.mutationSent() }
        termSheet = nil
        guard let saved else { return }
        let savedVariants = localEntries.first { $0.canonical == saved }?.variants ?? []
        let focus = Self.dictionaryFocus(afterSaving: saved, variants: savedVariants, search: dictionarySearch)
        if focus.clearsSearch {
            restoreDictionaryGroupsAfterSearch()
            dictionarySearch = ""
        }
        yourTermsExpanded = true
        selectedTermRowID = focus.rowID
        flashingTermRowID = focus.rowID
        pendingScrollRowID = focus.rowID
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
            if flashingTermRowID == focus.rowID { flashingTermRowID = nil }
        }
    }

    private func loadDictionaryPreview() {
        guard !dictionaryLoading else {
            dictionaryReloadQueued = true
            return
        }
        dictionaryLoading = true
        let provider = vocabularyPreview
        Task {
            let (preview, index) = await Task.detached(priority: .userInitiated) {
                let preview = provider()
                let index = STTDictionaryDisplayIndex(preview: preview)
                return (preview, index)
            }.value
            dictionaryLoading = false
            if dictionaryReloadQueued {
                dictionaryReloadQueued = false
                loadDictionaryPreview()
                return
            }
            guard dictionaryReloadGate.loadFinished(duringEdit: hasPendingDictionaryEdit) else { return }
            localEntries = preview.entries
            dictionaryDisplayIndex = index
            hasLoadedDictionaryOnce = true
        }
    }

    /// #201 r1: Add term waits for the first dictionary load. Until then the sheet would get no entries, and a load
    /// that lands while it is open is deferred, so it could not recognise a term that is already there.
    static func addTermEnabled(loaded: Bool) -> Bool {
        loaded
    }

    enum DictionaryPlaceholder: Equatable {
        case loading
        case empty
    }

    /// What stands in for "Your terms" rows: nothing while there are rows or a search, a quiet "Loading…" before
    /// the first async load lands (never a false "No terms yet"), and the empty state only once it has.
    static func dictionaryPlaceholder(loaded: Bool, personalIsEmpty: Bool, searching: Bool) -> DictionaryPlaceholder? {
        guard personalIsEmpty, !searching else { return nil }
        return loaded ? .empty : .loading
    }

    struct IncludedTermsHeader: Equatable {
        let title: String
        let isLoading: Bool
        let showsChevron: Bool
    }

    /// UXP-1: until the daemon's bundled rows arrive the count is unknown, not zero ("Loading…", nothing to open);
    /// a list the daemon reports empty has nothing to open either, so neither shows a chevron.
    static func includedTermsHeader(index: STTDictionaryDisplayIndex, matches: Int?,
                                    loaded: Bool) -> IncludedTermsHeader {
        guard loaded, index.bundledRowsKnown else {
            return IncludedTermsHeader(title: "Included terms", isLoading: true, showsChevron: false)
        }
        return IncludedTermsHeader(
            title: dictionarySectionTitle("Included terms", count: index.includedCount, matches: matches, loaded: true),
            isLoading: false,
            showsChevron: index.includedCount > 0
        )
    }

    static func dictionarySectionTitle(_ title: String, count: Int, matches: Int? = nil, loaded: Bool) -> String {
        guard loaded else { return title }
        guard let matches else { return "\(title) (\(count))" }
        return "\(title) (\(matches) of \(count))"
    }
}

/// The one Add/Edit term editor. In the window it is a sheet (Etan's 2.2.24 review #3). In the notch drawer it covers
/// the drawer's pane instead: a sheet on the notch panel would count as a modal (NotchModalObserver) and close the very
/// drawer it belongs to.
/// The cover owns Esc while it shows (0510 review F2): Esc cancels it and returns to Dictionary, the drawer kept.
struct DictionaryTermEditorPresentation<Editor: View>: ViewModifier {
    @Binding var edit: DictionaryTermEdit?
    let inDrawer: Bool
    var escapeOwnership: NotchEscapeOwnership = .shared
    @ViewBuilder let editor: (DictionaryTermEdit) -> Editor
    @State private var escapeClaim = UUID()

    func body(content: Content) -> some View {
        if inDrawer {
            // 2.4.6 track D: the editor takes the pane like every other drawer pane, straight on the notch glass. No
            // material slab over a half-visible list: the list stays alive underneath (its scroll position and
            // selection survive) but is hidden and out of reach while the editor is open.
            content
                .opacity(edit == nil ? 1 : 0)
                .allowsHitTesting(edit == nil)
                .accessibilityHidden(edit != nil)
                .overlay(alignment: .top) {
                    if let edit {
                        ScrollView {
                            editor(edit)
                        }
                        .accessibilityAddTraits(.isModal)
                        .onAppear { escapeOwnership.claim(escapeClaim) { self.edit = nil } }
                        .onDisappear { escapeOwnership.release(escapeClaim) }
                    }
                }
        } else {
            content.sheet(item: $edit) { edit in
                editor(edit).frame(width: 420)
            }
        }
    }
}

enum SettingsDictionaryMutations {
    /// Applies one Add/Edit sheet save through the existing single-step mutations (remove variants, rename,
    /// add), and returns the canonical spelling the term ends up under, so the list can scroll to it.
    @discardableResult
    static func apply(
        _ edit: DictionaryTermEdit,
        localEntries: inout [STTDictionaryEntry],
        onAddPromptTerm: (String) -> Void,
        onRemovePromptTerm: (String) -> Void,
        onAddVocabularyAlias: (String, String) -> Void,
        onRemoveVocabularyAlias: (STTVocabularyAliasPreview) -> Void
    ) -> String? {
        let correct = edit.trimmedCorrect
        guard !correct.isEmpty else { return nil }
        // Reject the whole edit before removing any old spelling.
        guard edit.variantWarning(in: localEntries) == nil else { return nil }
        var canonical = correct
        if let original = edit.original {
            canonical = original.canonical
            for variant in edit.removedVariants where original.variants.contains(variant) {
                removeVariant(canonical: canonical, variant: variant, localEntries: &localEntries,
                              onRemoveVocabularyAlias: onRemoveVocabularyAlias)
            }
            if correct != canonical {
                var editText = correct
                renameTerm(canonical, editText: &editText, localEntries: &localEntries,
                           onAddPromptTerm: onAddPromptTerm, onRemovePromptTerm: onRemovePromptTerm,
                           onAddVocabularyAlias: onAddVocabularyAlias)
            }
        } else if !localEntries.contains(where: { sameCanonical($0.canonical, correct) }) {
            // Persist a new term before adding its distinct misheard spelling.
            var newTermText = correct
            commitNewTerm(newTermText: &newTermText, localEntries: &localEntries, onAddPromptTerm: onAddPromptTerm)
        }
        let resolved = localEntries.first(where: { sameCanonical($0.canonical, correct) })?.canonical ?? correct
        if !edit.trimmedWrong.isEmpty {
            var variantText = edit.trimmedWrong
            var pending: String? = resolved
            addVariant(canonical: resolved, variantText: &variantText, addingVariantFor: &pending,
                       localEntries: &localEntries, onAddVocabularyAlias: onAddVocabularyAlias)
        }
        return localEntries.first(where: { sameCanonical($0.canonical, resolved) })?.canonical ?? resolved
    }

    static func commitNewTerm(
        newTermText: inout String,
        localEntries: inout [STTDictionaryEntry],
        onAddPromptTerm: (String) -> Void
    ) {
        let trimmed = newTermText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        upsertEntry(trimmed, in: &localEntries)
        onAddPromptTerm(trimmed)
        newTermText = ""
    }

    static func renameTerm(
        _ canonical: String,
        editText: inout String,
        localEntries: inout [STTDictionaryEntry],
        onAddPromptTerm: (String) -> Void,
        onRemovePromptTerm: (String) -> Void,
        onAddVocabularyAlias: (String, String) -> Void
    ) {
        let trimmed = editText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let index = localEntries.firstIndex(where: { $0.canonical == canonical }) else {
            return
        }
        // F2b (#201 r2): the same `sameCanonical` rule as the save's lookup in `apply`. A case-only check here let a
        // rename onto "zephyr   board" create a second row while the new variant went to "Zephyr Board".
        guard !sameCanonical(localEntries[index].canonical, trimmed) else {
            editText = ""
            return
        }
        let variants = localEntries[index].variants
        if let existingIndex = localEntries.firstIndex(where: { sameCanonical($0.canonical, trimmed) }) {
            let targetCanonical = localEntries[existingIndex].canonical
            for variant in variants where !localEntries[existingIndex].variants.contains(variant) {
                localEntries[existingIndex].variants.append(variant)
            }
            localEntries.remove(at: index)
            for variant in variants {
                onAddVocabularyAlias(targetCanonical, variant)
            }
            onRemovePromptTerm(canonical)
            editText = ""
            return
        }
        localEntries[index] = STTDictionaryEntry(canonical: trimmed, variants: variants)
        onAddPromptTerm(trimmed)
        for variant in variants {
            onAddVocabularyAlias(trimmed, variant)
        }
        onRemovePromptTerm(canonical)
        editText = ""
    }

    static func addVariant(
        canonical: String,
        variantText: inout String,
        addingVariantFor: inout String?,
        localEntries: inout [STTDictionaryEntry],
        onAddVocabularyAlias: (String, String) -> Void
    ) {
        let trimmed = variantText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        defer {
            // AIDEV-NOTE: every exit clears the editor; a leftover addingVariantFor blocks all later reloads.
            variantText = ""
            addingVariantFor = nil
        }
        upsertEntry(canonical, in: &localEntries)
        // Same case-insensitive match as upsertEntry, so "swiftui" lands on an existing "SwiftUI".
        guard let index = localEntries.firstIndex(where: { sameCanonical($0.canonical, canonical) }) else { return }
        let existingCanonical = localEntries[index].canonical
        guard !DictionaryTermEdit.sameTerm(trimmed, existingCanonical) else { return }
        if !localEntries[index].variants.contains(where: { DictionaryTermEdit.sameTerm($0, trimmed) }) {
            localEntries[index].variants.append(trimmed)
            onAddVocabularyAlias(existingCanonical, trimmed)
        }
    }

    static func removeVariant(
        canonical: String,
        variant: String,
        localEntries: inout [STTDictionaryEntry],
        onRemoveVocabularyAlias: (STTVocabularyAliasPreview) -> Void
    ) {
        guard let index = localEntries.firstIndex(where: { $0.canonical == canonical }) else { return }
        localEntries[index].variants.removeAll { $0 == variant }
        onRemoveVocabularyAlias(STTVocabularyAliasPreview(from: variant, to: canonical))
    }

    private static func upsertEntry(_ canonical: String, in entries: inout [STTDictionaryEntry]) {
        guard !entries.contains(where: { sameCanonical($0.canonical, canonical) }) else { return }
        entries.append(STTDictionaryEntry(canonical: canonical, variants: []))
    }

    private static func sameCanonical(_ lhs: String, _ rhs: String) -> Bool {
        DictionaryTermEdit.sameTerm(lhs, rhs)
    }
}

/// Shared with the setup wizard's Permissions step (F3), so both name and open each pane the same way.
extension HotkeyPermission {
    var label: String {
        switch self {
        case .inputMonitoring:
            "Input Monitoring"
        case .accessibility:
            "Accessibility"
        case .microphone:
            "Microphone"
        }
    }

    var settingsURLString: String {
        switch self {
        case .inputMonitoring:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
        case .accessibility:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case .microphone:
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        }
    }
}

private extension View {
    /// The scope not on screen stays mounted but inert: not drawn, not hit-testable, not focusable, not read by
    /// VoiceOver.
    func historyScopeVisibility(_ visible: Bool) -> some View {
        opacity(visible ? 1 : 0)
            .allowsHitTesting(visible)
            .disabled(!visible)
            .accessibilityHidden(!visible)
            .zIndex(visible ? 1 : 0)
    }
}

/// One dispatch for a permission row's button, shared by Settings › General › Permissions and the wizard's step 1.
enum SettingsPermissionActions {
    static func perform(
        _ action: SetupPermissionAction,
        openURL: (URL) -> Void,
        requestMicrophone: (@escaping () -> Void) -> Void,
        refresh: @escaping () -> Void
    ) {
        switch action {
        case let .openSettings(url):
            if let url = URL(string: url) { openURL(url) }
        case .requestMicrophone:
            requestMicrophone(refresh)
        }
    }
}

private extension String {
    var lowercasedFirst: String { prefix(1).lowercased() + dropFirst() }
}

/// Re-renders its content whenever the shared binding model changes.
private struct HotkeyBindingsReader<Content: View>: View {
    @ObservedObject var model: HotkeyBindingsModel
    let content: (HotkeyBindingsModel) -> Content

    var body: some View { content(model) }
}

private struct HistoryActionRow<Content: View>: View {
    @State private var copyFeedback = CopyFeedback()
    @ViewBuilder let content: (Binding<CopyFeedback>) -> Content

    var body: some View {
        HStack(spacing: 8) {
            content($copyFeedback)
        }
        .buttonStyle(.borderless)
        .controlSize(.small)
    }
}
