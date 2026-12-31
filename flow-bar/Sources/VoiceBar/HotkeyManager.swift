// HotkeyManager.swift — Global hotkey detection via CGEventTap.
//
// Uses a consuming event tap so plain F5 does not leak to the focused app
// and trigger macOS keyboard-focus traversal.
//
// Gesture state machine: F5 keyDown enters pressing; holding past
// the threshold starts push-to-talk, and double-tap locks recording on.
//
// AIDEV-NOTE: Cmd+F5 arrives as F5 keyDown/keyUp events with the Command flag
// set, not as flagsChanged events. We listen for keycode 96 directly. On
// keyboards where the top-row F5 key is hard-wired to Dictation, hidutil maps
// it to the internal F18 relay.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import HotkeyAtomics
import VoiceBarUI

private func describeEventType(_ type: CGEventType) -> String {
    switch type {
    case .null: "null"
    case .leftMouseDown: "leftMouseDown"
    case .leftMouseUp: "leftMouseUp"
    case .rightMouseDown: "rightMouseDown"
    case .rightMouseUp: "rightMouseUp"
    case .otherMouseDown: "otherMouseDown"
    case .otherMouseUp: "otherMouseUp"
    case .otherMouseDragged: "otherMouseDragged"
    case .mouseMoved: "mouseMoved"
    case .leftMouseDragged: "leftMouseDragged"
    case .rightMouseDragged: "rightMouseDragged"
    case .keyDown: "keyDown"
    case .keyUp: "keyUp"
    case .flagsChanged: "flagsChanged"
    case .scrollWheel: "scrollWheel"
    case .tapDisabledByTimeout: "tapDisabledByTimeout"
    case .tapDisabledByUserInput: "tapDisabledByUserInput"
    default: "raw(\(type.rawValue))"
    }
}

private func describeFlags(_ flags: CGEventFlags) -> String {
    var parts: [String] = []
    if flags.contains(.maskCommand) { parts.append("cmd") }
    if flags.contains(.maskShift) { parts.append("shift") }
    if flags.contains(.maskAlternate) { parts.append("option") }
    if flags.contains(.maskControl) { parts.append("control") }
    if flags.contains(.maskSecondaryFn) { parts.append("fn") }
    return parts.isEmpty ? "none" : parts.joined(separator: "+")
}

// MARK: - Gesture State Machine

/// Maps raw key events to push-to-talk and double-tap lock.
/// - F5 down: enters pressing immediately; hints have a separate presentation grace
/// - F5 held past threshold: starts push-to-talk recording
/// - F5 double-tap: starts a locked recording
final class GestureStateMachine {
    enum State: Equatable {
        case idle
        case pressing
        case holding
        case waitingForDoubleTap
        case locked
    }

    private enum DoubleTapExpiryBehavior {
        case singleTap
        case holdEnd
    }

    let activity = HotkeyActivitySnapshot()
    private(set) var state: State = .idle {
        didSet { activity.setGestureActive(state != .idle) }
    }
    private enum PressOwner { case keyboard, mouse }
    private var pressOwner: PressOwner?
    private var keyDownTime: TimeInterval?
    private var holdTimer: DispatchWorkItem?
    private var doubleTapTimer: DispatchWorkItem?
    private var holdTimerGeneration = 0
    private var doubleTapTimerGeneration = 0
    private var doubleTapDeadline: TimeInterval?
    private var doubleTapExpiryBehavior: DoubleTapExpiryBehavior?
    private var previewTimer: DispatchWorkItem?
    private var previewTimerGeneration = 0

