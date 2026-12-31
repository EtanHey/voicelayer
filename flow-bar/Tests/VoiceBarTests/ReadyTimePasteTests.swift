import AppKit
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

final class ReadyTimePasteTests: XCTestCase {
    func testStopTimingOverlappingTakesFinishInReverseOrder() {
        var clock = DictationTiming()
        let a = "00000000-0000-4000-8000-000000000001"
        let b = "00000000-0000-4000-8000-000000000002"
        clock.begin(a, .init(.release, timestamp: 10_000_000, observed: 12_000_000))
        clock.sent(a, 13_000_000)
        clock.begin(b, .init(.press, timestamp: 20_000_000, observed: 21_000_000))
        clock.sent(b, 25_000_000)
        clock.finalReceived(a, 41_000_000)
        clock.finalReceived(b, 44_000_000)
        clock.inserting(b, 48_000_000)
        clock.inserting(a, 52_000_000)
        XCTAssertEqual(clock.finish(b, 60_000_000)?.line(.typed, characters: 9),
            "dictation_latency take_id=\(b) trigger=press stop_sent_ms=5 final_ms=24 insert_start_ms=28 insert_return_ms=40 method=typed chars=9")
        XCTAssertEqual(clock.finish(a, 65_000_000)?.line(.pasted, characters: 2),
            "dictation_latency take_id=\(a) trigger=release stop_sent_ms=3 final_ms=31 insert_start_ms=42 insert_return_ms=55 method=pasted chars=2")
        XCTAssertNil(clock.finish(a, 70_000_000))
    }

    func testStopTimingCancellationMissingAndReversedStages() {
        let id = UUID().uuidString
        var clock = DictationTiming()
        for sent in [nil, 15, 25] as [UInt64?] {
            clock.begin(id, .init(.button, observed: 10))
            if let sent { clock.sent(id, sent) }
            clock.finalReceived(id, 20)
            clock.inserting(id, 30)
            if sent == 15 { clock.retain([]) }
            XCTAssertNil(clock.finish(id, 40))
        }
        for stamp in [0, 11, 500_000_011] as [UInt64] {
            let seen: UInt64 = stamp == 11 ? 10 : 1_000_000_000
            XCTAssertEqual(DictationTiming.Stop(.release, timestamp: stamp, observed: seen).time, seen)
        }
    }

