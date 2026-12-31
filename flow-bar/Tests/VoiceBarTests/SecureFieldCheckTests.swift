import AppKit
import ApplicationServices
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// Review of the Helium fix, 24 Dec 2026. Two ways text could go to, or come from, the wrong field:
/// a password box whose AXSubrole or AXProtectedContent read failed passed as an ordinary box, and an app
/// switched to while the first one was waking up was read and copied from in its place.
final class SecureFieldCheckTests: XCTestCase {
    private typealias Reply = (AXError, CFTypeRef?)
    private static let secureSubrole = kAXSecureTextFieldSubrole as String
    private static let unanswered: [Reply] = [(.cannotComplete, nil), (.failure, nil), (.success, NSNumber(value: 42))]
    private static let absent: [Reply] = [(.noValue, nil), (.attributeUnsupported, nil), (.success, nil)]

    // MARK: the check itself

    func testAFieldThatLacksTheAttributesIsAnOrdinaryFieldAtTheFirstRead() {
        for reply in Self.absent {
            var reads = 0
            let evidence = SecureFieldEvidence.read(attribute: { _, _ in reads += 1; return reply },
                                                    sleep: { _ in XCTFail("an answer needs no wait") })
            XCTAssertNil(evidence.unresolvedError)
            XCTAssertFalse(evidence.isSecure)
            XCTAssertEqual(reads, 2)
        }
    }

    func testAFailedReadIsRepeatedThreeTimesAndThenStaysUnresolved() {
        for name in [kAXSubroleAttribute as String, SecureFieldEvidence.protectedAttribute] {
            for reply in Self.unanswered {
                var failed = 0, answered = 0, sleeps: [TimeInterval] = []
                let evidence = SecureFieldEvidence.read(attribute: { asked, _ in
                    if asked == name { failed += 1; return reply }
                    answered += 1
                    return (.noValue, nil)
                }, sleep: { sleeps.append($0) })
                XCTAssertEqual(evidence.unresolvedError, reply.0 == .success ? .failure : reply.0)
                XCTAssertFalse(evidence.isSecure)
                XCTAssertEqual(failed, 4, "the bound on the main-thread wait")
                XCTAssertLessThanOrEqual(answered, 1, "an answered attribute is not read again")
                XCTAssertEqual(sleeps, [0.1, 0.1, 0.1])
            }
        }
    }

    func testAnAnswerOnALaterReadSettlesIt() {
        for (late, secure) in [((.success, "AXSecureTextField" as CFString), true), ((.noValue, nil), false)] as [(Reply, Bool)] {
            var reads = 0
            let evidence = SecureFieldEvidence.read(attribute: { asked, _ in
                guard asked == kAXSubroleAttribute as String else { return (.attributeUnsupported, nil) }
                reads += 1
                return reads < 4 ? (.cannotComplete, nil) : late
            }, sleep: { _ in })
            XCTAssertNil(evidence.unresolvedError)
            XCTAssertEqual(evidence.isSecure, secure)
        }
    }

    /// A busy but healthy app: every answer takes `delay`, and a read with a shorter limit times out.
    func testAnAppThatIsOnlySlowIsAcceptedOnTheLastLongerRead() {
        func evidence(delay: Float) -> (SecureFieldEvidence, limits: [Float]) {
            var limits: [Float] = []
            let result = SecureFieldEvidence.read(attribute: { _, timeout in
                limits.append(timeout)
                return timeout < delay ? (.cannotComplete, nil) : (.noValue, nil)
            }, sleep: { _ in })
            return (result, limits)
        }
        let slow = evidence(delay: 0.9)
        XCTAssertNil(slow.0.unresolvedError)
        XCTAssertFalse(slow.0.isSecure)
        XCTAssertEqual(slow.limits, [0.25, 0.25, 0.25, 1, 1], "three timeouts, then both answers in the last round")
        let hung = evidence(delay: .infinity)
        XCTAssertEqual(hung.0.unresolvedError, .cannotComplete)
        XCTAssertEqual(hung.limits, [0.25, 0.25, 0.25, 1], "the bound on the main-thread wait")
    }

    // MARK: dictation

