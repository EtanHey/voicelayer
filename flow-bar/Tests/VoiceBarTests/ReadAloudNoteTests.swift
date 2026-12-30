import AppKit
import SwiftUI
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// w112: the notes a failed Option+F5 read shows, from the real capture check to the drawn notch. A note that tells
/// you what to do needs more words than "try again", but not more room: it hangs over the page in full screen.
@MainActor
final class ReadAloudNoteTests: XCTestCase {
    private final class Router: BarCommandRouting {
        func handlePrimaryTap() {}
        func handleCancel() {}
        func handleStop() {}
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    private static let tryAgain = "Couldn't read the selection, try again"

    /// No saved dictation is read or written.
    private func makeState() -> VoiceState {
        let state = VoiceState(recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
                               recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in })
        state.isConnected = true
        state.sendCommand = { _ in }
        return state
    }

    /// Presses the key in an app that answers the check with `set`, or without VoiceBar's permission.
    private func press(_ state: VoiceState, set: AXError = .attributeUnsupported, trusted: Bool = true) {
        let app = SelectionFocusAX.AppIdentity(pid: 4242, startTime: 1)
        let ax = SelectionFocusAX(
            secureInputEnabled: { false }, trusted: { trusted }, queryFocus: { (.noValue, nil) },
            frontmostApp: { app }, isChromiumFamily: { _ in false }, setManualAccessibility: { _ in set }, sleep: { _ in })
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let capture = SpeakSelectionCapture(focusAX: ax, readAXSelection: { XCTFail("blocked"); return nil },
                                            pasteboard: board, postCopy: { XCTFail("no copy"); return false })
        let finished = expectation(description: "capture finished")
        state.selectionTextCaptureHandler = { completion in
            capture.capture { completion($0); finished.fulfill() }
        }
        state.speakSelection()
        wait(for: [finished], timeout: 3)
    }

    private func presentation(_ message: String) -> VoiceBarNotchPresentation {
        VoiceBarPresentation.notchPresentation(from: VoiceBarNotchOperationalInput(
            mode: .idle, confirmationText: message, statusText: message))
    }

    func testTheInstructionTakesNoMoreRoomThanTryAgainAndNoLineIsCut() throws {
        let old = presentation(Self.tryAgain)
        let oldNote = try XCTUnwrap(old.feedback)
        for trusted in [true, false] {
            let state = makeState()
            press(state, trusted: trusted)
            let message = try XCTUnwrap(state.confirmationText)
            XCTAssertNotEqual(message, Self.tryAgain)
            let new = presentation(message)
            let note = try XCTUnwrap(new.feedback, "a tab under the notch, never the wing")
            XCTAssertEqual(note.statusText, message)
            XCTAssertEqual(note.width, oldNote.width, message)
            XCTAssertEqual(note.height, oldNote.height, message)
            XCTAssertEqual(new.geometry.totalHeight, old.geometry.totalHeight, message)
            XCTAssertEqual(new.geometry.leadingWingWidth, old.geometry.leadingWingWidth, message)
            XCTAssertEqual(new.geometry.trailingWingWidth, old.geometry.trailingWingWidth, message)
            // One line for what happened, one for what to do; neither wraps.
            let lines = message.components(separatedBy: "\n")
            XCTAssertEqual(lines.count, 2, message)
            let column = VoiceBarNotchFeedback.messageWidth(note.width, opensHistory: false)
            for line in lines {
                XCTAssertEqual(VoiceBarNotchFeedback.textHeight(line, width: column),
                               VoiceBarNotchFeedback.textHeight("Go", width: column), line)
            }
            // The pill on a screen without a notch keeps both lines too.
            XCTAssertTrue(TwoLineStatusFeedback.contains(message), message)
        }
    }

    /// Two lines to read and act on stay up longer than a glance note, then leave on their own.
    func testTheInstructionStaysLongEnoughToRead() {
        let state = makeState()
        press(state)
        let instruction = state.confirmationText
        RunLoop.main.run(until: Date().addingTimeInterval(2.2))
        XCTAssertNotNil(instruction)
        XCTAssertEqual(state.confirmationText, instruction, "still up after 2.2 s")
        RunLoop.main.run(until: Date().addingTimeInterval(1.3))
        XCTAssertNil(state.confirmationText, "gone after 3.5 s")
    }

    func testWriteTheNotesWhenRequested() throws {
        guard let path = ProcessInfo.processInfo.environment["VOICEBAR_W112_SHOTS_DIR"], !path.isEmpty else {
            throw XCTSkip("Set VOICEBAR_W112_SHOTS_DIR to draw the read-aloud notes")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for (name, set, trusted) in [("app-refuses", AXError.attributeUnsupported, true),
                                     ("accessibility-off", .attributeUnsupported, false),
                                     ("may-pass", .cannotComplete, true)] {
            let state = makeState()
            state.isCollapsed = false
            press(state, set: set, trusted: trusted)
            let message = try XCTUnwrap(state.confirmationText)
            let shown = presentation(message)
            let size = VoiceBarPanelLayout.make(
                presentation: shown, canvasGeometry: VoiceBarNotchMorphCanvasLayout.resolve(for: shown).canvasGeometry
            ).panelSize
            let host = NSHostingView(rootView: BarView(
                state: state, commandRouter: Router(), onOpenSettings: {}, onOpenHistory: {}, includesPanelOutsets: true
            ).frame(width: size.width, height: size.height, alignment: .topLeading).background(Color(white: 0.6)))
            host.appearance = NSAppearance(named: .darkAqua)
            host.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
            window.orderBack(nil)
            defer {
                window.orderOut(nil)
                window.contentView = nil
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.5))
            XCTAssertEqual(state.confirmationText, message, "still up while it is drawn")
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                .write(to: directory.appendingPathComponent("note-\(name).png"), options: .atomic)
        }
    }
}
