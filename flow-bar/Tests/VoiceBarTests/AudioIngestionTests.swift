@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

final class AudioIngestionTests: XCTestCase {
    func testFinalTranscriptionPreservesEveryWord() {
        var saved: [RecentTranscriptionEntry] = []
        let state = VoiceState(
            recentTranscriptionsLoader: { [] },
            recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] },
            recentTranscriptionEntriesSaver: { saved = $0 }
        )
        let words = "Use red, no, blue for the fi… final label"
        state.handleEvent(["type": "transcription", "text": words, "partial": false])

        XCTAssertEqual(state.transcript, words)
        XCTAssertEqual(saved.first?.text, words)
    }
}
