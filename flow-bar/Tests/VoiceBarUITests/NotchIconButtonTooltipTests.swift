import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// Reported 2026-11-02: several notch controls lacked discoverable native tooltips.
/// Every button in the notch and its
/// History dropdown, in every state, must carry an accessibility label AND a native tooltip registered over the
/// button itself. Buttons are enumerated from the real accessibility tree of the mounted `BarView`, not from a
/// hand-kept list, so a new button without a tooltip fails here.
@MainActor
final class NotchIconButtonTooltipTests: XCTestCase {
    private final class Router: BarCommandRouting {
        func handlePrimaryTap() {}
        func handleCancel() {}
        func handleStop() {}
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    private func state(_ configure: (VoiceState) -> Void) -> VoiceState {
        let state = VoiceState(recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
                               recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
                               transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
                               keepsExpandedInDevState: true)
        state.isConnected = true
        state.isCollapsed = false
        state.sendCommand = { _ in }
        configure(state)
        return state
    }

    private struct Mounted {
        /// SwiftUI key-view proxies and the individual hit areas of native segmented controls.
        /// AppKit exposes the selector as a single control; its segments own separate tooltips.
        let controls: [CGRect]
        /// Diagnostics: the hosting chain of each control, for a failure message.
        var paths: [String] = []
        let tooltips: [(text: String, frame: CGRect)]
        let historySegmentTooltips: [String: String]
    }

    private func mount(_ view: BarView) throws -> Mounted {
        let host = PillHostingView(rootView: view.environment(\.colorScheme, .dark))
        host.frame = NSRect(x: 0, y: 0, width: 760, height: 620)
        let panel = FloatingPillPanel(content: host)
        defer { panel.close() }
        panel.setFrameOrigin(NSPoint(x: -100_000, y: -100_000))
        panel.orderBack(nil)
        XCTAssertTrue(panel.allowsToolTipsWhenApplicationIsInactive, "VoiceBar is usually not the active app")
        RunLoop.main.run(until: Date().addingTimeInterval(0.8))
        host.layoutSubtreeIfNeeded()
        var controls: [CGRect] = []
        var paths: [String] = []
        var tooltips: [(String, CGRect)] = []
        var historySegmentTooltips: [String: String] = [:]
        func walk(_ view: NSView) {
            let frame = view.convert(view.bounds, to: nil)
            if String(describing: type(of: view)).contains("KeyViewProxy"), !view.isHiddenOrHasHiddenAncestor,
               frame.width > 0, frame.height > 0 {
                controls.append(frame)
                paths.append(sequence(first: view, next: \.superview).prefix(6)
                    .map { String(String(describing: type(of: $0)).prefix(60)) }.joined(separator: " < "))
            }
            if let text = view.toolTip, !text.isEmpty {
                tooltips.append((text, frame))
            }
            if let control = view as? GlassTabSegmentedControl, !control.isHiddenOrHasHiddenAncestor {
                let isHistory = control.accessibilityLabel() == NotchHistoryPresentation.categorySelectorLabel
                for (index, bounds) in control.segmentFrames().enumerated() {
                    let segmentFrame = control.convert(bounds, to: nil)
                    if control.isEnabled {
                        controls.append(segmentFrame)
                        paths.append("GlassTabSegmentedControl[\(index)]")
                    }
                    if let text = control.toolTip(forSegment: index), !text.isEmpty {
                        tooltips.append((text, segmentFrame))
                        if isHistory, let label = control.label(forSegment: index) {
                            historySegmentTooltips[label] = text
                        }
                    }
                }
            }
            view.subviews.forEach(walk)
        }
        walk(host)
        return Mounted(controls: controls, paths: paths, tooltips: tooltips,
                       historySegmentTooltips: historySegmentTooltips)
    }

