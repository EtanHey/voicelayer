import AppKit
@testable import VoiceBarUI
import XCTest

@MainActor final class NotchPullHintLookTests: XCTestCase {
    func testTheHintClearsTheGripAndStaysInsideTheFooter() throws {
        let width: CGFloat = 420
        let gripRightEdge = (width + NotchDragBarMetrics.hitWidth) / 2
        for rows: CGFloat in [6, 8] {
            for progress: CGFloat in [0, 0.5, 1] {
                let (hint, _, listBottom, panelBottom) = try NotchGripPaintTests.render(
                    progress: progress, rows: rows, light: false
                )
                XCTAssertGreaterThanOrEqual(hint.minY, listBottom)
                XCTAssertEqual(hint.maxY, panelBottom, accuracy: 0.5)
                XCTAssertGreaterThan(hint.minX, gripRightEdge)
                XCTAssertEqual(hint.maxX, width - 18, accuracy: 0.5)
            }
        }
    }
}
