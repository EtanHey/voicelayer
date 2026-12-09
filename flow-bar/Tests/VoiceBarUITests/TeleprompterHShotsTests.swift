import AppKit
import OffscreenTestSupport
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// Same two-chunk socket fixture on main and H. The synthetic successor opens with
/// 940 ms of silence, then speaks "Set" at the fixed 1,100 ms capture instant.
@MainActor
final class TeleprompterHShotsTests: XCTestCase {
    func testSecondChunkHighlightAndOptionalSnapshots() throws {
        let environment = ProcessInfo.processInfo.environment
        let baseline = environment["VOICEBAR_H_SHOTS_BASELINE"] == "1"
        var now: TimeInterval = 100
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            playbackAmplitudeClock: { now }, keepsExpandedInDevState: false
        )
        state.isConnected = true
        state.isCollapsed = false
        let first = "The studio is ready."
        let second = "Set the clock for rehearsal."
        let document = "\(first) \(second)"
        state.handleEvent([
            "type": "state", "state": "speaking", "text": "Preparing speech…", "utteranceId": "h-read",
            "long_read": ["id": "h-read", "chunk_index": 0, "chunk_count": 2, "chunk_start_ms": 0,
                          "preparing": true, "text": document, "chunk_word_starts": [0, 4]],
        ])
        state.handleEvent([
            "type": "state", "state": "speaking", "text": first, "utteranceId": "h-read",
            "playback_id": "h-first", "generation": 1, "playback_offset_ms": 0,
            "duration_ms": 4840, "chunk_duration_ms": 3000,
            "long_read": ["id": "h-read", "chunk_index": 0, "chunk_count": 2, "chunk_start_ms": 0],
        ])
        now = 103.030 // Both versions receive the successor 30 ms after its first sample.
        state.handleEvent([
            "type": "state", "state": "speaking", "text": second, "utteranceId": "h-read",
            "playback_id": "h-second", "generation": 1, "playback_offset_ms": 3000,
            "duration_ms": 4840, "chunk_duration_ms": 1840, "playback_clock_origin_uptime_ms": 100_000,
            "long_read": ["id": "h-read", "chunk_index": 1, "chunk_count": 2, "chunk_start_ms": 3000],
            "initial_timing": ["type": "subtitle", "words": [], "estimated_start_ms": 940,
                               "estimated_duration_ms": 1840],
        ])
        now = 104.100

        let text = try XCTUnwrap(state.teleprompterText)
        XCTAssertEqual(text, document)
        let boundaries = state.teleprompterWordBoundaries
        let elapsed = state.playbackElapsedMilliseconds()
        let desktopWidth = Int(VoiceBarNotchContract.material.teleprompterTextWidth) + 36
        for (name, width) in [("desktop", desktopWidth), ("390", 390)] {
            let column = CGFloat(width - 36)
            let model = TeleprompterAModelCache().model(
                text: text, boundaries: boundaries, blocks: state.teleprompterDisplayBlocks,
                complete: state.teleprompterHasCompleteDisplay, column: column
            )
            let focus = try XCTUnwrap(model.focusWord(table: state.speechWords, clock: elapsed))
            let word = model.words[focus]
            XCTAssertEqual(word.text, baseline ? "clock" : "Set")
            XCTAssertEqual(word.offsetMs, baseline ? 3736 : 3940)
            XCTAssertEqual(elapsed, baseline ? 4070 : 4100)
            print("H snapshot \(name): clock=\(elapsed) ms word=\(word.text) onset=\(word.offsetMs ?? -1) ms")
            guard let output = environment["VOICEBAR_H_SHOTS_DIR"], !output.isEmpty else { continue }
            let directory = URL(fileURLWithPath: output, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let view = TeleprompterAView(
                text: text, wordBoundaries: boundaries, displayBlocks: state.teleprompterDisplayBlocks,
                hasCompleteDisplay: state.teleprompterHasCompleteDisplay, speechWords: state.speechWords,
                isPaused: true, columnWidth: column, playbackElapsedMilliseconds: { elapsed }
            )
            for (scheme, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                try render(view, appearance: appearance, to: directory.appendingPathComponent("\(name)-\(scheme).png"))
            }
        }
    }

    private func render(_ view: TeleprompterAView, appearance: NSAppearance.Name, to url: URL) throws {
        let dark = appearance == .darkAqua
        let size = CGSize(width: view.columnWidth + 36, height: TeleprompterA.bodyHeight(lines: view.visibleLines) + 44)
        let backdrop = dark ? Color.black : Color(red: 0.86, green: 0.88, blue: 0.92)
        let host = NSHostingView(rootView: view.padding(18)
            .frame(width: size.width, height: size.height, alignment: .top)
            .background(RoundedRectangle(cornerRadius: 24).fill(backdrop))
            .environment(\.voiceBarNotchAppearance, dark ? .dark : .light)
            .transaction { $0.disablesAnimations = true })
        host.appearance = NSAppearance(named: appearance)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.appearance = host.appearance
        window.backgroundColor = dark ? NSColor(white: 0.18, alpha: 1) : .white
        window.contentView = host
        VLOrderTestWindow(window)
        defer { window.orderOut(nil); window.contentView = nil }
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: url)
    }
}
