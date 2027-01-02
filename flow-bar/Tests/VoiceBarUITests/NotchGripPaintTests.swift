import AppKit
import OffscreenTestSupport
import SwiftUI
@testable import VoiceBarUI
import XCTest

@MainActor final class NotchGripPaintTests: XCTestCase {
    /// Render the production handle, its capsule and the production rows modifier inside the shell's exact height.
    /// This is component pixel proof; the installed/native-glass full drawer remains a separate acceptance surface.
    static func render(
        progress: CGFloat, rows: CGFloat, light: Bool, hidesResizeTarget: Bool = false,
        reduceMotion: Bool = false
    ) throws -> (CGRect, NSBitmapImageRep, CGFloat, CGFloat) {
        let restoreReduceMotion = ReduceMotionOverride.pin(reduceMotion)
        defer { restoreReduceMotion() }
        let open = VoiceBarNotchContract.geometry(for: .history)
        let fade = NotchHistoryMorph.listTopInset + NotchHistoryMorph.listHeight(rows: rows)
        let height = fade + NotchHistoryMorph.handleBandHeight
        let morph = VoiceBarNotchHistoryMorphInput(progress: NotchHistoryMorph.rubberBand(1 + progress * 0.3),
            closed: VoiceBarNotchContract.geometry(for: .hoverLauncher), open: open, openLowerSurfaceHeight: height)
        let bottom = morph.geometry(at: morph.progress).lowerSurfaceHeight
        var observed: CGRect?
        NotchPullHintProbe.rectObserver = { observed = $0 }
        defer { NotchPullHintProbe.rectObserver = nil }
        let content = VStack(spacing: 0) {
            Color.blue.frame(height: fade)
            Spacer(minLength: 0)
            NotchDragBar(
                tooltip: "Drag to resize", onDrag: { _ in }, onEnd: { _ in },
                settingsHint: NotchSettingsPullHint(
                    ink: light ? .black : .white, progress: progress, bottomClearance: (bottom - height) / 2
                ),
                isResizable: !hidesResizeTarget && progress < 1
            ) { EmptyView() }
        }
        .frame(width: 420, height: bottom, alignment: .top)
        .modifier(NotchHistoryRowsMorph(progress: morph.progress, keepsPointer: true))
        .clipped()
        .environment(\.voiceBarNotchAppearance, light ? .light : .dark)
        .background(light ? Color.white : Color.black)
        let host = NSHostingView(rootView: content)
        host.frame = CGRect(x: 0, y: 0, width: 420, height: bottom)
        let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        VLOrderTestWindow(window)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        // Each fixture mounts a fixed progress value. No hover or spring runs here.
        // Wait for the production frame probe, then take the same single bitmap.
        waitForHostedLayout(host, "Grip at \(progress)", timeout: .milliseconds(300)) { observed }
        let bitmap = try EtanQA0510Tests.fixedScaleBitmap(host)
        return (try XCTUnwrap(observed, "the actual capsule must report its laid-out frame"), bitmap, fade, bottom)
    }

