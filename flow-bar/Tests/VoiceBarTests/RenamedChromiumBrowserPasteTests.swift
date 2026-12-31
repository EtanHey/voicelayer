import AppKit
import ApplicationServices
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// Etan, 24 Dec 2026: F5 into a text box in Helium said "Nothing to paste into". Two causes: Helium renames its
/// framework, so the recovery stopped at `not_chromium_family`, and AXManualAccessibility is Electron's attribute,
/// which browsers refuse.
///
/// These run the whole ready-time dictation path with the production detector reading a real bundle on disk. The
/// fake browser answers as Helium did that day: the focus query says -25212, AXManualAccessibility -25205, and only
/// a read of the app's AXRole (status 0) turns the tree on. Chrome Beta measured the same as Helium.
final class RenamedChromiumBrowserPasteTests: XCTestCase {
    private typealias Kit = DictationPasteAfterRelaunchTests.Kit
    private static let text = "whole fu… שלום"
    private static let nothing = "Nothing to paste into; kept in History"
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("w90-" + UUID().uuidString)
    }
    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    private func bundle(framework: String, files: [String]) throws -> URL {
        let bundle = root.appendingPathComponent(UUID().uuidString + ".app")
        let resources = bundle.appendingPathComponent("Contents/Frameworks/\(framework).framework/Resources")
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        for name in files { try Data("fixture".utf8).write(to: resources.appendingPathComponent(name)) }
        return bundle
    }
    private func renamedBrowser() throws -> URL {
        try bundle(framework: "Helium Framework", files: ["icudtl.dat", "resources.pak", "v8_context_snapshot.arm64.bin"])
    }

    private final class Browser {
        let kit = Kit()
        var roleReads: [SelectionFocusAX.AppIdentity] = []
        var roleStatus = AXError.success
        /// Overrides the fake world's answer to AXManualAccessibility.
        var manualStatus: AXError?
        /// Re-queries after the role read until the tree is on; nil means never.
        var readableAfter: Int? = 1
        var rows: [[String: String]] = []
        private var countdown: Int?

        init(bundle: URL, acceptsManualAX: Bool = false) {
            // The bundle identifier is on no list, so only the detector can admit this app.
            kit.world.launch("com.example.browser", chromium: true, axOn: false)
            kit.world.front?.acceptsManualAX = acceptsManualAX
            kit.state.chromiumFamilyAppDetector = { _ in ChromiumFamilyApps.contains(bundleURL: bundle) }
            DictationFocusRecovery(ax: ax(bundle: bundle), run: { $0() }, deliver: { $0() },
                                   log: { [unowned self] _, fields in rows.append(fields) }).install(on: kit.state)
        }

        func ax(bundle: URL) -> SelectionFocusAX {
            var ax = kit.world.ax
            let query = ax.queryFocus
            let set = ax.setManualAccessibility
            ax.setManualAccessibility = { [unowned self] app in manualStatus ?? set(app) }
            ax.isChromiumFamily = { _ in ChromiumFamilyApps.contains(bundleURL: bundle) }
            ax.readApplicationRole = { [unowned self] app in
                roleReads.append(app)
                if countdown == nil { countdown = readableAfter }
                return roleStatus
            }
            ax.queryFocus = { [unowned self] in
                if let left = countdown {
                    countdown = left - 1
                    if left == 1 { kit.world.front?.axOn = true }
                }
                return query()
            }
            return ax
        }
        func dictate() throws {
            let id = try kit.start()
            kit.final(id); kit.final(id)
        }
    }

    private func assertTypedOnce(_ browser: Browser, line: UInt = #line) throws {
        let pid = try XCTUnwrap(browser.kit.world.front?.app.processIdentifier)
        XCTAssertEqual(browser.kit.typed, ["com.example.browser#\(pid):" + Self.text], line: line)
        XCTAssertEqual(browser.kit.writes, [], "a web text box is typed into, never written through AX", line: line)
        XCTAssertEqual(browser.kit.state.latestDictationInsertionStatus, .typed, line: line)
    }
    private func assertKeptInHistory(_ browser: Browser, _ note: String, line: UInt = #line) {
        XCTAssertEqual(browser.kit.typed, [], line: line)
        XCTAssertEqual(browser.kit.writes, [], line: line)
        XCTAssertEqual(browser.kit.state.latestReusableTranscript, Self.text, line: line)
        XCTAssertEqual(browser.kit.state.latestDictationInsertionStatus, .notInserted, line: line)
        XCTAssertEqual(browser.kit.state.confirmationText, note, line: line)
    }

    // MARK: dictation

    func testReadyTimeRecoveryMatrix() throws {
        enum Route: CaseIterable { case terminal, manual, role, unreadable }
        let renamed = try renamedBrowser()
        let electron = try bundle(framework: "Electron Framework", files: [])
        for route in Route.allCases {
            for switched in [false, true] {
                for secure in [false, true] {
                    let label = "\(route) switched=\(switched) secure=\(secure)"
                    let host = route == .manual ? electron : renamed
                    let browser = route == .terminal ? nil : Browser(bundle: host, acceptsManualAX: route == .manual)
                    let kit = browser?.kit ?? Kit()
                    let world = kit.world
                    if route == .terminal { world.launch("com.apple.Terminal", chromium: false, axOn: true) }
                    world.front?.axOn = true
                    let id = try kit.start()
                    world.relaunch() // Only ready-time recovery can expose the new process's field.
                    world.front?.axOn = false
                    world.front?.secure = secure
                    let target = try XCTUnwrap(world.front)
                    var ax = browser?.ax(bundle: host) ?? world.ax
                    if route == .unreadable { browser?.readableAfter = nil }
                    if route == .terminal {
                        // A native terminal can expose its group on the second read without a Chromium request.
                        ax.queryFocus = {
                            world.front?.axOn = true
                            return (.success, .init(role: "AXGroup", subrole: nil))
                        }
                        let original = kit.state.focusedTargetEligibilityProvider
                        kit.state.focusedTargetEligibilityProvider = {
                            guard world.focusReadable, world.front?.identity == target.identity else { return original() }
                            return DictationFocusedTargetEligibility(processIdentifier: target.identity.pid,
                                role: "AXGroup", isEditable: false, isSecure: target.secure,
                                matchesCurrentFocus: { world.front?.identity == target.identity })
                        }
                    }
                    var callbacks: [() -> Void] = []
                    DictationFocusRecovery(ax: ax, run: { $0() }, deliver: { callbacks.append($0) },
                                           log: { _, _ in }).install(on: kit.state)
                    kit.final(id); kit.final(id)
                    XCTAssertEqual(callbacks.count, 1, label)
                    XCTAssertEqual(kit.typed, [], label)
                    XCTAssertEqual(kit.writes, [], label)
                    XCTAssertEqual(world.sets, route == .terminal ? [] : [target.identity], label)
                    let needsRole = route == .role || route == .unreadable
                    XCTAssertEqual(browser?.roleReads ?? [], needsRole ? [target.identity] : [], label)
                    XCTAssertEqual(world.focusReadable, route != .unreadable, label)
                    if switched { world.launch("com.example.editor", chromium: false, axOn: true) }
                    for resume in callbacks { resume() }

                    XCTAssertEqual(kit.state.latestReusableTranscript, Self.text, label)
                    XCTAssertEqual(kit.writes, [], label)
                    if switched || route == .unreadable || secure {
                        let note = switched ? "Not pasted: target app changed; kept in History"
                            : route == .unreadable ? Self.nothing : "Not pasted: secure input; kept in History"
                        XCTAssertEqual(kit.typed, [], label)
                        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted, label)
                        XCTAssertEqual(kit.state.confirmationText, note, label)
                    } else {
                        let bundleID = try XCTUnwrap(target.app.bundleIdentifier)
                        XCTAssertEqual(kit.typed, ["\(bundleID)#\(target.identity.pid):" + Self.text], label)
                        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .typed, label)
                    }
                }
            }
        }
    }

    func testBrowserThatNeedsTheRoleReadGetsTheDictationTypedOnceAndTheLogSaysWhy() throws {
        let browser = Browser(bundle: try renamedBrowser())
        try browser.dictate()
        try assertTypedOnce(browser)
        let app = try XCTUnwrap(browser.kit.world.front?.identity)
        XCTAssertEqual(browser.kit.world.sets, [app], "the attribute is asked first, once")
        XCTAssertEqual(browser.roleReads, [app])
        XCTAssertEqual(browser.rows, [[
            "phase": "record_start", "outcome": "recovered", "ax_status": "-25212", "pid": String(app.pid),
            "manual_ax_attempted": "true", "manual_ax_status": "-25205",
            "fallback_request": "app_role", "app_role_status": "0", "retries": "1", "retry_statuses": "0",
        ]])
    }

    func testChromeUnderItsKnownFrameworkNameTakesTheSameRoute() throws {
        let browser = Browser(bundle: try bundle(framework: "Google Chrome Framework", files: []))
        try browser.dictate()
        try assertTypedOnce(browser)
        XCTAssertEqual(browser.roleReads.count, 1)
        XCTAssertEqual(browser.rows.first?["fallback_request"], "app_role")
    }

    /// A busy browser can miss the 0.2 s message timeout and still turn its tree on.
    func testRoleReadThatTimesOutStillGetsTheRetries() throws {
        let browser = Browser(bundle: try renamedBrowser())
        browser.roleStatus = .cannotComplete
        browser.readableAfter = 12
        try browser.dictate()
        try assertTypedOnce(browser)
        XCTAssertEqual(browser.rows.first?["app_role_status"], "-25204")
        XCTAssertEqual(browser.rows.first?["retries"], "12")
    }

    func testBrowserThatNeverAnswersStaysInHistoryAfterTheBoundedWait() throws {
        let browser = Browser(bundle: try renamedBrowser())
        browser.readableAfter = nil
        try browser.dictate()
        XCTAssertEqual(browser.rows.map { $0["outcome"] }, ["still_unreadable", "still_unreadable"], "record start, ready")
        XCTAssertEqual(browser.rows.map { $0["retries"] }, ["20", "20"])
        assertKeptInHistory(browser, Self.nothing)
    }

    func testPasswordFieldRevealedByTheRoleReadIsRefused() throws {
        let browser = Browser(bundle: try renamedBrowser())
        browser.kit.world.front?.secure = true
        try browser.dictate()
        XCTAssertEqual(browser.rows.map { $0["outcome"] }, ["recovered"])
        assertKeptInHistory(browser, "Not pasted: secure input; kept in History")
    }

    func testAppThatAcceptsTheAttributeIsNeverAskedForItsRole() throws {
        let browser = Browser(bundle: try bundle(framework: "Electron Framework", files: []), acceptsManualAX: true)
        try browser.dictate()
        try assertTypedOnce(browser)
        XCTAssertEqual(browser.roleReads, [])
        XCTAssertNil(browser.rows.first?["fallback_request"])
    }

    /// Only "unsupported" says the app needs the other request. A set that failed for another reason does not.
    func testSetThatFailsForAnotherReasonNeverLeadsToARoleRead() throws {
        for status in [AXError.cannotComplete, .failure, .invalidUIElement] {
            let browser = Browser(bundle: try renamedBrowser())
            browser.manualStatus = status
            try browser.dictate()
            XCTAssertEqual(browser.roleReads, [])
            XCTAssertEqual(browser.rows.map { $0["outcome"] }, ["manual_ax_set_failed", "manual_ax_set_failed"])
            assertKeptInHistory(browser, Self.nothing)

            let (result, reads) = try preflight(set: status)
            XCTAssertEqual(reads, 0)
            XCTAssertEqual(result.blockReason?.outcome, .captureFailed)
        }
    }

    func testProductionAdapterAsksTheAppForItsRoleAndReportsTheAnswer() throws {
        let element = AXUIElementCreateApplication(99_999)
        var asked: [String] = []
        let status = SelectionFocusAX.readRole(of: element) { target, attribute, _ in
            XCTAssertTrue(CFEqual(target, element))
            asked.append(attribute as String)
            return .invalidUIElement
        }
        XCTAssertEqual(asked, ["AXRole"])
        XCTAssertEqual(status, .invalidUIElement)

        // No such process: macOS refuses (-25204, or -25211 without the permission), so a reader that does
        // nothing and reports success, or makes up another error, does not pass.
        var role: CFTypeRef?
        let direct = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
        let live = try XCTUnwrap(SelectionFocusAX.live.readApplicationRole)(.init(pid: 99_999, startTime: 0))
        XCTAssertNotEqual(direct, .success)
        XCTAssertEqual(live, direct)
    }

    // MARK: Speak Selection

    private func preflight(chromium: Bool = true, set: AXError = .attributeUnsupported,
                           after: (AXError, SelectionFocusAX.Focus?) = (.noValue, nil),
                           secureInput: @escaping () -> Bool = { false }) throws -> (SelectionFocusPreflight, roleReads: Int) {
        let host = try chromium ? renamedBrowser() : bundle(framework: "Sparkle", files: [])
        let app = SelectionFocusAX.AppIdentity(pid: 4242, startTime: 1)
        var reads = 0
        var ax = SelectionFocusAX(
            secureInputEnabled: secureInput, trusted: { true }, queryFocus: { reads == 0 ? (.noValue, nil) : after },
            frontmostApp: { app }, isChromiumFamily: { _ in ChromiumFamilyApps.contains(bundleURL: host) },
            setManualAccessibility: { _ in set }, sleep: { _ in })
        ax.readApplicationRole = { _ in reads += 1; return .success }
        return (SpeakSelectionCapture.preflight(ax, recover: true, copyExemptApp: nil), reads)
    }

    func testSelectionInABrowserIsReadableAfterTheRoleRead() throws {
        let (result, reads) = try preflight(after: (.success, .init(role: "AXTextArea", subrole: nil)))
        XCTAssertNil(result.blockReason)
        XCTAssertEqual(result.axEnable, .set)
        XCTAssertNil(result.copyExemptApp, "a readable focus needs no exemption")
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(result.details["preflight_initial_manual_ax_status"], "-25205")
        XCTAssertEqual(result.details["preflight_initial_fallback_request"], "app_role")
        XCTAssertEqual(result.details["preflight_initial_app_role_status"], "0")
    }

    /// Every app answers a role read, so that answer is no licence to press Cmd+C without seeing the focus.
    func testSuccessfulRoleReadAloneEarnsNoCopyExemption() throws {
        let (result, reads) = try preflight()
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(result.blockReason?.outcome, .captureFailed)
        XCTAssertNil(result.copyExemptApp)
        XCTAssertEqual(result.retries, SpeakSelectionCapture.focusRetryLimit)
    }

    func testPasswordFieldAfterTheRoleReadIsASecureField() throws {
        let password = SelectionFocusAX.Focus(role: "AXTextField", subrole: "AXSecureTextField")
        XCTAssertEqual(try preflight(after: (.success, password)).0.blockReason?.outcome, .secureField)
        // System secure input that comes on while the recovery waits.
        var checks = 0
        let late = try preflight(after: (.success, .init(role: "AXTextArea", subrole: nil))) { checks += 1; return checks > 1 }
        XCTAssertEqual(late.0.blockReason?.outcome, .secureField)
    }

    func testCopyExemptionForAnAcceptedAttributeStillYieldsToSecureInput() throws {
        XCTAssertNotNil(try preflight(set: .success).0.copyExemptApp, "control: the detector admits the bundle")
        XCTAssertEqual(try preflight(set: .success, secureInput: { true }).0.blockReason?.outcome, .secureField)
        var checks = 0
        let late = try preflight(set: .success) { checks += 1; return checks > 1 }
        XCTAssertNotNil(late.0.blockReason)
        XCTAssertNil(late.0.copyExemptApp)
    }

    func testNativeAppIsNeverAskedForItsRole() throws {
        let (result, reads) = try preflight(chromium: false)
        XCTAssertEqual(reads, 0)
        XCTAssertEqual(result.blockReason?.outcome, .captureFailed)
        XCTAssertEqual(result.retries, 0)
    }
}
