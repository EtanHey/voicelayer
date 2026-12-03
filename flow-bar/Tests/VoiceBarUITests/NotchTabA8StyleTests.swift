import AppKit
import SwiftUI
import XCTest

@testable import VoiceBarUI

/// QA 1203 (VB-2, VB-6): every notch tab row is one control with one look, the A8 capsule: a dark track with a thin
/// light rim, no dividers, and a lighter selected pill inset 2 pt. These read the real bar (no solid-pill override),
/// in key and non-key windows, from an offscreen bitmap.
@MainActor final class NotchTabA8StyleTests: XCTestCase {
    private var windows: [NSWindow] = []

    override func tearDown() {
        windows.forEach { $0.contentView = nil; $0.close() }
        windows.removeAll()
        super.tearDown()
    }

    private static let background = NSColor(white: 0.09, alpha: 1)
    private var historyTabs: [GlassTab] { SettingsHistoryScope.allCases.map { GlassTab(title: $0.title, spokenLabel: $0.title) } }
    private var rows: [(name: String, tabs: [GlassTab], metrics: GlassTabMetrics)] {
        [("History", historyTabs, NotchTabLayout.historyMetrics(width: 404)),
         ("Settings", NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388))]
    }

    /// The offscreen guard (HYG2) refuses any test window that claims key state, so key versus non-key reaches the bar
    /// the way SwiftUI hands it to views: `controlActiveState` and `appearsActive`. AppKit's own key-state drawing is
    /// covered by `testNotchRowsMountNoAppKitSegmentedBezel`: no AppKit control is left in the row to read it.

    private func host(_ tabs: [GlassTab], _ metrics: GlassTabMetrics, selection: Int, key: Bool) -> NSView {
        let track = metrics.trackFrame(tabs)
        let size = NSSize(width: track.width + 8, height: track.height + 8)
        let bar = NotchGlassTabBar(pager: GlassTabPager(count: tabs.count, selection: selection), tabs: tabs,
                                   accessibilityLabel: tabs[0].title, metrics: metrics,
                                   colors: .notch(.resolve(for: .dark)))
            .frame(width: track.width, height: track.height)
            .padding(4)
            .background(Color(nsColor: Self.background))
            .environment(\.colorScheme, .dark)
            .environment(\.controlActiveState, key ? .key : .inactive)
            .environment(\.appearsActive, key)
        let view = NSHostingView(rootView: bar)
        view.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        window.orderBack(nil)
        windows.append(window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        return view
    }

    private func bitmap(_ view: NSView) throws -> NSBitmapImageRep {
        try EtanQA0510Tests.fixedScaleBitmap(view, scale: 2)
    }

    /// Luminance at a point in bar coordinates (the bar sits 4 pt in from the capture's edge).
    private func luma(_ rep: NSBitmapImageRep, _ x: CGFloat, _ y: CGFloat) -> CGFloat {
        guard let c = rep.colorAt(x: Int((x + 4) * 2), y: Int((y + 4) * 2))?.usingColorSpace(.deviceRGB) else { return -1 }
        return 0.2126 * c.redComponent + 0.7152 * c.greenComponent + 0.0722 * c.blueComponent
    }

    /// The look must be drawn by the row itself: a capture that shows no track proves nothing about dividers or key
    /// state (AppKit's bezel and window-composited glass never reach an offscreen capture).
    private func assertDrawsTrack(_ rep: NSBitmapImageRep, _ row: (name: String, tabs: [GlassTab], metrics: GlassTabMetrics),
                                  unselected: Int, file: StaticString = #filePath, line: UInt = #line) {
        let base = luma(rep, row.metrics.trackFrame(row.tabs).midX, -2)
        let fill = luma(rep, row.metrics.slotFrames(row.tabs)[unselected].midX, 3)
        XCTAssertGreaterThan(fill - base, 0.02, "\(row.name): the capture shows the row's own track", file: file, line: line)
    }

    func testNotchRowsMountNoAppKitSegmentedBezel() throws {
        for row in rows {
            let view = host(row.tabs, row.metrics, selection: 0, key: false)
            XCTAssertNil(descendant(NSSegmentedControl.self, in: view),
                         "\(row.name): the row draws its own capsule; an AppKit bezel brings dividers and a key-state look")
        }
    }

    func testOneLookInKeyAndNonKeyWindows() throws {
        for row in rows {
            let key = try bitmap(host(row.tabs, row.metrics, selection: 1, key: true))
            let other = try bitmap(host(row.tabs, row.metrics, selection: 1, key: false))
            XCTAssertEqual(key.pixelsWide, other.pixelsWide)
            assertDrawsTrack(key, row, unselected: 0)
            var worst: CGFloat = 0
            for y in 0 ..< key.pixelsHigh {
                for x in 0 ..< key.pixelsWide {
                    guard let a = key.colorAt(x: x, y: y), let b = other.colorAt(x: x, y: y) else { continue }
                    worst = max(worst, abs(a.redComponent - b.redComponent), abs(a.greenComponent - b.greenComponent),
                                abs(a.blueComponent - b.blueComponent), abs(a.alphaComponent - b.alphaComponent))
                }
            }
            XCTAssertLessThanOrEqual(worst, 2.0 / 255, "\(row.name): key and non-key windows draw the same row")
        }
    }

    func testNoDividerBetweenUnselectedTabs() throws {
        for row in rows {
            let rep = try bitmap(host(row.tabs, row.metrics, selection: 0, key: false))
            let frames = row.metrics.slotFrames(row.tabs)
            let track = row.metrics.trackFrame(row.tabs)
            assertDrawsTrack(rep, row, unselected: 1)
            // Boundaries between two unselected slots, and the trailing edge of the last slot.
            var edges = (1 ..< frames.count - 1).map { frames[$0].maxX }
            edges.append(frames[frames.count - 1].maxX - 1)
            for edge in edges {
                for y in stride(from: track.midY - 5, through: track.midY + 5, by: 1) {
                    let line = luma(rep, edge, y)
                    let beside = min(luma(rep, edge - 2.5, y), luma(rep, edge + 2.5, y))
                    XCTAssertLessThan(line - beside, 0.03,
                                      "\(row.name): a divider at x \(edge), y \(y) (\(line) vs \(beside))")
                }
            }
        }
    }

    func testSelectedPillIsInsetTwoPointsFromTheDrawnTrack() throws {
        for row in rows {
            for selection in [0, row.tabs.count - 1] {
                let rep = try bitmap(host(row.tabs, row.metrics, selection: selection, key: false))
                let track = row.metrics.trackFrame(row.tabs)
                let slot = row.metrics.slotFrames(row.tabs)[selection]
                let base = luma(rep, track.midX, -2)  // the background above the bar
                let trackFill = luma(rep, row.metrics.slotFrames(row.tabs)[selection == 0 ? 1 : 0].midX, 3)
                XCTAssertGreaterThan(trackFill - base, 0.02, "\(row.name): the track reads against the surface")

                // Down the pill's centre column, within 4 pt of each edge (the centred label never reaches there):
                // the track's rim, the track, then the pill (lighter than the track) 2 pt in from the outside edge.
                let x = slot.midX
                func pillEdge(_ ys: StrideTo<CGFloat>) -> CGFloat? {
                    ys.first { luma(rep, x, $0) - trackFill > 0.05 }
                }
                let top = pillEdge(stride(from: 0.5, to: 4, by: 0.5))
                let bottom = pillEdge(stride(from: track.maxY - 1, to: track.maxY - 4, by: -0.5))
                XCTAssertEqual(try XCTUnwrap(top, "\(row.name): no pill above centre"), 2, accuracy: 0.75,
                               "\(row.name) \(selection): top inset")
                XCTAssertEqual(track.maxY - (try XCTUnwrap(bottom, "\(row.name): no pill below centre")) - 0.5, 2,
                               accuracy: 0.75, "\(row.name) \(selection): bottom inset")
                // Along the middle row, from the outside end inwards.
                let ys = track.midY
                let ends = selection == 0 ? Array(stride(from: CGFloat(0.5), to: slot.midX, by: 0.5))
                    : Array(stride(from: track.maxX - 1, to: slot.midX, by: -0.5))
                let side = ends.first { luma(rep, $0, ys) - trackFill > 0.05 }
                let inset = selection == 0 ? try XCTUnwrap(side) : track.maxX - (try XCTUnwrap(side)) - 0.5
                XCTAssertEqual(inset, 2, accuracy: 0.75, "\(row.name) \(selection): side inset")
            }
        }
    }

    /// VB-6: History's sub-row takes the A8 text metrics (11 pt in a 22 pt capsule) and has equal room above and below
    /// inside the Settings drawer: from the Settings capsule's bottom edge to its top, and from its bottom to the list.
    func testHistorySubRowUsesA8MetricsWithEqualSpaceAboveAndBelow() {
        let history = NotchTabLayout.historyMetrics(width: 404)
        XCTAssertEqual(history.fontSize, 11, "A8 label size")
        XCTAssertEqual(history.trackHeight, 22, "A8 capsule height")
        let settings = NotchTabLayout.metrics(width: 388)
        let selectorPad = (NotchHistoryPresentation.categorySelectorHeight - history.trackHeight) / 2
        let above = (NotchSettingsDrawerPresentation.tabBarHeight - settings.trackHeight) / 2
            + NotchHistoryMorph.listTopInset + selectorPad
        let below = selectorPad + NotchHistoryPresentation.categorySelectorGap
        XCTAssertEqual(above, below, accuracy: 0.01, "space above the sub-row equals the space below it")
    }

    /// Writes the rows, key and non-key, as PNGs for a before/after sheet. Runs only with
    /// `VOICEBAR_TABS_A8_RENDER_DIR` set to an existing directory; fixture labels only.
    func testRenderRowsForReview() throws {
        guard let dir = ProcessInfo.processInfo.environment["VOICEBAR_TABS_A8_RENDER_DIR"], !dir.isEmpty else {
            throw XCTSkip("set VOICEBAR_TABS_A8_RENDER_DIR to write the review renders")
        }
        for row in rows {
            for key in [true, false] {
                let rep = try bitmap(host(row.tabs, row.metrics, selection: row.tabs.count - 1, key: key))
                let data = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                try data.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(row.name)-\(key ? "key" : "nonkey").png"))
            }
        }
    }

    private func descendant<View: NSView>(_ type: View.Type, in root: NSView) -> View? {
        if let match = root as? View { return match }
        for subview in root.subviews {
            if let match = descendant(type, in: subview) { return match }
        }
        return nil
    }
}