    // Only a release that STOPPED capture arms this guard; ordinary double-taps are unchanged.
    // 150 ms covers relay bounce while staying below the 160 ms deliberate hold threshold.
    static let stopReleaseDebounceMs = 150
    var clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    var schedule: (Int, DispatchWorkItem) -> Void = { milliseconds, work in
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(milliseconds), execute: work)
    }
    private var stoppedOnKeyDown = false
    private var lastStopRelease: TimeInterval?
    private var ignoringStopBounce = false

    static let doubleTapWindowMs: Int = 400
    static let holdThresholdMs: Int = 160
    static let pressingPreviewDelayMs = 120
    static let awaitingSecondTapPreviewDelayMs = 350
    static let minimumPreviewVisibleMs = 150
    private let doubleTapWindow: Int
    private let holdThreshold: Int

    init(doubleTapWindowMs: Int = GestureStateMachine.doubleTapWindowMs,
         holdThresholdMs: Int = GestureStateMachine.holdThresholdMs) {
        doubleTapWindow = doubleTapWindowMs
        holdThreshold = holdThresholdMs
    }

    /// Strictly after the grace, with enough time left to avoid a late hint flash.
    static func previewDelayMs(graceMs: Int, windowMs: Int) -> Int? {
        let delay = graceMs + 1
        return delay + minimumPreviewVisibleMs <= windowMs ? delay : nil
    }

    // Callbacks — set by the owner (AppDelegate)
    var onHoldStart: () -> Void = {}
    var onHoldEnd: () -> Void = {}
    var onSingleTap: () -> Void = {}
    var onDoubleTap: () -> Void = {}
    var onCancel: () -> Void = {}
    var onLogicalPhaseChange: (HotkeyPhase) -> Void = { _ in }
    var onPreviewPhaseChange: (HotkeyPhase) -> Void = { _ in }
    /// W44: every reset (sleep, cancel, listener rebuild, any caller) ends what the gesture owned.
    var onReset: () -> Void = {}
    /// This down edge starts or completes a gesture of its own. Every other one (a second button, a repeat, a stop)
    /// is not a new dictation.
    var onPressAccepted: () -> Void = {}

    func handleKeyDown() {
        // A new press also resolves a previous release dropped by modifier filtering.
        stoppedOnKeyDown = false
        ignoringStopBounce = false
        let now = clock()
        if let lastStopRelease, (0 ... Double(Self.stopReleaseDebounceMs) / 1000).contains(now - lastStopRelease) {
            ignoringStopBounce = true
            return
        }
        lastStopRelease = nil
        switch state {
        case .idle:
            startPressing(now: now, owner: .keyboard)
        case .waitingForDoubleTap:
            if isDoubleTapWindowExpired(now: now) {
                expireDoubleTapWindow()
                startPressing(now: now, owner: .keyboard)
                return
            }
            clearDoubleTapTimer()
            doubleTapDeadline = nil
            doubleTapExpiryBehavior = nil
            keyDownTime = nil
            state = .locked
            onPressAccepted()
            publishPhase(.holding)
            onHoldStart()
            onDoubleTap()
        case .locked:
            state = .idle
            publishPhase(.idle)
            onHoldEnd()
            // The production stop callback resets this model. Arm only after it returns.
            stoppedOnKeyDown = true
        default:
            break
        }
    }

    /// `heldMs` is how long the key was really down. When main was stalled for a whole press it sees both edges at
    /// once; what he held and said is then still a hold, never a tap.
    func handleKeyUp(heldMs: Int? = nil) {
        if ignoringStopBounce {
            ignoringStopBounce = false
            return
        }
        if stoppedOnKeyDown {
            stoppedOnKeyDown = false
            lastStopRelease = clock()
            return
        }
        guard pressOwner == .keyboard else { return }
        pressOwner = nil
        switch state {
        case .pressing where (heldMs ?? 0) >= holdThreshold:
            finishWholeHold()
        case .pressing:
            clearHoldTimer()
            keyDownTime = nil
            startDoubleTapWindow(expiryBehavior: .singleTap)
        case .holding:
            let releasedAt = clock()
            keyDownTime = nil
            state = .idle
            publishPhase(.idle)
            onHoldEnd()
            lastStopRelease = releasedAt
        case .locked:
            break
        default:
            break
        }
    }

    /// Main was stalled for the whole press: its start and end arrive together.
    private func finishWholeHold() {
        clearHoldTimer()
        keyDownTime = nil
        state = .holding
        publishPhase(.holding)
        onHoldStart()
        guard state == .holding else { return }
        state = .idle
        publishPhase(.idle)
        onHoldEnd()
    }

    func handleMouseButtonDown() {
        let now = clock()
        switch state {
        case .idle:
            startPressing(now: now, owner: .mouse)
        case .locked:
            state = .idle
            publishPhase(.idle)
            onHoldEnd()
        default:
            break
        }
    }

    func handleMouseButtonUp(heldMs: Int? = nil) {
        guard pressOwner == .mouse else { return }
        pressOwner = nil
        switch state {
        case .pressing where (heldMs ?? 0) >= holdThreshold:
            finishWholeHold()
        case .pressing:
            clearHoldTimer()
            keyDownTime = nil
            state = .locked
            publishPhase(.holding)
            onHoldStart()
        case .holding:
            keyDownTime = nil
            state = .idle
            publishPhase(.idle)
            onHoldEnd()
        default:
            break
        }
    }

    func cancel() {
        switch state {
        case .idle:
            reset()
        case .pressing, .waitingForDoubleTap:
            reset()
        case .holding, .locked:
            reset()
            onCancel()
        }
    }

    /// Reset state (e.g., on permission changes).
    func reset() {
        pressOwner = nil
        lastStopRelease = nil
        stoppedOnKeyDown = false
        ignoringStopBounce = false
        clearHoldTimer()
        clearDoubleTapTimer()
        doubleTapDeadline = nil
        doubleTapExpiryBehavior = nil
        keyDownTime = nil
        state = .idle
        publishPhase(.idle)
        onReset()
    }

    private func startPressing(now: TimeInterval, owner: PressOwner) {
        pressOwner = owner
        clearHoldTimer()
        holdTimerGeneration += 1
        let generation = holdTimerGeneration
        keyDownTime = now
        state = .pressing
        onPressAccepted()
        publishPhase(.pressing, graceMs: Self.pressingPreviewDelayMs, windowMs: holdThreshold)
        let timer = DispatchWorkItem { [weak self] in
            guard let self, state == .pressing, holdTimerGeneration == generation else { return }
            holdTimer = nil
            state = .holding
            publishPhase(.holding)
            onHoldStart()
        }
        holdTimer = timer
        schedule(holdThreshold, timer)
    }

    private func startDoubleTapWindow(expiryBehavior: DoubleTapExpiryBehavior) {
        clearDoubleTapTimer()
        doubleTapTimerGeneration += 1
        let generation = doubleTapTimerGeneration
        state = .waitingForDoubleTap
        doubleTapDeadline = clock() + Double(doubleTapWindow) / 1000
        doubleTapExpiryBehavior = expiryBehavior
        publishPhase(.awaitingSecondTap, graceMs: Self.awaitingSecondTapPreviewDelayMs, windowMs: doubleTapWindow)
        let timer = DispatchWorkItem { [weak self] in
            guard let self, state == .waitingForDoubleTap, doubleTapTimerGeneration == generation else { return }
            expireDoubleTapWindow()
        }
        doubleTapTimer = timer
        schedule(doubleTapWindow, timer)
    }

    private func isDoubleTapWindowExpired(now: TimeInterval) -> Bool {
        guard let doubleTapDeadline else { return true }
        return now > doubleTapDeadline
    }

    private func expireDoubleTapWindow() {
        guard state == .waitingForDoubleTap else {
            clearDoubleTapTimer()
            doubleTapDeadline = nil
            doubleTapExpiryBehavior = nil
            return
        }
        clearDoubleTapTimer()
        doubleTapDeadline = nil
        let expiryBehavior = doubleTapExpiryBehavior
        doubleTapExpiryBehavior = nil
        keyDownTime = nil
        state = .idle
        publishPhase(.idle)
        switch expiryBehavior {
        case .singleTap:
            onSingleTap()
        case .holdEnd:
            onHoldEnd()
        case nil:
            break
        }
    }

    private func clearDoubleTapTimer() {
        clearPreviewTimer()
        doubleTapTimer?.cancel()
        doubleTapTimer = nil
        doubleTapTimerGeneration += 1
    }

    private func clearHoldTimer() {
        clearPreviewTimer()
        holdTimer?.cancel()
        holdTimer = nil
        holdTimerGeneration += 1
    }

    private func clearPreviewTimer() {
        previewTimer?.cancel()
        previewTimer = nil
        previewTimerGeneration += 1
    }

    private func publishPhase(_ phase: HotkeyPhase, graceMs: Int? = nil, windowMs: Int = 0) {
        clearPreviewTimer()
        onLogicalPhaseChange(phase)
        guard let graceMs else {
            onPreviewPhaseChange(phase)
            return
        }
        onPreviewPhaseChange(.idle)
        guard let delay = Self.previewDelayMs(graceMs: graceMs, windowMs: windowMs) else { return }
        let generation = previewTimerGeneration
        let expectedState = state
        let deadline = clock() + Double(windowMs) / 1000
        let timer = DispatchWorkItem { [weak self] in
            guard let self, previewTimerGeneration == generation, state == expectedState,
                  clock() + Double(Self.minimumPreviewVisibleMs) / 1000 <= deadline else { return }
            previewTimer = nil
            onPreviewPhaseChange(phase)
        }
        previewTimer = timer
        schedule(delay, timer)
    }
}

enum HotkeyAction: Equatable {
    case ignore
    case consume
    case keyDown
    case keyUp
    case sendEnter
    case pasteLastTranscript
    case speakSelection
    case cancel
}

struct HotkeyPermissionStatus: Equatable {
    var listenEventGranted: Bool
    var accessibilityGranted: Bool

    var missingPermissions: [HotkeyPermission] {
        var missing: [HotkeyPermission] = []
        if !listenEventGranted { missing.append(.inputMonitoring) }
        if !accessibilityGranted { missing.append(.accessibility) }
        return missing
    }

