import AppKit
import OffscreenTestSupport
import SwiftUI
import XCTest

@testable import VoiceBarUI

/// #1950 uses a window-less render for selected-label contrast. The compositor can omit a selected label in an
/// offscreen window even when the same control draws it window-less.
@MainActor final class TabStripReferenceRenderTests: XCTestCase {
    private struct Strip {
        let name: String
        let tabs: [GlassTab]
        let keyboard: Bool
    }

    private var strips: [Strip] {
        let history = SettingsHistoryScopeTabs.tabs
        return [
            Strip(name: "settings-drawer", tabs: NotchSettingsDrawer.glassTabs, keyboard: false),
            Strip(name: "history-drawer", tabs: history, keyboard: false),
            Strip(name: "settings-drawer-history", tabs: history, keyboard: false),
            Strip(name: "settings-window-history", tabs: history, keyboard: true),
        ]
    }

    private let canvas = CGSize(width: 390, height: 56)

    func testSelectedSegmentLabelContrastsInBothAppearances() throws {
        for strip in strips {
            let labels = strip.tabs.map(\.title)
            let twin = GlassTabSegmentedControl(labels: labels)
            twin.configure(labels: labels, selected: 0, accessibilityLabel: strip.name,
                           controlSize: .small, capsule: .automatic)
            let size = twin.intrinsicContentSize
            XCTAssertGreaterThan(size.width, 0)
            XCTAssertLessThan(size.width, canvas.width - 16)
            XCTAssertLessThanOrEqual(size.height, 24, strip.name)
            for dark in [false, true] {
                let host = host(strip, selection: 0, dark: dark)
                let image = try EtanQA0510Tests.fixedScaleBitmap(host, scale: 2)
                let first: (CGFloat, CGFloat) = strip.tabs.count == 5 ? (0.065, 0.10) : (0.08, 0.18)
                let box = CGRect(x: 8 + size.width * first.0, y: 8 + size.height * 0.30,
                                 width: size.width * first.1, height: size.height * 0.4)
                XCTAssertGreaterThanOrEqual(Self.inkPixels(in: image, box: box), 6,
                    "\(strip.name), dark=\(dark): no contrasting selected-label pixels")
            }
        }
    }

    func testIntrinsicWidthTracksLabelsWithoutLayingOutTheShownControl() {
        let bar = GlassTabSegmentedControl(labels: ["A", "B", "C"])
        bar.configure(labels: ["A", "B", "C"], selected: 0, accessibilityLabel: "Tabs",
                      controlSize: .small, capsule: .automatic)
        let short = bar.intrinsicContentSize.width
        bar.configure(labels: ["Overview", "All scheduled backups", "Jobs"], selected: 1,
                      accessibilityLabel: "Tabs", controlSize: .small, capsule: .automatic)
        let long = bar.intrinsicContentSize.width
        XCTAssertGreaterThan(short, 0)
        XCTAssertGreaterThan(long, short)
        XCTAssertEqual(bar.selectedSegment, 1)
        bar.layoutSubtreeIfNeeded()
        #if DEBUG
        XCTAssertEqual(bar.laidOutIntrinsicWidthForTesting, long, accuracy: 0.5)
        #endif
    }

    // This explicitly exercises the compositor-limited non-key fixture in addition to the reference's window-less one.
    func testRenderRowsForReview() throws {
        guard let path = ProcessInfo.processInfo.environment["VOICEBAR_TABS_COHERENCE_RENDER_DIR"] else {
            throw XCTSkip("Set VOICEBAR_TABS_COHERENCE_RENDER_DIR to write the native control renders")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        for strip in strips {
            for dark in [false, true] {
                let mode = dark ? "dark" : "light"
                for selection in strip.tabs.indices {
                    let root = host(strip, selection: selection, dark: dark)
                    try write(root, as: "\(strip.name)-\(mode)-selected-\(selection)", in: directory)
                    let window = NSWindow(contentRect: root.frame, styleMask: .borderless, backing: .buffered, defer: false)
                    window.isReleasedWhenClosed = false
                    window.appearance = root.appearance
                    window.contentView = root
                    defer { window.contentView = nil; window.close() }
                    VLOrderTestWindow(window)
                    XCTAssertFalse(window.isKeyWindow)
                    layout(root)
                    try write(root, as: "\(strip.name)-\(mode)-nonkey-selected-\(selection)", in: directory)
                }
                for progress in [0.25, 0.50, 0.75] {
                    let root = host(strip, selection: 0, dark: dark, progress: progress)
                    try write(root, as: "\(strip.name)-\(mode)-swipe-\(Int(progress * 100))", in: directory)
                }
                try write(host(strip, selection: 1, dark: dark, reduceMotion: true),
                          as: "\(strip.name)-\(mode)-reduce-motion", in: directory)
            }
        }
    }

    private func host(_ strip: Strip, selection: Int, dark: Bool, progress: Double? = nil,
                      reduceMotion: Bool = false) -> NSHostingView<AnyView> {
        let pager = GlassTabPager(count: strip.tabs.count, selection: selection)
        if let progress {
            pager.grab(at: 1)
            pager.drag(by: progress, at: 1.01)
        }
        let root = GlassTabBar(pager: pager, tabs: strip.tabs, accessibilityLabel: strip.name,
                               handlesKeyboard: strip.keyboard)
            .padding(8)
            .frame(width: canvas.width, height: canvas.height, alignment: .topLeading)
            .background(Color(nsColor: .windowBackgroundColor))
            .environment(\.colorScheme, dark ? .dark : .light)
            .environment(\.accessibilityReduceMotion, reduceMotion)
        let view = NSHostingView(rootView: AnyView(root))
        view.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        view.frame = CGRect(origin: .zero, size: canvas)
        layout(view)
        return view
    }

    private func layout(_ view: NSView) {
        view.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.06))
        view.layoutSubtreeIfNeeded()
    }

    private func write(_ view: NSView, as name: String, in directory: URL) throws {
        let bitmap = try EtanQA0510Tests.fixedScaleBitmap(view, scale: 2)
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: directory.appendingPathComponent("\(name).png"))
    }

    private static func inkPixels(in bitmap: NSBitmapImageRep, box: CGRect) -> Int {
        let scale = CGFloat(bitmap.pixelsWide) / bitmap.size.width
        var luma: [CGFloat] = []
        for y in Int(box.minY * scale)..<Int(box.maxY * scale) {
            for x in Int(box.minX * scale)..<Int(box.maxX * scale) {
                guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) else { continue }
                luma.append(0.2126 * color.redComponent + 0.7152 * color.greenComponent + 0.0722 * color.blueComponent)
            }
        }
        guard !luma.isEmpty else { return 0 }
        let median = luma.sorted()[luma.count / 2]
        return luma.filter { abs($0 - median) > 0.2 }.count
    }
}
