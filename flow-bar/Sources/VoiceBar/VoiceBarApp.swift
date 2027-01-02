// VoiceBarApp.swift — Entry point for Voice Bar.
//
// Wires together: VoiceState, SocketServer, FloatingPillPanel, BarView.
// Regular resident app: Dock, app menus and the notch; status item only for alerts.
// Tracks mouse across screens — pill follows the cursor.
//
// AIDEV-NOTE: Architecture inversion (Phase 0) — VoiceBar is the persistent
// server on VoiceLayerPaths.socketPath. MCP servers connect as clients.
// All discovery file logic removed (no more polling, no file watchers).

import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Carbon
import Darwin
import SwiftUI
import VoiceBarUI

private let legacySocketHotkeyDuplicateWindow: TimeInterval = 0.75
private let launchExternalStartCommandGraceWindow: TimeInterval = 5.0
private let f5HIDMappingSource = 30_064_771_134
private let dictationHIDMappingSource = 51_539_607_759
private let f18HIDMappingDestination = 30_064_771_181

private struct RelaySetupStatus {
    var launchAgentInstalled: Bool
    var launchAgentLoaded: Bool
    var dictationMappingActive: Bool
    /// VoiceBar's hidutil relay now owns BOTH source keys: the physical F5 and
    /// the Dictation consumer key, each remapped to F18. F5 -> F18 is REQUIRED
    /// (not stale) so a bare F5 press reaches VoiceBar instead of falling
    /// through to macOS Dictation after a reboot. See
    /// scripts/apply-voicebar-f5-hidutil.sh.
    var f5MappingActive: Bool

    var isReady: Bool {
        launchAgentInstalled && launchAgentLoaded && dictationMappingActive && f5MappingActive
    }

    var missing: [String] {
        var missing: [String] = []
        if !launchAgentInstalled { missing.append("LaunchAgent plist missing") }
        if !launchAgentLoaded { missing.append("LaunchAgent not loaded") }
        if !dictationMappingActive { missing.append("Dictation to F18 mapping missing") }
        if !f5MappingActive { missing.append("F5 to F18 mapping missing") }
        return missing
    }

    var summary: String {
        if isReady { return "Relay ready: LaunchAgent loaded, F5 + Dictation map to F18." }
        return "Relay needs attention: \(missing.joined(separator: ", "))."
    }
}

/// The mounted drawer reads through a closure, so it needs to observe the result
/// even when there is no Settings window to rebuild.
@Observable
private final class RelaySetupCache {
    var status: RelaySetupStatus

    init(_ status: RelaySetupStatus) { self.status = status }
}

private struct VoiceBarFirstRenderScaleReceipt: Codable {
    let ready: Bool
    let reason: String
    let frameX: Double?
    let frameY: Double?
    let screenScale: Double?
    let windowScale: Double
    let contentScale: Double?
    let layerScales: [Double]
}

enum SettingsWindowSizing {
    static let minimumContentSize = NSSize(width: 780, height: 620)
    static let autosaveName = "VoiceBar.SettingsWindow"

    static var initialContentRect: NSRect {
        NSRect(origin: .zero, size: minimumContentSize)
    }

    static func correctedContentSize(for currentSize: NSSize) -> NSSize {
        NSSize(
            width: max(currentSize.width, minimumContentSize.width),
            height: max(currentSize.height, minimumContentSize.height)
        )
    }

    static func apply(to window: NSWindow) {
        window.contentMinSize = minimumContentSize
        let currentSize = window.contentLayoutRect.size
        let correctedSize = correctedContentSize(for: currentSize)
        if correctedSize != currentSize {
            window.setContentSize(correctedSize)
        }
    }
}

// MARK: - App Delegate

enum HotkeyInputSource {
    case native
    case legacySocket
}