    var isGranted: Bool {
        missingPermissions.isEmpty
    }
}

struct DebounceClock {
    var now: () -> TimeInterval = { CFAbsoluteTimeGetCurrent() }
}

struct HotkeyDebounceState {
    var lastProcessedKeyDownTime: TimeInterval?
    var lastProcessedSpeakSelectionTime: TimeInterval?
}

struct HotkeySequenceState {
    var pendingRepasteKeycodes: Set<Int64> = []
    var pendingSpeakSelectionKeycodes: Set<Int64> = []
}

private let hotkeyDuplicateEventDebounceSeconds: TimeInterval = 0.01

func shouldDebounceHotkeyAction(
    action: HotkeyAction,
    debounceState: inout HotkeyDebounceState,
    clock: DebounceClock = DebounceClock()
) -> Bool {
    guard action == .keyDown || action == .speakSelection else { return false }
    let timestamp = clock.now()
    if action == .speakSelection {
        if let last = debounceState.lastProcessedSpeakSelectionTime,
           timestamp - last < hotkeyDuplicateEventDebounceSeconds { return true }
        debounceState.lastProcessedSpeakSelectionTime = timestamp
        return false
    }
    if let lastProcessedKeyDownTime = debounceState.lastProcessedKeyDownTime,
       (timestamp - lastProcessedKeyDownTime) < hotkeyDuplicateEventDebounceSeconds {
        return true
    }
    debounceState.lastProcessedKeyDownTime = timestamp
    return false
}

func shouldConsumeHotkeyEvent(
    hotkeyAction: HotkeyAction,
    targetKeycodes: Set<Int64>,
    keycode: Int64
) -> Bool {
    switch hotkeyAction {
    case .keyDown, .keyUp:
        targetKeycodes.contains(keycode)
    case .cancel:
        true
    case .consume, .sendEnter:
        true
    case .pasteLastTranscript, .speakSelection:
        targetKeycodes.contains(keycode)
    case .ignore:
        false
    }
}

func dispatchHotkeyAction(
    _ action: HotkeyAction,
    onKeyDown: @escaping () -> Void,
    onKeyUp: @escaping () -> Void = {},
    onCancel: @escaping () -> Void,
    onPasteLastTranscript: @escaping () -> Void = {},
    onSpeakSelection: @escaping () -> Void = {},
    isCurrent: @escaping () -> Bool = { true },
    onComplete: (() -> Void)? = nil
) {
    if action == .sendEnter {
        HotkeyReturnKeyPoster.live.enqueue(timestamp: DispatchTime.now().uptimeNanoseconds, isCurrent: isCurrent)
        return
    }
    guard action != .ignore, action != .consume else { return }
    DispatchQueue.main.async {
        defer { onComplete?() }
        guard isCurrent() else { return }
        switch action {
        case .keyDown: onKeyDown()
        case .keyUp: onKeyUp()
        case .cancel: onCancel()
        case .sendEnter: break
        case .pasteLastTranscript: onPasteLastTranscript()
        case .speakSelection: onSpeakSelection()
        case .ignore, .consume: break
        }
    }
}

