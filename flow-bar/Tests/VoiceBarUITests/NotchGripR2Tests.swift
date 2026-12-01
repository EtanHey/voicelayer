import AppKit
@testable import VoiceBarUI
import XCTest

@MainActor final class NotchGripR2Tests: XCTestCase {
    func testReduceMotionKeepsTheSameArmedClearance() throws {
        for rows: CGFloat in [6, 8] {
            let (rect, _, fade, bottom) = try NotchGripPaintTests.render(
                progress: 1, rows: rows, light: false, reduceMotion: true
            )
            XCTAssertGreaterThanOrEqual(rect.minY, fade)
            XCTAssertEqual(bottom - rect.maxY, 8, accuracy: 0.5)
        }
    }
}
