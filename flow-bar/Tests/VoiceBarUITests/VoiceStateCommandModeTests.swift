import AppKit
@testable import VoiceBarUI
import XCTest

final class VoiceStateCommandModeTests: XCTestCase {
    @MainActor
    func testUnknownCommandModeEventLeavesTextAndClipboardUnchanged() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.clearContents()
        XCTAssertTrue(board.setString("original clipboard", forType: .string))
        let changeCount = board.changeCount
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            pasteboard: board
        )
        state.transcript = "original text"
        state.isCollapsed = true
        state.pasteHandler = { _ in XCTFail("Unexpected paste"); return false }

        // Drain setup notifications before observing the event.
        let ready = expectation(description: "initial layout settled")
        DispatchQueue.main.async { ready.fulfill() }
        wait(for: [ready], timeout: 1)
        state.onPanelLayoutChange = { XCTFail("Unexpected layout change") }

        for type in ["unknown", "command_mode"] {
            state.handleEvent([
                "type": type, "phase": "applying", "operation": "replace_selection",
                "replacement_text": "sample",
            ])
            XCTAssertEqual(state.transcript, "original text")
            XCTAssertEqual(board.changeCount, changeCount)
            XCTAssertEqual(board.string(forType: .string), "original clipboard")
            XCTAssertTrue(state.isCollapsed)
            XCTAssertNil(state.confirmationText)
        }
        let settled = expectation(description: "event layout settled")
        DispatchQueue.main.async { settled.fulfill() }
        wait(for: [settled], timeout: 1)
    }

    func testClipMarkerEventsAreStoredForThePillAndPanel() {
        let state = VoiceState()

        state.handleEvent([
            "type": "clip_marker",
            "marker_id": "clip-22",
            "label": "Action item",
            "source": "command",
            "status": "marked",
        ])

        XCTAssertEqual(state.activeClipMarker?.id, "clip-22")
        XCTAssertEqual(state.activeClipMarker?.label, "Action item")
        XCTAssertEqual(state.activeClipMarker?.source, "command")
    }

    func testClipMarkerEventRequestsPanelLayoutRefresh() {
        assertVoiceStateEventTriggersPanelLayoutRefresh([
            "type": "clip_marker",
            "marker_id": "clip-22",
            "label": "Action item",
            "source": "command",
            "status": "marked",
        ])
    }
}

extension XCTestCase {
    func assertVoiceStateEventTriggersPanelLayoutRefresh(
        _ event: [String: Any],
        state: VoiceState = VoiceState(),
        timeout: TimeInterval = 1
    ) {
        let layoutChanged = expectation(description: "panel layout refreshed")
        layoutChanged.assertForOverFulfill = false
        state.onPanelLayoutChange = {
            layoutChanged.fulfill()
        }

        state.handleEvent(event)

        wait(for: [layoutChanged], timeout: timeout)
    }
}