func hotkeyAction(
    type: CGEventType,
    keycode: Int64,
    flags: CGEventFlags,
    autorepeat: Int64,
    targetKeycodes: Set<Int64>,
    useModifierMode: Bool,
    currentModifierFlags: CGEventFlags = CGEventSource.flagsState(.hidSystemState),
    gestureIsActive: Bool = false,
    cancellationIsActive: Bool? = nil
) -> HotkeyAction {
    let escapeCancellationIsActive = cancellationIsActive ?? gestureIsActive
    if type == .keyDown, keycode == 53, autorepeat == 0, escapeCancellationIsActive {
        HotkeyDiagnostics.log("[HotkeyManager] Matched Escape while cancellation active -> cancel")
        return .cancel
    }

    let isTargetHotkey = targetKeycodes.contains(keycode)
    guard isTargetHotkey else {
        // Per-event: this branch is reached for EVERY key the tap sees, so it
        // must stay behind the verbose gate. See HotkeyDiagnostics.
        HotkeyDiagnostics.verbose(
            "[HotkeyManager] Keycode \(keycode) does not match hotkey set "
                + "\(String(describing: targetKeycodes)) for event \(describeEventType(type))"
        )
        return .ignore
    }

    // In plain mode, system chords like Cmd+F5 (VoiceOver toggle), Ctrl+F5
    // (Full Keyboard Access) must pass through to the OS for
    // BOTH keyDown and keyUp — otherwise VoiceBar's event tap eats the keyUp
    // and leaves the OS with an unpaired keyDown (stuck modifier state, broken
    // accessibility chords). Must run before the keyUp early-return so it
    // covers both event types.
    //
    // Exception: when a VoiceBar gesture is already active and the user
    // happens to be holding a modifier on release, let the keyUp through so
    // GestureStateMachine.handleKeyUp() can unwind the hold. Otherwise the
    // recording would sit open until manually cancelled.
    let exactOptionOnly = flags.contains(.maskAlternate)
        && !flags.contains(.maskCommand) && !flags.contains(.maskControl) && !flags.contains(.maskShift)
    if exactOptionOnly, type == .keyDown {
        return autorepeat == 0 ? .speakSelection : .ignore
    }
    // A release paired with speakSelection is handled by sequenceAwareHotkeyAction.
    // Keep the existing active-hold escape hatch when Option was added mid-dictation.
    if exactOptionOnly, type == .keyUp, !gestureIsActive { return .ignore }
    if !useModifierMode, type == .keyDown || type == .keyUp {
        let blockingModifiers: CGEventFlags = [.maskCommand, .maskAlternate, .maskControl]
        if !flags.isDisjoint(with: blockingModifiers) {
            let shouldUnwindActiveHold = type == .keyUp && gestureIsActive
            if !shouldUnwindActiveHold {
                HotkeyDiagnostics.log(
                    "[HotkeyManager] Ignoring modified plain-mode chord for keycode \(keycode) "
                        + "so system shortcut reaches the OS "
                        + "(event=\(describeEventType(type)), flags=\(describeFlags(flags)))"
                )
                return .ignore
            }
            HotkeyDiagnostics.log(
                "[HotkeyManager] Letting modified keyUp through for keycode \(keycode) "
                    + "because a gesture is active — unwinding hold (flags=\(describeFlags(flags)))"
            )
        }
    }

    let exactShiftOnly = flags.contains(.maskShift)
        && !flags.contains(.maskCommand)
        && !flags.contains(.maskAlternate)
        && !flags.contains(.maskControl)
    if type == .keyUp {
        HotkeyDiagnostics.log(
            "[HotkeyManager] Matched keycode \(keycode) release -> keyUp (flags=\(describeFlags(flags)))"
        )
        return .keyUp
    }

    if exactShiftOnly {
        guard type == .keyDown else {
            HotkeyDiagnostics.log(
                "[HotkeyManager] Ignoring re-paste hotkey event \(describeEventType(type)) for keycode \(keycode)"
            )
            return .ignore
        }
        guard autorepeat == 0 else {
            if gestureIsActive {
                HotkeyDiagnostics.log(
                    "[HotkeyManager] Consuming autorepeat for re-paste keycode \(keycode) while gesture is active"
                )
                return .consume
            }
            HotkeyDiagnostics.log("[HotkeyManager] Ignoring autorepeat for re-paste keycode \(keycode)")
            return .ignore
        }
        // Re-paste stays available WHILE RECORDING. It pastes the last COMPLETED
        // transcript (`latestReusableTranscript`), never the in-flight one, so it
        // cannot collide with the recording's own paste. Clipboard restore is
        // already guarded by `expectedChangeCount` — a restore whose pasteboard
        // changed underneath it is skipped — so #344's atomic-restore guarantee
        // holds without gating the hotkey.
        //
        // AIDEV-NOTE: 374fa29 (#344) added a `guard !gestureIsActive` here that
        // consumed this chord mid-gesture. That silently removed a capability
        // Etan uses daily and shipped broken from v2.1.15 through v2.2.0. Do not
        // reintroduce it — if a paste race ever appears, fix it in the paste path,
        // not by swallowing the user's hotkey.
        HotkeyDiagnostics.log(
            "[HotkeyManager] Matched Shift+F5 re-paste chord for keycode \(keycode) -> pasteLastTranscript "
                + "(flags=\(describeFlags(flags)), gestureActive=\(gestureIsActive ? "true" : "false"))"
        )
        return .pasteLastTranscript
    }

    if flags.contains(.maskShift) {
        HotkeyDiagnostics.log(
            "[HotkeyManager] Ignoring modified F5 for keycode \(keycode) because Shift+F5 is the exact "
                + "re-paste shortcut (flags=\(describeFlags(flags)))"
        )
        return .ignore
    }

    if useModifierMode {
        guard type == .keyDown || type == .keyUp else {
            HotkeyDiagnostics.log(
                "[HotkeyManager] Matched keycode \(keycode) but ignored event type "
                    + "\(describeEventType(type)) in modifier mode"
            )
            return .ignore
        }
        guard autorepeat == 0 else {
            if gestureIsActive {
                HotkeyDiagnostics.log(
                    "[HotkeyManager] Consuming autorepeat for keycode \(keycode) in modifier mode "
                        + "while gesture is active"
                )
                return .consume
            }
            HotkeyDiagnostics.log("[HotkeyManager] Ignoring autorepeat for keycode \(keycode) in modifier mode")
            return .ignore
        }
        let commandHeld = flags.contains(.maskCommand) || currentModifierFlags.contains(.maskCommand)
        if type == .keyDown, !commandHeld {
            HotkeyDiagnostics.log(
                "[HotkeyManager] Ignoring keyDown for keycode \(keycode) because Command is not held "
                    + "(flags=\(describeFlags(flags)))"
            )
            return .ignore
        }
        // keyUp is accepted even if Command was released first so the gesture
        // state machine can always exit a hold cleanly.
        let action: HotkeyAction = type == .keyDown ? .keyDown : .keyUp
        HotkeyDiagnostics.log(
            "[HotkeyManager] Matched keycode \(keycode) in modifier mode -> "
                + "\(action == .keyDown ? "keyDown" : "keyUp") (flags=\(describeFlags(flags)))"
        )
        return action
    }

    guard type == .keyDown || type == .keyUp else {
        HotkeyDiagnostics.log(
            "[HotkeyManager] Matched keycode \(keycode) but ignored non-key event \(describeEventType(type))"
        )
        return .ignore
    }
    guard autorepeat == 0 else {
        if gestureIsActive {
            HotkeyDiagnostics.log("[HotkeyManager] Consuming autorepeat for keycode \(keycode) while gesture is active")
            return .consume
        }
        HotkeyDiagnostics.log("[HotkeyManager] Ignoring autorepeat for keycode \(keycode)")
        return .ignore
    }
    let action: HotkeyAction = type == .keyDown ? .keyDown : .keyUp
    HotkeyDiagnostics.log(
        "[HotkeyManager] Matched keycode \(keycode) in plain mode -> "
            + "\(action == .keyDown ? "keyDown" : "keyUp")"
    )
    return action
}

func sequenceAwareHotkeyAction(
    type: CGEventType,
    keycode: Int64,
    flags: CGEventFlags,
    autorepeat: Int64,
    targetKeycodes: Set<Int64>,
    useModifierMode: Bool,
    currentModifierFlags: CGEventFlags = CGEventSource.flagsState(.hidSystemState),
    gestureIsActive: Bool = false,
    cancellationIsActive: Bool? = nil,
    sequenceState: inout HotkeySequenceState
) -> HotkeyAction {
    if sequenceState.pendingSpeakSelectionKeycodes.contains(keycode) {
        if type == .keyUp {
            sequenceState.pendingSpeakSelectionKeycodes.remove(keycode)
            return .consume
        }
        if type == .keyDown {
            if autorepeat != 0 { return .consume }
            // A fresh press recovers from a keyUp lost while the tap was disabled.
            sequenceState.pendingSpeakSelectionKeycodes.remove(keycode)
        }
    }
    if type == .keyUp, sequenceState.pendingRepasteKeycodes.remove(keycode) != nil {
        HotkeyDiagnostics.log(
            "[HotkeyManager] Consuming keyUp paired with re-paste keyDown for keycode \(keycode)"
        )
        return .consume
    }

    let action = hotkeyAction(
        type: type,
        keycode: keycode,
        flags: flags,
        autorepeat: autorepeat,
        targetKeycodes: targetKeycodes,
        useModifierMode: useModifierMode,
        currentModifierFlags: currentModifierFlags,
        gestureIsActive: gestureIsActive,
        cancellationIsActive: cancellationIsActive
    )
    if type == .keyDown, autorepeat == 0, targetKeycodes.contains(keycode) {
        if action == .speakSelection {
            sequenceState.pendingSpeakSelectionKeycodes.insert(keycode)
        }
        if action == .pasteLastTranscript {
            sequenceState.pendingRepasteKeycodes.insert(keycode)
        } else {
            sequenceState.pendingRepasteKeycodes.remove(keycode)
        }
    }
    return action
}

/// The app's taps share suppressed edges so rebinding cannot turn a swallowed down into an unpaired release.
final class SuppressedDictationMousePresses {
    private let bits = VoiceBarHotkeyAtomicCreate(0)!

    deinit { VoiceBarHotkeyAtomicDestroy(bits) }

    func remember(_ button: Int64) {
        VoiceBarHotkeyAtomicSetBits(bits, mask(for: button))
    }

