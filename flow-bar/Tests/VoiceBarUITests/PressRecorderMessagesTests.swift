import AppKit
import OffscreenTestSupport
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// What the notch says when a recording VoiceBar makes itself does not become text. Each message must be readable at
/// once beside its Open History button: no scrolling, nothing cut off.
@MainActor
final class PressRecorderMessagesTests: XCTestCase {
    private final class NoopRouter: BarCommandRouting {
        func handlePrimaryTap() {}
        func handleCancel() {}
        func handleStop() {}
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    /// `PressCaptureTests` and `src/__tests__/voicebar-recorder.test.ts` check when each one is shown.
    private static let messages = [
        "still-saving": "Not recording. Your last recording is still being saved. Try again in a moment.",
        "kept": "Not transcribed. Audio saved. Re-transcribe it from History.",
        "microphone-closed": "The microphone did not open. Nothing was recorded. Try again.",
        "no-answer": "Recording failed: the microphone did not answer in time. Try again.",
        "no-sound": "Recording failed: the microphone gave no sound. Check the microphone.",
        "no-sound-yet": "Recording failed: no sound arrived yet. Try again.",
        "not-there": "Recording failed: VoiceBar no longer has it. Check History, then try again.",
        "not-sent": "Recording failed: VoiceBar did not send it. Check History, then try again.",
    ]

    func testEveryMessageFitsBesideOpenHistoryWithoutScrolling() throws {
        for core: CGFloat in [185, 200, 280] {
            for (name, text) in Self.messages {
                let presentation = VoiceBarPresentation.notchPresentation(
                    from: .init(mode: .error, statusText: text, coreWidth: core))
                let feedback = try XCTUnwrap(presentation.feedback, name)
                XCTAssertEqual(feedback.statusText, text, "the whole message is shown")
                XCTAssertTrue(feedback.statusOpensHistory)
                let column = VoiceBarNotchFeedback.messageWidth(feedback.width, opensHistory: true)
                XCTAssertLessThanOrEqual(VoiceBarNotchFeedback.textHeight(text, width: column),
                                         VoiceBarNotchFeedback.maximumTextHeight, "\(name) scrolls at \(core)")
            }
        }
    }

    /// Opt-in pictures from the real BarView in a window that is never on screen. `VOICEBAR_MESSAGE_SHOTS_TEXTS`, a JSON
    /// object of name to text, draws other texts, such as the ones a change replaces; an empty one draws the bar without a
    /// message.
    func testWriteMessageShotsWhenRequested() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let path = environment["VOICEBAR_MESSAGE_SHOTS_DIR"], !path.isEmpty else {
            throw XCTSkip("Set VOICEBAR_MESSAGE_SHOTS_DIR to write the recording message pictures")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var messages = Self.messages
        if let file = environment["VOICEBAR_MESSAGE_SHOTS_TEXTS"], !file.isEmpty {
            messages = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: URL(fileURLWithPath: file)))
        }
        for (name, text) in messages {
            for light in [true, false] {
                let picture = try picture(of: text, light: light)
                try picture.write(to: directory.appendingPathComponent("\(name)-\(light ? "light" : "dark").png"))
            }
        }
    }

    private func picture(of text: String, light: Bool) throws -> Data {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
            keepsExpandedInDevState: false
        )
        state.isConnected = true
        state.isCollapsed = false
        if !text.isEmpty { state.handleEvent(["type": "error", "message": text]) }
        XCTAssertEqual(state.errorMessage ?? "", text)
        let appearance = NSAppearance(named: light ? .aqua : .darkAqua)
        let bar = BarView(state: state, commandRouter: NoopRouter(), onOpenSettings: {}, onOpenHistory: {},
                          includesPanelOutsets: true).fixedSize(horizontal: false, vertical: true)
        let size = CGSize(width: 540, height: 150)
        let host = NSHostingView(rootView: ZStack(alignment: .top) {
            light ? Color(red: 0.88, green: 0.89, blue: 0.91) : Color(red: 0.16, green: 0.17, blue: 0.19)
            bar
        }.frame(width: size.width, height: size.height, alignment: .top)
            .environment(\.colorScheme, light ? .light : .dark)
            .environment(\.visualRenderTime, 0))
        host.frame = NSRect(origin: .zero, size: size)
        host.appearance = appearance
        let panel = NSPanel(contentRect: host.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
                            defer: false)
        panel.isReleasedWhenClosed = false
        panel.appearance = appearance
        panel.contentView = host
        XCTAssertTrue(VLOffscreenPolicyInstalled())
        VLOrderTestWindow(panel)
        defer { panel.contentView = nil; panel.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.8)) // The shell settles after its morph.
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(size.width * 2), pixelsHigh: Int(size.height * 2),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        bitmap.size = size
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
    }
}