/// One Boolean handed from the main thread to the log rotator's queue.
final class LogRotationAnswer: @unchecked Sendable {
    private let lock = NSLock()
    private var answer = false
    var value: Bool { lock.lock(); defer { lock.unlock() }; return answer }
    func set(_ value: Bool) { lock.lock(); answer = value; lock.unlock() }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation {
    let voiceState: VoiceState
    lazy var commandRouter = VoiceBarCommandRouter(
        voiceState: voiceState,
        resetHotkeyState: { [weak self] in self?.resetHotkeyTracking() },
        physicalGestureOwnsPress: { [weak self] in
            guard let self, activeHotkeySource == .native else { return false }
            return gestureStateMachine.state == .holding || gestureStateMachine.state == .locked
        },
        showVoiceBar: { [weak self] in self?.unsnoozeNow() },
        openSettings: { [weak self] in self?.openSettingsWindow(tab: $0) }
    )
    private lazy var audioLevelMonitor = AudioLevelMonitor { [weak self] level in
        self?.voiceState.setLocalRecordingLevel(level)
    }
    /// w99: VoiceBar's own recorder and the presses that may still belong to it.
    private(set) var pressCapture = PressCapture(recorder: nil)
    private var arrivingPress: PressRecorder.PressID?
    private var arrivingHeldMs: Int?
    private var releaseLevelAdmission: (() -> Void)?
    /// Admissions of stopped clients whose close is not confirmed yet. Each release is a no-op the second time.
    private var closingLevelAdmissions: [UUID: () -> Void] = [:]
    private var levelMonitorTornDown = false
    #if VOICEBAR_QA
    private var levelAdmissionGateForTesting: NativeUpdateGate?
    #endif

    func startAudioLevelMonitoring(gate: NativeUpdateGate? = nil) {
        guard !levelMonitorTornDown else { return } // Quitting: nothing would close it again.
        #if VOICEBAR_QA
        let gate = gate ?? levelAdmissionGateForTesting
        #endif
        if releaseLevelAdmission == nil {
            do { releaseLevelAdmission = try MainActor.assumeIsolated { try (gate ?? .shared).acquire() } }
            catch { return } // The daemon reports UPDATE_BUSY; never open the meter first.
        }
        audioLevelMonitor.start()
    }

    func stopAudioLevelMonitoring() {
        guard !levelMonitorTornDown else { return }
        guard let release = releaseLevelAdmission else { return audioLevelMonitor.stop() }
        releaseLevelAdmission = nil
        // The admission outlives the microphone client it covers, which closes on the monitor's own queue.
        let id = UUID()
        closingLevelAdmissions[id] = release
        audioLevelMonitor.stop { [weak self] in
            release()
            self?.closingLevelAdmissions[id] = nil
        }
    }

    /// Both termination callbacks reach this; the first one does the work, so a stuck CoreAudio call is waited for
    /// once. Without a confirmed close the admissions stay on disk: their dead owner is what retires them.
    private func tearDownLevelMonitor() {
        guard !levelMonitorTornDown else { return }
        levelMonitorTornDown = true
        let admissions = Array(closingLevelAdmissions.values) + [releaseLevelAdmission].compactMap { $0 }
        closingLevelAdmissions.removeAll()
        releaseLevelAdmission = nil
        if audioLevelMonitor.shutdown() { admissions.forEach { $0() } }
    }

    #if VOICEBAR_QA
    @discardableResult
    func configureQAFixtureMeter(bundleIdentifier: String? = Bundle.main.bundleIdentifier,
                                 environment: [String: String] = ProcessInfo.processInfo.environment,
                                 engine: AudioLevelMonitoringEngine = UIE2ENoDeviceLevelEngine()) -> Bool {
        guard bundleIdentifier == "com.voicelayer.voicebar.qa23",
              environment["VOICEBAR_QA_FIXTURE_RECORDER"] == "1" else { return false }
        configureAudioLevelMonitoringForTesting(engine: engine)
        return true
    }

    /// Install before panel observation; the QA fixture supplies a device-free engine.
    /// `gate` replaces the shared (live) update gate for mode-change admissions. The engine runs on the caller's
    /// thread unless `queue` is given; the product uses `AudioLevelMonitor.makeQueue()`.
    func configureAudioLevelMonitoringForTesting(engine: AudioLevelMonitoringEngine, gate: NativeUpdateGate? = nil,
                                                 queue: DispatchQueue? = nil) {
        audioLevelMonitor = AudioLevelMonitor(engine: engine, queue: queue) { [weak self] level in
            self?.voiceState.setLocalRecordingLevel(level)
        }
        levelAdmissionGateForTesting = gate
    }
    #endif

    private let defaults = VoiceBarDefaults.make()
    private lazy var microphonePriority = MicrophoneDevicePriority(defaults: defaults)
    /// Not private: a test holds this dependency to read the phase board mid-transition.
    lazy var microphonePriorityApply = MicrophonePriorityApplyCoordinator(
        resolveDeviceID: { [weak self] in
            guard let self else { return nil }
            return microphonePriority.resolveDeviceID(
                in: MicrophoneDeviceManager.availableInputDevices(),
                fallbackDeviceID: MicrophoneDeviceManager.selectedInputDeviceID()
            )
        },
        applyDeviceID: { deviceID in
            MicrophoneDeviceManager.selectedInputDeviceID() == deviceID ||
                MicrophoneDeviceManager.selectInputDevice(id: deviceID)
        }
    )
    /// c8 X: stalls over 500 ms are logged with the phase (2 s and no phase could not explain the 2026-11-11
    /// hang). 4 probes a second with 100 ms of leeway; at most one pair per 10 s in an unchanged phase.
    static let mainStallThreshold: TimeInterval = 0.5
    static let mainStallProbeInterval: TimeInterval = 0.25
    static let mainStallProbeLeeway: TimeInterval = 0.1
    static let mainStallQuietPeriod: TimeInterval = 10
    private lazy var responsivenessWatchdog: RuntimeResponsivenessWatchdog = {
        precondition(Thread.isMainThread)
        let mainThread = StalledThreadStack.currentThreadPort()
        let defaults = defaults
        return RuntimeResponsivenessWatchdog(
            loop: "main", threshold: Self.mainStallThreshold,
            context: { RuntimePhaseBoard.shared.snapshot() },
            phaseKey: { RuntimePhaseBoard.shared.phaseKey() },
            quietPeriod: Self.mainStallQuietPeriod,
            // Off unless `voicebar.diagnostics.stallStacks` is set (StalledThreadStack.enabledDefaultsKey).
            stack: { StalledThreadStack.frames(of: mainThread, defaults: defaults) }
        ) { acknowledgement in
            let loop = CFRunLoopGetMain()!
            CFRunLoopPerformBlock(loop, CFRunLoopMode.commonModes.rawValue) { acknowledgement.perform() }
            CFRunLoopWakeUp(loop)
        }
    }()
    /// c8 X: caps voicebar-err.log (10 MB, 5 files), and only the file stderr appends to. PARKED: off unless
    /// `voicebar.diagnostics.logRotation` is set at launch. A check is skipped when a take, handoff,
    /// transcription or stall is in progress at that moment; the answer is a snapshot, so a take that starts
    /// right after it can overlap the truncate (open: review RX-r3 P2). Only log lines are ever at stake.
    private lazy var errorLogRotator: ErrorLogRotator = {
        let watchdog = responsivenessWatchdog
        let defaults = defaults
        return ErrorLogRotator(isEnabled: { defaults.bool(forKey: ErrorLogRotator.enabledDefaultsKey) },
                               isEligible: { [weak self] in
            guard !watchdog.isStallOutstanding else { return false }
            // The take state lives on the main thread. A main thread that cannot answer in half a second is
            // itself a reason not to rotate.
            let answered = DispatchSemaphore(value: 0)
            let quiet = LogRotationAnswer()
            DispatchQueue.main.async {
                quiet.set(MainActor.assumeIsolated { self.map { Self.isQuietForLogRotation($0.voiceState) } ?? false })
                answered.signal()
            }
            return answered.wait(timeout: .now() + 0.5) == .success && quiet.value && !watchdog.isStallOutstanding
        })
    }()

    /// Idle is not enough: the converse handoff publishes idle while a recording is still pending.
    @MainActor static func isQuietForLogRotation(_ state: VoiceState) -> Bool {
        state.mode == .idle && !state.isQuitBusy && !state.isSavingDictationForQuit && state.hideDisabledReason == nil
    }
    private var microphonePriorityTimer: Timer?
    private let pillContextMenuController = PillContextMenuController()
    private lazy var notchMorphSelection = VoiceBarNotchMorphSelection(
        environment: ProcessInfo.processInfo.environment,
        defaults: defaults
    )
    private var daemonController = VoiceBarDaemonController()
    private lazy var cloneEngineController = CloneEngineController.production(
        defaults: defaults, executable: Bundle.main.executableURL!
    )
    /// Settings › Speech engine row (U3b). Created once and held here: `makeSettingsView()` runs on every rebuild.
    private lazy var cloneEngineControl = CloneEngineControlViewModel(
        snapshot: voiceState.cloneEngine,
        send: { [weak self] command in
            guard let send = self?.voiceState.sendCommand else { return false }
            send(command.wireObject)
            return true
        }
    )
    private lazy var anchorPreferences = VoiceBarAnchorPreferences(defaults: defaults)
    private var terminationPolicy = VoiceBarTerminationPolicy()
    private var quitSavePending = false
    private var controlledUpdateLease: [String: Any]?
    #if VOICEBAR_QA
    var terminationGateForTesting: NativeUpdateGate?
    var terminationOwnsServerForTesting: Bool?
    var terminationCleanupForTesting: (() -> Void)?
    var terminationSaveNowForTesting: (() -> ContinuousClock.Instant)?
    var terminationSaveSleepForTesting: ((Duration) async -> Void)?
    #endif

    private var socketServer: SocketServer?
    private var memoryPressureSource: DispatchSourceMemoryPressure?
    private var panel: FloatingPillPanel?
    private var mouseMonitor: Any?
    private var panelPointerMovementHandler: ((NSPoint) -> Void)?
    /// Forgets the host's hover when the finished read's idle timer closes it under a resting pointer.
    private var panelHoverReset: (() -> Void)?
    private var windowFocusObservers: [NSObjectProtocol] = []

    private func synchronizeVoiceBarWindowFocus() {
        voiceState.setVoiceBarWindowFocused(
            VoiceBarWindowFocus.holdsIdleWings(keyWindow: NSApp.keyWindow, notchPanel: panel)
        )
    }
    /// NOTCH2: the hit providers' animation-aware view of the panel layout (see `VoiceBarPanelHitGate`).
    private var panelHitGate: VoiceBarPanelHitGate?
    private var panelHitGateSettleGeneration: UInt = 0
    private var moveObserver: Any?
    private var displayObserver: Any?
    private var panelDiagnosticObservers: [Any] = []
    private var workspaceNotificationObservers: [Any] = []
    private var snoozeTask: Task<Void, Never>?
    private var snoozeSleep: () async throws -> Void = { try await Task.sleep(for: .seconds(3600)) }
    private var playbackEdgeLayoutTask: Task<Void, Never>?
    /// Track which screen the pill is on to avoid unnecessary repositioning.
    private var currentScreenIndex: Int = -1
    /// Saved offsets (0.0-1.0) for pill center positioning on screen.
    private var horizontalOffset: CGFloat = Theme.horizontalOffset
    private var verticalOffset: CGFloat? // nil = fixed top-center island placement
    private var anchorMode: VoiceBarAnchorMode = .follow
    private var settingsWindow: NSWindow?
    private var settingsSceneObservers: [Any] = []
    private lazy var setupWizard = SetupWizardWindowController(defaults: defaults) { [weak self] in
        self?.makeSetupWizardDependencies() ?? SetupWizardDependencies()
    }
    private lazy var presentSetupWizard: () -> Void = { [weak self] in
        self?.refreshRelaySetupStatusAsync()
        self?.setupWizard.show()
    }
    private var pendingAutomaticSetupCheck: (() -> Bool)?
    private var hasPresentedSetupWizard = false

    /// The last tab the app asked Settings to show (see `SettingsTabRequest`).
    private var settingsTabRequest: SettingsTabRequest?
    /// The tab Settings last showed. Closing drops the view (SettingsWindowLifecycle), so a reopen seeds it.
    private var lastSettingsTab: SettingsTab = .general
    private var isolatedInstanceMarkerPID: pid_t?
    private var terminationSignalSource: DispatchSourceSignal?

    /// Last transition seen by the panel resize path. Used to decide whether a
    /// given geometry change should tween instead of snap.
    private var previousVoiceMode: VoiceMode = .idle
    private var currentVoiceMode: VoiceMode = .idle
    private lazy var notchPresentationModel = VoiceBarNotchPresentationModel(
        onLayoutInvalidated: { [weak self] in
            self?.commitNotchContentThenApplyPanelLayout()
        }
    )
    private let retainedReadbackDismissalCoordinator = RetainedReadbackDismissalCoordinator()
    private var lastLoggedNotchHousingWidth: CGFloat?
    private var panelBackingScaleCertificationGeneration: UInt = 0

    /// Hotkey management — CGEventTap + gesture state machine. The lifecycle holds the running manager and starts a
    /// fresh one on "Restart F5 listener".
    lazy var hotkeyListener = HotkeyListenerLifecycle { [unowned self] in makeHotkeyManager() }
    private let gestureStateMachine = GestureStateMachine()
    private var stoppingFromPhysicalPress = false
    var appliedActivationPolicy: NSApplication.ActivationPolicy = .accessory
    private var menuUpdateStatus: VoiceBarVersionStatus = .latest
    private var menuBarStatusItem: NSStatusItem?
    private var menuBarStatusItemController: MenuBarStatusItemController?
    /// 2.3 U2: History and the microphone list never show together (lane U1 adds the notch menu). The QA host
    /// drives the same handoff.
    private let notchHistoryBridge = VoiceBarNotchHistoryBridge()
    /// 2.4 Lane A: the ONE notch surface (History and the Settings drawer); formal/notch-surface.
    /// C6 L2c (N16): the Settings drawer reopens at the height it was left at, also after a relaunch.
    private lazy var notchSurface = NotchSurfaceModel(settingsRowsStore: .userDefaults(defaults))
    private let notchHostWindow = HostWindowBox()
    /// 2.4 Lane A: the Settings drawer's build line and Check for updates. Never updates while anything is live.
    private lazy var notchUpdates: NotchUpdateController = MainActor.assumeIsolated {
        let controller = NotchUpdateController(isDictating: { [weak self] in
            guard let self else { return true }
            return voiceState.mode != .idle || gestureStateMachine.state != .idle
        })
        controller.onStatus = { [weak self] in self?.menuUpdateStatus = $0 }
        return controller
    }
    private lazy var notchSurfaceHandoff: VoiceBarNotchSurfaceHandoff = {
        let handoff = VoiceBarNotchSurfaceHandoff(bridge: notchHistoryBridge, presentationModel: notchPresentationModel) { [weak self] kind in
            self?.presentNotchMenu(kind)
        }
        handoff.onOutcome = { [weak self] outcome in
            if case .cancelled = outcome { self?.logDiagnostic(event: "notch_microphone_list_cancelled") }
        }
        return handoff
    }()
    private lazy var wakeRecoveryCoordinator = WakeRecoveryCoordinator(
        modeProvider: { [weak self] in self?.voiceState.mode ?? .idle },
        restartRecordingAudio: { [weak self] in
            guard let self else { return }
            audioLevelMonitor.stop() // Keep the existing admission through a recording's wake restart.
            startAudioLevelMonitoring()
        },
        resetHotkeyState: { [weak self] in
            self?.resetHotkeyTracking()
        }
    )
    /// Track when F5 hold started — for minimum recording duration guard.
    private var holdStartTime: Date?
    /// Last moment any hotkey input source was accepted.
    private var lastHotkeyActivityAt: TimeInterval?
    private var lastHotkeyActivitySource: HotkeyInputSource?
    private var activeHotkeySource: HotkeyInputSource?
    private var hotkeyKeyDownUptimeMs: Int?
    var externalStartCommandGraceDeadline: TimeInterval? =
        CFAbsoluteTimeGetCurrent() + launchExternalStartCommandGraceWindow
    /// Whether the hotkey system is enabled.
    var hotkeyEnabled: Bool = false
    var missingHotkeyPermissions: [HotkeyPermission] = []
    /// 2.3 permission health: re-reads Microphone, Accessibility and Input Monitoring while VoiceBar runs (status
    /// reads only, never a prompt) so a revoked or reset permission reaches Settings and the notch's orange dot.
    lazy var permissionHealth = PermissionHealthMonitor(read: { AppDelegate.readPermissionHealth() })
    private var permissionHealthActivationObserver: NSObjectProtocol?
    /// Whether VoiceBar is snoozed (hidden for a timed period).
    var isSnoozed: Bool = false
    /// When "Hide for 1 hour" ends; Settings says "Hidden until HH:MM".
    private(set) var snoozedUntil: Date?
    private var pendingPerformanceEffortID: String?
    private var pendingPerformanceEffort: VoiceBarPerformanceEffort?
    private var pendingPerformanceEffortTimeout: Task<Void, Never>?
    /// A change with no final ack by then falls back to the daemon's effort. Longer than
    /// VoiceState's 75 s reload budget (two 30 s startup attempts plus probes).
    var performanceEffortAckTimeout: Duration = .seconds(80)
    private var performanceEffortNotice: String?
    private var performanceEffortNoticeTask: Task<Void, Never>?
    private lazy var relaySetupCache = RelaySetupCache(RelaySetupStatus(
        launchAgentInstalled: relayLaunchAgentInstalled(),
        launchAgentLoaded: false,
        dictationMappingActive: false,
        f5MappingActive: false
    ))
    private var cachedRelaySetupStatus: RelaySetupStatus {
        get { relaySetupCache.status }
        set { relaySetupCache.status = newValue }
    }
    private var trackingSettingsDrawer = false
    private var settingsDrawerWasOpen = false
    private var relaySetupStatusRefreshInFlight = false
    private var relayStatusWriteGate = RelayStatusWriteGate()
    private var relaySetupInFlight = false

    private static let horizontalOffsetKey = "voicebar.horizontalOffset"
    private static let verticalOffsetKey = "voicebar.verticalOffset"
    /// Retired local copy of the effort (E2): the daemon's model status is the only source.
    private static let retiredPerformanceEffortKey = "voicebar.performanceEffort"

    override convenience init() {
        self.init(voiceState: VoiceState(
            transcriptionVocabularyLoader: { STTVocabularySnapshotLoader.load().promptTerms },
            transcriptionVocabularyAliasLoader: { STTVocabularySnapshotLoader.load().aliases }
        ))
    }

    init(voiceState: VoiceState) {
        self.voiceState = voiceState
        super.init()
        #if VOICEBAR_QA
        configureQAFixtureMeter()
        #endif
        voiceState.onAckEvent = { [weak self] ack in
            self?.handlePerformanceEffortAck(ack)
            // One closure for every ack: clone_engine replies are chained here, never assigned over it.
            self?.cloneEngineControl.receive(ack: ack)
        }
        voiceState.onRecognizerStatusChange = { [weak self] in
            self?.refreshSettingsWindowAnchorState()
        }
        voiceState.onSpeechSettled = { [weak self] in
            self?.refreshSettingsWindowAnchorState()
        }
        voiceState.onProcessingSettled = { [weak self] in
            self?.refreshSettingsWindowAnchorState()
        }
        voiceState.onDaemonConnected = { [weak self] in self?.commandRouter.handleDaemonConnected() }
        voiceState.onConnectionChange = { [weak self] connected in
            guard connected else {
                // Its ack can no longer arrive; fall back to what the daemon reports.
                self?.dropPendingPerformanceEffort(notice: nil)
                return
            }
            self?.voiceState.refreshModelsSettingsStatus()
            self?.voiceState.requestVocabularySnapshot()
        }
    }

    deinit {
        for observer in settingsSceneObservers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        // Backstop for legacy restored windows; the AppKit entry point declares no scene.
        // Appearance events suffice; didUpdate would poll on every animation/event-loop pass.
        guard settingsSceneObservers.isEmpty else { return }
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didBecomeMainNotification,
                     NSWindow.didChangeOcclusionStateNotification] {
            settingsSceneObservers.append(NotificationCenter.default.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] notification in
                guard let window = notification.object as? NSWindow else { return }
                self?.closeStraySettingsScene(window, trigger: notification.name.rawValue)
            })
        }
        closeStraySettingsScenes(trigger: "early_launch_restoration")
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        closeStraySettingsScenes(trigger: "reopen")
        let plan = VoiceBarAppPresence.dockReopenPlan(policy: appliedActivationPolicy, isSnoozed: isSnoozed || voiceState.isHidden)
        if plan.unsnooze { unsnoozeNow() }
        if let tab = plan.settingsTab { openSettingsWindow(tab: tab) }
        return false
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        guard appliedActivationPolicy == .regular else { return nil }
        return pillContextMenuController.makeDockMenu()
    }

    @objc func showSettingsWindow(_ sender: Any?) {
        openSettingsWindow()
    }

    @objc func showSettings(_ sender: Any?) {
        openSettingsWindow()
    }

    @objc func showPreferencesWindow(_ sender: Any?) {
        openSettingsWindow()
    }

    @objc func orderFrontPreferencesPanel(_ sender: Any?) {
        openSettingsWindow()
    }

    func closeStraySettingsScenes(trigger: String) {
        for window in NSApp.windows {
            closeStraySettingsScene(window, trigger: trigger)
        }
    }

    private func closeStraySettingsScene(_ window: NSWindow, trigger: String) {
        guard window !== settingsWindow,
              window.identifier?.rawValue.hasPrefix("com_apple_SwiftUI_Settings") == true,
              window.isVisible
        else { return }
        // Suppress restoration too; never match the shared window title.
        window.isRestorable = false
        window.orderOut(nil)
        window.close()
        logDiagnostic(event: "stray_settings_scene_closed", details: ["trigger": trigger])
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            handleExternalURL(url)
        }
    }

    private func enforceCanonicalSingleInstance() -> Bool {
        let defaultsEnforceSingleton = VoiceBarDefaults.shouldEnforceSingleton()
        guard defaultsEnforceSingleton else {
            guard !VoiceLayerPaths.enforcesSingletonInstance else {
                NSLog("[VoiceBar] Parallel QA requires an isolated socket path")
                DispatchQueue.main.async { [weak self] in
                    self?.requestTermination(.internalFailure)
                }
                return false
            }
            do {
                try VoiceBarInstanceElectionLock.withExclusiveLock {
                    try registerCurrentIsolatedInstance()
                }
                NSLog(
                    "[VoiceBar] Registered parallel QA transport at %@",
                    VoiceLayerPaths.socketPath
                )
                return true
            } catch {
                return rejectFailedIsolatedInstanceRegistration(error)
            }
        }

        if !VoiceLayerPaths.enforcesSingletonInstance {
            do {
                return try VoiceBarInstanceElectionLock.withExclusiveLock {
                    try registerCurrentIsolatedInstance()
                    NSLog(
                        "[VoiceBar] Registered isolated transport before visible-surface election at %@",
                        VoiceLayerPaths.socketPath
                    )
                    let myPID = ProcessInfo.processInfo.processIdentifier
                    let accepted = performCanonicalSingleInstanceElection(
                        currentIsIsolated: true
                    )
                    if !accepted {
                        VoiceBarInstanceIsolationRegistry.unregister(pid: myPID)
                        isolatedInstanceMarkerPID = nil
                    }
                    return accepted
                }
            } catch {
                return rejectFailedIsolatedInstanceRegistration(error)
            }
        }

        do {
            return try VoiceBarInstanceElectionLock.withExclusiveLock {
                performCanonicalSingleInstanceElection(currentIsIsolated: false)
            }
        } catch {
            NSLog("[VoiceBar] Single-instance election lock failed: %@", String(describing: error))
            DispatchQueue.main.async { [weak self] in
                self?.requestTermination(.internalFailure)
            }
            return false
        }
    }

    private func registerCurrentIsolatedInstance() throws {
        let myPID = ProcessInfo.processInfo.processIdentifier
        let observedLaunchDate = NSRunningApplication(
            processIdentifier: myPID
        )?.launchDate
        if observedLaunchDate == nil {
            NSLog(
                "[VoiceBar] Workspace launch date unavailable for PID %d; using immediate fallback",
                myPID
            )
        }
        let launchDate = VoiceBarInstanceLaunchDate.resolve(observed: observedLaunchDate)
        try VoiceBarInstanceIsolationRegistry.register(
            pid: myPID,
            launchDate: launchDate,
            socketPath: VoiceLayerPaths.socketPath
        )
        isolatedInstanceMarkerPID = myPID
    }

    private func rejectFailedIsolatedInstanceRegistration(_ error: Error) -> Bool {
        NSLog(
            "[VoiceBar] Isolated-instance registration failed: %@",
            String(describing: error)
        )
        DispatchQueue.main.async { [weak self] in
            self?.requestTermination(.internalFailure)
        }
        return false
    }

    private func performCanonicalSingleInstanceElection(
        currentIsIsolated: Bool
    ) -> Bool {
        let bundleIdentifier = Bundle.main.bundleIdentifier ?? "com.voicelayer.voicebar"
        let runningApplications = NSRunningApplication
            .runningApplications(withBundleIdentifier: bundleIdentifier)
            .filter { !$0.isTerminated }
        let myPID = ProcessInfo.processInfo.processIdentifier
        let decision = VoiceBarInstanceGuard.plan(
            current: VoiceBarInstanceDescriptor(
                pid: myPID,
                bundlePath: Bundle.main.bundleURL.path,
                isIsolated: currentIsIsolated
            ),
            running: runningApplications.map { application in
                VoiceBarInstanceDescriptor(
                    pid: application.processIdentifier,
                    bundlePath: application.bundleURL?.path,
                    isIsolated: VoiceBarInstanceIsolationRegistry.isRegistered(
                        pid: application.processIdentifier,
                        launchDate: application.launchDate
                    )
                )
            },
            enforcesSingleton: true
        )

        switch decision {
        case .bypass:
            return true

        case let .exitCurrent(canonicalPID):
            NSLog(
                "[VoiceBar] VoiceBar PID %d already owns the visible surface; exiting PID %d",
                canonicalPID,
                myPID
            )
            DispatchQueue.main.async { [weak self] in
                self?.requestTermination(.internalFailure)
            }
            return false

        case let .supersede(exactPIDs):
            guard !exactPIDs.isEmpty else { return true }
            let targets = runningApplications.filter { exactPIDs.contains($0.processIdentifier) }
            for application in targets {
                NSLog(
                    "[VoiceBar] Superseding duplicate exact PID %d at %@",
                    application.processIdentifier,
                    application.bundleURL?.path ?? "unknown-path"
                )
                _ = application.terminate()
            }

            waitForTermination(ofExactPIDs: exactPIDs)
            // A refused quit can mean live capture or a closed update gate. Never escalate it to SIGKILL.
            let survivorPIDs = exactPIDs.filter { processIsAlive(exactPID: $0) }
            guard survivorPIDs.isEmpty else {
                let survivorList = survivorPIDs.map(String.init).joined(separator: ",")
                NSLog(
                    "[VoiceBar] Refusing duplicate startup; exact PIDs still alive: %@",
                    survivorList
                )
                DispatchQueue.main.async { [weak self] in
                    self?.requestTermination(.internalFailure)
                }
                return false
            }
            return true
        }
    }

    private func waitForTermination(
        ofExactPIDs exactPIDs: [pid_t]
    ) {
        _ = Self.waitForIncumbents(exactPIDs, isAlive: processIsAlive)
    }

    static func waitForIncumbents(_ pids: [pid_t], timeout: TimeInterval = VoiceBarQuitDeferral.maximumWait + VoiceBarDaemonController.acceptedQuitWait,
        isAlive: (pid_t) -> Bool, now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        wait: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }) -> Bool {
        let deadline = now() + timeout
        while pids.contains(where: isAlive), now() < deadline { wait(0.02) }
        return !pids.contains(where: isAlive)
    }

    private func processIsAlive(exactPID: pid_t) -> Bool {
        guard exactPID > 0 else { return false }
        if Darwin.kill(exactPID, 0) == 0 { return true }
        return errno == EPERM
    }

    /// Handle voicebar:// URLs via Apple Events (kAEGetURL).
    /// This fires when `open voicebar://toggle` is invoked from Karabiner or the shell.
    @objc private func handleGetURLEvent(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
        guard let urlString = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue,
              let url = URL(string: urlString) else { return }
        NSLog("[VoiceBar] handleGetURLEvent: %@", urlString)
        handleExternalURL(url)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        notchSurface.log = { line in
            NSLog("%@", line)
            RuntimePhaseBoard.shared.noteSurfaceTransition(line: line)
        }
        responsivenessWatchdog.start(interval: Self.mainStallProbeInterval, leeway: Self.mainStallProbeLeeway)
        errorLogRotator.start()
        signal(SIGPIPE, SIG_IGN)
        NSLog("[VoiceBar] SIGPIPE ignored process-wide")
        signal(SIGTERM, SIG_IGN)
        let terminationSignalSource = DispatchSource.makeSignalSource(
            signal: SIGTERM,
            queue: .main
        )
        terminationSignalSource.setEventHandler { [weak self] in
            self?.requestTermination(.menuBar)
        }
        terminationSignalSource.resume()
        self.terminationSignalSource = terminationSignalSource

        let launchdLabel = ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"]
        if getppid() != 1 || launchdLabel != "com.voicelayer.voicebar" {
            NSLog("[VoiceBar] WARNING: VoiceBar isn't running under launchd — restart it with voicelayer bar")
        }

        // Register Apple Event handler for voicebar:// URL scheme.
        // Defer registration until the next run loop iteration after launch setup.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            NSAppleEventManager.shared().setEventHandler(
                self,
                andSelector: #selector(handleGetURLEvent(_:withReply:)),
                forEventClass: AEEventClass(kInternetEventClass),
                andEventID: AEEventID(kAEGetURL)
            )
            NSLog("[VoiceBar] Apple Event handler registered for voicebar:// scheme")
        }

        guard enforceCanonicalSingleInstance() else { return }

        appliedActivationPolicy = VoiceBarAppPresence.activationPolicy(
            enforcesSingletonInstance: VoiceLayerPaths.enforcesSingletonInstance
        )
        NSApp.setActivationPolicy(appliedActivationPolicy)
        setupMenuBarStatusItem()

        // Register with Launch Services so voicebar:// URL scheme works
        // after rebuilds (Launch Services caches bundle->scheme mappings).
        if VoiceBarDefaults.shouldRegisterLaunchServices(),
           VoiceLayerPaths.enforcesSingletonInstance,
           let bundleURL = Bundle.main.bundleURL as CFURL? {
            let status = LSRegisterURL(bundleURL, true)
            if status != 0 {
                NSLog("[VoiceBar] LSRegisterURL returned %d", status)
            }
        } else if !VoiceLayerPaths.enforcesSingletonInstance {
            NSLog(
                "[VoiceBar] Launch Services registration skipped for isolated socket path %@",
                VoiceLayerPaths.socketPath
            )
        }

        configureGatekeptVoiceStateDependencies()
        defaults.removeObject(forKey: Self.retiredPerformanceEffortKey)
        if VoiceBarDefaults.shouldPromptForPermissions() {
            promptForAccessibilityIfNeeded()
        }

        // Socket server — listens on VoiceLayerPaths.socketPath
        let server = SocketServer(state: voiceState)
        socketServer = server
        let pressure = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        pressure.setEventHandler { [weak self, weak server] in
            guard let pressure = self?.memoryPressureSource else { return }
            let level = pressure.data.contains(.critical) ? "critical" : "warning"
            RuntimePhaseBoard.shared.noteMemoryPressure(level: level)
            NSLog("[VoiceBar] memory pressure level=%@", level)
            server?.sendCommandToOwner(command: ["cmd": "memory_pressure", "level": level])
        }
        memoryPressureSource = pressure
        pressure.resume()
        server.onControlCommand = { [weak self] command in
            self?.handleLocalControlCommand(command)
        }
        configureCaptureFailurePresentation(server)
        #if VOICEBAR_QA
            let contextMenuReceiptPath = ProcessInfo.processInfo.environment[
                "QA_VOICEBAR_CONTEXT_MENU_RECEIPT_PATH"
            ]
            let verticalHitReceiptPath = ProcessInfo.processInfo.environment[
                "QA_VOICEBAR_VERTICAL_HIT_RECEIPT_PATH"
            ]
            if contextMenuReceiptPath?.isEmpty == false {
                server.onQAContextMenuProbe = { [weak self] in
                    guard let self, let contextMenuReceiptPath else { return }
                    runIsolatedContextMenuProbe(receiptPath: contextMenuReceiptPath)
                }
            }
            if verticalHitReceiptPath?.isEmpty == false {
                server.onQAVerticalHitProbe = { [weak self] in
                    guard let self, let verticalHitReceiptPath else { return }
                    runIsolatedVerticalHitProbe(receiptPath: verticalHitReceiptPath)
                }
            }
        #endif

        // Wire the send-command closure so BarView buttons -> socket -> MCP clients
        voiceState.sendCommand = { [weak server, weak self] cmd in
            self?.logClickDispatch(cmd)
            if cmd["cmd"] as? String == "clone_engine" {
                let ack = self?.cloneEngineController?.handle(cmd) ?? CloneEngineController.acknowledgement(cmd, reason: "isolated_app")
                self?.voiceState.handleEvent(ack)
            } else { server?.sendCommandToOwner(command: cmd) }
        }
        voiceState.inputDeviceLossMonitor = InputDeviceLossMonitor { [weak voiceState] reason, captureID, deviceID in
            voiceState?.sendCommand?([
                "cmd": "input_device_lost", "reason": reason, "capture_id": captureID, "device_id": Int(deviceID),
            ])
        }
        configurePanelStateObservation()
        voiceState.onHistoryArchiveChange = { path in
            // Materialize the changed row on the archive actor. Known-path events patch History in place;
            // they must not cancel paging or replace every row while the user is selecting text.
            Task {
                await SettingsHistoryArchiveChangeNotifier.post(entryPath: path)
            }
        }
        voiceState.onPolishStatusChange = { [weak self] in
            self?.refreshSettingsWindowAnchorState()
        }
        voiceState.diagnosticLogger = { [weak self] event, details in
            if ClickTelemetry.events.contains(event) {
                self?.logClick(event: event, fields: details)
            } else {
                self?.logDiagnostic(event: event, details: details)
            }
        }
        configurePillContextMenu()
        configureRecordingWing()

        server.onUpdateGateDrain = { [weak self] request in
            guard let self else { return nil }
            let reply = NativeDrainParticipant.reply(request, ownedDaemonPID: daemonController.ownedProcessIdentifier,
                                                idle: voiceState.isUpdateDrainIdle &&
                NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "com.voicelayer.voicebar")
                    .filter { !$0.isTerminated }.map(\.processIdentifier) == [ProcessInfo.processInfo.processIdentifier],
                                                gate: .shared)
            if reply != nil {
                if request["action"] as? String == "quit" { voiceState.closeListDelivery?() }
                else { voiceState.drainListDelivery?() }
            }
            if reply != nil, request["action"] as? String == "quit" {
                // Commit before returning ACK; later ingress cannot rescind an acknowledged quit.
                terminationPolicy.authorize(.controlledUpdate)
            }
            return reply
        }
        server.onUpdateGateDrainReplySent = { [weak self] request in
            guard request["action"] as? String == "quit" else { return }
            self?.requestTermination(.controlledUpdate, lease: request["lease"] as? [String: Any])
        }
        server.onCloneEngineCommand = { [weak self] command in
            self?.cloneEngineController?.handle(command) ?? CloneEngineController.acknowledgement(command, reason: "isolated_app")
        }
        cloneEngineController?.onChange = { [weak server, weak self] event in
            self?.voiceState.handleEvent(event)
            self?.cloneEngineControl.receive(snapshot: self?.voiceState.cloneEngine)
            server?.publishCloneEngine(event)
        }
        if let controller = cloneEngineController {
            voiceState.handleEvent(controller.snapshot.payload)
            cloneEngineControl.receive(snapshot: voiceState.cloneEngine)
            server.publishCloneEngine(controller.snapshot.payload)
            controller.open()
        }
        server.start()
        _ = daemonController.activateIfNeeded()

        // Socket control uses the same gestures even when QA skips the native event tap.
        configureHotkeyCallbacks()
        startPressRecorder()
        if VoiceBarDefaults.shouldStartHotkey() {
            setupHotkey()
        }
        configureWakeRecovery()
        scheduleFirstRunSetupIfNeeded()

        // Floating pill
        refreshNotchPresentationModel()
        let initialLayout = currentPanelLayout()
        notchHostWindow.livePanelWindow = { [weak self] in self?.panel }
        let barView = BarView(
            state: voiceState,
            commandRouter: commandRouter,
            onOpenSettings: { [weak self] in self?.openSettingsWindow() },
            onOpenHistory: { [weak self] in self?.openSettingsWindow(tab: .history) },
            presentationModel: notchPresentationModel,
            morphSelection: notchMorphSelection,
            includesPanelOutsets: true,
            onOpenMicrophonePicker: { [weak self] in
                // The handoff schedules the (modal) menu after the chevron's own click finishes.
                self?.notchSurfaceHandoff.requestMenu(.microphone)
            },
            onOpenSetupSettings: { [weak self] in self?.openSetupAttentionSettings() },
            historyBridge: notchHistoryBridge,
            onOpenNotchMenu: { [weak self] in self?.notchSurfaceHandoff.requestMenu(.notch) },
            onCancelNotchMenu: { [weak self] in self?.notchSurfaceHandoff.cancelQueuedMenu() },
            surface: notchSurface,
            settingsDrawer: makeNotchSettingsDrawerContext(),
            hostWindow: notchHostWindow
        )
        let hosting = PillHostingView(rootView: barView)
        hosting.activeHitTestProvider = { [weak self] point in
            self?.currentPanelHitGate().containsInteractiveContent(point, now: Self.hitGateClock()) ?? false
        }
        hosting.renderedSurfaceHitTestProvider = { [weak self] point in
            self?.currentPanelHitGate().containsVisibleSurface(point, now: Self.hitGateClock()) ?? false
        }
        hosting.hoverExpansionHitTestProvider = { [weak self] point in
            self?.currentPanelLayout().containsHoverExpansion(point) ?? false
        }
        hosting.hoverRetentionHitTestProvider = { [weak self] point in
            self?.currentPanelLayout().containsHoverRetention(point) ?? false
        }
        hosting.onHoverChanged = { [weak self] hovering in
            guard let self else { return }
            if hovering { refreshPermissionHealth(.notchHovered) }
            voiceState.setHoveringFromDebouncedPointer(hovering)
            notchPresentationModel.setHovered(hovering)
        }
        hosting.onPointerMoved = { [weak self] point in
            self?.synchronizePanelMouseEventPassthrough(localPoint: point)
            self?.noteRetainedReadbackHover(at: point)
        }
        panelPointerMovementHandler = { [weak hosting] point in
            hosting?.handlePointerMovement(at: point)
        }
        panelHoverReset = { [weak hosting] in
            hosting?.resetHover()
        }
        hosting.frame = NSRect(
            x: 0, y: 0,
            width: initialLayout.panelSize.width,
            height: initialLayout.panelSize.height
        )
        // A resized NSHostingView may otherwise draw one stale SwiftUI layer
        // beyond its new window bounds. That leaked the teleprompter label for
        // one captured frame after the material had already collapsed.
        hosting.wantsLayer = true
        hosting.layer?.masksToBounds = true

        // Load saved position
        if let saved = defaults.object(forKey: Self.horizontalOffsetKey) as? Double {
            horizontalOffset = max(0.05, min(0.95, CGFloat(saved)))
        }
        if let saved = defaults.object(forKey: Self.verticalOffsetKey) as? Double {
            verticalOffset = max(0.0, min(0.95, CGFloat(saved)))
        }
        anchorMode = anchorPreferences.loadAnchorMode()

        let pill = FloatingPillPanel(content: hosting)
        if VoiceBarIsolatedCapturePlacement.isEnabled() {
            pill.level = .normal
        }
        pill.contextMenuProvider = { [weak self] in
            self?.pillContextMenuController.makeMenu() ?? NSMenu()
        }
        pill.activeHitTestProvider = { [weak self] point in
            self?.currentPanelHitGate().containsInteractiveContent(point, now: Self.hitGateClock()) ?? false
        }
        pill.contextMenuHitTestProvider = { [weak self] point in
            self?.currentPanelHitGate().containsVisibleSurface(point, now: Self.hitGateClock()) ?? false
        }
        pill.onUserInteraction = { [weak self] in
            self?.retainedReadbackDismissalCoordinator.noteInteraction()
        }
        pill.isPillDragEnabled = anchorMode.allowsFreeDrag
        pill.alphaValue = 0
        pill.delegate = self
        panel = pill
        configurePanelDiagnostics(pill)
        positionPanel(pill, on: nil)
        pill.isMovableByWindowBackground = anchorMode.allowsFreeDrag &&
            VoiceBarPresentation.isPanelDraggable(mode: voiceState.mode)
        applyPanelLayout(animated: false)
        _ = synchronizePanelBackingScale(
            reason: "pre_attach",
            forceRerasterization: true
        )
        orderPanelFront(reason: "launch")
        completePanelFirstRender()
        voiceState.beginIdleCollapseCountdown()
        if let panelScreen = pill.screen {
            currentScreenIndex = NSScreen.screens.firstIndex(of: panelScreen) ?? currentScreenIndex
        }

        // Save position when user drags the pill
        moveObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification,
            object: pill,
            queue: .main
        ) { [weak self] _ in
            guard NSEvent.pressedMouseButtons != 0 else { return }
            self?.savePanelPosition()
        }

        // R0856-12: the idle wings stay while VoiceBar's own Settings or popover window has focus.
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
                     NSWindow.willCloseNotification, NSApplication.didResignActiveNotification] {
            windowFocusObservers.append(NotificationCenter.default.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] _ in
                // Resign and close fire before AppKit settles the next key window; read it after.
                DispatchQueue.main.async { self?.synchronizeVoiceBarWindowFocus() }
            })
        }

        // Track mouse across screens — move pill to whichever monitor the cursor is on
        mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] _ in
            self?.handleMouseMoved()
        }

        displayObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.logDiagnostic(event: "notch_screen_parameters_changed")
            self?.reapplyAnchoredPanelPosition()
        }
        if VoiceLayerPaths.enforcesSingletonInstance {
            refreshAvailableMicrophones()
            microphonePriorityTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
                self?.refreshAvailableMicrophones()
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        performTerminationCleanup()
    }

    private func performTerminationCleanup() {
        voiceState.closeListDelivery?()
        responsivenessWatchdog.stop()
        errorLogRotator.stop()
        stopPermissionHealth()
        memoryPressureSource?.cancel()
        memoryPressureSource = nil
        microphonePriorityTimer?.invalidate()
        microphonePriorityTimer = nil
        if let isolatedInstanceMarkerPID {
            VoiceBarInstanceIsolationRegistry.unregister(pid: isolatedInstanceMarkerPID)
            self.isolatedInstanceMarkerPID = nil
        }
        snoozeTask?.cancel()
        playbackEdgeLayoutTask?.cancel()
        settingsWindow?.close()
        for observer in settingsSceneObservers {
            NotificationCenter.default.removeObserver(observer)
        }
        settingsSceneObservers.removeAll()
        windowFocusObservers.forEach(NotificationCenter.default.removeObserver)
        windowFocusObservers.removeAll()
        hotkeyListener.stop()
        tearDownLevelMonitor()
        cloneEngineController?.quit()
        daemonController.stop()
        pressCapture.recorder?.shutdown() // After the daemon, which may still be reading the end of a take.
        socketServer?.stop()
        if let monitor = mouseMonitor {
            NSEvent.removeMonitor(monitor)
            mouseMonitor = nil
        }
        panelPointerMovementHandler = nil
        panelHoverReset = nil
        if let observer = moveObserver {
            NotificationCenter.default.removeObserver(observer)
            moveObserver = nil
        }
        if let observer = displayObserver {
            NotificationCenter.default.removeObserver(observer)
            displayObserver = nil
        }
        for observer in panelDiagnosticObservers {
            NotificationCenter.default.removeObserver(observer)
        }
        panelDiagnosticObservers.removeAll()
        for observer in workspaceNotificationObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
        }
        workspaceNotificationObservers.removeAll()
        terminationSignalSource?.cancel()
        terminationSignalSource = nil
    }

    /// 2.3 N1: the recording wing names the default input, the device sox opens (a property read only).
    private func configureRecordingWing() {
        voiceState.recordingMicrophoneNameProvider = { MicrophoneDeviceManager.selectedInputDeviceName() }
    }

    private func configurePillContextMenu() {
        pillContextMenuController.unsavedRecoverySource = voiceState
        // 2.4 Lane A: the full build line ("abc1234 · ahead of release by 14 commits"), never "ahead of release" alone.
        pillContextMenuController.updateStatusProvider = { [weak self] in
            guard let self else { return nil }
            let installed = VoiceBarInstalledVersion.current()
            return VoiceBarBuildLine.menuStatus(installed: installed, describe: .current(), status: menuUpdateStatus)
        }
        pillContextMenuController.transcriptProvider = { [weak self] in
            self?.voiceState.latestReusableTranscript ?? ""
        }
        pillContextMenuController.recentTranscriptionEntriesProvider = { [weak self] in
            self?.voiceState.recentTranscriptionEntries ?? []
        }
        pillContextMenuController.defaultMicrophoneNameProvider = { [weak self] in
            self?.defaultMicrophoneName()
        }
        pillContextMenuController.microphonePickerRowsProvider = { [weak self] in
            guard let self else { return [] }
            return MicrophonePickerRow.rows(
                from: microphonePrioritySnapshot(devices: MicrophoneDeviceManager.availableInputDevices())
            )
        }
        pillContextMenuController.onOpenSettings = { [weak self] in
            self?.openSettingsWindow()
        }
        pillContextMenuController.isSnoozedProvider = { [weak self] in
            self?.isSnoozed ?? false
        }
        pillContextMenuController.hideDisabledReasonProvider = { [weak self] in self?.voiceState.hideDisabledReason }
        pillContextMenuController.onSnooze = { [weak self] in
            self?.snoozeForOneHour()
        }
        pillContextMenuController.onUnsnooze = { [weak self] in
            self?.unsnoozeNow()
        }
        pillContextMenuController.onChangeMicrophone = { [weak self] in
            self?.openMicrophonePrioritySettings()
        }
        pillContextMenuController.onPasteLastTranscript = { [weak self] in
            self?.logDiagnostic(event: "context_menu_paste_last_transcript_tapped")
            self?.voiceState.repasteLastTranscript(source: "context_menu_latest")
        }
        pillContextMenuController.onCopyLastTranscript = { [weak self] in
            self?.logDiagnostic(event: "context_menu_copy_last_transcript_tapped")
            self?.voiceState.copyLastTranscript()
        }
        pillContextMenuController.canRetranscribeLatestProvider = { [weak self] in
            self?.voiceState.canRetranscribeLatestCapture(
                hasLatestCapture: FileManager.default.fileExists(atPath: VoiceLayerPaths.retainedRecordingPath)
            ) ?? false
        }
        pillContextMenuController.retranscribeLatestDisabledReasonProvider = { [weak self] in
            guard let self else { return "VoiceLayer is disconnected" }
            return voiceState.historyRetranscriptionAvailability.reason ??
                (FileManager.default.fileExists(atPath: VoiceLayerPaths.retainedRecordingPath) ? nil : "No recording is available")
        }
        pillContextMenuController.onRetranscribeLatest = { [weak self] in
            self?.logDiagnostic(event: "context_menu_retranscribe_latest_tapped")
            self?.voiceState.retranscribeLastCapture()
        }
        pillContextMenuController.onPasteTranscript = { [weak self] transcript in
            self?.logDiagnostic(event: "context_menu_paste_recent_transcript_tapped")
            self?.voiceState.repasteTranscript(transcript, source: "context_menu_history")
        }
        pillContextMenuController.onQuit = { [weak self] in
            self?.quitFromMenuBar()
        }
    }

    #if VOICEBAR_QA
        private func runIsolatedContextMenuProbe(receiptPath: String) {
            guard VoiceBarIsolatedCapturePlacement.isEnabled(),
                  !VoiceLayerPaths.enforcesSingletonInstance,
                  let panel,
                  let contentView = panel.contentView
            else {
                NSLog("[VoiceBar] Refusing context-menu probe outside isolated offscreen QA")
                return
            }

            let layout = currentPanelLayout()
            let renderedCore = NSPoint(
                x: layout.visibleContentRect.minX + layout.presentation.geometry.coreMidX,
                y: layout.visibleContentRect.minY + layout.presentation.geometry.lowerSurfaceHeight
                    + (layout.presentation.geometry.topHeight / 2)
            )
            guard layout.containsVisibleSurface(renderedCore),
                  !layout.containsInteractiveContent(renderedCore)
            else {
                NSLog("[VoiceBar] Context-menu probe could not resolve a rendered glass point")
                return
            }

            let transparentMargin = NSPoint(x: 1, y: 1)
            Self.applyPanelMouseEventPassthrough(
                panel,
                layout: layout,
                pointer: transparentMargin,
                isIsolatedCapture: false
            )
            guard panel.ignoresMouseEvents,
                  contentView.hitTest(transparentMargin) == nil
            else {
                NSLog("[VoiceBar] Context-menu probe found an admitted transparent margin")
                return
            }
            Self.applyPanelMouseEventPassthrough(
                panel,
                layout: layout,
                pointer: renderedCore,
                isIsolatedCapture: false
            )
            guard !panel.ignoresMouseEvents,
                  contentView.hitTest(renderedCore) != nil,
                  panel.shouldHandleContextMenu(at: renderedCore)
            else {
                NSLog("[VoiceBar] Context-menu probe failed a rendered-surface event gate")
                return
            }

            let menu = NSMenu(title: "VoiceBar context-menu acceptance")
            menu.addItem(withTitle: "Context menu opened", action: nil, keyEquivalent: "")
            let originalProvider = panel.contextMenuProvider
            panel.contextMenuProvider = { menu }
            let observer = NotificationCenter.default.addObserver(
                forName: NSMenu.didBeginTrackingNotification,
                object: menu,
                queue: .main
            ) { _ in
                do {
                    try "window_event_gate=passed\nright_click_context_menu=passed\n".write(
                        toFile: receiptPath,
                        atomically: true,
                        encoding: .utf8
                    )
                } catch {
                    NSLog(
                        "[VoiceBar] Could not write context-menu receipt at %@: %@",
                        receiptPath,
                        String(describing: error)
                    )
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    menu.cancelTracking()
                }
            }
            defer {
                NotificationCenter.default.removeObserver(observer)
                panel.contextMenuProvider = originalProvider
            }

            guard let event = NSEvent.mouseEvent(
                with: .rightMouseDown,
                location: renderedCore,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: panel.windowNumber,
                context: nil,
                eventNumber: 1,
                clickCount: 1,
                pressure: 1
            ) else {
                NSLog("[VoiceBar] Context-menu probe could not synthesize rightMouseDown")
                return
            }

            panel.sendEvent(event)
        }

        private func runIsolatedVerticalHitProbe(receiptPath: String) {
            guard VoiceBarIsolatedCapturePlacement.isEnabled(),
                  !VoiceLayerPaths.enforcesSingletonInstance,
                  let panel,
                  let hosting = panel.contentView as? PillHostingView<BarView>
            else {
                NSLog("[VoiceBar] Refusing vertical-hit probe outside isolated offscreen QA")
                return
            }

            let originalPointerHandler = hosting.onPointerMoved
            let originalCommandWriter = voiceState.sendCommand
            var commands: [String] = []
            hosting.onPointerMoved = { [weak self] point in
                self?.synchronizePanelMouseEventPassthrough(
                    localPoint: point,
                    isIsolatedCapture: false
                )
            }
            voiceState.sendCommand = { command in
                if let name = command["cmd"] as? String {
                    commands.append(name)
                }
            }
            defer {
                hosting.onPointerMoved = originalPointerHandler
                voiceState.sendCommand = originalCommandWriter
                panel.ignoresMouseEvents = false
            }

            let expectedClicks: [(rectIndex: Int, command: String)] = [
                (2, "stop"),
                (1, "cancel"),
                (0, "set_recording_hold"),
            ]
            for expected in expectedClicks {
                voiceState.mode = .recording
                voiceState.recordingMode = "vad"
                voiceState.isConnected = true
                voiceState.isCollapsed = false
                refreshNotchPresentationAndPanelLayout(animated: false)
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))

                let layout = currentPanelLayout()
                let region = VoiceBarNotchHitRegion(
                    geometry: layout.presentation.geometry,
                    configuration: Self.notchInteractionConfiguration(
                        for: voiceState,
                        visualState: layout.presentation.visualState,
                        bandState: layout.presentation.bandState,
                        visibleCoreOcclusionInset: layout.presentation.visibleCoreOcclusionInset
                    )
                )
                guard region.rects.indices.contains(expected.rectIndex) else {
                    NSLog("[VoiceBar] Vertical-hit probe could not resolve recording control %d", expected.rectIndex)
                    return
                }
                let controlRect = region.rects[expected.rectIndex].offsetBy(
                    dx: layout.visibleContentRect.minX,
                    dy: layout.visibleContentRect.minY
                )
                let topGlyphPoint = NSPoint(x: controlRect.midX, y: controlRect.maxY - 1)
                guard let movedEvent = NSEvent.mouseEvent(
                    with: .mouseMoved,
                    location: topGlyphPoint,
                    modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: panel.windowNumber,
                    context: nil,
                    eventNumber: expected.rectIndex + 1,
                    clickCount: 0,
                    pressure: 0
                ) else {
                    NSLog("[VoiceBar] Vertical-hit probe could not synthesize mouseMoved")
                    return
                }
                hosting.mouseMoved(with: movedEvent)
                guard !panel.ignoresMouseEvents,
                      layout.containsInteractiveContent(topGlyphPoint),
                      hosting.hitTest(topGlyphPoint) != nil
                else {
                    NSLog(
                        "[VoiceBar] Vertical-hit probe rejected visible control top at %@",
                        NSStringFromPoint(topGlyphPoint)
                    )
                    return
                }

                let commandCount = commands.count
                guard let downEvent = NSEvent.mouseEvent(
                    with: .leftMouseDown,
                    location: topGlyphPoint,
                    modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: panel.windowNumber,
                    context: nil,
                    eventNumber: (expected.rectIndex * 2) + 10,
                    clickCount: 1,
                    pressure: 1
                ), let upEvent = NSEvent.mouseEvent(
                    with: .leftMouseUp,
                    location: topGlyphPoint,
                    modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime + 0.01,
                    windowNumber: panel.windowNumber,
                    context: nil,
                    eventNumber: (expected.rectIndex * 2) + 11,
                    clickCount: 1,
                    pressure: 0
                ) else {
                    NSLog("[VoiceBar] Vertical-hit probe could not synthesize control click")
                    return
                }
                panel.sendEvent(downEvent)
                panel.sendEvent(upEvent)
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
                guard commands.count == commandCount + 1,
                      commands.last == expected.command
                else {
                    let details = "expected=\(expected.command) commands=\(commands.joined(separator: ",")) "
                        + "mode=\(voiceState.mode) recordingMode=\(voiceState.recordingMode ?? "nil") "
                        + "hold=\(voiceState.isRecordingHoldEngaged)"
                    NSLog("[VoiceBar] Vertical-hit probe did not route: %@", details)
                    return
                }
            }

            voiceState.mode = .recording
            voiceState.recordingMode = "vad"
            voiceState.isConnected = true
            voiceState.isCollapsed = false
            refreshNotchPresentationAndPanelLayout(animated: false)
            let finalLayout = currentPanelLayout()
            let bottomShadowPoint = NSPoint(
                x: finalLayout.interactiveHitRect.midX,
                y: finalLayout.visibleContentRect.minY - 1
            )
            guard let movedEvent = NSEvent.mouseEvent(
                with: .mouseMoved,
                location: bottomShadowPoint,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: panel.windowNumber,
                context: nil,
                eventNumber: 20,
                clickCount: 0,
                pressure: 0
            ) else {
                NSLog("[VoiceBar] Vertical-hit probe could not synthesize boundary mouseMoved")
                return
            }
            hosting.mouseMoved(with: movedEvent)
            guard panel.ignoresMouseEvents,
                  !finalLayout.containsVisibleSurface(bottomShadowPoint)
            else {
                NSLog("[VoiceBar] Vertical-hit probe captured the bottom-only shadow lane")
                return
            }

            do {
                try "surface_vertical_boundary=passed\nrecording_control_top_clicks=3\n".write(
                    toFile: receiptPath,
                    atomically: true,
                    encoding: .utf8
                )
            } catch {
                NSLog(
                    "[VoiceBar] Could not write vertical-hit receipt at %@: %@",
                    receiptPath,
                    String(describing: error)
                )
            }
        }
    #endif

    func configureCaptureFailurePresentation(_ server: SocketServer, controller: VoiceBarDaemonController? = nil) {
        if let controller { daemonController = controller }
        daemonController.isMicrophonePromptHidden = { [weak self] in
            guard let self else { return true }
            return isSnoozed || voiceState.isHidden
        }
        server.onCaptureFailure = { [weak self] failureType in
            // The existing wire identifies capture failures, but cannot positively
            // identify background origin. Missing/ambiguous provenance must surface.
            self?.daemonController.handleCaptureFailure(type: failureType, userInitiated: true)
        }
        server.onCaptureResolved = { [weak self] in
            self?.daemonController.clearDeferredMicrophonePermissionPrompt()
        }
    }

    private func snoozeForOneHour() {
        guard voiceState.hideDisabledReason == nil else { return }
        commandRouter.cancelWaitingPress() // Hide ends a waiting press, as it cancels a capture.
        pressCapture.recorder?.armed = false
        pressCapture.escape()
        snoozeTask?.cancel()
        isSnoozed = true
        snoozedUntil = Date().addingTimeInterval(3600)
        voiceState.snooze(until: snoozedUntil)
        playbackEdgeLayoutTask?.cancel()
        notchSurfaceHandoff.cancelQueuedMenu()
        notchSurface.hide()
        MainActor.assumeIsolated { notchHostWindow.stop() }
        panel?.makeFirstResponder(nil)
        panel?.orderOut(nil)
        logDiagnostic(event: "panel_order_out", details: ["reason": "snooze"])

        let sleep = snoozeSleep
        snoozeTask = Task { @MainActor [weak self] in
            try? await sleep()
            guard let self, !Task.isCancelled else { return }
            unsnoozeNow()
        }
    }

    func unsnoozeNow() {
        snoozeTask?.cancel()
        playbackEdgeLayoutTask?.cancel()
        let wasHidden = isSnoozed || voiceState.isHidden
        snoozedUntil = nil
        if wasHidden {
            // Keep mode callbacks behind the ordering gate until the fresh shell is committed.
            isSnoozed = true
            var transaction = Transaction(animation: nil)
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                voiceState.unsnooze()
                refreshNotchPresentationAndPanelLayout(animated: false)
                notchPresentationModel.prepareForPresentation()
                reapplyAnchoredPanelPosition()
                panel?.contentView?.needsLayout = true
                panel?.contentView?.layoutSubtreeIfNeeded()
                panel?.contentView?.displayIfNeeded()
            }
        } else {
            voiceState.unsnooze()
            refreshNotchPresentationAndPanelLayout(animated: false)
            reapplyAnchoredPanelPosition()
        }
        isSnoozed = false
        MainActor.assumeIsolated {
            notchHostWindow.livePanelWindow = { [weak self] in self?.panel }
            notchHostWindow.rebind(panel)
        }
        orderPanelFront(reason: "unsnooze")
        presentAutomaticSetupIfNeeded()
        daemonController.presentDeferredMicrophonePermissionPrompt()
    }

    private func orderPanelFront(reason: String, regardless: Bool = false) {
        guard let panel, !isSnoozed, !voiceState.isHidden else { return }
        #if VOICEBAR_QA
        onPanelPresentationForTesting?(notchPresentationModel.presentation,
                                       notchPresentationModel.presentationGeneration)
        #endif
        guard NotchPanelVisibility.present(panel, isHidden: isSnoozed || voiceState.isHidden,
                                           regardless: regardless) else { return }
        logDiagnostic(event: "panel_order_front", details: ["reason": reason])
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        defer { controlledUpdateLease = nil }
        var ownsServer = socketServer != nil
        var gate: NativeUpdateGate = .shared
        #if VOICEBAR_QA
        ownsServer = terminationOwnsServerForTesting ?? ownsServer
        gate = terminationGateForTesting ?? gate
        #endif
        let reply = terminationPolicy.reply(
            enforcesSingleton: VoiceLayerPaths.enforcesSingletonInstance,
            voiceBusy: voiceState.isSavingDictationForQuit && ownsServer,
            gatePermitsQuit: !ownsServer || gate.permitsTermination(controlledLease: controlledUpdateLease)
        )
        if reply == .terminateLater {
            guard !quitSavePending else { return .terminateLater }
            quitSavePending = true
            voiceState.reportQuitRefusal(gateBlocked: true, message: "Saving dictation before quitting…")
            voiceState.stop()
            Task { @MainActor [weak self] in
                guard let self else { return }
                var now: () -> ContinuousClock.Instant = { ContinuousClock().now }
                var sleep: (Duration) async -> Void = { try? await Task.sleep(for: $0) }
                #if VOICEBAR_QA
                now = self.terminationSaveNowForTesting ?? now
                sleep = self.terminationSaveSleepForTesting ?? sleep
                #endif
                await VoiceBarQuitDeferral.waitWhileSaving({ self.voiceState.isSavingDictationForQuit }, now: now, sleep: sleep)
                self.quitSavePending = false
                #if VOICEBAR_QA
                if let cleanup = self.terminationCleanupForTesting { cleanup(); return }
                #endif
                self.performTerminationCleanup()
                sender.reply(toApplicationShouldTerminate: true)
            }
            return .terminateLater
        }
        guard reply == .terminateNow else { return reply }

        // Clean shutdown — exit code 0 so launchd KeepAlive.SuccessfulExit:false
        // does NOT respawn. Only crashes (non-zero) trigger restart.
        #if VOICEBAR_QA
        if let terminationCleanupForTesting { terminationCleanupForTesting(); return reply }
        #endif
        performTerminationCleanup()
        return reply
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false // keep running as a menu-bar agent
    }

    private func promptForAccessibilityIfNeeded() {
        // Request Accessibility permission (needed for CGEvent paste-on-record-end).
        // Shows the macOS permission dialog on first launch and after revocation.
        let trusted = Self.isAccessibilityTrusted(prompt: true)
        NSLog("[VoiceBar] Accessibility trusted on launch: %@", trusted ? "YES" : "NO — paste will not work")
        guard !trusted else { return }

        DispatchQueue.main.async {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "VoiceBar needs Accessibility permission to paste"
            alert.informativeText = "Grant VoiceBar in System Settings > Privacy & Security > Accessibility, then try paste again."
            alert.addButton(withTitle: "Open Settings")
            alert.addButton(withTitle: "Later")
            if alert.runModal() == .alertFirstButtonReturn,
               let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(url)
            }
        }
    }

    private func configureGatekeptVoiceStateDependencies() {
        voiceState.simulatedPasteHandler = {
            Self.simulatePaste()
        }
        let listMachine = MainActor.assumeIsolated { ListDeliveryMachine(permitsNewDelivery: { NativeUpdateGate.shared.permitsNewVoice() }) }
        voiceState.listDeliveryActive = { MainActor.assumeIsolated { listMachine.isActive } }
        voiceState.drainListDelivery = { MainActor.assumeIsolated { listMachine.drain() } }
        voiceState.closeListDelivery = { MainActor.assumeIsolated { listMachine.close() } }
        let activationEpoch = ListDeliveryActivationEpoch()
        voiceState.listTypingHandler = { text, pid, eligibility, completion in
            var capturedEpoch: UInt64 = 0
            let worker = ListDeliveryAXWorker(pid: pid, eligibility: eligibility)
            MainActor.assumeIsolated { listMachine.deliver(text, env: .init(
                worker: { request, reply in worker.request(request, completion: reply) },
                guardTarget: { activationEpoch.value == capturedEpoch && !IsSecureEventInputEnabled()
                    && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid },
                post: { Self.typeTextGuarded($0, expectedPID: pid,
                    matchesCapturedTarget: worker.matchesForPost, postToTarget: eligibility != nil) },
                started: { capturedEpoch = activationEpoch.value },
                diagnostic: { [weak self] in self?.logDiagnostic(event: "list_aware", details: ["result": $0]) }
            ), completion: completion) }
        }
        voiceState.textTypingHandler = { text in
            Self.typeText(text)
        }
        voiceState.guardedTextTypingHandler = { text, pid in
            Self.typeTextGuarded(text, expectedPID: pid)
        }
        voiceState.ownedTextTypingHandler = { text, pid, matches in
            Self.typeTextGuarded(text, expectedPID: pid, matchesCapturedTarget: matches, postToTarget: true)
        }
        voiceState.accessibilityTrustChecker = { prompt in
            Self.isAccessibilityTrusted(prompt: prompt)
        }
        voiceState.secureInputEnabledProvider = { IsSecureEventInputEnabled() }
        voiceState.asyncDictationInsertionHandlerProvider = {
            if let editor = LocalDictationTarget.focusedEditor { return LocalDictationTarget.insertion(for: editor) }
            return CommandModeAXHelper.captureFocusedInsertionHandler()
        }
        voiceState.dictationTargetIdentityProvider = { CommandModeAXHelper.captureFocusedTargetIdentity() }
        voiceState.focusedTargetEligibilityProvider = {
            let app = NSWorkspace.shared.frontmostApplication
            return LocalDictationTarget.captureEligibility(frontmostPID: app?.processIdentifier,
                editor: LocalDictationTarget.focusedEditor) {
                let bundle = app?.bundleIdentifier ?? ""
                let typedHost = TerminalPasteTargets.isTerminal(bundle)
                    || ["com.t3tools.t3code", "net.imput.helium", "com.google.GeminiMacOS"].contains(bundle)
                    || app.map { ChromiumFamilyApps.contains(bundleURL: $0.bundleURL) } == true
                return CommandModeAXHelper.captureFocusedTargetEligibility(requiresWritableAX: !typedHost,
                    allowsTerminalGroup: TerminalPasteTargets.isTerminal(bundle))
            }
        }
        DictationFocusRecovery.live.install(on: voiceState)
        voiceState.selectionTextCaptureHandler = { completion in
            SpeakSelectionCapture().capture(completion: completion)
        }
        voiceState.clipboardTextReadHandler = { isCurrent, completion in
            SpeakSelectionCapture().readClipboard(isCurrent: isCurrent, completion: completion)
        }
        RetainedRecordingPreview.urlProvider = {
            URL(fileURLWithPath: VoiceLayerPaths.retainedRecordingPath)
        }
    }

    /// Simulate Cmd+V via CGEvent. Requires Accessibility permission.
    /// Returns true if paste was posted, false if blocked (S3 fix: caller checks this).
    @discardableResult
    private static func simulatePaste() -> Bool {
        guard isAccessibilityTrusted(prompt: false) else {
            NSLog("[VoiceBar] simulatePaste: Accessibility not granted")
            return false
        }
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            NSLog("[VoiceBar] simulatePaste: failed to create CGEventSource")
            return false
        }
        let vKey: CGKeyCode = 0x09 // V
        let commandKey: CGKeyCode = 0x37
        let commandDown = CGEvent(keyboardEventSource: source, virtualKey: commandKey, keyDown: true)
        let vDown = CGEvent(keyboardEventSource: source, virtualKey: vKey, keyDown: true)
        let vUp = CGEvent(keyboardEventSource: source, virtualKey: vKey, keyDown: false)
        let commandUp = CGEvent(keyboardEventSource: source, virtualKey: commandKey, keyDown: false)
        guard let commandDown, let vDown, let vUp, let commandUp else {
            NSLog("[VoiceBar] simulatePaste: failed to create CGEvent")
            return false
        }
        let pasteFlags = CGEventFlags(rawValue: CGEventFlags.maskCommand.rawValue | 0x000008)
        vDown.flags = pasteFlags
        vUp.flags = pasteFlags
        commandDown.post(tap: .cghidEventTap)
        vDown.post(tap: .cghidEventTap)
        vUp.post(tap: .cghidEventTap)
        commandUp.post(tap: .cghidEventTap)
        return true
    }

    /// Type text into the focused app with synthesized keyboard events. Never
    /// touches the pasteboard — see the AIDEV-NOTE at VoiceState's paste call site.
    /// What goes into each event, and why no control character may, is
    /// `SynthesizedTyping`; the events themselves are `SynthesizedKeyEvents`.
    /// Requires Accessibility.
    @discardableResult
    private static func typeText(_ text: String) -> Bool {
        guard isAccessibilityTrusted(prompt: false) else {
            NSLog("[VoiceBar] typeText: Accessibility not granted")
            return false
        }
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            NSLog("[VoiceBar] typeText: failed to create CGEventSource")
            return false
        }
        guard let events = SynthesizedKeyEvents.events(
            for: SynthesizedTyping.keystrokes(for: text),
            source: source
        ) else {
            NSLog("[VoiceBar] typeText: failed to create CGEvent")
            return false
        }
        for event in events {
            event.post(tap: .cghidEventTap)
        }
        return true
    }

    private static func typeTextGuarded(_ text: String, expectedPID: pid_t, matchesCapturedTarget: () -> Bool = { true }, postToTarget: Bool = false) -> GuardedTypingResult {
        guard isAccessibilityTrusted(prompt: false),
              let source = CGEventSource(stateID: .hidSystemState) else { return .failed }
        return SynthesizedKeyEvents.postGuardedBatch(
            expectedPID: expectedPID,
            buildEvents: {
                SynthesizedKeyEvents.events(for: SynthesizedTyping.keystrokes(for: text), source: source)
            },
            frontmostPID: { NSWorkspace.shared.frontmostApplication?.processIdentifier },
            matchesCapturedTarget: { matchesCapturedTarget() && !IsSecureEventInputEnabled() },
            postEvent: { event in
                if postToTarget { event.postToPid(expectedPID) }
                else { event.post(tap: .cghidEventTap) }
            }
        )
    }

    private static func isAccessibilityTrusted(prompt: Bool) -> Bool {
        if prompt {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary
            return AXIsProcessTrustedWithOptions(options)
        }
        return AXIsProcessTrusted()
    }

    // MARK: - Hotkey setup

    /// Start the native event tap after the shared gesture callbacks are wired.
    private func setupHotkey() {
        applyHotkeyListenerOutcome(hotkeyListener.start())
        startPermissionHealth()
    }

    // MARK: - Permission health (2.3)

    /// Non-prompting reads only: `AVCaptureDevice.authorizationStatus`, `AXIsProcessTrusted()` and
    /// `CGPreflightListenEventAccess()`. None of them can show a TCC dialog.
    static func readPermissionHealth() -> PermissionHealthReading {
        let hotkey = HotkeyManager.currentPermissionStatus()
        return PermissionHealthReading(
            microphone: setupMicrophoneAuthorization(AVCaptureDevice.authorizationStatus(for: .audio)),
            accessibilityGranted: hotkey.accessibilityGranted,
            inputMonitoringGranted: hotkey.listenEventGranted
        )
    }

    /// Starts with the native F5 listener, so QA launches that skip the listener keep their seeded setup state.
    func startPermissionHealth() {
        guard !permissionHealth.isPolling else { return }
        permissionHealth.onRefresh = { [weak self] in self?.refreshHotkeyListenerHealth() }
        permissionHealth.onChange = { [weak self] reading, trigger in
            self?.applyPermissionHealth(reading, trigger: trigger)
        }
        permissionHealthActivationObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.refreshPermissionHealth(.appActivated)
        }
        permissionHealth.refresh(.launch, force: true)
        permissionHealth.startPolling()
    }

    /// Termination (and tests): stop the poll and the activation observer, so nothing reads or publishes afterwards.
    func stopPermissionHealth() {
        permissionHealth.stopPolling()
        if let observer = permissionHealthActivationObserver {
            NotificationCenter.default.removeObserver(observer)
            permissionHealthActivationObserver = nil
        }
    }

    /// A re-check from one of the seams (activation, Settings, notch hover, a capture ending). No-op until started.
    func refreshPermissionHealth(_ trigger: PermissionHealthTrigger, force: Bool = false) {
        guard permissionHealth.isPolling else { return }
        permissionHealth.refresh(trigger, force: force)
    }

    /// The tap can stop without a permission transition. Sample it on every health read.
    private func refreshHotkeyListenerHealth() {
        let enabled = hotkeyListener.isRunning
        guard hotkeyEnabled != enabled else { return }
        hotkeyEnabled = enabled
        voiceState.setHotkeyEnabled(enabled)
        refreshSettingsWindowAnchorState()
    }

    /// The popover's setup row: General › Setup's first broken step from the latest health reading. Nil when healthy,
    /// and nil before the monitor starts (QA launches that skip the listener).
    func menuBarSetupAlert() -> MenuBarSetupAlert? {
        guard let reading = permissionHealth.reading else { return nil }
        return MenuBarSetupAlert(setup: SettingsGeneralSetup(
            permissions: SetupPermissionsStep(snapshot: reading.snapshot(hotkeyListenerActive: hotkeyEnabled)).rows,
            hotkeyListenerActive: hotkeyEnabled, f5CheckedAt: nil, voice: nil
        ))
    }

    /// Permission status only. The paired onRefresh callback samples live tap health without restarting it;
    /// a stopped listener offers "Restart F5 listener" in Settings.
    private func applyPermissionHealth(_ reading: PermissionHealthReading, trigger: PermissionHealthTrigger) {
        if trigger != .launch, trigger != .listenerChanged {
            NSLog("[VoiceBar] Permission health changed (%@): missing %@", trigger.rawValue,
                  reading.missingPermissions.map { "\($0)" }.joined(separator: ", "))
        }
        missingHotkeyPermissions = reading.missingHotkeyPermissions
        voiceState.setSetupMissingPermissions(reading.missingPermissions)
        refreshSettingsWindowAnchorState()
    }

    /// L105: where the bindings are saved (the app's defaults; tests point it at their own suite).
    lazy var hotkeyBindingsStore: UserDefaults = defaults

    /// The confirmed key and active mouse roles. The key is saved only after its native press.
    private(set) lazy var hotkeyBindings = VoiceBarHotkeyBindings.load(from: hotkeyBindingsStore)
    private var requestedHotkeyBindings: VoiceBarHotkeyBindings?
    private let suppressedMousePresses = SuppressedDictationMousePresses()

    /// The one binding state every Settings surface reads (Codex r1 on #980: per-surface copies undid each other).
    lazy var hotkeyBindingsModel: HotkeyBindingsModel = MainActor.assumeIsolated {
        HotkeyBindingsModel(
            bindings: hotkeyBindings,
            disabledReason: { [weak self] in self?.hotkeyRebindDisabledReason },
            apply: { [weak self] next, done in
                guard let self else { done("VoiceBar is shutting down."); return }
                applyHotkeyBindings(next, completion: done)
            }
        )
    }

    /// Why the rebinding rows are locked right now: a recording or a held key must keep the key that ends it.
    var hotkeyRebindDisabledReason: String? {
        voiceState.mode == .recording || gestureStateMachine.state != .idle
            ? "Finish the recording to change the dictation key." : nil
    }

    /// Rebuild one tap with the confirmed key and the requested mouse roles. The selected key remains pending
    /// until the tap accepts its press. On activation failure, attempt to restore the previous listener.
    func applyHotkeyBindings(_ next: VoiceBarHotkeyBindings, completion: @escaping (String?) -> Void) {
        let previousRequest = requestedHotkeyBindings
        guard next != (previousRequest ?? hotkeyBindings) else { completion(nil); return }
        if let reason = hotkeyRebindDisabledReason { completion(reason); return }
        requestedHotkeyBindings = next
        // A QA run that skips the native tap never gains one from a binding change.
        guard VoiceBarDefaults.shouldStartHotkey() else {
            saveMouseBindings(from: next)
            completion(nil)
            return
        }
        hotkeyListener.rebind(isRecording: false) { [weak self] outcome in
            guard let self else { return }
            NSLog("[VoiceBar] Dictation binding request %@ (forward %@, back %@): %@", next.keyLabel,
                  next.forward.rawValue, next.back.rawValue, String(describing: outcome))
            if outcome == .started {
                saveMouseBindings(from: next)
                applyHotkeyListenerOutcome(outcome)
                refreshSettingsWindowAnchorState()
                completion(nil)
                return
            }
            requestedHotkeyBindings = previousRequest
            if outcome == .rebindInProgress || outcome == .rebindCancelled {
                completion(Self.rebindFailure(outcome, previous: hotkeyBindings))
                return
            }
            hotkeyListener.rebind(isRecording: false) { [weak self] restored in
                guard let self else { return }
                NSLog("[VoiceBar] Previous dictation listener restoration: %@", String(describing: restored))
                if restored == .rebindCancelled {
                    completion(Self.rebindFailure(restored, previous: hotkeyBindings))
                    return
                }
                applyHotkeyListenerOutcome(restored)
                refreshSettingsWindowAnchorState()
                if restored == .started || restored == .alreadyRunning {
                    completion(Self.rebindFailure(outcome, previous: hotkeyBindings))
                } else {
                    completion("The dictation listener is off. Restart it in Settings to use \(hotkeyBindings.keyLabel).")
                }
            }
        }
    }

    private func saveMouseBindings(from selection: VoiceBarHotkeyBindings) {
        hotkeyBindings.forward = selection.forward
        hotkeyBindings.back = selection.back
        if selection.key == hotkeyBindings.key { requestedHotkeyBindings = nil }
        hotkeyBindings.save(to: hotkeyBindingsStore)
    }

    private func observeHotkey(_ key: VoiceBarHotkeyBindings.Key) {
        guard key == (requestedHotkeyBindings ?? hotkeyBindings).key else { return }
        if key != hotkeyBindings.key {
            hotkeyBindings.key = key
            requestedHotkeyBindings = nil
            hotkeyBindings.save(to: hotkeyBindingsStore)
        }
        MainActor.assumeIsolated { hotkeyBindingsModel.observe(key) }
    }

    /// The words the picker shows when a switch failed; the previous key stays.
    static func rebindFailure(_ outcome: HotkeyListenerRestartOutcome, previous: VoiceBarHotkeyBindings) -> String {
        switch outcome {
        case let .failed(missing) where !missing.isEmpty:
            let names = missing.map {
                switch $0 {
                case .inputMonitoring: "Input Monitoring"
                case .accessibility: "Accessibility"
                case .microphone: "Microphone"
                }
            }.joined(separator: " and ")
            return "The key listener needs \(names) permission. \(previous.keyLabel) stays the dictation key."
        case .refusedWhileRecording:
            return "Finish the recording to change the dictation key."
        case .rebindInProgress, .rebindCancelled:
            return HotkeyListenerRestartLine(outcome: outcome).text
        default:
            return "The key listener could not start with the new key. \(previous.keyLabel) stays the dictation key."
        }
    }

    /// Settings and the wizard start the listener again for permissions granted after
    /// launch. Only the tap's lifecycle: the callbacks below are the launch ones, and a hold or recording refuses.
    func restartHotkeyListener() -> HotkeyListenerRestartOutcome {
        let isRecording = voiceState.mode == .recording || gestureStateMachine.state != .idle
        let outcome = hotkeyListener.restart(isRecording: isRecording)
        NSLog("[VoiceBar] Dictation listener restart: %@", String(describing: outcome))
        switch outcome {
        case .started, .failed:
            applyHotkeyListenerOutcome(outcome)
            refreshSettingsWindowAnchorState()
        case .alreadyRunning, .refusedWhileRecording, .rebindInProgress, .rebindCancelled:
            break
        }
        return outcome
    }

    func makeHotkeyManager() -> HotkeyManager {
        let manager = HotkeyManager(gesture: gestureStateMachine, suppressedMousePresses: suppressedMousePresses)
        let selected = requestedHotkeyBindings ?? hotkeyBindings
        var active = selected
        active.key = hotkeyBindings.key
        manager.apply(active, selectedKey: selected.key)
        manager.onObservedSelectedKey = { [weak self] key in
            self?.observeHotkey(key)
        }
        manager.pressCapture = pressCapture
        manager.onPress = { [weak self] in self?.arrivingPress = $0 }
        manager.onRelease = { [weak self] in self?.arrivingHeldMs = $0 }
        manager.onKeyDown = { [weak self] in
            self?.handleHotkeyKeyDown(from: .native)
            self?.dropIgnoredPress()
        }
        manager.onKeyUp = { [weak self] in
            self?.handleHotkeyKeyUp(from: .native)
        }
        manager.onMouseDown = { [weak self] in
            self?.handleHotkeyMouseDown(from: .native)
            self?.dropIgnoredPress()
        }
        manager.onMouseUp = { [weak self] in
            self?.handleHotkeyMouseUp(from: .native)
        }
        manager.onCancel = { [weak self] in
            guard let self else { return }
            noteHotkeyActivity(from: .native)
            // Escape during an undecided press: it must not become a dictation at its threshold or release. A started
            // take keeps its gesture here, because its release still has to stop it.
            if [.pressing, .waitingForDoubleTap].contains(gestureStateMachine.state) { resetHotkeyTracking() }
            commandRouter.handleEscape()
        }
        manager.onPasteLastTranscript = { [weak self] in
            self?.voiceState.repasteLastTranscript(source: "shift_f5")
        }
        manager.onSpeakSelection = { [weak self] in
            self?.voiceState.speakSelection()
        }
        manager.shouldHandleEscape = { [weak self] in
            self?.commandRouter.shouldHandleEscape ?? false
        }
        return manager
    }

    private func applyHotkeyListenerOutcome(_ outcome: HotkeyListenerRestartOutcome) {
        MainActor.assumeIsolated { hotkeyBindingsModel.clearObservation() }
        if case let .failed(missing) = outcome {
            hotkeyEnabled = false
            missingHotkeyPermissions = missing
            voiceState.setHotkeyEnabled(false)
            voiceState.setSetupMissingPermissions(missing)
            NSLog(
                "[VoiceBar] Hotkey system unavailable — missing permissions: %@",
                missingHotkeyPermissions.map {
                    switch $0 {
                    case .inputMonitoring: "Input Monitoring"
                    case .accessibility: "Accessibility"
                    case .microphone: "Microphone"
                    }
                }.joined(separator: ", ")
            )
        } else {
            hotkeyEnabled = true
            missingHotkeyPermissions = []
            voiceState.setHotkeyEnabled(true)
            voiceState.setSetupMissingPermissions([])
            NSLog("%@", VoiceBarHotkeyContract.activationLogMessage)
        }
        refreshPermissionHealth(.listenerChanged, force: true)
    }

    func handleVoiceModeChangeForTesting(_ mode: VoiceMode) { handleVoiceModeChange(mode) }

    func handleWillSleepForTesting() { handleWillSleep() }

    private func handleWillSleep() {
        pressCapture.escape() // An undecided press does not sleep with the microphone open.
        wakeRecoveryCoordinator.handleWillSleep()
    }

    func configureHotkeyCallbacksForTesting() {
        configureHotkeyCallbacks()
    }

    private func configurePanelStateObservation() {
        voiceState.onModeChange = { [weak self] mode in
            self?.handleVoiceModeChange(mode)
        }
        voiceState.onPanelLayoutChange = { [weak self] in
            self?.refreshNotchPresentationAndPanelLayout(animated: true)
            // A read can be retained or cleared without a mode change (a refused resume); keep its timer in step.
            self?.synchronizeRetainedReadbackLifecycle()
        }
    }

    var onPanelPresentationForTesting: ((VoiceBarNotchPresentation, UInt) -> Void)?

    func configurePanelVisibilityForTesting(_ panel: FloatingPillPanel,
                                           snoozeSleep: @escaping () async throws -> Void = {
                                               try await Task.sleep(for: .seconds(3600))
                                           }) {
        self.panel = panel
        self.snoozeSleep = snoozeSleep
        configurePanelStateObservation()
    }

    private func configureHotkeyCallbacks() {
        gestureStateMachine.onPressAccepted = { [weak self] in self?.takeArrivingPress() }
        gestureStateMachine.onReset = { [weak self] in
            self?.commandRouter.cancelWaitingPress()
            self?.settlePress()
        }
        voiceState.onHotkeyCancellationChange = { [weak self] active in
            self?.gestureStateMachine.activity.setCancellationActive(active)
        }
        gestureStateMachine.activity.setCancellationActive(commandRouter.shouldHandleEscape)
        // Hold start → push-to-talk recording
        gestureStateMachine.onLogicalPhaseChange = { [weak self] phase in
            if phase == .pressing {
                self?.logHotkeyTimingDiagnostic("hotkey_key_down")
            }
            self?.voiceState.setHotkeyPhase(phase)
        }
        gestureStateMachine.onPreviewPhaseChange = { [weak self] phase in
            self?.voiceState.setHotkeyPreviewPhase(phase)
        }

        gestureStateMachine.onHoldStart = { [weak self] in
            guard let self else { return }
            logHotkeyTimingDiagnostic("hotkey_hold_start")
            NSLog("[VoiceBar] Hotkey hold start — starting recording")
            holdStartTime = Date()
            handleHotkeyHoldStart()
        }

        // Hold end → stop the active PTT recording and transcribe whatever was captured.
        gestureStateMachine.onHoldEnd = { [weak self] in
            guard let self else { return }
            // Both edges can arrive together after a stall; a hold is never zero long.
            let holdDuration = max(0.001, Date().timeIntervalSince(holdStartTime ?? Date()))
            NSLog("[VoiceBar] Hotkey hold end (%.1fs) — stopping recording", holdDuration)
            handleHotkeyHoldEnd(holdDuration: holdDuration)
        }

        // Single/double tap are intentionally not assigned in the immediate PTT model.
        gestureStateMachine.onSingleTap = { [weak self] in
            NSLog("[VoiceBar] Hotkey single tap — checking active recording/transcription")
            self?.commandRouter.handleHotkeySingleTap()
        }

        gestureStateMachine.onDoubleTap = { [weak self] in
            NSLog("[VoiceBar] Hotkey double tap — locking active recording")
            self?.handleHotkeyDoubleTap()
        }

        gestureStateMachine.onCancel = { [weak self] in
            NSLog("[VoiceBar] Hotkey cancel — cancelling active recording")
            self?.commandRouter.handleEscape()
        }
    }

    private func handleVoiceModeChange(_ mode: VoiceMode) {
        previousVoiceMode = currentVoiceMode
        currentVoiceMode = mode
        // First, before anything that can block: a stall inside this transition must name the new mode.
        RuntimePhaseBoard.shared.setMode(mode.rawValue)
        microphonePriorityApply.modeDidChange(
            mode,
            captureLive: voiceState.captureLive || voiceState.isRecordingHandoffPending
        )
        if previousVoiceMode == .recording || previousVoiceMode == .transcribing,
           mode != .recording,
           mode != .transcribing {
            voiceState.refreshModelsSettingsStatus()
        }
        // A capture that ended (or failed) may have failed for a revoked permission: re-read, status only.
        if mode == .error || (previousVoiceMode == .recording && mode != .recording) {
            refreshPermissionHealth(.captureEnded)
        }
        let collapsesConverseHandoff = VoiceBarNotchPlaybackEdgeCommitPolicy
            .stagesContentBeforeGlass(from: previousVoiceMode, to: mode) &&
            voiceState.isCollapsed
        panel?.isMovableByWindowBackground = anchorMode.allowsFreeDrag &&
            VoiceBarPresentation.isPanelDraggable(mode: mode)
        panel?.isPillDragEnabled = anchorMode.allowsFreeDrag
        playbackEdgeLayoutTask?.cancel()
        if collapsesConverseHandoff {
            playbackEdgeLayoutTask = Task { @MainActor [weak self] in
                await Task.yield()
                guard let self, !Task.isCancelled, currentVoiceMode == .idle else { return }
                panel?.contentView?.needsLayout = true
                panel?.contentView?.layoutSubtreeIfNeeded()
                panel?.contentView?.displayIfNeeded()
                do {
                    try await Task.sleep(
                        for: .seconds(VoiceBarNotchPlaybackEdgeCommitPolicy.glassRemovalDelay)
                    )
                } catch {
                    return
                }
                NotchPanelVisibility.finishHandoffCollapse(
                    isCancelled: Task.isCancelled, mode: { self.currentVoiceMode },
                    refreshLayout: { self.refreshNotchPresentationAndPanelLayout(animated: true) },
                    orderOut: {
                        self.panel?.orderOut(nil)
                        self.logDiagnostic(event: "panel_order_out", details: ["reason": "handoff-collapse"])
                    }
                )
            }
        } else {
            refreshNotchPresentationAndPanelLayout(animated: true)
        }
        if !collapsesConverseHandoff {
            if VoiceBarIsolatedCapturePlacement.isEnabled() {
                orderPanelFront(reason: "mode-change-isolated", regardless: true)
            } else if mode != .idle, panel?.isVisible == false {
                orderPanelFront(reason: "mode-change")
            } else if let panel {
                NotchPanelVisibility.selfHeal(panel, mode: mode, isHidden: isSnoozed || voiceState.isHidden) {
                    logDiagnostic(event: "notch_reorder_selfheal", details:
                        $0.merging(["reason": "mode-change"]) { _, new in new })
                }
            }
        }
        synchronizeRetainedReadbackLifecycle()
        logDiagnostic(event: "mode_changed", details: [
            "newMode": mode.rawValue,
        ])
        refreshSettingsWindowAnchorState()
        switch mode {
        case .recording:
            startAudioLevelMonitoring()
        default:
            stopAudioLevelMonitoring()
        }
    }

    private func synchronizeRetainedReadbackLifecycle() {
        retainedReadbackDismissalCoordinator.synchronize(
            isReadback: voiceState.isTeleprompterReadback,
            isPointerInsideVisibleSurface: { [weak self] in
                self?.isPointerInsideVisibleNotchSurface ?? false
            },
            beforeIdleDismiss: { [weak self] in
                self?.panelHoverReset?()
            }
        ) { [weak self] in
            guard let self,
                  voiceState.isTeleprompterReadback
            else { return }
            voiceState.setHovering(false)
            voiceState.dismissRetainedTeleprompter()
        }
    }

    /// Hover is pointer movement over the finished read; a pointer resting on it is not interaction.
    private func noteRetainedReadbackHover(at localPoint: NSPoint) {
        guard voiceState.isTeleprompterReadback,
              currentPanelLayout().containsVisibleSurface(localPoint) else { return }
        retainedReadbackDismissalCoordinator.noteInteraction()
    }

    private var isPointerInsideVisibleNotchSurface: Bool {
        guard let panel else { return false }
        if notchPresentationModel.isPointerHeldByPull { return true }
        let layout = currentPanelLayout()
        return RetainedReadbackPointerPolicy.isInsideVisibleSurface(
            screenPoint: NSEvent.mouseLocation,
            panelFrame: panel.frame,
            convertFromScreen: { panel.convertPoint(fromScreen: $0) },
            containsLocalPoint: { layout.containsVisibleSurface($0) }
        )
    }

    private func applyPanelLayout(animated: Bool) {
        guard let panel else { return }
        let targetScreen = panel.screen ?? NSScreen.main
        guard let targetScreen else { return }
        let visibleFrame = targetScreen.visibleFrame
        let layout = currentPanelLayout()
        let screenGeometry = Self.notchScreenGeometry(for: targetScreen)
        let plan = if VoiceBarIsolatedCapturePlacement.isEnabled() {
            PillResizePlan(
                frame: VoiceBarIsolatedCapturePlacement.frame(
                    layout: layout,
                    visibleFrame: visibleFrame
                ),
                animate: false
            )
        } else {
            PillResizePlan(
                frame: layout.windowFrame(anchoredTo: screenGeometry),
                animate: false
            )
        }
        panel.contentView?.frame = NSRect(origin: .zero, size: layout.panelSize)
        panel.setFrame(plan.frame, display: true, animate: animated && plan.animate)
        synchronizePanelMouseEventPassthrough()
        configurePanelDragging(panel, for: screenGeometry)
        schedulePanelBackingScaleRecertification(reason: "layout_changed")
    }

    /// SwiftUI must commit removal of teleprompter slots before AppKit shrinks
    /// the panel. Resizing first exposes the app beneath while the old hosted
    /// text remains drawable for one frame.
    private func commitNotchContentThenApplyPanelLayout() {
        let layout = currentPanelLayout()
        if notchPresentationModel.presentation.visualState != .idle,
           panel?.frame.size == layout.panelSize {
            // When the window already matches the destination, forcing an
            // immediate AppKit display pass commits the SwiftUI destination
            // before the shared shell can interpolate, recreating a hard cut.
            // NOTCH2: a transient note changes the shell inside the same-size
            // window, so the event gate still needs this change: a stationary
            // pointer over an expired note band must stop claiming clicks.
            synchronizePanelMouseEventPassthrough()
            return
        }
        panel?.contentView?.needsLayout = true
        panel?.contentView?.layoutSubtreeIfNeeded()
        panel?.contentView?.displayIfNeeded()
        applyPanelLayout(animated: true)
    }

    private func schedulePanelBackingScaleRecertification(reason: String) {
        guard let panel, panel.alphaValue > 0 else { return }
        panelBackingScaleCertificationGeneration &+= 1
        let generation = panelBackingScaleCertificationGeneration
        writeFirstRenderScaleReceipt(ready: false, reason: "\(reason)_pending")

        // Give Observation/SwiftUI one turn to mount the mode-specific view,
        // then AppKit one turn to materialize its descendant layer tree.
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  generation == panelBackingScaleCertificationGeneration
            else { return }
            panel.contentView?.needsLayout = true
            panel.contentView?.layoutSubtreeIfNeeded()
            DispatchQueue.main.async { [weak self] in
                self?.completePanelBackingScaleRecertification(
                    reason: reason,
                    generation: generation,
                    attempt: 0
                )
            }
        }
    }

    private func completePanelBackingScaleRecertification(
        reason: String,
        generation: UInt,
        attempt: Int
    ) {
        guard generation == panelBackingScaleCertificationGeneration else { return }
        let readiness = synchronizePanelBackingScale(
            reason: "\(reason)_post_layout_\(attempt)",
            forceRerasterization: true
        )
        switch readiness {
        case .ready:
            writeFirstRenderScaleReceipt(
                ready: true,
                reason: "\(reason)_post_layout_\(attempt)"
            )
        case .waitingForScreen, .rerasterize:
            guard attempt < 3 else {
                writeFirstRenderScaleReceipt(
                    ready: false,
                    reason: "\(reason)_post_layout_exhausted"
                )
                return
            }
            DispatchQueue.main.async { [weak self] in
                self?.completePanelBackingScaleRecertification(
                    reason: reason,
                    generation: generation,
                    attempt: attempt + 1
                )
            }
        }
    }

    private func completePanelFirstRender(attempt: Int = 0) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let panel else { return }
            let readiness = synchronizePanelBackingScale(
                reason: "post_attach_\(attempt)",
                forceRerasterization: true
            )
            switch readiness {
            case .ready:
                panel.alphaValue = 1
                writeFirstRenderScaleReceipt(
                    ready: true,
                    reason: "post_attach_\(attempt)"
                )
            case .waitingForScreen, .rerasterize:
                guard attempt < 3 else {
                    panel.alphaValue = 1
                    writeFirstRenderScaleReceipt(
                        ready: false,
                        reason: "post_attach_exhausted"
                    )
                    return
                }
                completePanelFirstRender(attempt: attempt + 1)
            }
        }
    }

    @discardableResult
    private func synchronizePanelBackingScale(
        reason: String,
        forceRerasterization: Bool
    ) -> VoiceBarBackingScaleReadiness {
        guard let panel else { return .waitingForScreen }
        let targetScreen = panel.screen ?? NSScreen.main
        let screenScale = targetScreen?.backingScaleFactor
        let before = VoiceBarBackingScaleReadiness.evaluate(
            screenScale: screenScale,
            windowScale: panel.backingScaleFactor,
            contentScale: panel.contentView?.layer?.contentsScale,
            descendantScales: panel.contentView.map {
                VoiceBarBackingScaleSynchronizer.layerScales(in: $0)
            } ?? []
        )
        if forceRerasterization || before != .ready(scale: screenScale ?? 0),
           let screenScale,
           let contentView = panel.contentView {
            VoiceBarBackingScaleSynchronizer.synchronize(contentView, to: screenScale)
        }
        let after = VoiceBarBackingScaleReadiness.evaluate(
            screenScale: screenScale,
            windowScale: panel.backingScaleFactor,
            contentScale: panel.contentView?.layer?.contentsScale,
            descendantScales: panel.contentView.map {
                VoiceBarBackingScaleSynchronizer.layerScales(in: $0)
            } ?? []
        )
        logDiagnostic(event: "notch_backing_scale_check", details: [
            "reason": reason,
            "screenScale": screenScale.map { String(format: "%.2f", $0) } ?? "nil",
            "windowScale": String(format: "%.2f", panel.backingScaleFactor),
            "contentScale": panel.contentView?.layer.map {
                String(format: "%.2f", $0.contentsScale)
            } ?? "nil",
            "ready": boolString({
                if case .ready = after { return true }
                return false
            }()),
        ])
        return after
    }

    private func writeFirstRenderScaleReceipt(ready: Bool, reason: String) {
        guard let path = ProcessInfo.processInfo.environment[
            "QA_VOICEBAR_RENDER_SCALE_RECEIPT_PATH"
        ], !path.isEmpty else { return }
        let receipt = VoiceBarFirstRenderScaleReceipt(
            ready: ready,
            reason: reason,
            frameX: panel.map { Double($0.frame.minX) },
            frameY: panel.map { Double($0.frame.minY) },
            screenScale: panel?.screen.map { Double($0.backingScaleFactor) },
            windowScale: Double(panel?.backingScaleFactor ?? 0),
            contentScale: panel?.contentView?.layer.map { Double($0.contentsScale) },
            layerScales: panel?.contentView.map {
                VoiceBarBackingScaleSynchronizer.layerScales(in: $0).map(Double.init)
            } ?? []
        )
        do {
            let data = try JSONEncoder().encode(receipt)
            try data.write(to: URL(fileURLWithPath: path), options: .atomic)
        } catch {
            NSLog(
                "[VoiceBar] Could not write render-scale receipt at %@: %@",
                path,
                String(describing: error)
            )
        }
    }

    func windowDidChangeBackingProperties(_ notification: Notification) {
        guard notification.object as? NSWindow === panel else { return }
        schedulePanelBackingScaleRecertification(reason: "backing_properties_changed")
    }

    func windowDidChangeScreen(_ notification: Notification) {
        guard notification.object as? NSWindow === panel else { return }
        schedulePanelBackingScaleRecertification(reason: "screen_changed")
    }

    private func currentPanelLayout() -> VoiceBarPanelLayout {
        let presentation = notchPresentationModel.presentation
        let canvas = VoiceBarNotchMorphCanvasLayout.resolve(for: presentation)
        return VoiceBarPanelLayout.make(
            presentation: presentation,
            interactionConfiguration: Self.notchInteractionConfiguration(
                for: voiceState,
                visualState: presentation.visualState,
                bandState: presentation.bandState,
                visibleCoreOcclusionInset: presentation.visibleCoreOcclusionInset
            ),
            canvasGeometry: canvas.canvasGeometry
        )
    }

    static func playbackLeadingSlotCount(for state: VoiceState) -> Int {
        VoiceBarPresentation.playbackLeadingSlotCount(for: state)
    }

    /// T6: the reading transport's outermost control is the speed chip, wider than a slot.
    static func playbackLeadingOutermostWidth(for state: VoiceState) -> CGFloat? {
        playbackLeadingSlotCount(for: state) >= VoiceBarPresentation.readingTransportSlotCount
            ? VoiceBarPresentation.readingSpeedChipWidth : nil
    }

    static func notchInteractionConfiguration(
        for state: VoiceState,
        visualState: VoiceBarNotchVisualState,
        bandState: VoiceBarNotchVisualState? = nil,
        visibleCoreOcclusionInset: CGFloat = 0
    ) -> VoiceBarNotchInteractionConfiguration {
        // 0510 R3: under a drawer the band keeps the activity's own controls; the drawer's body is live too.
        if visualState == .history, let bandState, bandState != .history, bandState != .hoverLauncher {
            return notchInteractionConfiguration(for: state, visualState: bandState,
                                                 visibleCoreOcclusionInset: visibleCoreOcclusionInset)
                .withInteractiveLowerSurface
        }
        switch visualState {
        case .idle:
            return .none
        case .hoverLauncher:
            // 2.3 U2: the mic and its chevron on the left; History and Settings on the right.
            return VoiceBarNotchInteractionConfiguration(
                leadingControlCount: 2,
                trailingControlCountFromCore: 2
            )
        case .recording:
            // Three control positions are reserved from recording's first frame. Claim only mounted controls;
            // optimistic PTT uses slots 0 and 2 until Pause fills the middle position.
            let hasThirdControl = state.recordingMode == "vad" || state.recordingMode == "ptt"
            let earlierTake = VoiceBarPresentation.showsEarlierTakeProcessing(for: state)
            // C7-W: the row sits where BarView draws it, out from the core by the wing's spare width.
            return VoiceBarNotchInteractionConfiguration(
                leadingControlCount: hasThirdControl ? 3 : 2,
                leadingCoreInset: VoiceBarPresentation.recordingLeadingCoreInset(
                    wingWidth: VoiceBarPresentation.recordingWingWidth(
                        showsThirdControl: hasThirdControl, showsEarlierTakeProcessing: earlierTake,
                        visibleCoreOcclusionInset: visibleCoreOcclusionInset),
                    showsEarlierTakeProcessing: earlierTake,
                    visibleCoreOcclusionInset: visibleCoreOcclusionInset),
                leadingControlSlotIndices: hasThirdControl ? nil : [0, 2]
            )
        case .compactStatus:
            switch state.mode {
            case .transcribing:
                // Navigation stays live while the decorative spinner occupies the microphone's launcher slot.
                return VoiceBarNotchInteractionConfiguration(
                    leadingControlCount: 1, trailingControlCountFromCore: 2,
                    leadingCoreInset: VoiceBarPresentation.transcribingMicrophoneCoreInset)
            case .speaking:
                // T1/T6: speed, Back, pause/play and Forward on the left.
                // T5/T7: collapsed, Stop follows the meter (a hidden read's eye one pitch inside it). X4: the row is
                // centred in the visible wing, so Stop's outer inset follows the hardware notch's hidden points.
                return VoiceBarNotchInteractionConfiguration(
                    leadingControlCount: playbackLeadingSlotCount(for: state),
                    // X1-34 (C6 L3): a paused hidden read keeps its eye too.
                    trailingControlCountFromOuter: VoiceBarPresentation.readingCompactTrailingControlCount(for: state),
                    trailingOuterInset: VoiceBarPresentation.readingStopOuterInset(
                        visibleCoreOcclusionInset: visibleCoreOcclusionInset),
                    leadingOutermostControlWidth: playbackLeadingOutermostWidth(for: state)
                )
            case .error:
                return VoiceBarNotchInteractionConfiguration(
                    leadingControlCount: 1,
                    trailingControlCountFromOuter: 1,
                    trailingOuterInset: WaveformLayout.outerInset
                )
            case .idle:
                // D2: Next and "+N" wait in the left wing after F5 interrupted a queued read. 0510 N9: otherwise the
                // launcher's mic and its microphone control. T6: a paused read's outermost control is the speed chip.
                let showsMicrophoneControl = VoiceBarPresentation.showsIdleMicrophoneControl(for: state)
                return VoiceBarNotchInteractionConfiguration(
                    leadingControlCount: showsMicrophoneControl ? 2 : playbackLeadingSlotCount(for: state),
                    leadingOutermostControlWidth: showsMicrophoneControl ? nil : playbackLeadingOutermostWidth(for: state)
                )
            case .disconnected, .recording:
                return .none
            }
        case .teleprompter:
            // T4/T7 (Etan QA 2026-11-09): Replay + eye centred; the live Stop (or X on a readback) one pitch beside
            // them. The right wing holds time + meter only, as when recording.
            return VoiceBarNotchInteractionConfiguration(
                leadingControlCount: state.mode == .speaking ? playbackLeadingSlotCount(for: state) : 0,
                lowerControlCount: VoiceBarPresentation.teleprompterLowerGroupCount(canReplay: state.canReplay),
                lowerSurfaceIsInteractive: state.mode == .speaking,
                leadingOutermostControlWidth: state.mode == .speaking ? playbackLeadingOutermostWidth(for: state) : nil,
                lowerTerminalControl: state.isTeleprompterReadback || state.mode == .speaking,
                lowerControlBottomInset: VoiceBarPresentation.teleprompterLowerControlBottomInset
            )
        case .history:
            return .historyPanel
        }
    }

    private func refreshNotchPresentationAndPanelLayout(animated: Bool) {
        let previousPresentation = notchPresentationModel.presentation
        refreshNotchPresentationModel()
        if notchPresentationModel.presentation == previousPresentation {
            applyPanelLayout(animated: animated)
        }
    }

    private func refreshNotchPresentationModel(
        for screen: NSScreen? = nil
    ) {
        let screenGeometry = (screen ?? panel?.screen ?? NSScreen.main).map(Self.notchScreenGeometry)
        let coreWidth = screenGeometry?.housingFrame.width ?? VoiceBarNotchContract.coreWidth
        if lastLoggedNotchHousingWidth != coreWidth {
            lastLoggedNotchHousingWidth = coreWidth
            logDiagnostic(event: "notch_housing_width_resolved", details: [
                "coreWidth": String(format: "%.2f", coreWidth),
                "screenKind": screenGeometry?.kind == .hardwareNotch
                    ? "hardwareNotch"
                    : "flatDisplayFallback",
            ])
        }
        Self.refreshNotchPresentationModel(
            notchPresentationModel,
            for: voiceState,
            coreWidth: coreWidth,
            visibleCoreOcclusionInset: screenGeometry?.visibleCoreOcclusionInset ?? 0,
            virtualNotchIdleCoreHeight: screenGeometry?.virtualNotchIdleCoreHeight
        )
    }

    /// The one feed from VoiceState into a notch presentation model: the app's model and the UIE2E QA host's
    /// (U2×U4 review: the QA host's model never got it, so its fixtures rendered the idle shell).
    static func refreshNotchPresentationModel(
        _ model: VoiceBarNotchPresentationModel,
        for voiceState: VoiceState,
        coreWidth: CGFloat = VoiceBarNotchContract.coreWidth,
        visibleCoreOcclusionInset: CGFloat = 0,
        virtualNotchIdleCoreHeight: CGFloat? = nil
    ) {
        let resolved = Self.notchPresentation(
            for: voiceState,
            coreWidth: coreWidth,
            visibleCoreOcclusionInset: visibleCoreOcclusionInset
        )
        model.setTeleprompterLines(voiceState.teleprompterVisibleLines)
        model.updateOperationalEnvelope(
            hasTeleprompter: resolved.visualState == .teleprompter,
            isRecording: resolved.visualState == .recording,
            hasCompactStatus: resolved.visualState == .compactStatus,
            compactStatusLeadingWingWidth: resolved.visualState == .compactStatus
                ? resolved.geometry.leadingWingWidth
                : nil,
            compactStatusTrailingWingWidth: resolved.visualState == .compactStatus
                ? resolved.geometry.trailingWingWidth
                : nil,
            recordingLeadingWingWidth: resolved.visualState == .recording
                ? resolved.geometry.leadingWingWidth
                : nil,
            recordingTrailingWingWidth: resolved.visualState == .recording
                ? resolved.geometry.trailingWingWidth
                : nil,
            teleprompterLeadingWingWidth: resolved.visualState == .teleprompter
                ? resolved.geometry.leadingWingWidth
                : nil,
            // T5/T7: the resident shell takes the reading wing's width too, so drawn and hit geometry agree.
            teleprompterTrailingWingWidth: resolved.visualState == .teleprompter
                ? resolved.geometry.trailingWingWidth
                : nil,
            keepsIdleExpanded: voiceState.mode == .idle && !voiceState.isCollapsed,
            coreWidth: coreWidth,
            visibleCoreOcclusionInset: visibleCoreOcclusionInset,
            virtualNotchIdleCoreHeight: virtualNotchIdleCoreHeight,
            transientNoteWidth: resolved.transientNoteWidth,
            feedback: resolved.feedback,
            holdsReadingCanvas: resolved.holdsReadingCanvas,
            // c9-P round 2 (F1): a transcribing take keeps the recording wings its band was showing.
            holdsRecordingWings: false
        )
        model.setHovered(voiceState.isHovering)
    }

    private static func notchPresentation(
        for state: VoiceState?,
        coreWidth: CGFloat = VoiceBarNotchContract.coreWidth,
        visibleCoreOcclusionInset: CGFloat = 0
    ) -> VoiceBarNotchPresentation {
        let mode = state?.mode ?? .idle
        var input = VoiceBarNotchOperationalInput(
                mode: mode,
                showsRecordingHold: mode == .recording && state?.recordingMode == "vad",
                showsRecordingPause: mode == .recording && state?.recordingMode == "ptt",
                hasTeleprompterText: state?.teleprompterText != nil,
                isTeleprompterDismissed: state?.isTeleprompterDismissed ?? false,
                isTeleprompterReadback: state?.isTeleprompterReadback ?? false,
                isPlaybackPaused: state?.isPlaybackPaused ?? false,
                readQueueLeadingSlotCount: state.map { VoiceBarPresentation.playbackLeadingSlotCount(for: $0) } ?? 1,
                confirmationText: state?.confirmationText,
                activeClipMarker: state?.activeClipMarker,
                queueDepth: state?.queueDepth ?? 0,
                keepsPasteFlowEnvelope: state?.keepsPasteFlowEnvelope ?? false,
                hotkeyPhase: state?.presentedHotkeyPhase ?? .idle,
                statusText: notchStatusText(for: state),
                isHovered: state?.isHovering ?? false,
                isKeyboardFocused: false,
                isCollapsed: state?.isCollapsed ?? false,
                coreWidth: coreWidth,
                visibleCoreOcclusionInset: visibleCoreOcclusionInset,
                transientNote: state?.selectionFeedbackNote,
                transientNoteOffersHistory: state?.selectionFeedbackNoteOffersHistory,
                showsEarlierTakeProcessing: state.map(VoiceBarPresentation.showsEarlierTakeProcessing(for:)) ?? false
        )
        input.showsIdleMicrophoneControl = state.map(VoiceBarPresentation.showsIdleMicrophoneControl(for:)) ?? false
        return VoiceBarPresentation.notchPresentation(from: input)
    }

    private static func notchStatusText(for state: VoiceState?) -> String {
        guard let state else { return "" }
        return VoiceBarPresentation.liveStatusText(
            mode: state.mode,
            transcript: state.transcript,
            confirmationText: state.confirmationText,
            hotkeyPhase: state.presentedHotkeyPhase,
            hotkeyEnabled: state.hotkeyEnabled,
            errorMessage: state.errorMessage,
            transcribingStatusText: state.transcribingStatusText,
            activeClipMarker: state.activeClipMarker
        )
    }

    private static func notchScreenGeometry(for screen: NSScreen) -> VoiceBarNotchScreenGeometry {
        VoiceBarNotchScreenGeometry.resolve(
            metrics: VoiceBarNotchScreenMetrics(
                frame: screen.frame,
                visibleFrame: screen.visibleFrame,
                safeAreaTop: screen.safeAreaInsets.top,
                auxiliaryTopLeftArea: screen.auxiliaryTopLeftArea,
                auxiliaryTopRightArea: screen.auxiliaryTopRightArea
            )
        )
    }

    private func configurePanelDragging(
        _ panel: FloatingPillPanel,
        for screenGeometry: VoiceBarNotchScreenGeometry
    ) {
        panel.configureNotchDragging(screenKind: screenGeometry.kind,
                                    allowsFreeDrag: anchorMode.allowsFreeDrag, mode: voiceState.mode)
    }

    private func configurePanelDiagnostics(_ panel: NSWindow) {
        panelDiagnosticObservers = [
            (NSWindow.didChangeOcclusionStateNotification, "notch_occlusion_changed"),
            (NSApplication.didHideNotification, "app_did_hide"),
            (NSApplication.didUnhideNotification, "app_did_unhide"),
        ].map { name, event in
            NotificationCenter.default.addObserver(
                forName: name, object: name == NSWindow.didChangeOcclusionStateNotification ? panel : nil,
                queue: .main
            ) { [weak self] _ in self?.logDiagnostic(event: event) }
        }
        workspaceNotificationObservers.append(NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.logDiagnostic(event: "notch_active_space_changed") })
    }

    /// CLICK2: the click sink reads the app state at dispatch time. It never uses the generic diagnostic
    /// enrichment below, which adds window titles, frames and app names.
    private func logClickDispatch(_ command: [String: Any]) {
        guard let fields = ClickTelemetry.dispatchFields(
            command: command, appActive: NSApp.isActive, panelKey: panel?.isKeyWindow ?? false,
            frontmostBundleID: NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        ) else { return }
        logClick(event: "command_dispatch", fields: fields)
    }

    private func logClick(event: String, fields: [String: String]) {
        guard let line = ClickTelemetry.line(event: event, fields: fields) else { return }
        NSLog("[VoiceBar][click] %@", line)
    }

    private func logDiagnostic(event: String, details: [String: String] = [:]) {
        let frontmostApp = NSWorkspace.shared.frontmostApplication
        let panelFrameDescription = panel.map { NSStringFromRect($0.frame) } ?? "nil"
        let appKeyWindowTitle = NSApp.keyWindow?.title ?? "nil"
        let mergedDetails = [
            "appActive": boolString(NSApp.isActive),
            "panelKey": boolString(panel?.isKeyWindow ?? false),
            "panelMain": boolString(panel?.isMainWindow ?? false),
            "panelFrame": panelFrameDescription,
            "frontmostApp": frontmostApp?.bundleIdentifier ?? frontmostApp?.localizedName ?? "nil",
            "voiceMode": voiceState.mode.rawValue,
            "appKeyWindowTitle": appKeyWindowTitle,
        ].merging(NotchPanelVisibility.diagnosticFields(panel)) { _, new in new }
            .merging(details) { _, new in new }

        let payload = mergedDetails
            .sorted { $0.key < $1.key }
            .map { "\($0.key)=\($0.value)" }
            .joined(separator: " ")

        NSLog("[VoiceBar][diag] %@ %@", event, payload)
    }

    private func logHotkeyTimingDiagnostic(_ event: String) {
        let uptimeMs = currentHotkeyUptimeMs()
        if event == "hotkey_key_down" {
            hotkeyKeyDownUptimeMs = uptimeMs
        }
        var details = [
            "hotkeyEventUptimeMs": String(uptimeMs),
            "source": hotkeyDiagnosticSource(),
        ]
        if event == "hotkey_hold_start", let hotkeyKeyDownUptimeMs {
            details["msSinceHotkeyKeyDown"] = String(max(0, uptimeMs - hotkeyKeyDownUptimeMs))
        }
        voiceState.diagnosticLogger?(event, details)
    }

    private func currentHotkeyUptimeMs() -> Int {
        Int((ProcessInfo.processInfo.systemUptime * 1000).rounded())
    }

    private func hotkeyDiagnosticSource() -> String {
        switch activeHotkeySource {
        case .native:
            "native"
        case .legacySocket:
            "local_control"
        case nil:
            "unknown"
        }
    }

    private func boolString(_ value: Bool) -> String {
        value ? "true" : "false"
    }

    func handleHotkeyHoldStart() {
        // W44: his own key or button press is never suppressed at launch. Only it waits for the daemon.
        commandRouter.handleHotkeyHoldStart(physical: activeHotkeySource == .native)
        settlePress()
    }

    func handleHotkeyHoldEnd(holdDuration: TimeInterval) {
        if stoppingFromPhysicalPress {
            commandRouter.handlePhysicalPressStop()
            return
        }
        commandRouter.handleHotkeyHoldEnd(holdDuration: holdDuration)
    }

    func handleHotkeyDoubleTap() {
        commandRouter.handleHotkeyDoubleTap()
    }

    func handleLocalControlCommand(_ command: VoiceBarLocalControlCommand) {
        switch command {
        case .startRecording:
            guard !shouldSuppressLaunchStartCommand(rawCommand: command.rawValue) else {
                resetHotkeyTrackingUnlessNativeGesture()
                return
            }
            handleHotkeyKeyDown(from: .legacySocket)
        case .stopRecording:
            handleHotkeyKeyUp(from: .legacySocket)
        case .toggle:
            guard !shouldSuppressLaunchStartCommand(rawCommand: command.rawValue) else {
                resetHotkeyTrackingUnlessNativeGesture()
                return
            }
            commandRouter.handle(url: URL(string: "voicebar://toggle")!)
        case .pasteLastTranscript:
            voiceState.repasteLastTranscript(source: "local_control")
        }
    }

    private func handleExternalURL(_ url: URL) {
        commandRouter.handle(url: url)
    }

    private func shouldSuppressLaunchStartCommand(rawCommand: String) -> Bool {
        guard let deadline = externalStartCommandGraceDeadline else { return false }
        let now = CFAbsoluteTimeGetCurrent()
        guard now <= deadline else {
            externalStartCommandGraceDeadline = nil
            return false
        }

        // Socket local-control starts only (a client replaying a command into a fresh launch). Physical presses
        // are never suppressed (W44); URL starts were already exempt.
        let wouldStartRecording =
            rawCommand == "start-recording" ||
            (rawCommand == "toggle" && (voiceState.mode == .idle || voiceState.mode == .error))
        guard wouldStartRecording else { return false }

        NSLog("[VoiceBar] Ignoring %@ during launch start-command grace window", rawCommand)
        return true
    }

    private func configureWakeRecovery() {
        let center = NSWorkspace.shared.notificationCenter
        let willSleepObserver = center.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.handleWillSleep()
        }
        let didWakeObserver = center.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.wakeRecoveryCoordinator.handleDidWake()
        }
        workspaceNotificationObservers = [willSleepObserver, didWakeObserver]
    }

    // MARK: - Mouse tracking

    /// Reposition pill when the active screen changes. Anchored modes still move
    /// between screens; only their position within each screen is fixed.
    private func handleMouseMoved() {
        guard !VoiceBarIsolatedCapturePlacement.isEnabled() else { return }
        guard let panel else { return }

        let screens = NSScreen.screens
        if let targetScreen = Self.screenIndexContainingMouse(in: screens),
           targetScreen != currentScreenIndex {
            currentScreenIndex = targetScreen
            positionPanel(panel, on: screens[targetScreen])
        }

        let localPoint = panel.convertPoint(fromScreen: NSEvent.mouseLocation)
        if let panelPointerMovementHandler {
            panelPointerMovementHandler(localPoint)
        } else {
            synchronizePanelMouseEventPassthrough(localPoint: localPoint)
        }
    }

    private func synchronizePanelMouseEventPassthrough(
        localPoint: NSPoint? = nil,
        isIsolatedCapture: Bool? = nil
    ) {
        guard let panel else { return }
        // 2.3 lane U4: a History pull holds the panel's mouse events until it is released (U5: or the handle's).
        if notchPresentationModel.isPointerHeldByPull {
            panel.ignoresMouseEvents = false
            return
        }
        let gate = currentPanelHitGate()
        let point = localPoint ?? panel.convertPoint(fromScreen: NSEvent.mouseLocation)
        Self.applyPanelMouseEventPassthrough(
            panel,
            gate: gate,
            pointer: point,
            now: Self.hitGateClock(),
            isIsolatedCapture: isIsolatedCapture
                ?? VoiceBarIsolatedCapturePlacement.isEnabled()
        )
    }

    static func hitGateClock() -> TimeInterval {
        ProcessInfo.processInfo.systemUptime
    }

    /// NOTCH2: the hit providers follow the shell as drawn. A same-size change claims only what both layouts
    /// cover until the shell settles; then the event gate is refreshed once more, so a pointer that never moves
    /// still gets the settled answer.
    private func currentPanelHitGate() -> VoiceBarPanelHitGate {
        let layout = currentPanelLayout()
        let now = Self.hitGateClock()
        guard var gate = panelHitGate else {
            let gate = VoiceBarPanelHitGate(layout: layout)
            panelHitGate = gate
            return gate
        }
        // C6 L2c (Q-F48, R891): a drawer resize the pointer already drew settles from the drawn shell.
        if gate.update(to: layout, now: now, takingDrawnReportFrom: notchPresentationModel) {
            panelHitGate = gate
            if gate.isSettling(now: now) {
                panelHitGateSettleGeneration &+= 1
                let generation = panelHitGateSettleGeneration
                DispatchQueue.main.asyncAfter(deadline: .now() + (gate.settlesAt - now)) { [weak self] in
                    guard let self, generation == panelHitGateSettleGeneration else { return }
                    synchronizePanelMouseEventPassthrough()
                }
            }
        }
        return gate
    }

    static func applyPanelMouseEventPassthrough(
        _ panel: NSPanel,
        gate: VoiceBarPanelHitGate,
        pointer: NSPoint,
        now: TimeInterval,
        isIsolatedCapture: Bool
    ) {
        panel.ignoresMouseEvents = !isIsolatedCapture && !gate.containsMouseTrackingSurface(pointer, now: now)
    }

    static func applyPanelMouseEventPassthrough(
        _ panel: NSPanel,
        layout: VoiceBarPanelLayout,
        pointer: NSPoint,
        isIsolatedCapture: Bool
    ) {
        panel.ignoresMouseEvents = !isIsolatedCapture && !layout.containsVisibleSurface(pointer)
    }

    private func positionPanel(_ panel: FloatingPillPanel, on screen: NSScreen?) {
        let targetScreen = VoiceBarIsolatedCapturePlacement.isEnabled()
            ? NSScreen.main
            : (screen ?? Self.screenContainingMouse() ?? panel.screen ?? NSScreen.main)
        guard let targetScreen else { return }
        let screenGeometry = Self.notchScreenGeometry(for: targetScreen)
        refreshNotchPresentationModel(for: targetScreen)
        if VoiceBarIsolatedCapturePlacement.isEnabled() {
            let layout = currentPanelLayout()
            panel.setFrame(
                VoiceBarIsolatedCapturePlacement.frame(
                    layout: layout,
                    visibleFrame: targetScreen.visibleFrame
                ),
                display: true
            )
            if let index = NSScreen.screens.firstIndex(of: targetScreen) {
                currentScreenIndex = index
            }
            return
        }
        panel.setFrame(
            currentPanelLayout().windowFrame(anchoredTo: screenGeometry),
            display: true
        )
        configurePanelDragging(panel, for: screenGeometry)
        if let index = NSScreen.screens.firstIndex(of: targetScreen) {
            currentScreenIndex = index
        }
    }

    private static func screenContainingMouse() -> NSScreen? {
        let screens = NSScreen.screens
        guard let index = screenIndexContainingMouse(in: screens) else { return nil }
        return screens[index]
    }

    private static func screenIndexContainingMouse(in screens: [NSScreen]) -> Int? {
        VoiceBarScreenFollowPolicy.targetScreenIndex(
            mouseLocation: NSEvent.mouseLocation,
            screenFrames: screens.map(\.frame)
        )
    }

    private func anchorPlacement(
        for panel: FloatingPillPanel,
        visibleFrame: CGRect,
        pillSize: CGSize
    ) -> VoiceBarAnchorPlacement {
        VoiceBarPositionLockPolicy.effectivePlacement(
            anchorMode: anchorMode,
            savedHorizontalOffset: horizontalOffset,
            savedVerticalOffset: verticalOffset,
            visibleFrame: visibleFrame,
            pillSize: pillSize
        )
    }

    private func reapplyAnchoredPanelPosition() {
        guard let panel else { return }
        positionPanel(panel, on: Self.screenContainingMouse() ?? panel.screen ?? NSScreen.main)
    }

    // MARK: - Drag persistence

    /// Save the pill's position as percentages of screen dimensions.
    private func savePanelPosition() {
        guard anchorMode.allowsFreeDrag else { return }
        guard let panel, let screen = panel.screen ?? NSScreen.main else { return }
        let visible = screen.visibleFrame
        let hOffset = (panel.frame.midX - visible.origin.x) / visible.width
        let vOffset = (panel.frame.midY - visible.origin.y) / visible.height
        horizontalOffset = max(0.05, min(0.95, CGFloat(hOffset)))
        verticalOffset = max(0.0, min(0.95, CGFloat(vOffset)))
        defaults.set(Double(horizontalOffset), forKey: Self.horizontalOffsetKey)
        defaults.set(Double(verticalOffset!), forKey: Self.verticalOffsetKey)
    }

    func currentAnchorMode() -> VoiceBarAnchorMode {
        anchorMode
    }

    /// The selection in flight, else what the daemon reports. `.accurate` (the daemon default)
    /// only until the first status arrives; the picker is disabled until then.
    func currentPerformanceEffort() -> VoiceBarPerformanceEffort {
        pendingPerformanceEffort ?? voiceState.modelsSettingsState.configuredEffort ?? .accurate
    }

    func currentPerformanceEffortNotice() -> String? {
        performanceEffortNotice
    }

    func selectPerformanceEffort(_ effort: VoiceBarPerformanceEffort) {
        guard effort != currentPerformanceEffort() else {
            clearPerformanceEffortNotice()
            refreshSettingsWindowAnchorState()
            return
        }

        guard let sendCommand = voiceState.sendCommand else {
            rejectPendingPerformanceEffort(reason: "VoiceLayer is starting")
            return
        }

        let id = UUID().uuidString
        pendingPerformanceEffortID = id
        pendingPerformanceEffort = effort
        clearPerformanceEffortNotice()
        pendingPerformanceEffortTimeout?.cancel()
        pendingPerformanceEffortTimeout = Task { @MainActor [weak self] in
            guard let timeout = self?.performanceEffortAckTimeout else { return }
            try? await Task.sleep(for: timeout)
            guard let self, !Task.isCancelled, pendingPerformanceEffortID == id else { return }
            dropPendingPerformanceEffort(
                notice: "Couldn't confirm the effort change - showing VoiceLayer's current setting"
            )
            voiceState.refreshModelsSettingsStatus()
        }
        sendCommand([
            "cmd": "set_whisper_effort",
            "effort": effort.rawValue,
            "id": id,
        ])
        refreshSettingsWindowAnchorState()
    }

    private func handlePerformanceEffortAck(_ ack: SocketAckEvent) {
        guard ack.command == .setWhisperEffort,
              ack.id == pendingPerformanceEffortID
        else {
            return
        }

        // The daemon is relaunching the model with the new effort; keep the selection.
        if ack.outcome == .loading {
            refreshSettingsWindowAnchorState()
            return
        }

        pendingPerformanceEffortID = nil
        pendingPerformanceEffort = nil
        pendingPerformanceEffortTimeout?.cancel()
        pendingPerformanceEffortTimeout = nil

        guard ack.outcome == .accept else {
            rejectPendingPerformanceEffort(reason: ack.reason)
            return
        }

        // An accept with a reason is saved-but-not-active (a server VoiceLayer did not
        // launch, or a failed reload). Say so; never let it pass silently.
        if let reason = ack.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            performanceEffortNotice = reason
            refreshSettingsWindowAnchorState()
            return
        }
        clearPerformanceEffortNotice()
        refreshSettingsWindowAnchorState()
    }

    /// Forget an unconfirmed selection so the picker shows the daemon's effort again, and a
    /// re-selection of the same value is sent as a retry (#143 round 2).
    private func dropPendingPerformanceEffort(notice: String?) {
        guard pendingPerformanceEffortID != nil else { return }
        pendingPerformanceEffortID = nil
        pendingPerformanceEffort = nil
        pendingPerformanceEffortTimeout?.cancel()
        pendingPerformanceEffortTimeout = nil
        performanceEffortNotice = notice
        if notice != nil {
            schedulePerformanceEffortNoticeClear(expectedNotice: notice)
        }
        refreshSettingsWindowAnchorState()
    }

    private func rejectPendingPerformanceEffort(reason: String?) {
        let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        let suffix = trimmedReason?.isEmpty == false ? " - \(trimmedReason!), try again" : " - try again"
        performanceEffortNotice = "Couldn't change effort\(suffix)"
        refreshSettingsWindowAnchorState()
        schedulePerformanceEffortNoticeClear(expectedNotice: performanceEffortNotice)
    }

    private func clearPerformanceEffortNotice() {
        performanceEffortNoticeTask?.cancel()
        performanceEffortNoticeTask = nil
        performanceEffortNotice = nil
    }

    private func schedulePerformanceEffortNoticeClear(expectedNotice: String?) {
        performanceEffortNoticeTask?.cancel()
        performanceEffortNoticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self,
                  !Task.isCancelled,
                  performanceEffortNotice == expectedNotice
            else {
                return
            }
            performanceEffortNotice = nil
            performanceEffortNoticeTask = nil
            refreshSettingsWindowAnchorState()
        }
    }

    private func runRelaySetup() -> (result: SettingsRelaySetupResult, status: RelaySetupStatus) {
        guard let scriptURL = Bundle.main.resourceURL?
            .appendingPathComponent("scripts")
            .appendingPathComponent("install-voicebar-f5-hidutil.sh")
        else {
            NSLog("[VoiceBar] Relay setup script not bundled")
            return (
                SettingsRelaySetupResult(outcome: .failed(reason: "bundled installer script not found"),
                                         finishedAt: Date()),
                currentRelaySetupStatus()
            )
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/bash")
        process.arguments = [scriptURL.path]
        let outputPipe = Pipe()
        process.standardOutput = outputPipe
        process.standardError = outputPipe
        do {
            try process.run()
            process.waitUntilExit()
        } catch {
            NSLog("[VoiceBar] Failed to run relay setup: %@", String(describing: error))
            return (
                SettingsRelaySetupResult(outcome: .failed(reason: error.localizedDescription), finishedAt: Date()),
                currentRelaySetupStatus()
            )
        }
        let outputData = outputPipe.fileHandleForReading.readDataToEndOfFile()
        let output = String(data: outputData, encoding: .utf8) ?? ""
        let status = currentRelaySetupStatus()
        NSLog(
            "[VoiceBar] Relay setup finished exit=%d status=%@ output=%@",
            process.terminationStatus,
            status.summary,
            output
        )
        return (
            SettingsRelaySetupResult.installerRun(
                exitCode: process.terminationStatus, output: output, missingAfter: status.missing,
                finishedAt: Date()
            ),
            status
        )
    }

    private func runRelaySetupAsync(completion: @escaping (SettingsRelaySetupResult) -> Void) {
        guard !relaySetupInFlight else {
            completion(SettingsRelaySetupResult(outcome: .failed(reason: "another setup is already running"),
                                                finishedAt: Date()))
            return
        }
        relaySetupInFlight = true
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else {
                DispatchQueue.main.async {
                    completion(SettingsRelaySetupResult(outcome: .failed(reason: "VoiceBar is not available"),
                                                        finishedAt: Date()))
                }
                return
            }
            let result = runRelaySetup()
            DispatchQueue.main.async { [weak self] in
                guard let self else {
                    completion(result.result)
                    return
                }
                cachedRelaySetupStatus = result.status
                relayStatusWriteGate.setupFinished()
                relaySetupInFlight = false
                completion(result.result)
            }
        }
    }

    private func refreshRelaySetupStatusAsync() {
        guard !relaySetupStatusRefreshInFlight else { return }
        relaySetupStatusRefreshInFlight = true
        let ticket = relayStatusWriteGate.ticket()
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            let status = currentRelaySetupStatus()
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if relayStatusWriteGate.mayWrite(ticket, setupInFlight: relaySetupInFlight) {
                    cachedRelaySetupStatus = status
                }
                relaySetupStatusRefreshInFlight = false
                if !relaySetupInFlight {
                    refreshSettingsWindowAnchorState()
                }
            }
        }
    }

    /// C12: when the latest left-mouse press happened, on the system-uptime clock. Every drag starts with one, so
    /// Settings uses it to tell one microphone drag session from the next. nil when no usable time is reported.
    static func lastMousePressUptime() -> TimeInterval? {
        let since = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .leftMouseDown)
        guard since.isFinite, since >= 0 else { return nil }
        return ProcessInfo.processInfo.systemUptime - since
    }

    @MainActor
    private func checkShortcutAsync(completion: @escaping (String) -> Void) {
        let key = hotkeyBindingsModel.bindings.key
        let observed = hotkeyBindingsModel.observedKey == key
        @MainActor func message(_ status: RelaySetupStatus) -> String {
            SettingsShortcutCheck.message(
                hotkeyEnabled: hotkeyEnabled,
                missingPermissions: missingHotkeyPermissions,
                relayReady: status.isReady,
                relaySummary: status.summary,
                key: key.label,
                observedPress: hotkeyBindingsModel.observedKey == key
            )
        }
        guard key == .f5, observed else {
            completion(message(cachedRelaySetupStatus))
            return
        }
        let ticket = relayStatusWriteGate.ticket()
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            // Same read-only launchctl and hidutil probes as `voicelayer hotkey status`.
            let status = currentRelaySetupStatus()
            DispatchQueue.main.async { [weak self] in
                if let self, relayStatusWriteGate.mayWrite(ticket, setupInFlight: relaySetupInFlight) {
                    cachedRelaySetupStatus = status
                }
                completion(message(status))
            }
        }
    }

    private func currentRelaySetupStatus() -> RelaySetupStatus {
        let mappingStatus = relayMappingStatus()
        return RelaySetupStatus(
            launchAgentInstalled: relayLaunchAgentInstalled(),
            launchAgentLoaded: relayLaunchAgentLoaded(),
            dictationMappingActive: mappingStatus.dictationMappingActive,
            f5MappingActive: mappingStatus.f5MappingActive
        )
    }

    private func relayLaunchAgentInstalled() -> Bool {
        FileManager.default.fileExists(atPath: relayLaunchAgentPath())
    }

    private func relayLaunchAgentLoaded() -> Bool {
        let uid = getuid()
        let result = Self.runProcess(
            executablePath: "/bin/launchctl",
            arguments: ["print", "gui/\(uid)/\(VoiceBarHotkeyContract.remapAgentLabel)"]
        )
        return result.exitCode == 0
    }

    private func relayMappingStatus() -> (dictationMappingActive: Bool, f5MappingActive: Bool) {
        let result = Self.runProcess(
            executablePath: "/usr/bin/hidutil",
            arguments: ["property", "--get", "UserKeyMapping"]
        )
        guard result.exitCode == 0 else { return (false, false) }
        return Self.hidutilRelayMappingStatus(result.outputData)
    }

    private func relayLaunchAgentPath() -> String {
        NSHomeDirectory()
            + "/Library/LaunchAgents/"
            + VoiceBarHotkeyContract.remapAgentLabel
            + ".plist"
    }

    private static func runProcess(executablePath: String, arguments: [String]) -> (exitCode: Int32, outputData: Data) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executablePath)
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
            process.waitUntilExit()
            return (process.terminationStatus, pipe.fileHandleForReading.readDataToEndOfFile())
        } catch {
            return (127, Data(String(describing: error).utf8))
        }
    }

    static func hidutilMappingContains(_ data: Data, source: Int, destination: Int) -> Bool {
        guard let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) else {
            let output = String(data: data, encoding: .utf8) ?? ""
            return output.contains(String(source)) && output.contains(String(destination))
        }
        let mappings: [[String: Any]] = if let array = plist as? [[String: Any]] {
            array
        } else if let dict = plist as? [String: Any],
                  let array = dict["UserKeyMapping"] as? [[String: Any]] {
            array
        } else {
            []
        }
        return mappings.contains { entry in
            Self.hidutilInt(entry["HIDKeyboardModifierMappingSrc"]) == source &&
                Self.hidutilInt(entry["HIDKeyboardModifierMappingDst"]) == destination
        }
    }

    static func hidutilRelayMappingStatus(_ data: Data) -> (dictationMappingActive: Bool, f5MappingActive: Bool) {
        (
            dictationMappingActive: hidutilMappingContains(
                data,
                source: dictationHIDMappingSource,
                destination: f18HIDMappingDestination
            ),
            f5MappingActive: hidutilMappingContains(
                data,
                source: f5HIDMappingSource,
                destination: f18HIDMappingDestination
            )
        )
    }

    private static func hidutilInt(_ value: Any?) -> Int? {
        if let value = value as? Int { return value }
        if let value = value as? NSNumber { return value.intValue }
        if let value = value as? String { return Int(value) }
        return nil
    }

    private func refreshSettingsWindowAnchorState() {
        guard let settingsWindow else { return }
        DispatchQueue.main.async { [weak self, weak settingsWindow] in
            guard let self,
                  let hosting = settingsWindow?.contentViewController as? NSHostingController<SettingsView>
            else { return }
            hosting.rootView = makeSettingsView()
        }
    }

    /// Called off-main by the Settings Dictionary's detached load; reads VoiceState's lock-protected mirror
    /// instead of hopping to main (fold-3 review S1).
    func currentVocabularyPreview() -> STTVocabularyPreview {
        voiceState.vocabularyPreviewOffMain()
    }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow, window === settingsWindow else { return }
        // P09b follow-up 3 (R1): drop the hidden view, then let the History index go of every entry.
        Task { await SettingsWindowLifecycle.settingsWindowWillClose(window) }
    }

    func quickMenuActions() -> [VoiceBarMenuAction] {
        VoiceBarMenu.quickActions(
            isSnoozed: isSnoozed,
            hideDisabledReason: voiceState.hideDisabledReason,
            openSettings: { [weak self] in self?.openSettingsWindow() },
            showVoiceBar: { [weak self] in self?.commandRouter.handleShowVoiceBar() },
            snoozeToggle: { [weak self] in
                guard let self else { return }
                if isSnoozed { unsnoozeNow() } else { snoozeForOneHour() }
            },
            transcribeLatestRecording: { [weak self] in
                self?.logDiagnostic(event: "menu_bar_transcribe_latest_recording_tapped")
                self?.voiceState.retranscribeLastCapture()
            },
            pasteLastTranscript: { [weak self] in
                self?.logDiagnostic(event: "menu_bar_paste_last_transcript_tapped")
                self?.voiceState.repasteLastTranscript(source: "menu_bar")
            },
            quit: { [weak self] in self?.requestTermination(.menuBar) }
        )
    }

    private func requestTermination(_ intent: VoiceBarTerminationIntent, lease: [String: Any]? = nil) {
        controlledUpdateLease = lease
        terminationPolicy.authorize(intent)
        NSApplication.shared.terminate(nil)
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        guard menuItem.action == #selector(hideNotchForOneHour(_:)) else { return true }
        menuItem.toolTip = voiceState.hideDisabledReason
        return voiceState.hideDisabledReason == nil
    }

    @objc func hideNotchForOneHour(_: Any?) {
        snoozeForOneHour()
    }

    @objc func showVoiceBarHelp(_: Any?) {
        NSWorkspace.shared.open(URL(string: "https://github.com/EtanHey/voicelayer#readme")!)
    }

    @objc func quitFromMenuBar() {
        requestTermination(.menuBar)
    }

    func openSettingsWindow(tab: SettingsTab? = nil, focus: SettingsFocus? = nil, historyRecordingID: String? = nil, historyDestination: SettingsHistoryDestination? = nil) {
        // Notch entry points (gear, menu, system selectors and Cmd+,) stay in its drawer. A specific archive
        // detail still has only the window implementation, so preserve that explicit destination.
        if historyRecordingID == nil, historyDestination == nil, panel?.isVisible == true, !voiceState.isHidden {
            let currentTab: SettingsTab?
            if case let .settings(current) = notchSurface.drawer { currentTab = current } else { currentTab = nil }
            let selected = tab ?? currentTab ?? lastSettingsTab
            notchSurface.settingsRequest = SettingsTabRequest(tab: selected, focus: focus,
                id: (notchSurface.settingsRequest?.id ?? 0) + 1)
            notchSurface.send(.openSettings(selected))
            return
        }
        voiceState.captureSettingsHistoryPasteTarget()
        refreshPermissionHealth(.settingsOpened)
        NSApp.activate(ignoringOtherApps: true)
        if let tab {
            settingsTabRequest = SettingsTabRequest(
                tab: tab, focus: focus, historyRecordingID: historyRecordingID, historyDestination: historyDestination, id: (settingsTabRequest?.id ?? 0) + 1
            )
        }
        if let settingsWindow {
            if tab == nil, settingsWindow.contentViewController == nil {
                settingsTabRequest = nil
            }
            // AppKit calls this on main; the delegate just isn't annotated @MainActor.
            let rebuilt = MainActor.assumeIsolated {
                SettingsWindowLifecycle.rebuildContentIfNeeded(settingsWindow) { makeSettingsView() }
            }
            if !rebuilt, tab != nil,
               let hosting = settingsWindow.contentViewController as? NSHostingController<SettingsView> {
                hosting.rootView = makeSettingsView()
            }
            SettingsWindowSizing.apply(to: settingsWindow)
            settingsWindow.makeKeyAndOrderFront(nil)
            settingsWindow.orderFrontRegardless()
            voiceState.refreshRecognizerStatus()
            refreshRelaySetupStatusAsync()
            return
        }

        let hosting = NSHostingController(rootView: makeSettingsView())
        let window = NSWindow(
            contentRect: SettingsWindowSizing.initialContentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "VoiceBar Settings"
        window.contentViewController = hosting
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.collectionBehavior = [.moveToActiveSpace]
        MainActor.assumeIsolated { SettingsWindowLifecycle.configureWindowBehavior(window) }
        SettingsWindowSizing.apply(to: window)
        window.center()
        window.setFrameAutosaveName(SettingsWindowSizing.autosaveName)
        SettingsWindowSizing.apply(to: window)
        settingsWindow = window

        window.makeKeyAndOrderFront(nil)
        window.orderFrontRegardless()
        voiceState.refreshRecognizerStatus()
        refreshRelaySetupStatusAsync()
    }

    /// "Open Settings…" in the menu-bar popover (R4 UI pass #12): the popover used to stay open over
    /// Settings. Close it first, then open Settings, which activates VoiceBar and makes the window key.
    func openSettingsFromMenuBar(popover: NSWindow?, tab: SettingsTab? = nil, focus: SettingsFocus? = nil) {
        MainActor.assumeIsolated { menuBarStatusItemController?.closeIfPresenting(popover) }
        Self.dismissMenuBarPopover(popover, keeping: settingsWindow)
        openSettingsWindow(tab: tab, focus: focus)
    }

    /// Orders out the menu-bar popover, but never the Settings window itself.
    static func dismissMenuBarPopover(_ popover: NSWindow?, keeping settings: NSWindow?) {
        guard let popover, popover !== settings else { return }
        popover.orderOut(nil)
    }

    /// The menu-bar popover's window while it is open; `keyWindow` as the fallback.
    static func menuBarPopoverWindow() -> NSWindow? {
        NSApp.windows.first { $0.isVisible && $0.identifier == MenuBarPopoverPresenter.windowIdentifier }
            ?? NSApp.keyWindow
    }

    /// UXP-4: the status item and its popover (see `MenuBarStatusItemController`).
    private func setupMenuBarStatusItem() {
        // AppKit calls this on main; the delegate just isn't annotated @MainActor.
        MainActor.assumeIsolated {
            let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
            guard let button = statusItem.button else { return }
            let presenter = MenuBarPopoverPresenter { [unowned self] in
                AnyView(MenuBarPopoverHost(appDelegate: self))
            }
            menuBarStatusItem = statusItem
            let controller = MenuBarStatusItemController(button: button, presenter: presenter)
            menuBarStatusItemController = controller
            controller.onVisibilityChange = { [weak statusItem] in statusItem?.isVisible = $0 }
            controller.alertOnly = VoiceBarAppPresence.statusItemIsAlertOnly(appliedActivationPolicy)
            // The polish warning replaces the waveform, as the MenuBarExtra label did.
            let voiceState = voiceState
            controller.trackAlert { voiceState.polishMenuSignalPending }
        }
    }

    // MARK: - Microphone list and setup attention (2.3 U2)

    /// The badged gear opens Settings › General › Permissions (the 3-wings mock's "setup spot").
    func openSetupAttentionSettings() {
        openSettingsWindow(tab: .general, focus: .permissions)
    }

    /// The handoff's presenter: runs only after the coordinator re-admitted the queued menu; returns when the
    /// menu's modal tracking ends.
    private func presentNotchMenu(_ kind: VoiceBarNotchMenuKind) {
        guard let panel, let contentView = panel.contentView else { return }
        let menu = switch kind {
        case .microphone: pillContextMenuController.makeMicrophonePickerMenu()
        case .notch: pillContextMenuController.makeNotchMenu()
        }
        if kind == .notch { menu.minimumWidth = max(menu.minimumWidth, currentPanelLayout().presentation.geometry.topWidth) }
        contentView.layoutSubtreeIfNeeded()
        contentView.displayIfNeeded()
        let origin = Self.notchMenuOrigin(kind: kind, menuWidth: menu.size.width, layout: currentPanelLayout())
        logDiagnostic(event: kind == .notch ? "notch_menu_opened" : "notch_microphone_list_opened")
        menu.popUp(positioning: nil, at: contentView.convert(origin, from: nil), in: contentView)
    }

    /// The mocks' placement, in window space: the list hangs 6 pt under the 32 pt top row (38 pt from the screen
    /// top) and ends 4 pt past the left wing's notch-side edge, so it opens beside the mic and away from the notch.
    static func notchMenuOrigin(kind: VoiceBarNotchMenuKind, menuWidth: CGFloat, layout: VoiceBarPanelLayout) -> CGPoint {
        let top = layout.panelSize.height - (layout.presentation.geometry.topHeight + 6)
        switch kind {
        case .notch:
            return CGPoint(x: layout.visibleContentRect.midX - menuWidth / 2, y: top)
        case .microphone:
            return CGPoint(x: layout.leadingWingWindowRect.maxX + 4 - menuWidth, y: top)
        }
    }

    var settingsWindowForTesting: NSWindow? {
        settingsWindow
    }

    var settingsTabRequestForTesting: SettingsTabRequest? {
        settingsTabRequest
    }

    var pillContextMenuControllerForTesting: PillContextMenuController {
        pillContextMenuController
    }

    func configurePillContextMenuForTesting() {
        configurePillContextMenu()
    }

    /// "Change…" on the menu and popover microphone row (D2): Settings › General, scrolled to Microphone priority.
    func openMicrophonePrioritySettings() {
        openSettingsWindow(tab: .general, focus: .microphonePriority)
    }

    private func refreshRelayOnDrawerOpen() {
        let open = notchSurface.drawer?.isSettings == true
        if open && !settingsDrawerWasOpen { refreshRelaySetupStatusAsync() }
        settingsDrawerWasOpen = open
    }

    private func trackSettingsDrawer() {
        // send() updates the machine before appending to the journal. Observation
        // fires before a write, so at journal notification the new drawer is readable.
        withObservationTracking {
            _ = notchSurface.journal.count
        } onChange: { [weak self] in
            MainActor.assumeIsolated { self?.refreshRelayOnDrawerOpen() }
            DispatchQueue.main.async { [weak self] in self?.trackSettingsDrawer() }
        }
        // Also catch transitions between the one-shot notification and rearming.
        refreshRelayOnDrawerOpen()
    }

    /// The name every read-only microphone row shows: what the priority list resolves to, the same as Settings'
    /// "Next dictation". Side-effect free (it never observes devices or triggers an apply).
    /// 2.4 Lane A: what the notch Settings drawer reads and opens.
    private func makeNotchSettingsDrawerContext() -> NotchSettingsDrawerContext {
        installRecognizerSettingsVisibility()
        if !trackingSettingsDrawer {
            trackingSettingsDrawer = true
            trackSettingsDrawer()
        }
        return NotchSettingsDrawerContext(
            updates: notchUpdates,
            pane: { [weak self] tab, request in
                guard let self else { return AnyView(EmptyView()) }
                return AnyView(makeSettingsView(notchRequest: request, embedded: true).notchDrawerPane(tab))
            }
        )
    }

    /// Recognizer status reads only while a Transcription pane is on screen: the Settings window's tab, or (0510 N1,
    /// review F1) the notch Settings drawer's Transcription tab, which mounts the same pane with the window closed.
    func installRecognizerSettingsVisibility() {
        voiceState.recognizerSettingsIsVisible = { [weak self] in
            guard let self, NSApp?.isHidden != true else { return false }
            let window = settingsWindow.map {
                $0.isVisible && !$0.isMiniaturized && self.lastSettingsTab == .transcription
            } ?? false
            return window || notchSurface.drawer == .settings(.transcription)
        }
    }

    /// Tests: the app's own notch surface and the drawer context it hands BarView.
    var notchSurfaceForTesting: NotchSurfaceModel { notchSurface }
    var notchHostWindowForTesting: HostWindowBox { notchHostWindow }
    func notchSettingsDrawerContextForTesting() -> NotchSettingsDrawerContext { makeNotchSettingsDrawerContext() }

    func defaultMicrophoneName() -> String? {
        microphonePrioritySnapshot(devices: MicrophoneDeviceManager.availableInputDevices()).nextVisibleDeviceName
    }

    // MARK: - Setup wizard (F3)

    /// Opens the wizard now (the first-run path once its readiness check says so; GATE2245 drives it in UIE2E). It
    /// consumes any pending automatic launch request. There is no user-facing re-run entry since permission health.
    func openSetupWizard() {
        hasPresentedSetupWizard = true
        pendingAutomaticSetupCheck = nil
        presentSetupWizard()
    }

    func configureSetupWizardPresentationForTesting(_ present: @escaping () -> Void) {
        presentSetupWizard = present
    }

    func completeFirstRunSetupDetection(shouldShow: @escaping () -> Bool) {
        guard !hasPresentedSetupWizard else { return }
        pendingAutomaticSetupCheck = shouldShow
        presentAutomaticSetupIfNeeded()
    }

    private func presentAutomaticSetupIfNeeded() {
        guard !isSnoozed, !voiceState.isHidden,
              let shouldShow = pendingAutomaticSetupCheck else { return }
        pendingAutomaticSetupCheck = nil
        // Re-read completion/readiness when shown: setup may have been finished during the snooze.
        if shouldShow() { openSetupWizard() }
    }

    /// First launch: once the F5 listener has started, decide whether the wizard opens by itself
    /// (SetupWizardLaunchPolicy). A Mac that has dictated before is already set up and never sees it (#211 r1).
    /// QA and test instances that skip permission prompts never show it.
    private func scheduleFirstRunSetupIfNeeded() {
        guard VoiceBarDefaults.shouldPromptForPermissions() else { return }
        let store = SetupWizardCompletionStore(defaults: defaults)
        guard !store.isCompleted else { return }
        let recentTranscriptionCount = voiceState.recentTranscriptionEntries.count
        DispatchQueue.global(qos: .utility).async { [weak self] in
            // A directory listing of the recordings archive; kept off the main thread.
            let hasPriorUse = SetupPriorUse.detect(
                archiveRoot: SettingsHistoryArchive.defaultRoot,
                recentTranscriptionCount: recentTranscriptionCount
            )
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                completeFirstRunSetupDetection { [weak self] in
                    guard let self else { return false }
                    let readiness = SetupLaunchReadiness(
                        permissionsGranted: SetupPermissionsStep(snapshot: currentSetupPermissionSnapshot()).allGranted,
                        listenerActive: hotkeyEnabled
                    )
                    return SetupWizardLaunchPolicy.resolve(store: store, hasPriorUse: hasPriorUse, readiness: readiness)
                }
            }
        }
    }

    /// The same preflight reads Settings shows (no prompt), plus whether the F5 listener is running.
    private func currentSetupPermissionSnapshot() -> SetupPermissionSnapshot {
        let hotkey = HotkeyManager.currentPermissionStatus()
        return SetupPermissionSnapshot(
            microphone: Self.setupMicrophoneAuthorization(AVCaptureDevice.authorizationStatus(for: .audio)),
            accessibilityGranted: hotkey.accessibilityGranted,
            inputMonitoringGranted: hotkey.listenEventGranted,
            hotkeyListenerActive: hotkeyEnabled
        )
    }

    static func setupMicrophoneAuthorization(_ status: AVAuthorizationStatus) -> SetupMicrophoneAuthorization {
        switch status {
        case .authorized: .granted
        case .notDetermined: .notRequested
        default: .denied
        }
    }

    /// The macOS microphone prompt, for the wizard's and Settings' "Allow…". Until the app has asked once, System
    /// Settings doesn't list VoiceBar in its Microphone pane. Calls back on main whatever the answer.
    static func requestMicrophoneAccess(completion: @escaping () -> Void) {
        AVCaptureDevice.requestAccess(for: .audio) { _ in DispatchQueue.main.async(execute: completion) }
    }

    /// Every check and action the wizard shows is the app's existing one.
    func makeSetupWizardDependencies() -> SetupWizardDependencies {
        SetupWizardDependencies(
            permissionSnapshot: { [weak self] in self?.currentSetupPermissionSnapshot() ?? .unknown },
            onRequestMicrophone: { completion in Self.requestMicrophoneAccess(completion: completion) },
            f5KeyStatus: { [weak self] in
                SetupF5KeyStatus(
                    listenerActive: self?.hotkeyEnabled ?? false,
                    helperInstalled: self?.cachedRelaySetupStatus.isReady ?? false
                )
            },
            onRunRelaySetup: { [weak self] completion in
                self?.runRelaySetupAsync(completion: completion)
                    ?? completion(SettingsRelaySetupResult(outcome: .failed(reason: "VoiceBar is not available"),
                                                           finishedAt: Date()))
            },
            onRestartHotkeyListener: { [weak self] in
                self?.restartHotkeyListener() ?? .failed(missing: [])
            },
            defaultMicrophoneName: { [weak self] in self?.defaultMicrophoneName() },
            onChangeMicrophone: { [weak self] in self?.openMicrophonePrioritySettings() },
            tryItObservation: { [weak self] in
                guard let self else { return .none }
                let activity: SetupTryItActivity = switch voiceState.mode {
                case .recording: .recording
                case .transcribing: .transcribing
                default: .idle
                }
                return SetupTryItObservation(
                    entry: voiceState.lastDictationCardEntry,
                    insertion: voiceState.latestDictationInsertionStatus,
                    activity: activity,
                    // An empty final is mode .error, "Transcription failed", with no new entry (#210 r1).
                    failure: voiceState.mode == .error ? voiceState.errorMessage : nil
                )
            }
        )
    }

    static func historyFileRevealSelection(for audioPath: URL) -> [URL] {
        [audioPath]
    }

    /// The Settings window's view, or (`notchRequest` non-nil or `embedded`) the same stores for a notch drawer pane.
    func makeSettingsView(notchRequest: SettingsTabRequest? = nil, embedded: Bool = false) -> SettingsView {
        let isNotchPane = embedded || notchRequest != nil
        installRecognizerSettingsVisibility()
        return SettingsView(
            hotkeyEnabled: hotkeyEnabled,
            missingPermissions: missingHotkeyPermissions,
            availableDevices: { MicrophoneDeviceManager.availableInputDevices() },
            selectedDeviceID: { MicrophoneDeviceManager.selectedInputDeviceID() },
            prioritySnapshot: { [weak self] in
                self?.currentMicrophonePrioritySnapshot() ?? .unavailable
            },
            onReorderPriority: { [weak self] uids in
                self?.reorderMicrophonePriority(uids)
            },
            polishDegradation: { [weak self] in self?.voiceState.polishDegradation },
            onDismissPolishDegradation: { [weak self] in
                self?.voiceState.dismissPolishDegradation()
            },
            performanceEffort: { [weak self] in self?.currentPerformanceEffort() ?? .accurate },
            performanceEffortNotice: { [weak self] in self?.currentPerformanceEffortNotice() },
            onSelectPerformanceEffort: { [weak self] in self?.selectPerformanceEffort($0) },
            modelsStatus: { [weak self] in self?.voiceState.modelsSettingsState ?? .disconnected },
            onRefreshModelsStatus: { [weak self] in
                self?.voiceState.refreshModelsSettingsStatus()
                self?.voiceState.refreshRecognizerStatus()
            },
            residencyNotice: { [weak self] in self?.voiceState.residencyNotice },
            onSelectResidency: { [weak self] target in
                self?.voiceState.setWhisperResidency(target)
            },
            recognizerStatus: { [weak self] in self?.voiceState.recognizerPickerState ?? .unavailable },
            onSelectRecognizer: { [weak self] in self?.voiceState.selectRecognizer($0) },
            onManageRecognizer: { [weak self] in self?.voiceState.manageRecognizer($0, action: $1) },
            onSetUnloadWhenIdle: { [weak self] in self?.voiceState.setRecognizerUnloadWhenIdle($0) },
            speechControls: { [weak self] in self?.voiceState.speechControls },
            speechConnected: { [weak self] in self?.voiceState.isConnected ?? false },
            speechBusyReason: { [weak self] in self?.voiceState.speechBusyReason },
            speechPending: { [weak self] in self?.voiceState.speechPending ?? [:] },
            speechNotice: { [weak self] in self?.voiceState.speechNotice },
            onChangeSpeech: { [weak self] key, value in
                self?.voiceState.setTTSSetting(key, value)
                self?.refreshSettingsWindowAnchorState()
            },
            onSelectSpeechEngine: { [weak self] profile, engine, voice in
                self?.voiceState.setTTSProfile(profile, engine: engine, voice: voice)
                self?.refreshSettingsWindowAnchorState()
            },
            onPreviewSpeech: { [weak self] profile in
                self?.voiceState.previewTTSProfile(profile)
                self?.refreshSettingsWindowAnchorState()
            },
            cloneEngineControl: cloneEngineControl,
            onReadClipboard: { [weak self] in self?.voiceState.readClipboard() },
            processingPending: { [weak self] in self?.voiceState.processingPending ?? [:] },
            processingNotice: { [weak self] in self?.voiceState.processingNotice },
            onToggleProcessing: { [weak self] key, value in
                self?.voiceState.setProcessingSetting(key, value)
                self?.refreshSettingsWindowAnchorState()
            },
            vocabularyPreview: { [weak self] in
                self?.currentVocabularyPreview() ?? STTVocabularyPreview(
                    updatedAt: nil,
                    promptTerms: [],
                    aliases: []
                )
            },
            vocabularyRevision: { [weak self] in
                self?.voiceState.transcriptionVocabularyRevision ?? 0
            },
            onRequestVocabularySnapshot: { [weak self] in
                self?.voiceState.requestVocabularySnapshotIfMissing()
            },
            onAddVocabularyAlias: { [weak self] correct, wrong in
                self?.voiceState.addVocabularyAlias(
                    correct: correct,
                    wrong: wrong
                )
            },
            onRemoveVocabularyAlias: { [weak self] alias in
                self?.voiceState.removeVocabularyAlias(alias)
            },
            onAddPromptTerm: { [weak self] term in
                self?.voiceState.addVocabularyPromptTerm(term)
            },
            onRemovePromptTerm: { [weak self] term in
                self?.voiceState.removeVocabularyPromptTerm(term)
            },
            onRenamePromptTerm: { [weak self] edit in
                self?.voiceState.renameVocabularyTerm(edit)
            },
            isHotkeyRemapActive: { [weak self] in
                self?.cachedRelaySetupStatus.isReady ?? false
            },
            lastMousePressUptime: { Self.lastMousePressUptime() },
            onCheckShortcut: { [weak self] completion in
                MainActor.assumeIsolated {
                    self?.checkShortcutAsync(completion: completion)
                        ?? completion("Shortcut check unavailable.")
                }
            },
            onRestartHotkeyListener: { [weak self] in
                self?.restartHotkeyListener() ?? .failed(missing: [])
            },
            microphoneAuthorization: {
                Self.setupMicrophoneAuthorization(AVCaptureDevice.authorizationStatus(for: .audio))
            },
            onRequestMicrophone: { completion in Self.requestMicrophoneAccess(completion: completion) },
            isVoiceBarHidden: { [weak self] in
                self?.isSnoozed ?? false
            },
            hideVoiceBarDisabledReason: { [weak self] in self?.voiceState.hideDisabledReason },
            voiceBarHiddenUntil: { [weak self] in
                self?.snoozedUntil
            },
            onHideVoiceBar: { [weak self] in
                self?.snoozeForOneHour()
            },
            onShowVoiceBar: { [weak self] in
                self?.unsnoozeNow()
            },
            onRunRelaySetup: { [weak self] completion in
                self?.runRelaySetupAsync(completion: completion)
                    ?? completion(SettingsRelaySetupResult(outcome: .failed(reason: "VoiceBar is not available"),
                                                           finishedAt: Date()))
            },
            lastDictationEntry: { [weak self] in
                self?.voiceState.lastDictationCardEntry
            },
            lastDictationInsertionStatus: { [weak self] in
                self?.voiceState.latestDictationInsertionStatus ?? .unverified
            },
            onCopyLastDictation: { [weak self] text in
                self?.voiceState.copyTranscript(text) ?? false
            },
            historyPage: { limit in await SettingsArchiveIndex.shared.dictationPage(limit: limit) },
            onCopyHistoryTranscript: { [weak self] text in
                self?.voiceState.copyTranscript(text)
            },
            onPasteHistoryTranscript: { [weak self] text in
                self?.voiceState.repasteTranscript(text, source: "settings_history")
            },
            onRetranscribeHistoryEntry: { [weak self] recordingPath in
                self?.voiceState.retranscribeHistoryEntry(recordingPath: recordingPath)
            },
            historyRunLog: { [weak self] in self?.voiceState.historyRunLog ?? SettingsHistoryRunLog() },
            historyRetranscriptionAvailability: { [weak self] in self?.voiceState.historyRetranscriptionAvailability ?? .unavailable("VoiceLayer is disconnected") },
            isHistoryRetranscribing: { [weak self] recordingPath in
                self?.voiceState.activeHistoryRetranscriptionPath == recordingPath
            },
            isAnyHistoryRetranscribing: { [weak self] in
                self?.voiceState.isHistoryRetranscriptionPending ?? false
            },
            microphonePriorityDisabledReason: { [weak self] in self?.voiceState.microphonePriorityDisabledReason },
            isRecordingActive: { [weak self] in
                self?.voiceState.mode == .recording
            },
            isTranscribingActive: { [weak self] in
                self?.voiceState.mode == .transcribing
            },
            onRevealHistoryFile: { audioPath in
                NSWorkspace.shared.activateFileViewerSelecting(
                    Self.historyFileRevealSelection(for: audioPath)
                )
            },
            footerPresentation: { [weak self] in
                if let self {
                    return VoiceBarFooterPresentation.resolve(state: voiceState)
                }
                return .resolve(
                    isConnected: false,
                    mode: .disconnected,
                    captureLive: false,
                    errorMessage: nil,
                    remoteSTTConfigured: nil
                )
            },
            hotkeyBindings: hotkeyBindingsModel,
            initialTab: lastSettingsTab,
            tabRequest: isNotchPane ? notchRequest : settingsTabRequest,
            onSelectedTabChange: { [weak self] tab in
                guard !isNotchPane else { return }
                self?.lastSettingsTab = tab
                if tab == .transcription { self?.voiceState.refreshRecognizerStatus() }
            },
            historyPlayback: MainActor.assumeIsolated { voiceState.historyPlayback },
            versionCheck: .live,
            onVersionStatusChange: { [weak self] in self?.menuUpdateStatus = $0 }
        )
    }

    private func currentMicrophonePrioritySnapshot() -> MicrophonePrioritySnapshot {
        let devices = MicrophoneDeviceManager.availableInputDevices()
        refreshAvailableMicrophones(devices)
        return microphonePrioritySnapshot(devices: devices)
    }

    private func microphonePrioritySnapshot(devices: [MicrophoneDevice]) -> MicrophonePrioritySnapshot {
        let selectedID = microphonePriority.resolveDeviceID(
            in: devices,
            fallbackDeviceID: MicrophoneDeviceManager.selectedInputDeviceID()
        )
        let next = devices.first(where: { $0.id == selectedID })
        return MicrophonePrioritySnapshot(
            rows: microphonePriority.rows(for: devices),
            nextDeviceName: next?.name,
            nextDeviceUID: next?.uid?.trimmingCharacters(in: .whitespacesAndNewlines),
            nextDeviceID: next?.id
        )
    }

    private func refreshAvailableMicrophones(
        _ devices: [MicrophoneDevice] = MicrophoneDeviceManager.availableInputDevices()
    ) {
        microphonePriority.observe(devices)
        guard VoiceLayerPaths.enforcesSingletonInstance,
              !microphonePriority.preferredUIDs.isEmpty
        else { return }
        microphonePriorityApply.availableDevicesDidChange(
            devices,
            mode: voiceState.mode,
            captureLive: voiceState.captureLive || voiceState.isRecordingHandoffPending
        )
    }

    private func reorderMicrophonePriority(_ uids: [String]) {
        guard voiceState.microphonePriorityDisabledReason == nil else { return }
        let devices = MicrophoneDeviceManager.availableInputDevices()
        microphonePriority.replacePreferredUIDs(uids, observing: devices)
        microphonePriorityApply.requestApply(
            mode: voiceState.mode,
            captureLive: voiceState.captureLive || voiceState.isRecordingHandoffPending
        )
    }

    /// W44: a suppressed socket start never takes over his own key or button gesture.
    private func resetHotkeyTrackingUnlessNativeGesture() {
        guard activeHotkeySource != .native || gestureStateMachine.state == .idle else { return }
        resetHotkeyTracking()
    }

    private func resetHotkeyTracking() {
        gestureStateMachine.reset()
        activeHotkeySource = nil
        hotkeyKeyDownUptimeMs = nil
        voiceState.setHotkeyPhase(.idle)
    }

    /// Only a press its gesture accepted: a second button during a press must not replace the first one's sound.
    /// `arrivingPress` is set by native edges alone.
    private func takeArrivingPress() {
        pressCapture.deliver(arrivingPress)
        arrivingPress = nil
    }

    /// A press the gesture ignored as a duplicate must not keep the microphone open until its limit.
    private func dropIgnoredPress() {
        guard let press = arrivingPress else { return }
        arrivingPress = nil
        pressCapture.recorder?.discard(press)
    }

    /// Sound nobody claimed is dropped as soon as the gesture is decided. A press still waiting for the daemon (w44)
    /// keeps its sound: it may become a dictation yet.
    private func settlePress() {
        // Still pressing: that was the release of an ignored press.
        guard !commandRouter.hasWaitingPress, gestureStateMachine.state != .pressing else { return }
        pressCapture.settle()
    }

    /// Key presses start the recorder only while one would start a dictation: never over a read or an Ask.
    private func trackPressRecorderArming(_ recorder: PressRecorder) {
        withObservationTracking {
            recorder.armed = voiceState.isConnected && voiceState.readsPressRecorder && !voiceState.isHidden
                && commandRouter.canStartRecording && !voiceState.daemonMicrophoneDrains
        } onChange: { [weak self, weak recorder] in
            DispatchQueue.main.async {
                guard let self, let recorder else { return }
                self.trackPressRecorderArming(recorder)
            }
        }
    }

    /// Whatever takes a dictation away from the daemon, this sees it: it runs after every change of what the bar awaits.
    private func trackAwaitedDictations() {
        withObservationTracking {
            _ = voiceState.awaitedDictationTakeIDs
            _ = voiceState.mode
        } onChange: { [weak self] in
            DispatchQueue.main.async { self?.trackAwaitedDictations() }
        }
        voiceState.keepDictationsNobodyAwaits()
    }

    /// `VOICELAYER_RECORDER=sox` keeps the old path; so does a private socket that cannot be opened.
    func startPressRecorder(
        device: PressRecorderDevice = CoreAudioPressRecorderDevice(),
        directory: String = VoiceLayerPaths.stateDirectory,
        limits: PressRecorder.Limits = PressRecorder.Limits(),
        mayOpen: @escaping () -> Bool = {
            !VoiceLayerPaths.isMicrophoneDisabled && AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        }
    ) {
        guard !VoiceLayerPaths.recordsWithSox else { return trackAwaitedDictations() } // It also shows him the notices.
        PressRecorderServer.sweepStale(in: directory)
        let path = PressRecorderServer.path(in: directory)
        let recorder = PressRecorder(device: device, socketPath: path, limits: limits, mayOpen: mayOpen)
        recorder.onKept = { [weak self] in
            DispatchQueue.main.async { self?.voiceState.sendCommand?(["cmd": "archive_kept_takes", "id": UUID().uuidString]) }
        }
        recorder.onEnded = { [weak self] takeID, end in
            DispatchQueue.main.async { self?.voiceState.pressRecordingEnded(takeID: takeID, end) }
        }
        guard recorder.start() else {
            NSLog("[VoiceBar] Press recorder socket unavailable; recording with sox")
            return trackAwaitedDictations()
        }
        pressCapture = PressCapture(recorder: recorder)
        voiceState.pressRecording = pressCapture
        trackPressRecorderArming(recorder)
        trackAwaitedDictations()
    }

    private func noteHotkeyActivity(from source: HotkeyInputSource) {
        lastHotkeyActivityAt = CFAbsoluteTimeGetCurrent()
        lastHotkeyActivitySource = source
    }

    /// A finished locked take cannot turn the next F5 down-edge into a stop of the resumed read.
    private func retireSettledCaptureGesture() {
        guard gestureStateMachine.state == .locked, voiceState.mode != .recording, !commandRouter.hasWaitingPress,
              !commandRouter.lockedTakeStillRecords else { return }
        commandRouter.endLockedTake()
        resetHotkeyTracking()
    }

    func handleHotkeyKeyDown(from source: HotkeyInputSource) {
        retireSettledCaptureGesture()
        let now = CFAbsoluteTimeGetCurrent()
        guard !shouldIgnoreIncomingHotkeyEvent(from: source, now: now) else {
            NSLog("[VoiceBar] Ignoring duplicate %@ keyDown", source == .native ? "native" : "legacy socket")
            return
        }
        noteHotkeyActivity(from: source)
        if gestureStateMachine.state == .idle {
            activeHotkeySource = source
        }
        stoppingFromPhysicalPress = source == .native && gestureStateMachine.state == .locked
        defer { stoppingFromPhysicalPress = false }
        gestureStateMachine.handleKeyDown()
        if gestureStateMachine.state == .idle {
            activeHotkeySource = nil
        }
    }

    func handleHotkeyKeyUp(from source: HotkeyInputSource) {
        let now = CFAbsoluteTimeGetCurrent()
        guard !shouldIgnoreIncomingHotkeyEvent(from: source, now: now) else {
            NSLog("[VoiceBar] Ignoring duplicate %@ keyUp", source == .native ? "native" : "legacy socket")
            return
        }
        noteHotkeyActivity(from: source)
        gestureStateMachine.handleKeyUp(heldMs: source == .native ? arrivingHeldMs : nil)
        arrivingHeldMs = nil
        settlePress()
        if gestureStateMachine.state == .idle {
            activeHotkeySource = nil
        }
    }

    func handleHotkeyMouseDown(from source: HotkeyInputSource) {
        retireSettledCaptureGesture()
        let now = CFAbsoluteTimeGetCurrent()
        guard !shouldIgnoreIncomingHotkeyEvent(from: source, now: now) else {
            NSLog("[VoiceBar] Ignoring duplicate %@ mouseDown", source == .native ? "native" : "legacy socket")
            return
        }
        noteHotkeyActivity(from: source)
        if gestureStateMachine.state == .idle {
            activeHotkeySource = source
        }
        stoppingFromPhysicalPress = source == .native && gestureStateMachine.state == .locked
        defer { stoppingFromPhysicalPress = false }
        gestureStateMachine.handleMouseButtonDown()
        if gestureStateMachine.state == .idle {
            activeHotkeySource = nil
        }
    }

    func handleHotkeyMouseUp(from source: HotkeyInputSource) {
        let now = CFAbsoluteTimeGetCurrent()
        guard !shouldIgnoreIncomingHotkeyEvent(from: source, now: now) else {
            NSLog("[VoiceBar] Ignoring duplicate %@ mouseUp", source == .native ? "native" : "legacy socket")
            return
        }
        noteHotkeyActivity(from: source)
        gestureStateMachine.handleMouseButtonUp(heldMs: source == .native ? arrivingHeldMs : nil)
        arrivingHeldMs = nil
        settlePress()
        if gestureStateMachine.state == .idle {
            activeHotkeySource = nil
        }
    }

    private func shouldIgnoreIncomingHotkeyEvent(
        from source: HotkeyInputSource,
        now: TimeInterval
    ) -> Bool {
        shouldIgnoreHotkeyEvent(
            source: source,
            gestureState: gestureStateMachine.state,
            activeHotkeySource: activeHotkeySource,
            lastHotkeyActivityAt: lastHotkeyActivityAt,
            lastHotkeyActivitySource: lastHotkeyActivitySource,
            now: now
        )
    }
}