    private final class App: NSRunningApplication, @unchecked Sendable {
        let name: String?
        let pid: pid_t
        init(_ name: String?, _ pid: pid_t) { self.name = name; self.pid = pid; super.init() }
        override var bundleIdentifier: String? { name }
        override var processIdentifier: pid_t { pid }
    }
    private final class Kit {
        let state = VoiceState(recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in })
        var front: NSRunningApplication? = App("test.start", 10001)
        var field = "start", secure = false, editable = true, secureInput = false
        var writes: [String] = [], typed: [String] = [], commands: [[String: Any]] = []
        var afterWrite: (() -> Void)?
        init() {
            state.isConnected = true
            state.secureInputEnabledProvider = { [unowned self] in secureInput }
            state.frontmostAppProvider = { [unowned self] in front }
            state.sendCommand = { [unowned self] in commands.append($0) }
            state.targetAppActivator = { _ in XCTFail("Automatic delivery must not steal focus") }
            state.pasteScheduler = { _, work in work() }
            state.pasteboardWriter = { _ in XCTFail("Keep the user's clipboard") }
            state.dictationTargetIdentityProvider = { [unowned self] in
                let captured = field
                return { [unowned self] in field == captured }
            }
            state.focusedTargetEligibilityProvider = { [unowned self] in
                guard let front else { return nil }
                let captured = field
                return DictationFocusedTargetEligibility(processIdentifier: front.processIdentifier,
                    role: "AXTextField", isEditable: editable, isSecure: secure,
                    matchesCurrentFocus: { [unowned self] in field == captured })
            }
            state.asyncDictationInsertionHandlerProvider = { [unowned self] in
                let captured = field
                return { [unowned self] text, done in
                    writes.append(captured + ":" + text)
                    afterWrite?()
                    done(.verified)
                    return true
                }
            }
            state.ownedTextTypingHandler = { [unowned self] text, _, matches in
                guard matches() else { return .focusChanged }
                typed.append(field + ":" + text); afterWrite?(); return .posted
            }
        }
        func start() throws -> String {
            state.record(pressToTalk: true)
            let id = try XCTUnwrap(commands.last?["take_id"] as? String)
            state.handleEvent(["type": "state", "state": "transcribing", "recording_jobs": [
                ["take_id": id, "kind": "live", "phase": "processing"]]])
            return id
        }
        func final(_ id: String, text: String = "whole fu… שלום") {
            state.handleEvent(["type": "transcription", "take_id": id, "job_kind": "live",
                "delivery_id": id, "text": text])
        }
    }
    func testDeliverySafetyShiftF5SwitchAfterActivation() throws {
        let kit = Kit()
        kit.front = App("com.apple.TextEdit", 10002)
        kit.state.chromiumFamilyAppDetector = { _ in false }
        kit.state.handleEvent(["type": "transcription", "text": "Synthetic single line"])
        var pending: [() -> Void] = []
        var activated: [pid_t] = []
        var recipients: [pid_t] = []
        kit.state.targetAppActivator = { activated.append($0.processIdentifier) }
        kit.state.pasteScheduler = { _, work in pending.append(work) }
        kit.state.textTypingHandler = { [unowned kit] _ in
            recipients.append(kit.front?.processIdentifier ?? -1)
            return true
        }

        kit.state.repasteLastTranscript(source: "shift_f5")
        let activate = try XCTUnwrap(pending.popLast())
        activate()
        XCTAssertEqual(activated, [10002])
        XCTAssertTrue(recipients.isEmpty)
        let deliver = try XCTUnwrap(pending.popLast())
        kit.front = App("test.other", 10003)
        deliver()
        XCTAssertEqual(recipients, [], "Global typing would reach the newly frontmost app")
        XCTAssertEqual(kit.writes, [])
    }

    func testDeliverySafetyReplayRetainsDroppedRefusal() throws {
        let kit = Kit(), id = try kit.start()
        kit.state.chromiumFamilyAppDetector = { _ in false }
        kit.front = nil
        var dropped: [[String: Any]] = []
        kit.state.sendCommand = { if $0["cmd"] as? String == "dictation_delivered" { dropped.append($0) } }
        kit.final(id)
        XCTAssertEqual(dropped.count, 1)
        XCTAssertEqual(dropped.first?["take_id"] as? String, id)
        XCTAssertEqual(dropped.first?["delivery_id"] as? String, id)
        XCTAssertEqual(dropped.first?["outcome"] as? String, "not_inserted")

        // The replacement connection replays the same final with a writable field now available.
        kit.front = App("test.ready", 10002)
        var replayed: [[String: Any]] = []
        kit.state.sendCommand = { if $0["cmd"] as? String == "dictation_delivered" { replayed.append($0) } }
        kit.final(id)
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted)
        XCTAssertEqual(replayed.count, 1)
        XCTAssertEqual(replayed.first?["take_id"] as? String, id)
        XCTAssertEqual(replayed.first?["delivery_id"] as? String, id)
        XCTAssertEqual(replayed.first?["outcome"] as? String, "not_inserted")
    }

    func testDeliverySafetyOwnedTypingFailsBeforePosting() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("com.apple.Terminal", 10004)
        var attempts: [pid_t] = []
        kit.state.ownedTextTypingHandler = { _, pid, matches in
            XCTAssertTrue(matches())
            attempts.append(pid)
            return .failed
        }
        kit.final(id, text: "Synthetic single line")
        XCTAssertEqual(attempts, [10004])
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .failed)
        let receipts = kit.commands.filter { $0["cmd"] as? String == "dictation_delivered" }
        XCTAssertEqual(receipts.count, 1)
        XCTAssertEqual(receipts.first?["take_id"] as? String, id)
        XCTAssertEqual(receipts.first?["delivery_id"] as? String, id)
        let outcome = receipts.first?["outcome"] as? String
        XCTAssertTrue(outcome == "not_inserted" || outcome == "unverified",
            "A pre-post failure needs a daemon-recognized warning, got \(String(describing: outcome))")
    }

    func testMovedDuringTranscriptionDeliversToReadyFocusExactlyOnce() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("test.ready", 10002); kit.field = "ready"
        kit.final(id); kit.final(id)
        XCTAssertEqual(kit.writes, ["ready:whole fu… שלום"])
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .insertedAtCursor)
    }
    func testSameTargetKeepsNativeStrategy() throws {
        let kit = Kit(), id = try kit.start()
        kit.final(id)
        XCTAssertEqual(kit.writes, ["start:whole fu… שלום"])
    }
    func testSecureReadyFieldIsKeptWithoutAnyWrite() throws {
        let kit = Kit(), id = try kit.start()
        kit.secure = true; kit.final(id)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום")
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted)
    }
    func testNoReadyTargetKeepsHistoryAndExplains() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = nil; kit.final(id)
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום")
        XCTAssertEqual(kit.state.confirmationText, "Nothing to paste into; kept in History")
    }
    func testNoneditableReadyTargetIsKept() throws {
        let kit = Kit(), id = try kit.start()
        kit.editable = false; kit.final(id)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום")
    }
    func testVoiceBarOwnDictionaryFieldIsValid() throws {
        let kit = Kit()
        kit.front = NSRunningApplication.current
        kit.field = "Dictionary search"
        let id = try kit.start()
        kit.final(id)
        XCTAssertEqual(kit.writes, ["Dictionary search:whole fu… שלום"])
    }
    func testRichHostUsesReadyTargetTypingExactlyOnce() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("com.t3tools.t3code", 10003); kit.field = "T3 scratch"
        kit.final(id); kit.final(id)
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.typed, ["T3 scratch:whole fu… שלום"])
    }
    /// cmux's Ghostty surface is a focused AXTextArea whose value is not writable.
    /// Terminal delivery must type into it exactly once, without AX or the clipboard.
    func testTerminalReadOnlyTextAreaFocusIsTypedExactlyOnce() throws {
        let kit = Kit(), id = try kit.start()
        let cmux = App("com.cmuxterm.app", 10005)
        kit.front = cmux; kit.field = "cmux"
        kit.state.focusedTargetEligibilityProvider = {
            DictationFocusedTargetEligibility(processIdentifier: cmux.processIdentifier, role: "AXTextArea",
                isEditable: false, isSecure: false, matchesCurrentFocus: { kit.field == "cmux" })
        }
        kit.final(id); kit.final(id)
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.typed, ["cmux:whole fu… שלום"])
    }

    func testTerminalNonTextFocusIsTypedExactlyOnce() throws {
        // Explicit inventory keeps a missing terminal (including Warp) fail-first.
        for bundle in ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "dev.warp.Warp-Preview", "dev.warp.WarpOss",
                       "com.mitchellh.ghostty", "com.cmuxterm.app", "net.kovidgoyal.kitty",
                       "org.alacritty", "com.github.wez.wezterm"] {
            let kit = Kit(), id = try kit.start()
            let terminal = App(bundle, 10006)
            kit.front = terminal; kit.field = "originating terminal input"
            kit.state.focusedTargetEligibilityProvider = {
                DictationFocusedTargetEligibility(processIdentifier: terminal.processIdentifier, role: "AXGroup",
                    isEditable: false, isSecure: false,
                    matchesCurrentFocus: { kit.field == "originating terminal input" })
            }
            kit.final(id); kit.final(id)
            XCTAssertEqual(kit.writes, [], bundle)
            XCTAssertEqual(kit.typed, ["originating terminal input:whole fu… שלום"], bundle)
            XCTAssertEqual(kit.state.latestDictationInsertionStatus, .typed, bundle)
        }
    }

    func testTerminalControlsKeepTakeInHistory() throws {
        for role in ["AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXList", "AXTable", "AXOutline", "AXMenuItem", "AXScrollArea", "AXUnknown"] {
            let kit = Kit(), id = try kit.start()
            kit.front = App("com.apple.Terminal", 10006)
            kit.state.focusedTargetEligibilityProvider = {
                DictationFocusedTargetEligibility(processIdentifier: 10006, role: role,
                    isEditable: false, isSecure: false, matchesCurrentFocus: { true })
            }
            kit.final(id)
            XCTAssertEqual(kit.writes, [], role); XCTAssertEqual(kit.typed, [], role)
            XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted, role)
            XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום", role)
            XCTAssertEqual(kit.state.confirmationText, "Nothing to paste into; kept in History", role)
        }
    }

    func testTerminalMultilineTakeNeverPlansReturn() throws {
        for bundle in ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "dev.warp.Warp-Preview", "dev.warp.WarpOss",
                       "com.mitchellh.ghostty", "com.cmuxterm.app", "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm"] {
            let kit = Kit(), id = try kit.start()
            kit.front = App(bundle, 10006)
            kit.state.focusedTargetEligibilityProvider = {
                DictationFocusedTargetEligibility(processIdentifier: 10006, role: "AXGroup",
                    isEditable: false, isSecure: false, matchesCurrentFocus: { true })
            }
            let raw = "whole fu…\n\r\nשלום\nlast words\n"
            var posted: [String] = []
            kit.state.ownedTextTypingHandler = { text, _, matches in
                guard matches() else { return .focusChanged }
                posted.append(text)
                let plan = SynthesizedTyping.keystrokes(for: text)
                XCTAssertFalse(plan.contains(.newline), bundle)
                guard let events = SynthesizedKeyEvents.events(for: plan, source: nil) else {
                    XCTFail("Could not construct the unposted event plan"); return .failed
                }
                XCTAssertFalse(events.contains { $0.getIntegerValueField(.keyboardEventKeycode) == Int64(SynthesizedKeyEvents.returnKeyCode) }, bundle)
                XCTAssertFalse(events.contains { $0.flags.contains(.maskShift) }, bundle)
                return .posted
            }
            kit.final(id, text: raw); kit.final(id, text: raw)
            XCTAssertEqual(posted, ["whole fu… שלום last words"], bundle)
            XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu…\n\r\nשלום\nlast words", bundle)
            XCTAssertEqual(kit.writes, [], bundle)
        }
    }

    func testNonTerminalNonTextFocusKeepsHistory() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("com.apple.finder", 10006)
        kit.state.focusedTargetEligibilityProvider = {
            DictationFocusedTargetEligibility(processIdentifier: 10006, role: "AXGroup",
                isEditable: false, isSecure: false, matchesCurrentFocus: { true })
        }
        kit.final(id)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום")
        XCTAssertEqual(kit.state.confirmationText, "Nothing to paste into; kept in History")
    }

    func testTerminalPostingBoundaryCannotRetargetOriginatingInput() throws {
        let kit = Kit()
        kit.front = App("com.apple.Terminal", 10006)
        let id = try kit.start()
        kit.state.focusedTargetEligibilityProvider = {
            let originatingInput = kit.field
            return DictationFocusedTargetEligibility(processIdentifier: 10006, role: "AXGroup",
                isEditable: false, isSecure: false, matchesCurrentFocus: { kit.field == originatingInput })
        }
        var postingAttempts = 0
        kit.state.ownedTextTypingHandler = { _, _, matches in
            postingAttempts += 1
            kit.field = "different input in same terminal"
            XCTAssertFalse(matches())
            return .focusChanged
        }
        kit.final(id); kit.final(id)
        XCTAssertEqual(postingAttempts, 1)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום")
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted)
    }

    func testTerminalNonTextFocusStillRequiresIdentityAndSecurity() throws {
        for reason in ["secure", "secure_event_input", "disabled", "enabled_read_failed", "pid_changed", "focus_changed", "no_focus"] {
            let kit = Kit(), id = try kit.start()
            kit.front = App("com.apple.Terminal", 10006)
            kit.secureInput = reason == "secure_event_input"
            kit.state.focusedTargetEligibilityProvider = {
                guard reason != "no_focus" else { return nil }
                return DictationFocusedTargetEligibility(processIdentifier: reason == "pid_changed" ? 7 : 10006,
                    role: "AXGroup", isEditable: false, isSecure: reason == "secure",
                    matchesCurrentFocus: { reason != "focus_changed" },
                    diagnosticDetails: ["enabledAttribute": reason == "disabled" ? "false" : reason == "enabled_read_failed" ? "error" : "nil"])
            }
            kit.final(id)
            XCTAssertEqual(kit.writes, [], reason); XCTAssertEqual(kit.typed, [], reason)
            XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted, reason)
        }
    }

    func testFocusMoveAfterWriteNeverRetargetsOrRetries() throws {
        let kit = Kit(), id = try kit.start()
        kit.afterWrite = { kit.field = "elsewhere"; kit.front = App("test.other", 10004) }
        kit.final(id); kit.final(id)
        XCTAssertEqual(kit.writes, ["start:whole fu… שלום"])
        XCTAssertEqual(kit.typed, [])
    }
    func testSecureEventInputBlocksRichHostBeforeTyping() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("com.t3tools.t3code", 10003); kit.secureInput = true
        kit.final(id); kit.final(id)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted)
    }
    func testLocalFieldEditorInsertsAtSelectionWithoutAXOrClipboard() {
        let editor = NSTextView()
        editor.string = "before after"; editor.setSelectedRange(NSRange(location: 7, length: 0))
        var results: [DictationInsertionResult] = []
        XCTAssertTrue(LocalDictationTarget.insertion(for: editor)("whole fu… ", { results.append($0) }))
        XCTAssertEqual(editor.string, "before whole fu… after")
        XCTAssertEqual(results, [.verified])
    }
    private final class SecureField: NSSecureTextField, NSTextViewDelegate {}
    func testLocalSecureEditorIsNeverWritten() {
        let editor = NSTextView(), field = SecureField()
        editor.delegate = field
        XCTAssertTrue(LocalDictationTarget.eligibility(for: editor).isSecure)
        XCTAssertFalse(LocalDictationTarget.insertion(for: editor)("secret", { _ in XCTFail("No write") }))
        XCTAssertEqual(editor.string, "")
    }

    func testAppWithoutFocusedInputKeepsWordsWithoutWriting() throws {
        let kit = Kit(), id = try kit.start()
        kit.state.focusedTargetEligibilityProvider = { nil }
        kit.final(id)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.confirmationText, "Nothing to paste into; kept in History")
    }
    func testSecureInputEnabledAtPostingBoundaryRefuses() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("com.t3tools.t3code", 10003)
        kit.state.ownedTextTypingHandler = { _, _, matches in
            kit.secureInput = true
            XCTAssertFalse(matches())
            return .focusChanged
        }
        kit.final(id)
        XCTAssertEqual(kit.writes, []); XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted)
    }
    func testReentrantFinalDuringWriteCannotDispatchAgain() throws {
        let kit = Kit(), id = try kit.start()
        kit.afterWrite = { kit.final(id) }
        kit.final(id)
        XCTAssertEqual(kit.writes, ["start:whole fu… שלום"])
    }

    func testShiftF5TypesLastTranscriptIntoCurrentInput() {
        let kit = Kit()
        kit.state.handleEvent(["type": "transcription", "text": "last whole words"])
        kit.front = App("com.t3tools.t3code", 10003); kit.field = "current T3 scratch"
        var activated: [pid_t] = []
        kit.state.targetAppActivator = { activated.append($0.processIdentifier) }
        kit.state.textTypingHandler = { text in kit.typed.append(kit.field + ":" + text); return true }
        kit.state.repasteLastTranscript(source: "shift_f5")
        XCTAssertEqual(activated, [10003])
        XCTAssertEqual(kit.typed, ["current T3 scratch:last whole words"])
        XCTAssertEqual(kit.writes, [])
    }

    func testMovedNativeTargetKeepsReadyFocusForTypingFallback() throws {
        let kit = Kit(), id = try kit.start()
        kit.front = App("com.apple.TextEdit", 10005); kit.field = "ready native"
        kit.state.asyncDictationInsertionHandlerProvider = { { _, _ in false } }
        kit.final(id); kit.final(id)
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.typed, ["ready native:whole fu… שלום"])
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .typed)
    }

    func testFreshAppInstanceNeverReplaysAnEarlierInstanceWrite() throws {
        let original = Kit(), id = try original.start()
        original.final(id)
        XCTAssertEqual(original.writes.count, 1)
        let recovered = Kit()
        recovered.final(id); recovered.final(id)
        XCTAssertEqual(recovered.writes, []); XCTAssertEqual(recovered.typed, [])
        XCTAssertEqual(recovered.state.latestReusableTranscript, "whole fu… שלום")
        XCTAssertEqual(recovered.state.confirmationText, "Unverified\nIn History")
    }

    func testSameInstanceBridgeReconnectUsesNewReadyFocus() throws {
        let kit = Kit(), id = try kit.start()
        kit.state.setConnectionStatus(false)
        kit.state.setConnectionStatus(true)
        kit.state.handleEvent(["type": "state", "state": "transcribing", "recording_jobs": [
            ["take_id": id, "kind": "live", "phase": "processing"]]])
        kit.front = App("test.reconnected", 10006); kit.field = "after reconnect"
        kit.final(id)
        XCTAssertEqual(kit.writes, ["after reconnect:whole fu… שלום"])
    }

    func testHistoryCallbackCannotReenterAndDispatchTheSameFinalTwice() throws {
        let kit = Kit(), id = try kit.start()
        var replayed = false
        kit.state.onHistoryArchiveChange = { _ in
            guard !replayed else { return }
            replayed = true
            kit.final(id)
        }
        kit.state.handleEvent(["type": "transcription", "take_id": id, "job_kind": "live",
            "delivery_id": id, "text": "whole fu… שלום", "recording_path": "/synthetic/audio.wav"])
        XCTAssertTrue(replayed)
        XCTAssertEqual(kit.writes, ["start:whole fu… שלום"])
    }

    func testShiftF5TypesIntoOwnFocusedFieldInsteadOfPreviousApp() throws {
        let kit = Kit(), id = try kit.start()
        kit.final(id)
        kit.front = App(Bundle.main.bundleIdentifier, ProcessInfo.processInfo.processIdentifier)
        kit.field = "Dictionary search"
        kit.state.repasteLastTranscript(source: "shift_f5")
        XCTAssertEqual(kit.writes, ["start:whole fu… שלום", "Dictionary search:whole fu… שלום"])
        XCTAssertEqual(kit.typed, [])
    }
    func testShiftF5WithoutOwnFocusedInputDoesNotUsePreviousApp() throws {
        let kit = Kit(), id = try kit.start()
        kit.final(id)
        kit.front = App(Bundle.main.bundleIdentifier, ProcessInfo.processInfo.processIdentifier)
        kit.state.focusedTargetEligibilityProvider = { nil }
        kit.state.repasteLastTranscript(source: "shift_f5")
        XCTAssertEqual(kit.writes, ["start:whole fu… שלום"])
        XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.confirmationText, "Nothing to paste into; kept in History")
    }

    func testOwnProcessWithoutEditorRefusesWithoutQueryingExternalAX() throws {
        let kit = Kit(), id = try kit.start()
        let ownPID = ProcessInfo.processInfo.processIdentifier
        kit.front = App(Bundle.main.bundleIdentifier, ownPID)
        var externalAXCalls = 0
        kit.state.focusedTargetEligibilityProvider = {
            LocalDictationTarget.captureEligibility(frontmostPID: ownPID, editor: nil) {
                externalAXCalls += 1
                return DictationFocusedTargetEligibility(processIdentifier: ownPID,
                    role: "AXTextField", isEditable: true, isSecure: false, matchesCurrentFocus: { true })
            }
        }
        kit.final(id)
        XCTAssertEqual(externalAXCalls, 0)
        XCTAssertEqual(kit.writes, [])
        XCTAssertEqual(kit.typed, [])
        XCTAssertEqual(kit.state.confirmationText, "Nothing to paste into; kept in History")
    }

}
