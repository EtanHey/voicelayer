import CoreGraphics
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// L105 (GO-1126 W1 slice B): rebinding the dictation key and the mouse side buttons changes only which events reach
/// the unchanged gesture machine.
final class HotkeyBindingsTests: XCTestCase {
    /// The default bindings ARE today's wiring: an unconfigured manager and one given the defaults match the same
    /// keys and buttons, so nobody who never opens the picker sees a change.
    func testDefaultsAreTodaysWiring() {
        let bindings = VoiceBarHotkeyBindings.defaults
        XCTAssertEqual(bindings.keycodes, HotkeyManager.defaultTargetKeycodes)
        XCTAssertEqual(bindings.dictationMouseButtons, HotkeyManager.defaultTargetMouseButtons)
        XCTAssertEqual(bindings.returnMouseButtons, HotkeyManager.defaultEnterMouseButtons)
        let manager = HotkeyManager(gesture: GestureStateMachine())
        let before = manager.matchSetsForTesting
        manager.apply(bindings)
        let after = manager.matchSetsForTesting
        XCTAssertEqual(before.keycodes, after.keycodes)
        XCTAssertEqual(before.mouse, after.mouse)
        XCTAssertEqual(before.enter, after.enter)
    }

    func testAnotherKeyReplacesF5AndTheRelay() {
        let manager = HotkeyManager(gesture: GestureStateMachine())
        manager.apply(VoiceBarHotkeyBindings(key: .f6))
        XCTAssertEqual(manager.matchSetsForTesting.keycodes, [97], "F6 only; F5 and the F18 relay stop matching")
        XCTAssertEqual(hotkeyAction(type: .keyDown, keycode: 97, flags: [], autorepeat: 0,
                                    targetKeycodes: manager.matchSetsForTesting.keycodes, useModifierMode: false,
                                    currentModifierFlags: []), .keyDown)
        XCTAssertEqual(hotkeyAction(type: .keyDown, keycode: 96, flags: [], autorepeat: 0,
                                    targetKeycodes: manager.matchSetsForTesting.keycodes, useModifierMode: false,
                                    currentModifierFlags: []), .ignore, "F5 passes through to the app")
        XCTAssertEqual(hotkeyAction(type: .keyDown, keycode: 97, flags: .maskShift, autorepeat: 0,
                                    targetKeycodes: manager.matchSetsForTesting.keycodes, useModifierMode: false,
                                    currentModifierFlags: .maskShift), .pasteLastTranscript,
                       "Shift+key re-paste follows the chosen key")
    }

    func testMouseRolesSwapAndClear() {
        let swapped = VoiceBarHotkeyBindings(forward: .returnKey, back: .dictation)
        XCTAssertEqual(swapped.dictationMouseButtons, [3])
        XCTAssertEqual(swapped.returnMouseButtons, [4, 5])
        XCTAssertEqual(mouseHotkeyAction(type: .otherMouseDown, buttonNumber: 3,
                                         targetMouseButtons: swapped.dictationMouseButtons,
                                         enterMouseButtons: swapped.returnMouseButtons), .keyDown)
        XCTAssertEqual(mouseHotkeyAction(type: .otherMouseDown, buttonNumber: 4,
                                         targetMouseButtons: swapped.dictationMouseButtons,
                                         enterMouseButtons: swapped.returnMouseButtons), .sendEnter)
        let none = VoiceBarHotkeyBindings(forward: .nothing, back: .nothing)
        XCTAssertTrue(none.dictationMouseButtons.isEmpty)
        XCTAssertTrue(none.returnMouseButtons.isEmpty)
        XCTAssertEqual(mouseHotkeyAction(type: .otherMouseDown, buttonNumber: 4,
                                         targetMouseButtons: none.dictationMouseButtons,
                                         enterMouseButtons: none.returnMouseButtons), .ignore,
                       "a button set to Nothing reaches the app")
    }

    func testF18RelayIsNeverOffered() {
        XCTAssertFalse(VoiceBarHotkeyBindings.Key.allCases.contains { $0.keycode == VoiceBarHotkeyBindings.relayKeycode })
        XCTAssertEqual(Set(VoiceBarHotkeyBindings.Key.allCases.map(\.keycode)).count, VoiceBarHotkeyBindings.Key.allCases.count)
    }