func shouldIgnoreHotkeyEvent(
    source: HotkeyInputSource,
    gestureState: GestureStateMachine.State,
    activeHotkeySource: HotkeyInputSource?,
    lastHotkeyActivityAt: TimeInterval?,
    lastHotkeyActivitySource: HotkeyInputSource?,
    now: TimeInterval
) -> Bool {
    if let activeHotkeySource,
       gestureState != .idle,
       source != activeHotkeySource {
        return true
    }
    if gestureState == .idle,
       let lastHotkeyActivityAt,
       let lastHotkeyActivitySource,
       source != lastHotkeyActivitySource,
       (now - lastHotkeyActivityAt) <= legacySocketHotkeyDuplicateWindow {
        return true
    }
    return false
}

// MARK: - AppKit entry point

@main
struct VoiceBarApp {
    @MainActor
    static func main() {
        if CommandLine.arguments.dropFirst().elementsEqual(["--version"]) {
            print("VoiceBar \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown") \(Bundle.main.object(forInfoDictionaryKey: "GitCommit") as? String ?? "unknown")")
            return
        }
        #if VOICEBAR_QA
            // UI-only fixture dependencies: never initialize the resident app's audio,
            // hotkeys, daemon supervisor, singleton election, or socket cleanup.
            if UIE2EHost.runIfRequested() { return }
        #endif
        if SelectionPasteboardSnapshot.runIfRequested() { return }
        let environment = ProcessInfo.processInfo.environment
        let daemonEnvironment = VoiceBarDaemonEnvironment.sanitizedDaemonEnvironment(
            from: environment, path: VoiceBarDaemonController.daemonPATH
        )
        // Refuse before AppDelegate initialization, singleton election, or any socket cleanup.
        guard SocketBindingPolicy.allowsEnvironment(environment),
              SocketBindingPolicy.allowsEnvironment(daemonEnvironment) else {
            NSLog(
                "[VoiceBar] SOCKET_ISOLATION_REFUSED: non-resident/QA build requires isolated VoiceBar and MCP socket paths"
            )
            exit(EXIT_FAILURE)
        }
        if VoiceBarLaunchCustody.needsHandoff(bundlePath: Bundle.main.bundleURL.path,
                singleton: VoiceLayerPaths.enforcesSingletonInstance, service: environment["XPC_SERVICE_NAME"]),
           VoiceBarLaunchCustody.handoff() {
            exit(EXIT_SUCCESS)
        }
        let application = NSApplication.shared
        let appDelegate = AppDelegate()
        application.delegate = appDelegate
        VoiceBarMainMenu.install(appDelegate: appDelegate)
        // NSApplication's delegate is weak. Keep the owner alive through the run loop.
        withExtendedLifetime(appDelegate) {
            application.run()
        }
    }
}

