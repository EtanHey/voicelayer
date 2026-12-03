import Foundation
import XCTest

final class TabStripSingleImplementationTests: XCTestCase {
    // Standalone so the same test file can be copied onto the main baseline and fail there.
    func testSourcesUseOnlyTheReferenceTabBar() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
        let files = try XCTUnwrap(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
        let obsolete = [
            "NSSegmentedControl", ".pickerStyle(.segmented)", "NativeGlassSegmentedControl",
            "GlassTabLens", "glassTabSolidPill", "glassTabPillStyleObserver", "SettingsHistoryScopePicker",
        ]
        let call = try NSRegularExpression(pattern: #"\bGlassTabBar\("#)
        let reference = try NSRegularExpression(pattern: #"\bmetrics:\s*GlassTabMetrics\.reference\b"#)
        var bars = 0
        for case let file as URL in files where file.pathExtension == "swift" {
            let source = try String(contentsOf: file, encoding: .utf8)
            for name in obsolete {
                XCTAssertFalse(source.contains(name), "\(file.lastPathComponent) still contains \(name)")
            }
            var start = source.startIndex
            for match in call.matches(in: source, range: NSRange(source.startIndex..., in: source)).reversed() {
                let range = try XCTUnwrap(Range(match.range, in: source))
                let arguments = source[range.upperBound..<(start == source.startIndex ? source.endIndex : start)]
                // A call's metrics are passed before the end of its first view expression.
                let expression = String(arguments.prefix { $0 != "{" })
                XCTAssertNotNil(reference.firstMatch(in: expression, range: NSRange(expression.startIndex..., in: expression)),
                                "\(file.lastPathComponent) builds a bar without the reference metrics")
                start = range.lowerBound
                bars += 1
            }
        }
        XCTAssertEqual(bars, 2, "the notch wrapper and the Settings window are the only bar constructors")
    }
}
