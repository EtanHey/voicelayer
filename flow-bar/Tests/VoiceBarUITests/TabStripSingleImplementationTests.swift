import Foundation
import XCTest

final class TabStripSingleImplementationTests: XCTestCase {
    // Standalone so the same test file can be copied onto the main baseline and fail there.
    func testSourcesUseOnlyTheSharedNativeTabStrip() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
        let files = try XCTUnwrap(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
        let obsolete = [
            ".pickerStyle(.segmented)", "NativeGlassSegmentedControl", "GlassTabLens", "GlassTabStyle",
            "glassTabSolidPill", "glassTabPillStyleObserver", "SettingsHistoryScopePicker",
        ]
        var nativeSources: [String] = []
        var callCount = 0
        let call = try NSRegularExpression(pattern: #"\bGlassTabBar\("#)
        for case let file as URL in files where file.pathExtension == "swift" {
            let source = try String(contentsOf: file, encoding: .utf8)
            for name in obsolete {
                XCTAssertFalse(source.contains(name), "\(file.lastPathComponent) still contains \(name)")
            }
            if source.contains("NSSegmentedControl") { nativeSources.append(file.lastPathComponent) }
            callCount += call.numberOfMatches(in: source, range: NSRange(source.startIndex..., in: source))
        }
        XCTAssertEqual(nativeSources.sorted(), ["GlassTabPager.swift"])
        XCTAssertEqual(callCount, 2, "the notch wrapper and Settings window share one native bar adapter")

        let native = try String(contentsOf: root.appendingPathComponent("VoiceBarUI/GlassTabPager.swift"), encoding: .utf8)
        XCTAssertTrue(native.contains("class GlassTabSegmentedControl: NSSegmentedControl"))
        XCTAssertTrue(native.contains("twin.layoutSubtreeIfNeeded()"))
        XCTAssertTrue(native.contains("GlassTabControl(labels: tabs.map"))
    }
}