/// The menu-bar popover's content: the same `MenuBarPopoverView`, callbacks and 1 s refresh the MenuBarExtra had.
struct MenuBarPopoverHost: View {
    let appDelegate: AppDelegate
    /// The app's own state. A parity render passes synthetic state and a fixed microphone name, so nothing saved on
    /// this Mac (recent dictations, the real input device) can reach an exported image (#224 r1).
    let voiceState: VoiceState
    let defaultMicrophoneName: () -> String?
    @State private var menuMicrophoneRefresh = 0

    init(
        appDelegate: AppDelegate,
        voiceState: VoiceState? = nil,
        defaultMicrophoneName: (() -> String?)? = nil
    ) {
        self.appDelegate = appDelegate
        self.voiceState = voiceState ?? appDelegate.voiceState
        self.defaultMicrophoneName = defaultMicrophoneName ?? { [weak appDelegate] in
            appDelegate?.defaultMicrophoneName()
        }
    }

    var body: some View {
        popover
            .onAppear {
                appDelegate.refreshPermissionHealth(.menuBarOpened)
                voiceState.acknowledgePolishMenuSignal()
                menuMicrophoneRefresh &+= 1
            }
            .onReceive(Timer.publish(every: 1, on: .main, in: .common).autoconnect()) { _ in
                menuMicrophoneRefresh &+= 1
            }
    }

