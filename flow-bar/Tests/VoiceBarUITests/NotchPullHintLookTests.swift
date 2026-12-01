import AppKit
@testable import VoiceBarUI
import XCTest

@MainActor final class NotchPullHintLookTests: XCTestCase {
    func testTheHintSharesTheGripCenterAndStaysInsideTheFooter() throws {
        let width: CGFloat = 420
        for rows: CGFloat in [6, 8] {
            for progress: CGFloat in [0, 0.5, 1] {
                let (hint, _, listBottom, panelBottom) = try NotchGripPaintTests.render(
                    progress: progress, rows: rows, light: false
                )
                XCTAssertGreaterThanOrEqual(hint.minY, listBottom)
                if progress == 1 {
                    XCTAssertEqual(panelBottom - hint.maxY, 8, accuracy: 0.5, "the armed pill clears the glass edge")
                }
                XCTAssertEqual(hint.midX, width / 2, accuracy: 0.5)
            }
        }
    }
}
