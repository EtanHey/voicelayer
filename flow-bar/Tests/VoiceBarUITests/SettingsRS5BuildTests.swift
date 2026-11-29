import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

@MainActor
final class SettingsRS5BuildTests: XCTestCase {
    private let installed = VoiceBarInstalledVersion(version: "2.4.0", commit: "abcdef012345")

    func testReleaseCandidateBuiltBeforeItsTagDisplaysAsTheBundleRelease() throws {
        let installed = VoiceBarInstalledVersion(version: "2.4.7", commit: "23685c22acd6cb3fe00459636ae847a0bbc639e0",
                                                 releaseVersion: "2.4.7")
        let describe = try XCTUnwrap(VoiceBarGitDescribe.parse("v2.4.6-54-g23685c22a"))
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .latest),
                       "up to date")
        XCTAssertEqual(VoiceBarBuildLine.displayText(installed: installed, describe: describe, status: .latest),
                       "2.4.7")
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .ahead(latest: "2.4.6")),
                       "no newer release")
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .available("2.4.8")),
                       "update available: 2.4.8")
        XCTAssertEqual(SettingsVersionFooter.identity(installed: installed, describe: describe), "VoiceBar 2.4.7")
        XCTAssertEqual(SettingsVersionFooter.line(installed: installed, status: .latest, describe: describe),
                       "VoiceBar 2.4.7 · Up to date")
        let status = VoiceBarVersionStatus.ahead(latest: "2.4.6")
        XCTAssertEqual(SettingsVersionFooter.line(installed: installed, status: status, describe: describe),
                       "VoiceBar 2.4.7 · No newer release")
        XCTAssertEqual(SettingsVersionFooter.statusText(status, describe: describe,
            isRelease: VoiceBarBuildLine.isRelease(installed: installed, describe: describe)), "No newer release")
    }

    func testUnstampedBuildBeforeItsTagKeepsCommitCount() throws {
        let installed = VoiceBarInstalledVersion(version: "2.4.7", commit: "23685c22acd6cb3fe00459636ae847a0bbc639e0")
        let describe = try XCTUnwrap(VoiceBarGitDescribe.parse("v2.4.6-54-g23685c22a"))
        XCTAssertEqual(VoiceBarBuildLine.displayText(installed: installed, describe: describe, status: .latest),
                       "2.4.7 · 23685c2 · ahead of release by 54 commits")
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .latest),
                       "23685c2 · ahead of release by 54 commits")
        XCTAssertEqual(SettingsVersionFooter.line(installed: installed, status: .latest, describe: describe),
                       "VoiceBar 2.4.7 · Ahead of release by 54 commits")
    }

    func testMismatchedReleaseStampKeepsDevIdentity() throws {
        let installed = VoiceBarInstalledVersion(version: "2.4.8", commit: "23685c22a", releaseVersion: "2.4.7")
        let describe = try XCTUnwrap(VoiceBarGitDescribe.parse("v2.4.6-54-g23685c22a"))
        XCTAssertEqual(VoiceBarBuildLine.displayText(installed: installed, describe: describe, status: .latest),
                       "2.4.8 · 23685c2 · ahead of release by 54 commits")
        XCTAssertFalse(VoiceBarBuildLine.isRelease(installed: installed, describe: .parse("v2.4.7")))
    }

    func testDirtyExactTagShowsModifiedBuild() throws {
        let installed = VoiceBarInstalledVersion(version: "2.4.0", commit: "abcdef012345", releaseVersion: "2.4.0")
        let describe = try XCTUnwrap(VoiceBarGitDescribe.parse("v2.4.0-dirty"))
        XCTAssertFalse(VoiceBarBuildLine.isRelease(installed: installed, describe: describe))
        for status in [VoiceBarVersionStatus.latest, .ahead(latest: "2.3.0"), .checking] {
            XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: status),
                           "abcdef0 · modified build")
            XCTAssertEqual(SettingsVersionFooter.line(installed: installed, status: status, describe: describe),
                           "VoiceBar 2.4.0 · Modified build")
        }
    }

    func testDirtyBuildWithNewerBundleVersionKeepsItsCommitCount() throws {
        let installed = VoiceBarInstalledVersion(version: "2.4.7", commit: "23685c22acd6cb3fe00459636ae847a0bbc639e0")
        let describe = try XCTUnwrap(VoiceBarGitDescribe.parse("v2.4.6-54-g23685c22a-dirty"))
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .latest),
                       "23685c2 · ahead of release by 54 commits")
    }

    func testExactCleanTagGetsThePlainReleaseDisplayAndMatchesKeepCandidateIdentity() {
        let release = VoiceBarGitDescribe.parse("v2.4.0")
        XCTAssertEqual(release?.isTaggedRelease, true)
        XCTAssertEqual(VoiceBarBuildLine.displayText(installed: installed, describe: release, status: .latest), "2.4.0")
        XCTAssertEqual(SettingsVersionFooter.identity(installed: installed, describe: release), "VoiceBar 2.4.0")
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: release, status: .latest), "up to date")
        for text in ["v2.4.0-dirty", "v2.4.0-0-gabcdef0", "v2.4.0-1-gabcdef0", "unknown"] {
            let describe = VoiceBarGitDescribe.parse(text)
            XCTAssertNotEqual(describe?.isTaggedRelease, true, text)
            XCTAssertTrue(VoiceBarBuildLine.displayText(installed: installed, describe: describe, status: .latest).contains("abcdef0"), text)
            XCTAssertTrue(SettingsVersionFooter.identity(installed: installed, describe: describe).contains("abcdef0"), text)
            XCTAssertTrue(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .latest)?.contains("abcdef0") == true, text)
        }
    }

    func testTaggedReleaseControllerUsesThePlainDisplay() async {
        let controller = NotchUpdateController(installed: installed,
            describe: .init(releaseVersion: "2.4.0", commitsAhead: 0),
            check: VoiceBarVersionCheck(fetch: { "cask \"voicebar\" do\n version \"2.4.0\"\nend\n" }),
            launcher: NoLauncher(), isDictating: { false })
        await controller.checkForUpdates()
        XCTAssertEqual(controller.buildLine, "2.4.0")
        XCTAssertEqual(NotchSettingsDrawerPresentation.updateStatus(.ahead(latest: "2.3.0")),
                       "No newer release. This build is past 2.3.0.")
    }

    private struct NoLauncher: VoiceBarUpdateLaunching {
        let isAvailable = false
        func launch() { XCTFail("Rendering build identity must not launch an update") }
    }

    func testCandidateCountAndShaReachAllThreeSurfaces() {
        let describe = VoiceBarGitDescribe(releaseVersion: "2.3.0", commitsAhead: 14)
        for status in [VoiceBarVersionStatus.latest, .ahead(latest: "2.3.0"), .checking, .couldNotCheck] {
            XCTAssertEqual(VoiceBarBuildLine.displayText(installed: installed, describe: describe, status: status),
                           "2.4.0 · abcdef0 · ahead of release by 14 commits")
            XCTAssertEqual(SettingsVersionFooter.statusText(status, describe: describe, isRelease: false), "Ahead of release by 14 commits")
            XCTAssertEqual(PillContextMenuController.versionLine(version: "2.4.0",
                updateStatus: VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: status)),
                           "VoiceBar 2.4.0 · abcdef0 · ahead of release by 14 commits")
        }
        XCTAssertEqual(VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .available("2.4.1")),
                       "abcdef0 · update available: 2.4.1", "Keep the candidate's available-update priority")
    }

    func testVersionFooterRendersFullCandidateIdentityAndPlainRelease() throws {
        let installed = VoiceBarInstalledVersion(version: "2.4.0", commit: "123456789abc")
        for (name, describe) in [("candidate", VoiceBarGitDescribe(releaseVersion: "2.3.0", commitsAhead: 14)),
                                 ("release", VoiceBarGitDescribe(releaseVersion: "2.4.0", commitsAhead: 0))] {
            let bitmap = try SettingsPolishS5Tests.render(SettingsVersionFooter(installed: installed, status: .latest, describe: describe),
                width: 172, height: 100, name: "version-\(name)-sidebar")
            let text = try SettingsPolishS5Tests.ocr(bitmap).joined(separator: " ")
            XCTAssertTrue(text.contains("2.4.0"))
            XCTAssertEqual(text.contains("1234567"), name == "candidate")
            XCTAssertEqual(text.contains("14 commits"), name == "candidate")
            let menuLine = PillContextMenuController.versionLine(version: "2.4.0",
                updateStatus: VoiceBarBuildLine.menuStatus(installed: installed, describe: describe, status: .latest))
            let item = PillContextMenuController.versionItem(menuLine)
            _ = try SettingsPolishS5Tests.render(NativeVersionRow(view: try XCTUnwrap(item.view)),
                width: 620, height: 50, name: "version-\(name)-menu")
        }
    }

    func testConfiguredAndMeasuredEngineNamesShareOneVoiceKind() {
        for name in ["edge", "edge-tts"] { XCTAssertEqual(SpeechControlsState.voiceKindLabel(name), "Fast voice") }
        for name in ["clone", "xtts-v2", "qwen3-tts"] {
            XCTAssertEqual(SpeechControlsState.voiceKindLabel(name), "Cloned voice")
        }
    }

    func testRestoredStartupSentenceWrapsFullyInDrawerAndWindow() throws {
        let engine = CloneEngineControlViewModel(snapshot: .init(state: .running,
            since: "2026-11-12T00:00:00Z", reason: nil, pid: 42, startWithVoiceBar: true),
            send: { _ in XCTFail("A copy render must not send an engine command"); return false })
        let pane = SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
            selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
            cloneEngineControl: engine, vocabularyRevision: { 0 }, initialTab: .speech, installedVersion: installed)
        var measurements: [[String: Any]] = []
        for (surface, width) in [("drawer", CGFloat(420)), ("window", CGFloat(780))] {
            var entries: [SettingsTextAuditEntry] = []
            let view = surface == "drawer" ? AnyView(pane.notchDrawerPane(.speech)) : AnyView(pane)
            let bitmap = try SettingsPolishS5Tests.render(view.onPreferenceChange(SettingsTextAuditKey.self) { entries = $0 },
                width: width, height: 650, name: "speech-startup-\(surface)-dark")
            let text = try SettingsPolishS5Tests.ocr(bitmap).joined(separator: " ")
            // 2.4.6 track S: one short line on the row; the full sentence is its hover text and VoiceOver hint.
            XCTAssertTrue(text.contains("restarts if it stops. takes effect next launch."), text)
            let helper = try XCTUnwrap(entries.first { $0.text == CloneEngineSection.startWithVoiceBarNote })
            let reference = NSHostingView(rootView: Text(helper.text).font(helper.font)
                .fixedSize(horizontal: false, vertical: true).frame(width: helper.frame.width, alignment: .leading))
            let full = reference.fittingSize.height
            let one = NSHostingView(rootView: Text("Ag").font(helper.font).fixedSize()).fittingSize.height
            XCTAssertEqual(helper.frame.height, full, accuracy: 1.5, "The startup facts must all fit")
            measurements.append(["surface": surface, "text": helper.text, "width": helper.frame.width,
                "height": helper.frame.height, "full_height": full, "lines": Int((full / one).rounded())])
        }
        try JSONSerialization.data(withJSONObject: measurements, options: [.prettyPrinted, .sortedKeys]).write(to:
            URL(fileURLWithPath: SettingsPolishS5Tests.output).appendingPathComponent("rs5-startup-wrap-lines.json"))
    }

    private struct NativeVersionRow: NSViewRepresentable {
        let view: NSView
        func makeNSView(context: Context) -> NSView { view }
        func updateNSView(_ view: NSView, context: Context) {}
    }
}