    func testLabelsFollowTheKey() {
        let bindings = VoiceBarHotkeyBindings(key: .f13)
        XCTAssertEqual(bindings.keyLabel, "F13")
        XCTAssertEqual(bindings.repasteLabel, "Shift+F13")
        XCTAssertEqual(bindings.speakSelectionLabel, "Option+F13")
        XCTAssertEqual(bindings.roleTitle(.dictation), "Dictation",
                       "a mouse button is a dictation button with its own gesture, not a copy of the key (Codex r1)")
        XCTAssertEqual(VoiceBarHotkeyBindings.defaults.repasteLabel, VoiceBarHotkeyContract.repasteShortcutLabel)
        XCTAssertEqual(VoiceBarHotkeyBindings.defaults.speakSelectionLabel, VoiceBarHotkeyContract.speakSelectionShortcutLabel)
    }

    /// The shortcut check names the bound key, and the F5-only 🎤 relay never blocks another key.
    func testShortcutCheckFollowsTheBoundKey() {
        XCTAssertEqual(SettingsShortcutCheck.message(hotkeyEnabled: true, missingPermissions: [], relayReady: true,
                                                     relaySummary: "ok", observedPress: true), SettingsShortcutCheck.readyMessage)
        XCTAssertEqual(SettingsShortcutCheck.message(hotkeyEnabled: true, missingPermissions: [], relayReady: false,
                                                     relaySummary: "Relay not installed", key: "F6", observedPress: true),
                       "Shortcut ready: F6 listener is active.")
        XCTAssertEqual(SettingsShortcutCheck.message(hotkeyEnabled: false, missingPermissions: [], relayReady: false,
                                                     relaySummary: "Relay not installed", key: "F6"),
                       "Shortcut needs attention: F6 listener unavailable.")
        XCTAssertEqual(SettingsShortcutCheck.message(hotkeyEnabled: true, missingPermissions: [], relayReady: false,
                                                     relaySummary: "Relay not installed", observedPress: true),
                       "Shortcut needs attention: Relay not installed.")
        XCTAssertTrue(SettingsShortcutCheck.feedback(message: "Shortcut ready: F6 listener is active.",
                                                     checkedAt: Date()).hasPrefix("Checked ✓"))
    }

