import XCTest
@testable import VoiceBarUI

final class NotchDragBarParityTests: XCTestCase {
    private func source(_ name: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent("Sources/VoiceBarUI/\(name).swift"), encoding: .utf8)
    }

    func testReaderAndBothDrawersBuildTheSameDragBar() throws {
        let bar = try source("BarView")
        let reader = try source("TeleprompterAView")
        XCTAssertTrue(reader.contains("NotchDragBar(tooltip:"),
                      "the reader must mount the shared drag bar")
        XCTAssertTrue(bar.contains("notchDrawerDragBar\n            }") &&
                      bar.contains("NotchDragBar(tooltip:"),
                      "the shared drawer footer must sit outside the History and Settings crossfade")
        XCTAssertEqual(TeleprompterA.handleBandHeight, NotchHistoryMorph.handleBandHeight,
                       "the shared footer has the same geometry from the panel edge")
    }
}
