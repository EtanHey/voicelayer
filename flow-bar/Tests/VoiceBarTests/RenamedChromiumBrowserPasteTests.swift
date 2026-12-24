import AppKit
import ApplicationServices
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// Etan, 24 Dec 2026: F5 into a text box in Helium said "Nothing to paste into". The focus query answered
/// kAXErrorNoValue (-25212) and the recovery stopped at `not_chromium_family`, because Helium renames its framework.
///
/// These run the whole ready-time dictation path with the production detector reading a real bundle on disk.
///
/// The fake must not promise more than the real apps do. AXManualAccessibility is Electron's attribute: Chrome Beta
/// answered -25205 to it (18 Nov 2026), and Helium's binary does not contain its name. So the "recovers" tests
/// here are for a renamed host that accepts the attribute. They do not prove a paste into Helium;
/// `testBrowserThatRefusesTheAttribute…` is what Helium does today.
final class RenamedChromiumBrowserPasteTests: XCTestCase {
    private typealias Kit = DictationPasteAfterRelaunchTests.Kit
    private static let text = "whole fu… שלום"
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("w90-" + UUID().uuidString)
    }
    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    /// A browser bundle as Helium ships it: a renamed framework with Chromium's data, and no app.asar.
    private func browserBundle() throws -> URL {
        let bundle = root.appendingPathComponent("Browser.app")
        let resources = bundle.appendingPathComponent("Contents/Frameworks/Helium Framework.framework/Resources")
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        for name in ["icudtl.dat", "resources.pak", "v8_context_snapshot.arm64.bin", "chrome_100_percent.pak"] {
            try Data("fixture".utf8).write(to: resources.appendingPathComponent(name))
        }
        return bundle
    }

    /// The bundle identifier is on no list, so only the detector can admit this app.
    private func makeKit(configure: (inout DictationPasteAfterRelaunchTests.World.Process) -> Void = { _ in }) throws
        -> (kit: Kit, outcomes: () -> [String]) {
        let kit = Kit(), bundle = try browserBundle()
        kit.world.launch("com.example.renamed-browser", chromium: true, axOn: false)
        var process = try XCTUnwrap(kit.world.front)
        configure(&process)
        kit.world.front = process
        kit.state.chromiumFamilyAppDetector = { _ in ChromiumFamilyApps.contains(bundleURL: bundle) }
        var ax = kit.world.ax
        ax.isChromiumFamily = { _ in ChromiumFamilyApps.contains(bundleURL: bundle) }
        var outcomes: [String] = []
        DictationFocusRecovery(ax: ax, run: { $0() }, deliver: { $0() },
                               log: { _, fields in outcomes.append(fields["outcome"] ?? "nil") }).install(on: kit.state)
        return (kit, { outcomes })
    }

    private func assertKeptInHistory(_ kit: Kit, _ note: String, line: UInt = #line) {
        XCTAssertEqual(kit.typed, [], line: line)
        XCTAssertEqual(kit.writes, [], line: line)
        XCTAssertEqual(kit.state.latestReusableTranscript, Self.text, line: line)
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .notInserted, line: line)
        XCTAssertEqual(kit.state.confirmationText, note, line: line)
    }

    // MARK: fail-first

    func testUnreadableTextFieldInARenamedHostIsRecoveredAndTypedOnce() throws {
        let (kit, outcomes) = try makeKit { $0.queriesUntilTreeIsOn = 12 }
        let id = try kit.start()
        kit.final(id); kit.final(id)
        let pid = try XCTUnwrap(kit.world.front?.app.processIdentifier)
        XCTAssertEqual(kit.typed, ["com.example.renamed-browser#\(pid):" + Self.text])
        XCTAssertEqual(kit.writes, [], "a web text box is typed into, never written through AX")
        XCTAssertEqual(kit.state.latestDictationInsertionStatus, .typed)
        XCTAssertEqual(outcomes(), ["recovered"])
    }

    /// What Helium does today: it is asked, it refuses, and the words stay in History.
    func testBrowserThatRefusesTheAttributeIsAskedAndTheWordsStayInHistory() throws {
        let (kit, outcomes) = try makeKit { $0.acceptsManualAX = false }
        kit.final(try kit.start())
        XCTAssertEqual(outcomes(), ["manual_ax_set_failed", "manual_ax_set_failed"], "record start, then ready")
        assertKeptInHistory(kit, "Nothing to paste into; kept in History")
    }

    // MARK: rules that must not move

    func testBrowserThatNeverBecomesReadableStaysInHistory() throws {
        let (kit, outcomes) = try makeKit { $0.queriesUntilTreeIsOn = .max }
        kit.final(try kit.start())
        XCTAssertEqual(outcomes(), ["still_unreadable", "still_unreadable"])
        assertKeptInHistory(kit, "Nothing to paste into; kept in History")
    }

    func testPasswordFieldRevealedByRecoveryIsRefused() throws {
        let (kit, outcomes) = try makeKit { $0.secure = true }
        kit.final(try kit.start())
        XCTAssertEqual(outcomes(), ["recovered"])
        assertKeptInHistory(kit, "Not pasted: secure input; kept in History")
    }

    // MARK: Speak Selection's Copy exemption for the newly recognised app

    private func preflight(set: AXError, secureInput: @escaping () -> Bool = { false }) throws -> SelectionFocusPreflight {
        let bundle = try browserBundle()
        let app = SelectionFocusAX.AppIdentity(pid: 4242, startTime: 1)
        return SpeakSelectionCapture.preflight(SelectionFocusAX(
            secureInputEnabled: secureInput, trusted: { true }, queryFocus: { (.noValue, nil) },
            frontmostApp: { app }, isChromiumFamily: { _ in ChromiumFamilyApps.contains(bundleURL: bundle) },
            setManualAccessibility: { _ in set }, sleep: { _ in }), recover: true, copyExemptApp: nil)
    }

    func testBrowserThatRefusesTheAttributeEarnsNoCopyExemption() throws {
        let result = try preflight(set: .attributeUnsupported)
        XCTAssertEqual(result.blockReason?.outcome, .captureFailed)
        XCTAssertNil(result.copyExemptApp)
    }

    func testCopyExemptionStillYieldsToSecureInput() throws {
        XCTAssertNotNil(try preflight(set: .success).copyExemptApp, "control: the detector admits the bundle")
        XCTAssertEqual(try preflight(set: .success, secureInput: { true }).blockReason?.outcome, .secureField)
        // A password field focused while the recovery waits: off at the first check, on afterwards.
        var checks = 0
        let late = try preflight(set: .success) { checks += 1; return checks > 1 }
        XCTAssertNotNil(late.blockReason)
        XCTAssertNil(late.copyExemptApp)
    }
}
