import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

@MainActor
final class NotchCapsuleButtonSingleImplementationTests: XCTestCase {
    private let sources = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Sources")

    func testOnlyTheSharedButtonDrawsACapsule() throws {
        let files = try XCTUnwrap(FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil))
        for case let file as URL in files where file.pathExtension == "swift" {
            let source = try String(contentsOf: file, encoding: .utf8)
            for name in ["NotchDrawerButton", "TeleprompterReturnPress"] {
                XCTAssertFalse(source.contains(name), "\(file.lastPathComponent) references \(name)")
            }
        }

        let capsuleFill = try NSRegularExpression(pattern: #"\bCapsule\s*\([^)]*\)\s*\.\s*fill\s*\("#)
        for name in ["BarView", "NotchHistoryDetail", "TeleprompterAView", "NotchSettingsDrawer"] {
            let source = try read(name)
            let matches = capsuleFill.matches(in: source, range: NSRange(source.startIndex..., in: source))
            if name == "NotchSettingsDrawer" {
                let owner = try XCTUnwrap(source.range(of: "struct NotchCapsuleButton: View"))
                let end = try XCTUnwrap(source.range(of: "extension NotchCapsuleButton"))
                XCTAssertEqual(matches.count, 1)
                for match in matches {
                    let index = try XCTUnwrap(Range(match.range, in: source)).lowerBound
                    XCTAssertTrue((owner.lowerBound..<end.lowerBound).contains(index))
                }
            } else {
                XCTAssertTrue(matches.isEmpty, "\(name) draws a second capsule")
            }
        }
    }

    func testCallSitesRetainAccessibilityContracts() throws {
        let history = try read("NotchHistoryDetail")
        XCTAssertTrue(history.contains(#""history-detail-\(action)""#))
        XCTAssertTrue(history.contains("accessibilityTitle: help, tooltip: reason ?? help"))
        XCTAssertTrue(history.contains(#".accessibilityHint(reason ?? "")"#))
        XCTAssertTrue(history.contains(".accessibilityIdentifier(Self.actionIdentifier(action))"))

        let reader = try read("TeleprompterAView")
        XCTAssertTrue(reader.contains(#".accessibilityIdentifier("teleprompter-return-to-reading")"#))
        XCTAssertTrue(reader.contains(#".accessibilityHint("Scroll the teleprompter back to the word being read")"#))
        XCTAssertTrue(reader.contains(#"tooltip: "Follow the voice again""#))

        let wing = try read("BarView")
        XCTAssertTrue(wing.contains(#"title: "Playback speed", palette: notchPalette"#))
        XCTAssertTrue(wing.contains(".accessibilityValue(speed)"))
        XCTAssertTrue(wing.contains("width: VoiceBarPresentation.readingSpeedChipWidth"))
        XCTAssertTrue(try read("VoiceBarApp", target: "VoiceBar").contains(
            "? VoiceBarPresentation.readingSpeedChipWidth : nil"
        ))
    }

    func testRegularCapsulesRenderAt24PointsAndSpeedFitsIts30By20PointSlot() throws {
        let palette = VoiceBarNotchContrastPalette.resolve(for: .dark)
        let detail = NotchHistoryDetail.dictation(RecentTranscriptionEntry(
            text: "Synthetic capsule fixture.", createdAt: Date(timeIntervalSinceReferenceDate: 1)
        ))
        let size = CGSize(width: 404, height: 120)
        #if COHERENCE_CAPSULE_BASELINE
        let drawerButton = NotchDrawerButton(title: "Cancel", palette: palette) {}
        #else
        let drawerButton = NotchCapsuleButton(title: "Cancel", palette: palette) {}
        #endif
        let drawer = CapsuleOffscreenHost(drawerButton, size: size, appearance: .darkAqua)
        let history = CapsuleOffscreenHost(
            NotchHistoryDetailView(detail: detail, palette: palette, actions: .inert, onBack: {}),
            size: size, appearance: .darkAqua
        )
        let reader = CapsuleOffscreenHost(TeleprompterReturnToReadingButton {}, size: size, appearance: .darkAqua)
        for (host, tooltip) in [(drawer, "Cancel"), (history, "Copy"), (reader, "Follow the voice again")] {
            let control = try XCTUnwrap(host.tooltipFrame(tooltip), tooltip)
            XCTAssertEqual(control.height, 24, accuracy: 0.01, tooltip)
        }

        var restingFrame: CGRect?
        for speed in VoiceState.playbackSpeeds {
            let host = CapsuleOffscreenHost.readingWing(speed: speed, appearance: .darkAqua)
            let frame = try XCTUnwrap(host.tooltipFrame("Playback speed"))
            XCTAssertEqual(frame.height, 20, accuracy: 0.01)
            XCTAssertEqual(frame.width, 30, accuracy: 0.01)
            if let restingFrame { XCTAssertEqual(frame, restingFrame, "Speed \(speed) moved the wing slot") }
            restingFrame = frame
        }
    }

    private func read(_ name: String, target: String = "VoiceBarUI") throws -> String {
        try String(contentsOf: sources.appendingPathComponent("\(target)/\(name).swift"), encoding: .utf8)
    }
}