    /// Every icon control has a native tooltip over it; `textButtons` controls are labelled by their own visible
    /// text and need none.
    private func assertEveryControlHasATooltip(_ name: String, _ mounted: Mounted, expecting expected: [String],
                                               textButtons: Int = 0, outsideKeyLoop: Set<String> = [],
                                               file: StaticString = #filePath,
                                               line: UInt = #line) {
        let texts = mounted.tooltips.map(\.text)
        for label in expected {
            XCTAssertTrue(texts.contains(label), "\(name): no tooltip \"\(label)\"; found \(texts)", file: file, line: line)
        }
        let bare = mounted.controls.filter { control in
            !mounted.tooltips.contains { control.insetBy(dx: -1, dy: -1).contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }
        }
        XCTAssertEqual(bare.count, textButtons,
                       "\(name): tooltips at \(mounted.tooltips.map { "\($0.text)@\($0.frame)" }); controls without a tooltip at \(bare.map { frame in "\(frame) \(mounted.controls.firstIndex(of: frame).map { mounted.paths[$0] } ?? "")" }); tooltips \(texts)", file: file, line: line)
        let controlTooltips = expected.filter { !outsideKeyLoop.contains($0) }
        XCTAssertGreaterThanOrEqual(mounted.controls.count, controlTooltips.count, name, file: file, line: line)
        // Disabled controls and pointer-only grips can have tooltips outside the key loop.
        for tip in mounted.tooltips where !outsideKeyLoop.contains(tip.text) {
            XCTAssertTrue(mounted.controls.contains { $0.insetBy(dx: -1, dy: -1).contains(CGPoint(x: tip.frame.midX, y: tip.frame.midY)) },
                          "\(name): tooltip \(tip.text) is not over a control", file: file, line: line)
        }
    }

    private let rows = [
        RecentTranscriptionEntry(text: "Synthetic first row for the tooltip test.", recordingPath: "/synthetic/a.wav",
                                 createdAt: Date().addingTimeInterval(-60)),
        RecentTranscriptionEntry(text: "Another synthetic row.", recordingPath: "/synthetic/b.wav",
                                 createdAt: Date().addingTimeInterval(-7200)),
        RecentTranscriptionEntry(text: NotchIconButtonTooltipTests.longRow, recordingPath: "/synthetic/c.wav",
                                 createdAt: Date().addingTimeInterval(-9000)),
    ]
    private static let longRow = "A synthetic dictation long enough that its one line cannot show every word in the notch."

    private func bar(_ state: VoiceState) -> BarView {
        BarView(state: state, commandRouter: Router(), onOpenSettings: {}, onOpenHistory: {})
    }

    func testIdleLauncherButtons() throws {
        let s = state { $0.isHovering = true }
        assertEveryControlHasATooltip("idle", try mount(bar(s)),
                                     // 2.3 U2: the mic's tooltip names its shortcut (3-wings mock); the chevron joins it.
                                     expecting: ["Start dictation (F5)", "Choose microphone", "History", "Settings"])
    }

    /// The dropdown open: the wing buttons keep their tooltips and every row action (Copy, Paste,
    /// Transcribe again) has one too (R0856-09).
    func testHistoryDropdownButtons() throws {
        let s = state { state in
            state.isHovering = true
            state.recentTranscriptionEntries = rows
        }
        let mounted = try mount(bar(s).presentingHistoryForTesting().forcingHistoryHover(0))
        // A row opens via its text. A clipped label uses the full text as its tooltip.
        // The resize grip has a native accessibility slider and accepts pointer input without a tab stop.
        assertEveryControlHasATooltip("history", mounted, expecting: [
            // 2.3 U2 (mic tooltip + chevron) × U4 (row actions, the long row's clipped-text tooltip).
            "Start dictation (F5)", "Choose microphone", "Close history", "Settings",
            "Copy", "Paste into the app you were using", "Re-transcribe", Self.longRow,
            // Lane H: the category selector's three segments.
            "What you dictated", "Your answers to spoken questions", "Text read aloud to you",
            "Drag to resize",
        ], textButtons: 2, outsideKeyLoop: ["Drag to resize"])
        XCTAssertEqual(mounted.historySegmentTooltips, [
            "Dictations": "What you dictated",
            "Ask": "Your answers to spoken questions",
            "Narration": "Text read aloud to you",
        ])
    }