    private func footerPixels(progress: CGFloat, hidesResizeTarget: Bool = false,
                              reduceMotion: Bool = false) throws -> [CGFloat] {
        let (_, bitmap, _, _) = try Self.render(progress: progress, rows: 6, light: false,
            hidesResizeTarget: hidesResizeTarget, reduceMotion: reduceMotion)
        let center = bitmap.pixelsWide / 2
        return try ((bitmap.pixelsHigh - 52)..<bitmap.pixelsHigh).flatMap { y in
            try ((center - 70)..<(center + 70)).map { x in
                try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB)).redComponent
            }
        }
    }

    func testHalfPullHasNoSeparateGripInkUnderThePrompt() throws {
        for reduceMotion in [false, true] {
            let withResize = try footerPixels(progress: 0.5, reduceMotion: reduceMotion)
            let withoutResize = try footerPixels(progress: 0.5, hidesResizeTarget: true, reduceMotion: reduceMotion)
            XCTAssertGreaterThan(withoutResize.max() ?? 0, 0.08, "the handoff must paint at halfway")
            let difference = try XCTUnwrap(zip(withResize, withoutResize).map { abs($0 - $1) }.max())
            XCTAssertLessThan(difference, 0.04, "the resize target must not add another painted bar to the halfway capsule")
        }
    }

    func testCrossingAndReversingAtArmDoesNotBlink() throws {
        for reduceMotion in [false, true] {
            var previous: [CGFloat]?
            for progress: CGFloat in [0.999, 1, 0.999, 1] {
                let pixels = try footerPixels(progress: progress, reduceMotion: reduceMotion)
                XCTAssertGreaterThan(pixels.max() ?? 0, 0.2, "the footer must keep visible ink")
                if let previous {
                    let difference = try XCTUnwrap(zip(pixels, previous).map { abs($0 - $1) }.max())
                    XCTAssertLessThan(difference, 0.12, "pixels should stay continuous across arm in either direction")
                }
                previous = pixels
            }
        }
    }

    func testActualCapsulePixelsStayInsideTheFooterAndClearEveryRow() throws {
        for light in [false, true] {
            for rows: CGFloat in [6, 8] {
                for p: CGFloat in [0, 0.5, 1] {
                    let (rect, bitmap, fade, bottom) = try Self.render(progress: p, rows: rows, light: light)
                    XCTAssertGreaterThanOrEqual(rect.minY, fade)
                    XCTAssertLessThanOrEqual(rect.maxY, bottom)
                    XCTAssertEqual(rect.midX, 210, accuracy: 0.5)
                    XCTAssertEqual(bottom - rect.maxY, (bottom - fade - NotchDragBarMetrics.bandHeight) / 2, accuracy: 0.5)
                    var ink: CGRect = .null
                    for y in Int(ceil(fade * 2))..<bitmap.pixelsHigh {
                        for x in 0..<bitmap.pixelsWide {
                            guard let c = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                            let grey = abs(c.redComponent - c.greenComponent) < 0.03 && abs(c.greenComponent - c.blueComponent) < 0.03
                            let differs = light ? c.redComponent < 0.97 : c.redComponent > 0.03
                            if grey && differs { ink = ink.union(CGRect(x: CGFloat(x)/2, y: CGFloat(y)/2, width: 0.5, height: 0.5)) }
                        }
                    }
                    XCTAssertFalse(ink.isNull, "the real capsule must paint, not just have a geometry frame")
                    XCTAssertEqual(ink.midY, rect.midY, accuracy: 1)
                    XCTAssertEqual(ink.midX, 210, accuracy: 1)
                    if p == 0 {
                        XCTAssertEqual(ink.width, NotchDragBarMetrics.size.width, accuracy: 1)
                        XCTAssertEqual(ink.height, NotchDragBarMetrics.size.height, accuracy: 1)
                    } else if p == 1 {
                        XCTAssertGreaterThan(ink.height, NotchDragBarMetrics.size.height)
                    }
                    if let base = ProcessInfo.processInfo.environment["R1_GRIP_SHOTS"] {
                        let directory = URL(fileURLWithPath: base); try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                        let name = "grip-\(rows)-\(p)-\(light ? "light" : "dark").png"
                        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: directory.appendingPathComponent(name))
                    }
                }
            }
        }
    }

    func testTheProductionGripHoverBrightensItsInk() throws {
        func ink(_ hovered: Bool) throws -> Double {
            let host = NSHostingView(rootView: NotchDragBar<EmptyView>.ink(appearance: .dark, hovered: hovered)
                .frame(width: 100, height: 30).background(Color.black))
            host.frame = CGRect(x: 0, y: 0, width: 100, height: 30); host.layoutSubtreeIfNeeded()
            let rep = try EtanQA0510Tests.fixedScaleBitmap(host)
            return try XCTUnwrap(rep.colorAt(x: 100, y: 30)?.usingColorSpace(.sRGB)).redComponent
        }
        XCTAssertGreaterThan(try ink(true), try ink(false) + 0.05, "the real grip uses its hover opacity")
    }
}