    private func eligibility(_ subrole: Reply, _ protected: Reply, lost: @escaping () -> Bool = { false },
                             matches: @escaping () -> Bool = { true }) -> DictationFocusedTargetEligibility {
        let evidence = SecureFieldEvidence.read(attribute: { name, _ in name == kAXSubroleAttribute as String ? subrole : protected },
                                                sleep: { _ in })
        return CommandModeAXHelper.typingEligibility(
            processIdentifier: 51515, role: "AXTextField", subrole: evidence.subrole, enabled: true, editable: true,
            selectedTextSettable: true, valueSettable: true, protectedContent: evidence.protectedContent,
            secureReadError: evidence.unresolvedError, secureStateLost: lost, matchesCurrentFocus: matches)
    }

    func testOnlyAFailedReadStopsTypingAndAXInsertion() {
        for reply in Self.unanswered {
            for field in [eligibility(reply, (.noValue, nil)), eligibility((.noValue, nil), reply)] {
                XCTAssertFalse(field.isSecure)
                XCTAssertEqual(field.typingRejectionReason(into: 51515), "secure_state_unknown")
                XCTAssertEqual(field.typingHostRejectionReason(into: 51515), "secure_state_unknown")
            }
        }
        for reply in Self.absent {
            XCTAssertNil(eligibility(reply, reply).typingRejectionReason(into: 51515))
            XCTAssertNil(eligibility(reply, reply).typingHostRejectionReason(into: 51515))
        }
        func write(_ error: AXError?) -> String? {
            CommandModeAXHelper.nativeWriteRejectionReason(
                role: "AXTextField", subrole: nil, protected: false, enabled: true, selectedTextSettable: true,
                selectedRangeSettable: true, reachedWindow: true, secureReadError: error)
        }
        XCTAssertEqual(write(.cannotComplete), "secure_state_unknown")
        XCTAssertNil(write(nil))
    }

    /// One dictation into a browser text box whose security answers are `subrole` and `protected`.
    private func dictate(_ subrole: Reply, _ protected: Reply, lostAtRecheck: Bool = false) throws
        -> DictationPasteAfterRelaunchTests.Kit {
        let kit = DictationPasteAfterRelaunchTests.Kit()
        kit.world.launch("com.example.browser", chromium: true, axOn: true)
        kit.state.focusedTargetEligibilityProvider = { [unowned kit] in
            guard let pid = kit.world.front?.app.processIdentifier else { return nil }
            var lost = false
            let field = self.eligibility(subrole, protected, lost: { lost }, matches: { lost = lostAtRecheck; return !lost })
            return DictationFocusedTargetEligibility(
                processIdentifier: pid, role: field.role, isEditable: field.isEditable, isSecure: field.isSecure,
                secureStateUnknown: field.secureStateUnknown, matchesCurrentFocus: field.matchesCurrentFocus)
        }
        let id = try kit.start()
        kit.final(id)
        return kit
    }