    func consumes(_ type: CGEventType, button: Int64) -> Bool {
        let mask = mask(for: button)
        if type == .otherMouseUp { return VoiceBarHotkeyAtomicClearBits(bits, mask) != 0 }
        return VoiceBarHotkeyAtomicLoad(bits) & mask != 0
    }

    private func mask(for button: Int64) -> UInt32 {
        (0..<32).contains(button) ? 1 << UInt32(button) : 0
    }
}

/// The accepted press belongs to this tap. Suppressed presses stay paired until release.
struct MouseDictationPresses {
    private(set) var owner: Int64?
    private(set) var interruptedOwner: Int64?
    let suppressed: SuppressedDictationMousePresses

    init(suppressed: SuppressedDictationMousePresses = SuppressedDictationMousePresses()) {
        self.suppressed = suppressed
    }

    mutating func pair(_ action: HotkeyAction, type: CGEventType, button: Int64) -> HotkeyAction {
        if suppressed.consumes(type, button: button) { return .consume }
        switch action {
        case .keyDown:
            if let current = owner ?? interruptedOwner, current != button {
                suppressed.remember(button)
                return .consume
            }
            interruptedOwner = nil
            owner = button
            return action
        case .keyUp:
            guard (owner ?? interruptedOwner) == button else { return .ignore }
            clearOwner()
            return action
        default:
            return action
        }
    }

    // Keep pairing through repeated disables without reserving Escape for a lost press.
    mutating func interrupt() {
        interruptedOwner = owner ?? interruptedOwner
        owner = nil
    }

    mutating func clearOwner() {
        owner = nil
        interruptedOwner = nil
    }
}

func mouseHotkeyAction(
    type: CGEventType,
    buttonNumber: Int64,
    targetMouseButtons: Set<Int64>,
    enterMouseButtons: Set<Int64> = []
) -> HotkeyAction {
    if enterMouseButtons.contains(buttonNumber) {
        switch type {
        case .otherMouseDown:
            HotkeyDiagnostics.log("[HotkeyManager] Matched mouse button \(buttonNumber) press -> sendEnter")
            return .sendEnter
        case .otherMouseUp:
            HotkeyDiagnostics.log("[HotkeyManager] Matched mouse button \(buttonNumber) release -> consume")
            return .consume
        default:
            HotkeyDiagnostics.log(
                "[HotkeyManager] Matched enter mouse button \(buttonNumber) but ignored event type "
                    + "\(describeEventType(type))"
            )
            return .ignore
        }
    }

    guard targetMouseButtons.contains(buttonNumber) else {
        // Per-event: reached for every non-hotkey mouse button. Gated.
        HotkeyDiagnostics.verbose(
            "[HotkeyManager] Mouse button \(buttonNumber) does not match hotkey mouse set "
                + "\(String(describing: targetMouseButtons)) for event \(describeEventType(type))"
        )
        return .ignore
    }

    switch type {
    case .otherMouseDown:
        HotkeyDiagnostics.log("[HotkeyManager] Matched mouse button \(buttonNumber) press -> keyDown")
        return .keyDown
    case .otherMouseUp:
        HotkeyDiagnostics.log("[HotkeyManager] Matched mouse button \(buttonNumber) release -> keyUp")
        return .keyUp
    default:
        HotkeyDiagnostics.log(
            "[HotkeyManager] Matched mouse button \(buttonNumber) but ignored event type "
                + "\(describeEventType(type))"
        )
        return .ignore
    }
}

// MARK: - Tap Context (passed through userInfo)

/// Holds immutable configuration, atomic snapshots and tap-thread-only sequence state.
/// Must be kept alive for the duration of the event tap.
final class TapContext {
    let activity: HotkeyActivitySnapshot
    private let activeStorage = VoiceBarHotkeyAtomicCreate(1)!
    var isActive: Bool { VoiceBarHotkeyAtomicLoad(activeStorage) != 0 }
    func invalidate() { VoiceBarHotkeyAtomicStore(activeStorage, 0) }
    deinit {
        VoiceBarHotkeyAtomicDestroy(activeStorage)
        if let queuedGestureEdges { VoiceBarHotkeyAtomicDestroy(queuedGestureEdges) }
    }

    var targetKeycodes: Set<Int64>
    let selectedKey: VoiceBarHotkeyBindings.Key?
    var observedSelectedKey = false
    // Only a tap with a pending key needs to fence gestures queued to main.
    private let queuedGestureEdges: OpaquePointer?
    var awaitingKeySwitch: Bool { queuedGestureEdges != nil && !observedSelectedKey }
    var pairsSwitchedKeyReleases: Bool { queuedGestureEdges != nil && observedSelectedKey }

    var hasQueuedGestureEdges: Bool {
        queuedGestureEdges.map { VoiceBarHotkeyAtomicLoad($0) != 0 } ?? false
    }

    func trackGestureDelivery(_ action: HotkeyAction) -> (() -> Void)? {
        guard awaitingKeySwitch, let queuedGestureEdges, action == .keyDown || action == .keyUp else { return nil }
        VoiceBarHotkeyAtomicIncrement(queuedGestureEdges)
        return { [self] in
            withExtendedLifetime(self) { VoiceBarHotkeyAtomicDecrement(queuedGestureEdges) }
        }
    }
    let targetMouseButtons: Set<Int64>
    let enterMouseButtons: Set<Int64>
    let useModifierMode: Bool
    let onKeyDown: () -> Void
    let onKeyUp: () -> Void
    let onMouseDown: () -> Void
    let onMouseUp: () -> Void
    let onCancel: () -> Void
    let onPasteLastTranscript: () -> Void
    let onSpeakSelection: () -> Void
    let onObservedSelectedKey: (VoiceBarHotkeyBindings.Key) -> Void
    let returnPoster: HotkeyReturnKeyPoster
    let pressCapture: PressCapture?
    /// On main, right before the matching gesture callback.
    let onPress: (PressRecorder.PressID?) -> Void
    let onRelease: (Int?) -> Void
    var pressedKeycodes: Set<Int64> = []
    var mouseDictationPresses: MouseDictationPresses
    var hasPendingPress: Bool { !pressedKeycodes.isEmpty || mouseDictationPresses.owner != nil }
    func clearPendingPresses() {
        pressedKeycodes.removeAll()
        mouseDictationPresses.clearOwner()
    }
    var readModifierFlags: () -> CGEventFlags = { CGEventSource.flagsState(.hidSystemState) }
    var reenableTap: (() -> Void)?
    var mouseButtonDown: (Int64) -> Bool? = { _ in nil }
    func reconcileMouseRelease() {
        guard let button = mouseDictationPresses.interruptedOwner,
              mouseButtonDown(button) == false else { return }
        mouseDictationPresses.clearOwner()
        dispatchHotkeyAction(.keyUp, onKeyDown: {}, onKeyUp: onMouseUp, onCancel: {},
                             isCurrent: { [self] in isActive }, onComplete: trackGestureDelivery(.keyUp))
    }
    var recovery = HotkeyTapRecovery()
    var scheduleRecovery: ((TimeInterval, @escaping () -> Void) -> Void)?
    var debounceState = HotkeyDebounceState()
    var hotkeySequenceState = HotkeySequenceState()
    /// CFMachPort reference for re-enabling the tap after system disables it.
    var tap: CFMachPort?