    func testPersistenceRoundTripsAndDefaultsLeaveNothingSaved() throws {
        let suite = "voicebar.tests.hotkey-bindings.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: defaults), .defaults)
        let custom = VoiceBarHotkeyBindings(key: .f9, forward: .nothing, back: .dictation)
        custom.save(to: defaults)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: defaults), custom)
        VoiceBarHotkeyBindings.defaults.save(to: defaults)
        XCTAssertNil(defaults.object(forKey: VoiceBarHotkeyBindings.defaultsKey))
        defaults.set(Data("not json".utf8), forKey: VoiceBarHotkeyBindings.defaultsKey)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: defaults), .defaults, "unreadable data falls back to defaults")
    }

    // MARK: Codex r1 on #980

    /// (2) A replacement tap that fails to start is never saved: the previous bindings and listener come back and the
    /// picker gets the reason.
    @MainActor
    func testAFailedTapReplacementKeepsThePreviousBindingAndListener() throws {
        let suite = "voicebar.tests.hotkey-bindings.app.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let app = AppDelegate()
        app.hotkeyBindingsStore = store
        let taps = ScriptedTaps(answers: [true, false, true])
        app.hotkeyListener = HotkeyListenerLifecycle { taps.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)
        var failure: String?? = .none
        app.applyHotkeyBindings(VoiceBarHotkeyBindings(key: .f6)) { failure = .some($0) }
        let reason = try XCTUnwrap(failure ?? nil, "the caller hears that the switch failed")
        XCTAssertTrue(reason.contains("F5 stays"), reason)
        XCTAssertEqual(app.hotkeyBindings, .defaults, "the failed selection is not kept")
        XCTAssertNil(store.object(forKey: VoiceBarHotkeyBindings.defaultsKey), "nothing was saved")
        XCTAssertEqual(taps.made, 3, "old, failed replacement, restored listener")
        XCTAssertEqual(taps.live, 1, "the previous listener is running again")

        var success: String?? = .none
        let ok = ScriptedTaps(answers: [true, true])
        app.hotkeyListener = HotkeyListenerLifecycle { ok.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)
        app.applyHotkeyBindings(VoiceBarHotkeyBindings(key: .f6)) { success = .some($0) }
        XCTAssertEqual(success, .some(nil))
        XCTAssertEqual(app.hotkeyBindings.key, .f5)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store).key, .f5,
                       "a started tap still needs the new key to be pressed")
    }

    @MainActor
    func testUnreachablePendingKeyKeepsWorkingKeyWithNoDictationMouse() throws {
        let suite = "voicebar.tests.pending-key.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let confirmed = VoiceBarHotkeyBindings(forward: .returnKey, back: .nothing)
        confirmed.save(to: store)
        let app = AppDelegate()
        app.hotkeyBindingsStore = store
        let taps = ScriptedTaps(answers: [true, true])
        app.hotkeyListener = HotkeyListenerLifecycle { taps.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)

        app.hotkeyBindingsModel.update { $0.key = .f19 }

        let matches = app.makeHotkeyManager().matchSetsForTesting
        XCTAssertTrue(matches.mouse.isEmpty)
        XCTAssertEqual(hotkeyAction(type: .keyDown, keycode: 96, flags: [], autorepeat: 0,
                                    targetKeycodes: matches.keycodes, useModifierMode: false,
                                    currentModifierFlags: []), .keyDown, "F5 still starts dictation")
        XCTAssertEqual(app.hotkeyBindings, confirmed)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store), confirmed, "relaunch uses the last confirmed key")
        XCTAssertEqual(app.hotkeyBindingsModel.bindings.key, .f19, "the picker shows the requested key")
        XCTAssertEqual(SettingsShortcutCheck.message(hotkeyEnabled: true, missingPermissions: [], relayReady: false,
                                                     relaySummary: "", key: "F19"),
                       "Waiting for a press of F19.")
    }

    @MainActor
    func testFirstAcceptedPressConfirmsPendingKeyAndSwitchesTheSameTap() throws {
        let suite = "voicebar.tests.confirm-key.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let app = AppDelegate()
        app.hotkeyBindingsStore = store
        let taps = ScriptedTaps(answers: [true, true])
        app.hotkeyListener = HotkeyListenerLifecycle { taps.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)
        app.hotkeyBindingsModel.update { $0.key = .f19 }
        XCTAssertEqual(app.hotkeyBindingsModel.pendingKey, .f19)
        XCTAssertNil(app.hotkeyBindingsModel.observedKey)

        let manager = app.makeHotkeyManager()
        var downs = 0, ups = 0
        manager.onKeyDown = { downs += 1 }
        manager.onKeyUp = { ups += 1 }
        let context = manager.makeTapContext()
        let pointer = Unmanaged.passUnretained(context).toOpaque()
        func send(_ key: CGKeyCode, down: Bool, flags: CGEventFlags = [], repeatCount: Int64 = 0) throws -> Bool {
            let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down))
            event.flags = flags
            event.setIntegerValueField(.keyboardEventAutorepeat, value: repeatCount)
            return hotkeyCallback(OpaquePointer(pointer), type: down ? .keyDown : .keyUp,
                                  event: event, userInfo: pointer) == nil
        }
        XCTAssertFalse(try send(80, down: true, flags: .maskShift), "a chord is not a confirmation")
        XCTAssertFalse(try send(80, down: true, repeatCount: 1), "an autorepeat is not a confirmation")
        context.activity.setGestureActive(true)
        XCTAssertFalse(try send(80, down: true), "confirmation does not interrupt a live gesture")
        context.activity.setGestureActive(false)
        XCTAssertEqual(context.targetKeycodes, [79, 96])
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store).key, .f5)

        XCTAssertTrue(try send(80, down: true))
        XCTAssertFalse(try send(96, down: true), "the previous key passes through after confirmation")
        XCTAssertFalse(try send(79, down: true), "the previous F5 relay passes through as well")
        XCTAssertTrue(try send(80, down: false), "the new release reaches the same tap")
        let delivered = expectation(description: "native callback delivers the observation and both edges")
        DispatchQueue.main.async { delivered.fulfill() }
        wait(for: [delivered], timeout: 2)

        XCTAssertEqual(downs, 1)
        XCTAssertEqual(ups, 1)
        XCTAssertEqual(app.hotkeyBindingsModel.observedKey, .f19)
        XCTAssertNil(app.hotkeyBindingsModel.pendingKey)
        XCTAssertEqual(app.hotkeyBindings.key, .f19)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store).key, .f19)
        XCTAssertEqual(taps.made, 2, "observation does not rebuild the tap")
    }

    @MainActor
    func testF18RelayPressMakesDefaultShortcutCheckReady() throws {
        let suite = "voicebar.tests.observe-f5-relay.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let app = AppDelegate()
        app.hotkeyBindingsStore = store
        let manager = app.makeHotkeyManager()
        manager.onKeyDown = {}
        let context = manager.makeTapContext()

        XCTAssertNil(app.hotkeyBindingsModel.observedKey)
        XCTAssertTrue(try sendRelayTestKey(79, to: context))
        waitForRelayTestCallbacks()

        let observed = app.hotkeyBindingsModel.observedKey
        XCTAssertEqual(observed, .f5)
        XCTAssertEqual(SettingsShortcutCheck.message(hotkeyEnabled: true, missingPermissions: [], relayReady: true,
                                                     relaySummary: "ok", observedPress: observed == .f5),
                       SettingsShortcutCheck.readyMessage)
    }

    @MainActor
    func testF18RelayPressConfirmsPendingF5AndReplacesF6() throws {
        let suite = "voicebar.tests.confirm-f5-relay.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let confirmed = VoiceBarHotkeyBindings(key: .f6, back: .dictation)
        confirmed.save(to: store)
        let app = AppDelegate()
        app.hotkeyBindingsStore = store
        let taps = ScriptedTaps(answers: [true, true])
        app.hotkeyListener = HotkeyListenerLifecycle { taps.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)
        app.hotkeyBindingsModel.update { $0.key = .f5 }
        XCTAssertEqual(app.hotkeyBindingsModel.pendingKey, .f5)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store), confirmed)

        let manager = app.makeHotkeyManager()
        manager.onKeyDown = {}
        manager.onKeyUp = {}
        let context = manager.makeTapContext()
        XCTAssertEqual(context.targetKeycodes, [97])

        XCTAssertTrue(try sendRelayTestKey(79, to: context))
        XCTAssertEqual(context.targetKeycodes, [79, 96])
        XCTAssertTrue(try sendRelayTestKey(79, down: false, to: context))
        XCTAssertFalse(try sendRelayTestKey(97, to: context))
        waitForRelayTestCallbacks()

        XCTAssertEqual(app.hotkeyBindingsModel.observedKey, .f5)
        XCTAssertNil(app.hotkeyBindingsModel.pendingKey)
        let rebound = VoiceBarHotkeyBindings(key: .f5, back: .dictation)
        XCTAssertEqual(app.hotkeyBindings, rebound)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store), rebound)
        XCTAssertEqual(taps.made, 2, "confirmation switches the existing tap")
    }

    @MainActor
    func testUnownedMouseReleaseDoesNotEndKeyboardHold() throws {
        let gesture = GestureStateMachine()
        var hold: DispatchWorkItem?
        gesture.schedule = { delay, work in
            if delay == GestureStateMachine.holdThresholdMs { hold = work }
        }
        let old = HotkeyManager(gesture: gesture)
        old.apply(VoiceBarHotkeyBindings(back: .nothing))
        func send(_ type: CGEventType, to context: TapContext) throws -> Bool {
            let event = try XCTUnwrap(CGEvent(source: nil))
            event.type = type
            event.setIntegerValueField(.mouseEventButtonNumber, value: 3)
            let pointer = Unmanaged.passUnretained(context).toOpaque()
            return hotkeyCallback(OpaquePointer(pointer), type: type, event: event, userInfo: pointer) == nil
        }
        XCTAssertFalse(try send(.otherMouseDown, to: old.makeTapContext()))

        let replacement = HotkeyManager(gesture: gesture)
        replacement.apply(VoiceBarHotkeyBindings(back: .dictation))
        let tap = replacement.makeTapContext()
        XCTAssertTrue(try sendRelayTestKey(96, to: tap))
        waitForRelayTestCallbacks()
        hold?.perform()
        XCTAssertEqual(gesture.state, .holding)

        XCTAssertFalse(try send(.otherMouseUp, to: tap))
        waitForRelayTestCallbacks()
        XCTAssertEqual(gesture.state, .holding)
        XCTAssertTrue(try sendRelayTestKey(96, down: false, to: tap))
        waitForRelayTestCallbacks()
        XCTAssertEqual(gesture.state, .idle)
    }

    @MainActor
    func testPendingKeyWaitsForQueuedOldTapAndDoubleTapWindow() throws {
        let gesture = GestureStateMachine()
        var expiry: DispatchWorkItem?
        var now = 10.0
        gesture.clock = { now }
        gesture.schedule = { delay, work in
            if delay == GestureStateMachine.doubleTapWindowMs { expiry = work }
        }
        let manager = HotkeyManager(gesture: gesture)
        manager.apply(.defaults, selectedKey: .f6)
        var observations: [VoiceBarHotkeyBindings.Key] = []
        manager.onObservedSelectedKey = { observations.append($0) }
        let tap = manager.makeTapContext()

        XCTAssertTrue(try sendRelayTestKey(96, to: tap))
        XCTAssertTrue(try sendRelayTestKey(96, down: false, to: tap))
        XCTAssertEqual(gesture.state, .idle, "main has yet to run either edge")
        tap.debounceState = .init() // The separate 10 ms duplicate filter has elapsed.
        XCTAssertFalse(try sendRelayTestKey(97, to: tap), "old edges are still queued")
        XCTAssertFalse(try sendRelayTestKey(97, down: false, to: tap))
        waitForRelayTestCallbacks()
        XCTAssertEqual(gesture.state, .waitingForDoubleTap)
        XCTAssertTrue(observations.isEmpty)

        XCTAssertFalse(try sendRelayTestKey(97, to: tap), "old double-tap window still owns the gesture")
        XCTAssertFalse(try sendRelayTestKey(97, down: false, to: tap))
        now += 1
        try XCTUnwrap(expiry).perform()
        tap.debounceState = .init()

        XCTAssertTrue(try sendRelayTestKey(97, to: tap))
        waitForRelayTestCallbacks()
        XCTAssertEqual(observations, [.f6])
        XCTAssertEqual(gesture.state, .pressing)
    }

    @MainActor
    func testUnmatchedPhysicalF5ReleaseDoesNotEndConfirmedRelayHold() throws {
        let gesture = GestureStateMachine()
        var hold: DispatchWorkItem?
        var now = 10.0
        gesture.clock = { now }
        gesture.schedule = { delay, work in
            if delay == GestureStateMachine.holdThresholdMs { hold = work }
        }
        let manager = HotkeyManager(gesture: gesture)
        manager.apply(VoiceBarHotkeyBindings(key: .f6), selectedKey: .f5)
        let tap = manager.makeTapContext()

        XCTAssertTrue(try sendRelayTestKey(97, to: tap))
        waitForRelayTestCallbacks()
        hold?.perform()
        XCTAssertEqual(gesture.state, .holding)
        XCTAssertFalse(try sendRelayTestKey(96, to: tap), "the OS received the physical F5 down")
        XCTAssertTrue(try sendRelayTestKey(97, down: false, to: tap))
        waitForRelayTestCallbacks()
        now += 1
        tap.debounceState = .init()

        XCTAssertTrue(try sendRelayTestKey(79, to: tap))
        waitForRelayTestCallbacks()
        hold?.perform()
        XCTAssertEqual(gesture.state, .holding)
        XCTAssertFalse(try sendRelayTestKey(96, down: false, to: tap), "the OS must receive its matching release")
        waitForRelayTestCallbacks()
        XCTAssertEqual(gesture.state, .holding)
        XCTAssertTrue(try sendRelayTestKey(79, down: false, to: tap))
        waitForRelayTestCallbacks()
        XCTAssertEqual(gesture.state, .idle)
    }

    private func sendRelayTestKey(_ keycode: CGKeyCode, down: Bool = true, to context: TapContext) throws -> Bool {
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: keycode, keyDown: down))
        event.flags = []
        let pointer = Unmanaged.passUnretained(context).toOpaque()
        return hotkeyCallback(OpaquePointer(pointer), type: down ? .keyDown : .keyUp,
                              event: event, userInfo: pointer) == nil
    }

    @MainActor
    private func waitForRelayTestCallbacks() {
        let delivered = expectation(description: "hotkey callback delivers its queued actions")
        DispatchQueue.main.async { delivered.fulfill() }
        wait(for: [delivered], timeout: 2)
    }

    @MainActor
    func testFailedRestorationReportsListenerOutage() throws {
        let suite = "voicebar.tests.rebind-outage.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let app = AppDelegate()
        app.hotkeyBindingsStore = store
        let taps = ScriptedTaps(answers: [true, false, false])
        app.hotkeyListener = HotkeyListenerLifecycle { taps.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)
        app.hotkeyBindingsModel.update { $0.key = .f6 }
        XCTAssertEqual(taps.made, 3)
        XCTAssertEqual(taps.live, 0)
        XCTAssertEqual(VoiceBarHotkeyBindings.load(from: store), .defaults)
        XCTAssertTrue(try XCTUnwrap(app.hotkeyBindingsModel.error).contains("listener is off"))
    }

    func testSuppressedButtonReleaseAfterOwnerEndsIsStillConsumed() {
        var presses = MouseDictationPresses()
        XCTAssertEqual(presses.pair(.keyDown, type: .otherMouseDown, button: 4), .keyDown)
        XCTAssertEqual(presses.pair(.keyDown, type: .otherMouseDown, button: 3), .consume)
        XCTAssertEqual(presses.pair(.keyUp, type: .otherMouseUp, button: 4), .keyUp)
        XCTAssertEqual(presses.pair(.keyUp, type: .otherMouseUp, button: 3), .consume)
    }

    @MainActor
    func testSuppressedButtonReleaseCannotEndALaterKeyboardHold() {
        let gesture = GestureStateMachine()
        var hold: DispatchWorkItem?
        gesture.schedule = { delay, work in
            if delay == GestureStateMachine.holdThresholdMs { hold = work }
        }
        var now = 10.0
        gesture.clock = { now }
        var stops = 0
        gesture.onHoldEnd = { stops += 1 }
        var presses = MouseDictationPresses()
        if presses.pair(.keyDown, type: .otherMouseDown, button: 4) == .keyDown { gesture.handleMouseButtonDown() }
        hold?.perform()
        XCTAssertEqual(gesture.state, .holding)
        XCTAssertEqual(presses.pair(.keyDown, type: .otherMouseDown, button: 3), .consume)
        if presses.pair(.keyUp, type: .otherMouseUp, button: 4) == .keyUp { gesture.handleMouseButtonUp() }
        XCTAssertEqual(stops, 1)

        now += 1
        gesture.handleKeyDown()
        hold?.perform()
        XCTAssertEqual(gesture.state, .holding)
        if presses.pair(.keyUp, type: .otherMouseUp, button: 3) == .keyUp { gesture.handleMouseButtonUp() }
        XCTAssertEqual(gesture.state, .holding)
        XCTAssertEqual(stops, 1)
        gesture.handleKeyUp()
        XCTAssertEqual(stops, 2)
    }

    @MainActor
    func testSuppressedMouseReleaseSurvivesTapReplacementAndRoleChange() throws {
        let app = AppDelegate()
        let suite = "voicebar.tests.suppressed-replacement.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        VoiceBarHotkeyBindings(back: .dictation).save(to: store)
        app.hotkeyBindingsStore = store
        let taps = ScriptedTaps(answers: [true, true])
        app.hotkeyListener = HotkeyListenerLifecycle { taps.make() }
        XCTAssertEqual(app.hotkeyListener.start(), .started)

        let old = app.makeHotkeyManager()
        old.onMouseDown = {}
        old.onMouseUp = {}
        let oldTap = old.makeTapContext()
        func send(_ type: CGEventType, button: Int64, to context: TapContext) throws -> Bool {
            let event = try XCTUnwrap(CGEvent(source: nil))
            event.type = type
            event.setIntegerValueField(.mouseEventButtonNumber, value: button)
            let pointer = Unmanaged.passUnretained(context).toOpaque()
            return hotkeyCallback(OpaquePointer(pointer), type: type, event: event, userInfo: pointer) == nil
        }
        XCTAssertTrue(try send(.otherMouseDown, button: 4, to: oldTap))
        XCTAssertTrue(try send(.otherMouseDown, button: 3, to: oldTap))
        XCTAssertTrue(try send(.otherMouseUp, button: 4, to: oldTap))
        oldTap.invalidate()
        app.hotkeyBindingsModel.update { $0.back = .nothing }
        XCTAssertEqual(app.hotkeyBindingsModel.bindings.back, .nothing)

        let replacement = app.makeHotkeyManager().makeTapContext()
        XCTAssertTrue(try send(.otherMouseUp, button: 3, to: replacement), "the swallowed down owns this up")
        XCTAssertFalse(try send(.otherMouseDown, button: 3, to: replacement))
        XCTAssertFalse(try send(.otherMouseUp, button: 3, to: replacement), "the next pair uses the new role")
    }

    private final class ScriptedTaps {
        private var answers: [Bool]
        private(set) var made = 0
        var live = 0
        init(answers: [Bool]) { self.answers = answers }
        func make() -> HotkeyListening {
            made += 1
            return Listener(owner: self, succeeds: answers.isEmpty ? true : answers.removeFirst())
        }
        final class Listener: HotkeyListening {
            unowned let owner: ScriptedTaps
            let succeeds: Bool
            private var tapped = false
            var isEnabled: Bool { tapped }
            var missingPermissions: [HotkeyPermission] { [] }
            init(owner: ScriptedTaps, succeeds: Bool) { self.owner = owner; self.succeeds = succeeds }
            func start() -> Bool { guard succeeds else { return false }; tapped = true; owner.live += 1; return true }
            func stop() { if tapped { owner.live -= 1 }; tapped = false }
        }
    }

    /// (3) One shared state: edits from two surfaces apply to the latest bindings, never to a stale per-surface copy.
    @MainActor
    func testEditsFromTwoSurfacesApplyToTheLatestBindings() {
        var applied: [VoiceBarHotkeyBindings] = []
        let model = HotkeyBindingsModel(bindings: .defaults, apply: { next, done in applied.append(next); done(nil) })
        let window = model, notch = model // both Settings surfaces read the app's one model
        window.update { $0.key = .f6 }
        notch.update { $0.key = .f7 }
        window.update { $0.back = .dictation }
        XCTAssertEqual(model.bindings, VoiceBarHotkeyBindings(key: .f7, forward: .dictation, back: .dictation))
        XCTAssertEqual(applied.last, model.bindings, "the window's mouse edit kept the notch's F7")
    }

    /// (2) and (5): a failed apply leaves the bindings and the key generation alone; a key change bumps it, a mouse
    /// role change does not.
    @MainActor
    func testTheModelChangesOnlyOnSuccessAndCountsKeyChanges() {
        var fail = true
        let model = HotkeyBindingsModel(bindings: .defaults, apply: { _, done in done(fail ? "no tap" : nil) })
        model.update { $0.key = .f6 }
        XCTAssertEqual(model.bindings, .defaults)
        XCTAssertEqual(model.error, "no tap")
        XCTAssertEqual(model.keyGeneration, 0)
        fail = false
        model.update { $0.key = .f6 }
        XCTAssertEqual(model.bindings.key, .f6)
        XCTAssertNil(model.error)
        XCTAssertEqual(model.keyGeneration, 1, "a shortcut check started for F5 is now stale")
        model.update { $0.forward = .nothing }
        XCTAssertEqual(model.keyGeneration, 1, "a mouse role change keeps the check's key")
    }

    /// (4) Two buttons bound to dictation: the second button's press and release are swallowed while the first owns
    /// the press, so its release cannot end the first's hold.
    func testOverlappingDictationButtonsPairEachReleaseWithItsOwner() {
        var presses = MouseDictationPresses()
        XCTAssertEqual(presses.pair(.keyDown, type: .otherMouseDown, button: 4), .keyDown)
        XCTAssertEqual(presses.pair(.keyDown, type: .otherMouseDown, button: 3), .consume, "second button: no gesture")
        XCTAssertEqual(presses.pair(.keyUp, type: .otherMouseUp, button: 3), .consume, "its release ends nothing")
        XCTAssertEqual(presses.owner, 4)
        XCTAssertEqual(presses.pair(.keyUp, type: .otherMouseUp, button: 4), .keyUp, "the owner's release ends it")
        XCTAssertNil(presses.owner)
        XCTAssertEqual(presses.pair(.keyDown, type: .otherMouseDown, button: 3), .keyDown, "then either may start")
        XCTAssertEqual(presses.pair(.keyUp, type: .otherMouseUp, button: 3), .keyUp)
        var none = MouseDictationPresses()
        XCTAssertEqual(none.pair(.keyUp, type: .otherMouseUp, button: 4), .ignore,
                       "the OS already received the unowned press")
        XCTAssertEqual(none.pair(.sendEnter, type: .otherMouseDown, button: 3), .sendEnter)
    }
}