    func testRecordingButtons() throws {
        let s = state { $0.handleEvent(["type": "state", "state": "recording"]) }
        assertEveryControlHasATooltip("recording", try mount(bar(s)),
                                     expecting: ["Stop recording", "Cancel recording"])
    }

    /// Recording pause: a PTT take gets Pause beside Stop, with its own hit area clear of Stop and ✕.
    func testPTTRecordingPauseButtonHasItsOwnHitArea() throws {
        let s = state { $0.handleEvent(["type": "state", "state": "recording", "mode": "ptt", "capture_id": 4]) }
        let mounted = try mount(bar(s))
        assertEveryControlHasATooltip("recording ptt", mounted,
                                     expecting: ["Stop recording", "Mute microphone", "Cancel recording"])
        func frame(_ text: String) throws -> CGRect {
            let tip = try XCTUnwrap(mounted.tooltips.first { $0.text == text }, text)
            return try XCTUnwrap(mounted.controls.first { $0.insetBy(dx: -1, dy: -1).contains(CGPoint(x: tip.frame.midX, y: tip.frame.midY)) }, text)
        }
        let stop = try frame("Stop recording"), pause = try frame("Mute microphone"), cancel = try frame("Cancel recording")
        XCTAssertFalse(pause.intersects(stop), "Pause \(pause) overlaps Stop \(stop)")
        XCTAssertFalse(pause.intersects(cancel), "Pause \(pause) overlaps Cancel \(cancel)")
        XCTAssertEqual(abs(pause.midX - stop.midX) < abs(cancel.midX - stop.midX), true, "Pause sits next to Stop")

        s.setRecordingPaused(true)
        assertEveryControlHasATooltip("recording ptt paused", try mount(bar(s)),
                                     expecting: ["Stop recording", "Unmute microphone", "Cancel recording"])
    }

    func testTranscribingAndErrorButtons() throws {
        let transcribing = state { $0.handleEvent(["type": "state", "state": "transcribing"]) }
        assertEveryControlHasATooltip("transcribing", try mount(bar(transcribing)),
                                     // c9-P: the right wing is the rippling meter (no controls); the microphone
                                     // control stays on the left (0510 N9).
                                     expecting: ["Choose microphone", "History", "Settings"])
        let transcribingTips = try mount(bar(transcribing)).tooltips.map(\.text)
        XCTAssertTrue(transcribingTips.contains("History"), "transcribing exposes History navigation")
        XCTAssertTrue(transcribingTips.contains("Settings"), "transcribing exposes Settings navigation")
        let error = state { $0.handleEvent(["type": "error", "message": "Synthetic diagnostic for the tooltip test."]) }
        assertEveryControlHasATooltip("error", try mount(bar(error)),
                                     expecting: ["Synthetic diagnostic for the tooltip test.", "Dismiss error",
                                                 VoiceBarNotchFeedback.historyActionTitle])
    }

    func testSpeakingButtons() throws {
        let s = state {
            $0.handleEvent(["type": "state", "state": "speaking", "text": "Synthetic teleprompter text.",
                            "playback_id": "tooltips", "generation": 1])
        }
        // U5: each Teleprompter A word is a text-labelled "Jump to:" button, not an icon-only control.
        // T1/T6 (Etan QA 2026-11-09): speed, Back, Pause, Forward beside each other; nothing is queued, so Back and
        // Forward are disabled.
        assertEveryControlHasATooltip("speaking", try mount(bar(s)),
                                     expecting: ["Stop speaking", "Drag to show more or fewer lines", "Playback speed",
                                                 "Previous read", "Pause narration", "Next read"],
                                     textButtons: 3, outsideKeyLoop: ["Previous read", "Next read"])
    }
}