    func testDictationIntoAnUncheckedFieldIsRefusedAndSaysWhy() throws {
        for reply in Self.unanswered {
            for kit in [try dictate(reply, (.noValue, nil)), try dictate((.noValue, nil), reply),
                        try dictate((.noValue, nil), (.noValue, nil), lostAtRecheck: true)] {
                XCTAssertEqual(kit.typed, [])
                XCTAssertEqual(kit.writes, [])
                XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted)
                XCTAssertEqual(kit.state.latestReusableTranscript, "whole fu… שלום")
                XCTAssertEqual(kit.state.confirmationText, "Not pasted: field check failed; kept in History")
            }
        }
    }

    func testDictationIntoAFieldThatLacksTheAttributesIsTyped() throws {
        for reply in Self.absent {
            let kit = try dictate(reply, reply)
            XCTAssertEqual(kit.typed.count, 1)
            XCTAssertEqual(kit.state.latestDictationInsertionStatus, .typed)
        }
    }

    func testLastTypingCheckKeepsTheOriginalFieldAndWindow() throws {
        for change in ["none", "field", "window", "password", "fast"] {
            let kit = DictationPasteAfterRelaunchTests.Kit()
            kit.world.launch("com.example.browser", chromium: true, axOn: true)
            let pid = try XCTUnwrap(kit.world.front?.app.processIdentifier)
            let first = AXUIElementCreateApplication(pid), second = AXUIElementCreateApplication(pid + 1)
            var field = first, window = AXUIElementCreateApplication(pid + 2)
            var rounds = 0, reads = 0, sleeps = 0, focuses = 0, windows = 0
            kit.state.focusedTargetEligibilityProvider = {
                CommandModeAXHelper.captureFocusedTargetEligibility(requiresWritableAX: false,
                    trusted: { true }, frontPID: { pid }, query: { focuses += 1; return (.success, field) },
                    windowOf: { _ in windows += 1; return window },
                    inspect: { element, _, lost, matches in
                        XCTAssertTrue(CFEqual(element, first))
                        rounds += 1
                        var failed = 0
                        let evidence = SecureFieldEvidence.read(attribute: { name, _ in
                            reads += 1
                            if change != "fast", failed < 3 { failed += 1; return (.cannotComplete, nil) }
                            if change == "password", rounds == 6, name == SecureFieldEvidence.protectedAttribute {
                                return (.success, kCFBooleanTrue)
                            }
                            return (.noValue, nil)
                        }, sleep: { _ in
                            sleeps += 1
                            guard rounds == 6, failed == 3 else { return }
                            if change == "field" { field = second }
                            if change == "window" { window = AXUIElementCreateApplication(pid + 3) }
                        })
                        return CommandModeAXHelper.typingEligibility(processIdentifier: pid, role: "AXTextField",
                            subrole: nil, enabled: true, editable: true, selectedTextSettable: true,
                            valueSettable: true, protectedContent: evidence.protectedContent,
                            secureReadError: evidence.unresolvedError, secureStateLost: lost, matchesCurrentFocus: matches)
                    })
            }
            let text = "keep this entire sentence"
            kit.final(try kit.start(), text: text)
            let allowed = change == "none" || change == "fast"
            XCTAssertEqual(kit.typed.count, allowed ? 1 : 0, change)
            XCTAssertEqual(kit.writes, [])
            XCTAssertEqual(kit.state.latestReusableTranscript, text)
            XCTAssertEqual(kit.state.latestDictationInsertionStatus, allowed ? .typed : .notInserted)
            if !allowed { XCTAssertEqual(kit.state.confirmationText, PasteRecoveryFeedback.notInserted) }
            XCTAssertEqual(rounds, 6)
            if change == "fast" { XCTAssertEqual([reads, sleeps, focuses, windows], [12, 0, 6, 6]) }
            else { XCTAssertEqual([reads, sleeps], [30, 18]) }
        }
    }

    // MARK: Speak Selection

    /// A frontmost app whose focus is unreadable for the first `unreadable` queries.
    private final class Desk {
        static let browser = SelectionFocusAX.AppIdentity(pid: 4242, startTime: 1)
        static let relaunched = SelectionFocusAX.AppIdentity(pid: 4242, startTime: 2)
        static let textEdit = SelectionFocusAX.AppIdentity(pid: 5353, startTime: 1)
        var front = Desk.browser
        /// Who owns the focused element, which can differ from the app in front for a moment.
        var focusOwner = Desk.browser.pid
        // Distinct opaque handles. The decoded owner below stays the same for both fields.
        var secondField = false
        /// Uses the production selection read on an element of `readOwner` instead of the canned `selection`.
        var readOwner: pid_t?
        /// Answers only a patient query, like an app that is slow but healthy.
        var slow = false
        var asked: [String] = []
        var unreadable = 0
        var manual = AXError.attributeUnsupported
        var subrole: (Int) -> Reply = { _ in (.noValue, nil) }
        var protected: (Int) -> Reply = { _ in (.noValue, nil) }
        var onSleep: (Int) -> Void = { _ in }
        var onQuery: (Int) -> Void = { _ in }
        /// Runs before each question about the app in front.
        var onFront: (Int) -> Void = { _ in }
        var fronts = 0
        var frontsAtCopy = 0
        var onRead: () -> Void = {}
        var onSnapshot: () -> Void = {}
        /// What the AX selection read returns; nil sends the capture on to Copy.
        var selection: String? = "selected words"
        var queries = 0, sleeps = 0, reads = 0, copies = 0

        var ax: SelectionFocusAX {
            func query(patient: Bool) -> (AXError, SelectionFocusAX.Focus?) {
                    queries += 1
                    onQuery(queries)
                    guard queries > unreadable else { return (.noValue, nil) }
                    let query = queries - unreadable
                    var result = SelectionFocusAX.decodeFocus(AXUIElementCreateApplication(secondField ? 9999 : focusOwner)) { key in
                        switch key {
                        case kAXRoleAttribute as String: return (.success, "AXTextField" as CFString)
                        case kAXSubroleAttribute as String:
                            return self.slow && !patient ? (.cannotComplete, nil) : self.subrole(query)
                        default: return self.protected(query)
                        }
                    }
                    result.1?.ownerPID = focusOwner
                    return result
            }
            var ax = SelectionFocusAX(
                secureInputEnabled: { false }, trusted: { true }, queryFocus: { query(patient: false) },
                frontmostApp: { [unowned self] in fronts += 1; onFront(fronts); return front }, isChromiumFamily: { _ in true },
                setManualAccessibility: { [unowned self] _ in manual },
                sleep: { [unowned self] _ in sleeps += 1; onSleep(sleeps) })
            ax.readApplicationRole = { _ in .success }
            ax.queryFocusPatiently = { query(patient: true) }
            return ax
        }

        func read(_ pinnedApp: SelectionFocusAX.AppIdentity?, field: SelectionFocusAX.Field?) -> SelectionRead {
            reads += 1
            onRead()
            guard let readOwner else { return .text(selection) }
            return SpeakSelectionCapture.readFocusedSelectedText(
                pinnedApp: pinnedApp, field: field, trusted: { true }, secureInputEnabled: { false },
                focusedElement: { AXUIElementCreateApplication(readOwner) },
                attribute: { [self] _, name in
                    asked.append(name)
                    switch name {
                    case kAXRoleAttribute as String: return (.success, "AXTextField" as CFString)
                    case kAXSelectedTextAttribute as String: return (.success, "words of \(readOwner)" as CFString)
                    default: return (.noValue, nil)
                    }
                })
        }
    }

    private func capture(_ desk: Desk) -> SelectionCaptureResult {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.clearContents()
        board.setString("clipboard", forType: .string)
        let capture = SpeakSelectionCapture(
            focusAX: desk.ax, snapshotReader: { desk.onSnapshot(); return [[(.string, Data("clipboard".utf8))]] },
            readSelection: desk.read, pasteboard: board,
            postCopy: {
                desk.frontsAtCopy = desk.fronts
                desk.copies += 1
                board.clearContents()
                board.setString("copied words", forType: .string)
                return true
            })
        let done = expectation(description: "capture")
        var result = SelectionCaptureResult.captureFailed
        capture.capture { result = $0; done.fulfill() }
        wait(for: [done], timeout: 5)
        XCTAssertEqual(board.string(forType: .string), "clipboard", "the clipboard is as it was")
        return result
    }

    func testSelectionInAnUncheckedFieldIsNeitherReadNorCopied() {
        for reply in Self.unanswered {
            for subrole in [true, false] {
                let desk = Desk()
                if subrole { desk.subrole = { _ in reply } } else { desk.protected = { _ in reply } }
                let result = capture(desk)
                XCTAssertEqual(result.outcome, .fieldUnchecked)
                XCTAssertEqual([desk.reads, desk.copies, desk.sleeps], [0, 0, 3])
                let status = String((reply.0 == .success ? AXError.failure : reply.0).rawValue)
                XCTAssertEqual(result.diagnosticDetails["preflight_initial_reason"], "secure_state_unknown")
                XCTAssertEqual(result.diagnosticDetails["preflight_initial_secure_read_status"], status)
            }
        }
        let state = VoiceState()
        state.isConnected = true
        state.sendCommand = { _ in }
        state.selectionTextCaptureHandler = { $0(.fieldUnchecked) }
        state.speakSelection()
        XCTAssertEqual(state.confirmationText, "Couldn't check the field, try again")
    }

    /// The field stops answering between the AX read and the Copy.
    func testFieldThatStopsAnsweringBeforeCopyIsNotCopied() {
        let desk = Desk()
        desk.selection = nil
        desk.subrole = { $0 == 1 ? (.noValue, nil) : (.cannotComplete, nil) }
        XCTAssertEqual(capture(desk).outcome, .fieldUnchecked)
        XCTAssertEqual(desk.copies, 0)
    }

    func testOneFailedReadOrAMissingAttributeStillReadsTheSelection() {
        for reply in Self.absent {
            let desk = Desk()
            desk.subrole = { _ in reply }
            desk.protected = { $0 == 1 ? (.cannotComplete, nil) : reply }
            XCTAssertEqual(capture(desk).text, "selected words")
            XCTAssertEqual(desk.sleeps, 1)
        }
    }

    func testSelectionInASlowAppIsReadAfterTheLastLongerQuery() {
        let desk = Desk()
        desk.slow = true
        XCTAssertEqual(capture(desk).text, "selected words")
        XCTAssertEqual([desk.queries, desk.sleeps], [4, 3])
    }

    func testPasswordFieldIsSecureHoweverItSaysSo() {
        let answers: [(Reply, Reply)] = [
            ((.success, Self.secureSubrole as CFString), (.cannotComplete, nil)),
            ((.cannotComplete, nil), (.success, kCFBooleanTrue)),
        ]
        for (subrole, protected) in answers {
            let desk = Desk()
            desk.subrole = { _ in subrole }
            desk.protected = { _ in protected }
            XCTAssertEqual(capture(desk).outcome, .secureField)
            XCTAssertEqual([desk.reads, desk.copies, desk.sleeps], [0, 0, 0])
        }
    }

    /// Option+F5 in a browser that is waking up, then another app, or the same pid after a relaunch. Its focus is
    /// readable, so only the pin tells the two apart. Electron (which accepts the attribute) is no different.
    func testAppSwitchedToWhileTheFirstOneWakesUpIsNotReadOrCopied() {
        for manual in [AXError.attributeUnsupported, .success] {
            for other in [Desk.textEdit, Desk.relaunched] {
                let desk = Desk()
                desk.unreadable = 1
                desk.manual = manual
                desk.onSleep = { _ in desk.front = other }
                let result = capture(desk)
                XCTAssertEqual(result.outcome, .captureFailed)
                XCTAssertEqual(result.diagnosticDetails["preflight_initial_reason"], "app_changed")
                XCTAssertEqual([desk.reads, desk.copies], [0, 0])
            }
        }
    }

    func testSameAppSwitchDuringRetryOrBeforeCopyIsRefused() {
        for stage in ["retry", "copy", "same"] {
            let desk = Desk()
            desk.subrole = { $0 == 1 ? (.cannotComplete, nil) : (.noValue, nil) }
            desk.onSleep = { [unowned desk] _ in desk.secondField = stage == "retry" }
            if stage == "copy" {
                desk.selection = nil
                desk.onSnapshot = { [unowned desk] in desk.secondField = true }
            }
            let result = capture(desk)
            XCTAssertEqual(result.text, stage == "same" ? "selected words" : nil, stage)
            if stage != "same" { XCTAssertEqual(result.outcome, .captureFailed, stage) }
            XCTAssertEqual([desk.reads, desk.copies], [stage == "retry" ? 0 : 1, 0], stage)
        }
    }

    func testFreshSelectionReadRejectsAnotherFieldBeforeAskingForText() {
        let current = AXUIElementCreateApplication(Desk.browser.pid)
        let first = SelectionFocusAX.Field(element: AXUIElementCreateApplication(9999))
        let result = SpeakSelectionCapture.readFocusedSelectedText(pinnedApp: Desk.browser, field: first,
            trusted: { true }, secureInputEnabled: { false }, focusedElement: { current },
            attribute: { _, _ in XCTFail("No attributes of the replacement field"); return (.noValue, nil) })
        XCTAssertEqual(result, .otherApp)
    }

    func testAppSwitchedToWhileTheFieldIsCheckedAgainIsNotReadOrCopied() {
        let desk = Desk()
        desk.subrole = { $0 == 1 ? (.cannotComplete, nil) : (.noValue, nil) }
        desk.onSleep = { _ in desk.front = Desk.textEdit }
        XCTAssertEqual(capture(desk).diagnosticDetails["preflight_initial_reason"], "app_changed")
        XCTAssertEqual([desk.reads, desk.copies], [0, 0])
    }

    /// The first query can take its whole timeout, so the switch may come before any waiting starts.
    func testAppSwitchedToDuringTheFirstQueryIsNotReadOrCopied() {
        for unreadable in [true, false] {
            let desk = Desk()
            desk.unreadable = unreadable ? 1 : 0
            if !unreadable { desk.subrole = { $0 == 1 ? (.cannotComplete, nil) : (.noValue, nil) } }
            desk.onQuery = { if $0 == 1 { desk.front = Desk.textEdit } }
            XCTAssertEqual(capture(desk).diagnosticDetails["preflight_initial_reason"], "app_changed")
            XCTAssertEqual([desk.reads, desk.copies], [0, 0])
        }
    }

    /// Review w97: no recovery at all. The first query already succeeds, with a field of the app switched to,
    /// and the browser may be in front again by the time anyone looks.
    func testFirstQueryAnsweredByAnotherAppsFieldIsNotReadOrCopied() {
        for switchedBack in [true, false] {
            for selection in ["selected words", nil] {
                let desk = Desk()
                desk.selection = selection
                desk.focusOwner = Desk.textEdit.pid
                desk.onQuery = { if $0 == 1, !switchedBack { desk.front = Desk.textEdit } }
                let result = capture(desk)
                XCTAssertEqual(result.outcome, .captureFailed)
                XCTAssertEqual(result.diagnosticDetails["preflight_initial_reason"], "app_changed")
                XCTAssertEqual([desk.reads, desk.copies], [0, 0])
            }
        }
    }

    /// Review w97: a switch to another app and back while the selection is read. The browser is in front before
    /// and after, so only the element's own owner gives the other app away. Nothing may be asked of it.
    func testSwitchToAnotherAppAndBackDuringTheReadReturnsNothingFromIt() {
        for unreadable in [0, 1] {
            let desk = Desk()
            desk.unreadable = unreadable
            desk.readOwner = Desk.textEdit.pid
            let result = capture(desk)
            XCTAssertEqual(result.outcome, .captureFailed)
            XCTAssertNil(result.text)
            XCTAssertEqual(result.diagnosticDetails["app_changed_at"], "selection")
            XCTAssertEqual(desk.asked, [], "not even its role")
            XCTAssertEqual(desk.copies, 0)
        }
        let own = Desk()
        own.readOwner = Desk.browser.pid
        XCTAssertEqual(capture(own).text, "words of 4242", "control: the pinned app's own field is read")
    }

    /// The Copy recheck finds another app's field, with the browser back in front at Cmd+C.
    func testFieldOfAnotherAppAtTheCopyRecheckIsNotCopied() {
        let desk = Desk()
        desk.selection = nil
        desk.onSnapshot = { desk.focusOwner = Desk.textEdit.pid }
        let result = capture(desk)
        XCTAssertEqual(result.outcome, .captureFailed)
        XCTAssertEqual(result.diagnosticDetails["preflight_recheck_reason"], "app_changed")
        XCTAssertEqual(desk.copies, 0)
    }

    func testThePinHoldsThroughTheSelectionReadAndTheCopy() {
        for (stage, unreadable) in [("selection", 0), ("selection", 1), ("copy", 0), ("copy", 1)] {
            for other in [Desk.textEdit, Desk.relaunched] {
                let desk = Desk()
                desk.unreadable = unreadable
                if stage == "selection" { desk.onRead = { desk.front = other } }
                else { desk.selection = nil; desk.onSnapshot = { desk.front = other } }
                let result = capture(desk)
                XCTAssertEqual(result.outcome, .captureFailed)
                XCTAssertNil(result.text, "the other app's words are not spoken")
                XCTAssertEqual(stage == "copy" ? result.diagnosticDetails["preflight_recheck_reason"]
                    : result.diagnosticDetails["app_changed_at"], stage == "copy" ? "app_changed" : stage)
                XCTAssertEqual(desk.copies, 0)
            }
        }
        // The very last question, right before Cmd+C.
        let control = Desk()
        control.selection = nil
        XCTAssertEqual(capture(control).text, "copied words")
        let last = Desk()
        last.selection = nil
        // Polling also checks focus after Cmd+C. Switch at the last pre-Copy check.
        last.onFront = { if $0 == control.frontsAtCopy { last.front = Desk.textEdit } }
        let refused = capture(last)
        XCTAssertEqual(refused.outcome, .captureFailed)
        XCTAssertEqual(refused.diagnosticDetails["app_changed_at"], "copy")
        XCTAssertEqual(last.copies, 0)
        // Control: with no switch, the same woken browser is read, and copied from when AX has nothing.
        let desk = Desk()
        desk.unreadable = 1
        XCTAssertEqual(capture(desk).text, "selected words")
        let copying = Desk()
        copying.unreadable = 1
        copying.selection = nil
        XCTAssertEqual(capture(copying).text, "copied words")
    }
}