    init(
        gesture: GestureStateMachine,
        keycodes: Set<Int64>,
        mouseButtons: Set<Int64>,
        enterMouseButtons: Set<Int64>,
        modifierMode: Bool,
        selectedKey: VoiceBarHotkeyBindings.Key? = nil,
        onKeyDown: @escaping () -> Void,
        onKeyUp: @escaping () -> Void,
        onMouseDown: @escaping () -> Void,
        onMouseUp: @escaping () -> Void,
        onCancel: @escaping () -> Void,
        onPasteLastTranscript: @escaping () -> Void,
        onSpeakSelection: @escaping () -> Void = {},
        onObservedSelectedKey: @escaping (VoiceBarHotkeyBindings.Key) -> Void = { _ in },
        shouldHandleEscape: @escaping () -> Bool,
        returnPoster: HotkeyReturnKeyPoster = .live,
        pressCapture: PressCapture? = nil,
        onPress: @escaping (PressRecorder.PressID?) -> Void = { _ in },
        onRelease: @escaping (Int?) -> Void = { _ in },
        suppressedMousePresses: SuppressedDictationMousePresses = SuppressedDictationMousePresses()
    ) {
        activity = gesture.activity
        activity.setCancellationActive(shouldHandleEscape())
        targetKeycodes = keycodes
        self.selectedKey = selectedKey
        queuedGestureEdges = selectedKey.map { $0.keycodes != keycodes } == true ? VoiceBarHotkeyAtomicCreate(0)! : nil
        targetMouseButtons = mouseButtons
        self.enterMouseButtons = enterMouseButtons
        useModifierMode = modifierMode
        self.onKeyDown = onKeyDown
        self.onKeyUp = onKeyUp
        self.onMouseDown = onMouseDown
        self.onMouseUp = onMouseUp
        self.onCancel = onCancel
        self.onPasteLastTranscript = onPasteLastTranscript
        self.onSpeakSelection = onSpeakSelection
        self.onObservedSelectedKey = onObservedSelectedKey
        self.returnPoster = returnPoster
        self.pressCapture = pressCapture
        self.onPress = onPress
        self.onRelease = onRelease
        mouseDictationPresses = MouseDictationPresses(suppressed: suppressedMousePresses)
    }
}

// MARK: - C Callback (no captures)

/// CGEventTap callback — must be a C function with no captured context.
/// All state is accessed through the userInfo pointer (TapContext).
func hotkeyCallback(
    _: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo else {
        return Unmanaged.passUnretained(event)
    }
    let ctx = Unmanaged<TapContext>.fromOpaque(userInfo).takeUnretainedValue()
    guard ctx.isActive else { return Unmanaged.passUnretained(event) }
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        ctx.pressedKeycodes.removeAll()
        ctx.mouseDictationPresses.interrupt()
        let recovery = ctx.recovery.disabled(by: type)
        let reason = type == .tapDisabledByTimeout ? "timeout" : "user input"
        HotkeyDiagnostics.log("[HotkeyManager] Tap disabled by \(reason); count=\(recovery.count), retry=\(String(describing: recovery.delay))")
        if let delay = recovery.delay {
            ctx.scheduleRecovery?(delay) { [weak ctx] in
                guard let ctx, ctx.isActive,
                      ctx.recovery.disableCount == recovery.count else { return }
                ctx.reenableTap?()
                ctx.reconcileMouseRelease()
                HotkeyDiagnostics.log("[HotkeyManager] Deliberate tap re-enable after \(reason); count=\(recovery.count)")
            }
        }
        return Unmanaged.passUnretained(event)
    }
    let keycode = event.getIntegerValueField(.keyboardEventKeycode)
    let mouseButtonNumber = event.getIntegerValueField(.mouseEventButtonNumber)
    let autorepeat = event.getIntegerValueField(.keyboardEventAutorepeat)
    let flags = event.flags
    // Capture values only: optional trace formatting and the log sink run off the tap.
    HotkeyDiagnostics.verbose(
        "[HotkeyManager] Callback entry type=\(describeEventType(type)) keycode=\(keycode) "
            + "mouseButton=\(mouseButtonNumber) flags=\(describeFlags(flags)) autorepeat=\(autorepeat)"
    )
    // Completion publishes the main-owned gesture state before dropping the queued edge count.
    let hasQueuedGestureEdges = ctx.awaitingKeySwitch && ctx.hasQueuedGestureEdges
    let activity = ctx.activity.value
    let isMouseHotkeyEvent = type == .otherMouseDown || type == .otherMouseUp
    let gestureIsActive = activity & 1 != 0 || ctx.hasPendingPress
    let pendingKeyDown = type == .keyDown && autorepeat == 0 && !gestureIsActive && !hasQueuedGestureEdges
        && ctx.selectedKey?.keycodes.contains(keycode) == true && !ctx.targetKeycodes.contains(keycode)
        && flags.isDisjoint(with: [.maskCommand, .maskAlternate, .maskControl, .maskShift])
    let matchingKeycodes: Set<Int64> = pendingKeyDown ? [keycode] : ctx.targetKeycodes
    // Preserve the hardware Command fallback only for the exceptional modifier-mode down.
    let modifierFlags = ctx.useModifierMode && type == .keyDown && autorepeat == 0
        && matchingKeycodes.contains(keycode) && !flags.contains(.maskCommand)
        ? ctx.readModifierFlags() : flags
    var action: HotkeyAction = if isMouseHotkeyEvent {
        mouseHotkeyAction(
            type: type,
            buttonNumber: mouseButtonNumber,
            targetMouseButtons: ctx.targetMouseButtons,
            enterMouseButtons: ctx.enterMouseButtons
        )
    } else {
        sequenceAwareHotkeyAction(
            type: type,
            keycode: keycode,
            flags: event.flags,
            autorepeat: autorepeat,
            targetKeycodes: matchingKeycodes,
            useModifierMode: ctx.useModifierMode,
            currentModifierFlags: modifierFlags,
            gestureIsActive: gestureIsActive,
            cancellationIsActive: gestureIsActive || activity & 2 != 0 || ctx.pressCapture?.hasUndecidedPress == true,
            sequenceState: &ctx.hotkeySequenceState
        )
    }
    if isMouseHotkeyEvent {
        // A cancelled take may never get its interrupted release. Let a fresh
        // press start on either binding once the gesture has returned to idle.
        if action == .keyDown, !gestureIsActive, ctx.mouseDictationPresses.interruptedOwner != nil {
            ctx.mouseDictationPresses.clearOwner()
        }
        action = ctx.mouseDictationPresses.pair(action, type: type, button: mouseButtonNumber)
    }
    // Track physical presses before main can process their queued gesture actions.
    if type == .keyUp {
        let hadPress = ctx.pressedKeycodes.remove(keycode) != nil
        if ctx.pairsSwitchedKeyReleases, action == .keyUp, !hadPress { action = .ignore }
    }
    if !isMouseHotkeyEvent, action == .keyDown { ctx.pressedKeycodes.insert(keycode) }
    if action == .sendEnter {
        ctx.returnPoster.enqueue(timestamp: event.timestamp, isCurrent: { ctx.isActive })
        return nil
    }
    if shouldDebounceHotkeyAction(action: action, debounceState: &ctx.debounceState) {
        HotkeyDiagnostics.log("[HotkeyManager] Debounced repeated keyDown for keycode \(keycode)")
        return nil
    }
    let observedKey: VoiceBarHotkeyBindings.Key?
    if !isMouseHotkeyEvent, action == .keyDown, let selected = ctx.selectedKey,
       selected.keycodes.contains(keycode), !ctx.observedSelectedKey {
        ctx.observedSelectedKey = true
        // Switch on the tap thread so the first press and its release use the same tap.
        ctx.targetKeycodes = selected.keycodes
        observedKey = selected
    } else {
        observedKey = nil
    }
    // The microphone starts here, on the key thread. Main and the daemon only decide what the sound is for (w99).
    let press = action == .keyDown
        ? ctx.pressCapture?.down(at: PressCapture.nanos(of: event), isKey: !isMouseHotkeyEvent) : nil
    let heldMs = action == .keyUp
        ? ctx.pressCapture?.up(at: PressCapture.nanos(of: event), isKey: !isMouseHotkeyEvent) : nil
    if action == .cancel { ctx.pressCapture?.escape() }
    dispatchHotkeyAction(
        action,
        onKeyDown: DictationTiming.hotkeyAction(release: false, timestamp: event.timestamp) {
            if let observedKey { ctx.onObservedSelectedKey(observedKey) }
            ctx.onPress(press)
            isMouseHotkeyEvent ? ctx.onMouseDown() : ctx.onKeyDown()
        },
        onKeyUp: DictationTiming.hotkeyAction(release: true, timestamp: event.timestamp) {
            ctx.onRelease(heldMs)
            isMouseHotkeyEvent ? ctx.onMouseUp() : ctx.onKeyUp()
        },
        onCancel: ctx.onCancel,
        onPasteLastTranscript: ctx.onPasteLastTranscript,
        onSpeakSelection: ctx.onSpeakSelection,
        isCurrent: {
            if ctx.isActive { return true }
            // The listener was replaced before main heard of this press: nobody else would end it.
            if let press { ctx.pressCapture?.recorder?.discard(press) }
            return false
        },
        onComplete: ctx.trackGestureDelivery(action)
    )

    if shouldConsumeHotkeyEvent(
        hotkeyAction: action,
        targetKeycodes: ctx.targetKeycodes,
        keycode: keycode
    ) || (isMouseHotkeyEvent && action != .ignore) {
        return nil
    }

    return Unmanaged.passUnretained(event)
}