    /// Exactly what the popover draws, readable in tests.
    var popover: MenuBarPopoverView {
        MenuBarPopoverView(
            footer: .resolve(state: voiceState),
            hotkeyHint: appDelegate.hotkeyEnabled
                ? "Hold F5 to dictate"
                : VoiceBarPresentation.hotkeyPermissionHint(
                    hotkeyEnabled: appDelegate.hotkeyEnabled,
                    missingPermissions: appDelegate.missingHotkeyPermissions
                ),
            defaultMicrophoneName: menuDefaultMicrophoneName,
            transcript: voiceState.latestReusableTranscript,
            degradationHint: voiceState.polishDegradation?.hint,
            onCopy: { voiceState.copyLastTranscript() },
            onSettings: { appDelegate.openSettingsFromMenuBar(popover: AppDelegate.menuBarPopoverWindow()) },
            onQuit: { appDelegate.quitFromMenuBar() },
            setupAlert: appDelegate.menuBarSetupAlert(),
            onFixSetup: {
                appDelegate.openSettingsFromMenuBar(
                    popover: AppDelegate.menuBarPopoverWindow(), tab: .general, focus: .permissions
                )
            },
            onChangeMicrophone: {
                appDelegate.openSettingsFromMenuBar(
                    popover: AppDelegate.menuBarPopoverWindow(),
                    tab: .general,
                    focus: .microphonePriority
                )
            }
        )
    }

    /// Re-read on the popover's 1 s refresh, so a priority change or a plugged-in mic shows up while it is open.
    private var menuDefaultMicrophoneName: String? {
        _ = menuMicrophoneRefresh
        return defaultMicrophoneName()
    }
}
