import XCTest
@testable import VoiceBarUI

final class NotchDragBarParityTests: XCTestCase {
    func testReaderAndDrawerUseTheSameHandleBandHeight() {
        XCTAssertEqual(TeleprompterA.handleBandHeight, NotchHistoryMorph.handleBandHeight,
                       "the shared footer has the same geometry from the panel edge")
    }
}