// MARK: - Hotkey Manager

/// Manages CGEventTap for global hotkey detection.
/// Matched hotkey events are consumed so F5 does not move focus in the target app.
final class HotkeyManager {
    static let defaultTargetKeycodes: Set<Int64> = [79, 96]
    static let defaultTargetMouseButtons: Set<Int64> = [4, 5]
    static let defaultEnterMouseButtons: Set<Int64> = [3]
    static let defaultUsesModifierMode = false

    private var eventTap: CFMachPort?
    private var tapRunLoop: HotkeyTapRunLoop?
    private var wakeObserver: NSObjectProtocol?
    private let driver: HotkeyTapDriver
    private let permissionProvider: () -> HotkeyPermissionStatus
    var activity: HotkeyActivitySnapshot { gesture.activity }
    var isEnabled: Bool { eventTap.map(driver.isEnabled) ?? false }

    /// Keycodes to listen for.
    /// F18 relay = 79, F5 standard = 96.
    private var targetKeycodes = HotkeyManager.defaultTargetKeycodes
    private var selectedKey: VoiceBarHotkeyBindings.Key?
    private var targetMouseButtons = HotkeyManager.defaultTargetMouseButtons
    private var enterMouseButtons = HotkeyManager.defaultEnterMouseButtons

    /// Whether the hotkey requires Command while the function key still emits
    /// ordinary keyDown/keyUp events.
    private var useModifierMode = HotkeyManager.defaultUsesModifierMode

    private let gesture: GestureStateMachine
    private let suppressedMousePresses: SuppressedDictationMousePresses

    /// Retained context for the C callback — must live as long as the tap.
    private var tapContext: TapContext?

    /// Callback for Shift+F5 re-paste hotkey.
    var onKeyDown: () -> Void
    var onKeyUp: () -> Void
    var onMouseDown: () -> Void
    var onMouseUp: () -> Void
    var onCancel: () -> Void
    var onPasteLastTranscript: () -> Void = {}
    var onSpeakSelection: () -> Void = {}
    var pressCapture: PressCapture?
    var onPress: (PressRecorder.PressID?) -> Void = { _ in }
    var onRelease: (Int?) -> Void = { _ in }
    var onObservedSelectedKey: (VoiceBarHotkeyBindings.Key) -> Void = { _ in }
    var shouldHandleEscape: () -> Bool = { false }
    private(set) var permissionStatus = HotkeyPermissionStatus(
        listenEventGranted: false,
        accessibilityGranted: false
    )

    init(gesture: GestureStateMachine, driver: HotkeyTapDriver = HotkeyTapDriver(),
         suppressedMousePresses: SuppressedDictationMousePresses = SuppressedDictationMousePresses(),
         permissionProvider: @escaping () -> HotkeyPermissionStatus = HotkeyManager.currentPermissionStatus) {
        self.driver = driver
        self.permissionProvider = permissionProvider
        self.gesture = gesture
        self.suppressedMousePresses = suppressedMousePresses
        onKeyDown = { gesture.handleKeyDown() }
        onKeyUp = { gesture.handleKeyUp() }
        onMouseDown = { gesture.handleMouseButtonDown() }
        onMouseUp = { gesture.handleMouseButtonUp() }
        onCancel = { gesture.cancel() }
    }

    deinit {
        // Ensure tap is invalidated before TapContext pointer becomes dangling
        stop()
    }

    static func currentPermissionStatus() -> HotkeyPermissionStatus {
        HotkeyPermissionStatus(
            listenEventGranted: CGPreflightListenEventAccess(),
            accessibilityGranted: AXIsProcessTrusted()
        )
    }

    static func requestPermissions(for status: HotkeyPermissionStatus) {
        if status.missingPermissions.contains(.inputMonitoring) {
            CGRequestListenEventAccess()
        }
        if status.missingPermissions.contains(.accessibility) {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(options)
        }
    }

    /// Start the event tap. Returns false if permission is missing or tap creation fails.
    func start() -> Bool {
        if isEnabled { return true }
        if eventTap != nil { stop() }
        HotkeyDiagnostics.loadVerboseSetting()
        permissionStatus = permissionProvider()
        guard permissionStatus.isGranted else {
            if permissionStatus.missingPermissions.contains(.inputMonitoring) {
                NSLog("[HotkeyManager] Input Monitoring permission not granted")
            }
            if permissionStatus.missingPermissions.contains(.accessibility) {
                NSLog("[HotkeyManager] Accessibility permission not granted")
            }
            HotkeyManager.requestPermissions(for: permissionStatus)
            return false
        }

        // Event mask depends on whether we require a modifier chord or a plain
        // function key. Cmd+F5 still arrives as keyDown/keyUp.
        let keyMask = if useModifierMode {
            CGEventMask(
                (1 << CGEventType.keyDown.rawValue) |
                    (1 << CGEventType.keyUp.rawValue)
            )
        } else {
            CGEventMask(
                (1 << CGEventType.keyDown.rawValue) |
                    (1 << CGEventType.keyUp.rawValue)
            )
        }
        let mask = keyMask |
            CGEventMask(1 << CGEventType.otherMouseDown.rawValue) |
            CGEventMask(1 << CGEventType.otherMouseUp.rawValue)

        let ctx = makeTapContext()
        tapContext = ctx
        let ctxPtr = Unmanaged.passUnretained(ctx).toOpaque()

        NSLog(
            "[HotkeyManager] Creating CGEventTap mode=%@ keycodes=%@ mask=0x%llx permission=%@",
            useModifierMode ? "modifier" : "plain",
            String(describing: targetKeycodes),
            mask,
            permissionStatus.isGranted ? "granted" : "missing"
        )

        let runner = HotkeyTapRunLoop()
        let driver = self.driver
        var createdTap: CFMachPort?
        var createdSource: CFRunLoopSource?
        _ = runner.start(install: { loop in
            // These event classes include swallowed F5/F18, Escape and mouse
            // hotkeys. One consuming tap is necessary; no observational taps.
            // Pointer motion, drag, scroll and other mouse buttons are not requested.
            guard let tap = driver.create(mask, ctxPtr) else { return }
            guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
                driver.invalidate(tap)
                return
            }
            createdTap = tap
            createdSource = source
            ctx.tap = tap
            ctx.reenableTap = { driver.enable(tap, true) }
            ctx.mouseButtonDown = { number in
                // The mask includes side buttons beyond left, right and center.
                guard driver.isEnabled(tap), CGPreflightListenEventAccess(),
                      (0..<32).contains(number) else { return nil }
                return NSEvent.pressedMouseButtons & (1 << number) != 0
            }
            ctx.scheduleRecovery = { delay, work in
                HotkeyTapRunLoop.schedule(on: loop, after: delay, work)
            }
            CFRunLoopAddSource(loop, source, .commonModes)
            driver.enable(tap, true)
        }, cleanup: { [ctx] loop in
            ctx.clearPendingPresses()
            if let tap = createdTap {
                driver.enable(tap, false)
                driver.invalidate(tap)
            }
            if let source = createdSource { CFRunLoopRemoveSource(loop, source, .commonModes) }
            withExtendedLifetime(ctx) {}
        })
        guard let tap = createdTap else {
            ctx.invalidate()
            runner.stop()
            tapContext = nil
            NSLog("[HotkeyManager] Failed to create CGEventTap — check permissions")
            return false
        }
        eventTap = tap
        tapRunLoop = runner
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: nil
        ) { [weak runner, weak ctx] _ in
            runner?.perform { ctx?.clearPendingPresses() }
        }

        NSLog("[HotkeyManager] Event tap started — keycodes: %@, modifier: %@",
              String(describing: targetKeycodes), useModifierMode ? "yes" : "no")
        return true
    }

    /// Stop the event tap and clean up.
    func stop() { stopTap(teardown: nil) }

    /// Stops the tap; `teardown` runs on main after the tap thread has disabled and invalidated it.
    func stopTap(teardown: (() -> Void)?) {
        if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
        wakeObserver = nil
        tapContext?.invalidate()
        if let tapRunLoop { tapRunLoop.stop(teardown: teardown) } else if let teardown { DispatchQueue.main.async(execute: teardown) }
        tapRunLoop = nil
        eventTap = nil
        tapContext = nil
        NSLog("[HotkeyManager] Event tap stopped")
    }

    /// Reconfigure for different keycodes or event modes.
    func configure(keycodes: Set<Int64>, useModifierMode: Bool) {
        guard !keycodes.isEmpty else {
            NSLog("[HotkeyManager] configure() called with empty keycodes — ignoring")
            return
        }
        let wasRunning = eventTap != nil
        if wasRunning { stop() }
        gesture.reset()
        targetKeycodes = keycodes
        selectedKey = nil
        self.useModifierMode = useModifierMode
        if wasRunning { _ = start() }
    }

    /// Apply the confirmed key and current mouse roles before starting the tap. A different selected key
    /// keeps the confirmed key live until the tap accepts a press of the selection.
    func apply(_ bindings: VoiceBarHotkeyBindings, selectedKey: VoiceBarHotkeyBindings.Key? = nil) {
        targetKeycodes = bindings.keycodes
        self.selectedKey = selectedKey ?? bindings.key
        targetMouseButtons = bindings.dictationMouseButtons
        enterMouseButtons = bindings.returnMouseButtons
    }

    func makeTapContext() -> TapContext {
        TapContext(
            gesture: gesture,
            keycodes: targetKeycodes,
            mouseButtons: targetMouseButtons,
            enterMouseButtons: enterMouseButtons,
            modifierMode: useModifierMode,
            selectedKey: selectedKey,
            onKeyDown: onKeyDown,
            onKeyUp: onKeyUp,
            onMouseDown: onMouseDown,
            onMouseUp: onMouseUp,
            onCancel: onCancel,
            onPasteLastTranscript: onPasteLastTranscript,
            onSpeakSelection: onSpeakSelection,
            onObservedSelectedKey: onObservedSelectedKey,
            shouldHandleEscape: shouldHandleEscape,
            pressCapture: pressCapture,
            onPress: onPress,
            onRelease: onRelease,
            suppressedMousePresses: suppressedMousePresses
        )
    }

    /// What the tap will match, for tests.
    var matchSetsForTesting: (keycodes: Set<Int64>, mouse: Set<Int64>, enter: Set<Int64>) {
        (targetKeycodes, targetMouseButtons, enterMouseButtons)
    }
}
