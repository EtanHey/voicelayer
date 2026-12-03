import AppKit
import SwiftUI
import XCTest

@testable import VoiceBarUI

/// QA 1203 (VB-2, VB-6): every notch tab row is one control with one look, the A8 capsule: a dark track with a thin
/// light rim, no dividers, and a lighter selected pill inset 2 pt. These read the real bar (no solid-pill override),
/// in key and non-key windows, from an offscreen bitmap.
@MainActor final class TabStripReferenceRenderTests: XCTestCase {
    private var windows: [NSWindow] = []

    override func tearDown() {
        windows.forEach { $0.contentView = nil; $0.close() }
        windows.removeAll()
        super.tearDown()
    }

    private var historyTabs: [GlassTab] { SettingsHistoryScope.allCases.map { GlassTab(title: $0.title, spokenLabel: $0.title) } }
    private typealias Row = (name: String, tabs: [GlassTab], metrics: GlassTabMetrics)
    private var rows: [Row] {
        [("History", historyTabs, GlassTabMetrics.reference),
         ("Settings", NotchSettingsDrawer.glassTabs, GlassTabMetrics.reference),
         ("Window-History", historyTabs, GlassTabMetrics.reference)]
    }

    /// The offscreen guard (HYG2) refuses any test window that claims key state, so key versus non-key reaches the bar
    /// the way SwiftUI hands it to views: `controlActiveState` and `appearsActive`. AppKit's own key-state drawing is
    /// covered by `testNotchRowsMountNoAppKitSegmentedBezel`: no AppKit control is left in the row to read it.

    private func host(_ row: Row, selection: Int, key: Bool, dark: Bool = true, state: String = "rest",
                      frames: (([GlassTabFramesKey.Part: CGRect]) -> Void)? = nil) -> NSView {
        let track = row.metrics.trackFrame(row.tabs)
        let size = NSSize(width: track.width + 8, height: track.height + 8)
        let pager = GlassTabPager(count: row.tabs.count, selection: selection)
        if state == "mid-swipe" { pager.present(0.5) }
        let slot = row.metrics.slotFrames(row.tabs)[selection]
        let down = CGPoint(x: slot.midX, y: slot.midY)
        let press = (state == "pressed" || state == "reduce-motion")
            ? GlassTabPress.begin(at: down, pager: pager, tabs: row.tabs, metrics: row.metrics, time: 0)
            : nil
        let palette = VoiceBarNotchContrastPalette.resolve(for: dark ? .dark : .light)
        let control = row.name == "Window-History"
            ? AnyView(GlassTabBar(pager: pager, tabs: row.tabs, accessibilityLabel: "History scope",
                                 metrics: GlassTabMetrics.reference, handlesKeyboard: true))
            : AnyView(NotchGlassTabBar(pager: pager, tabs: row.tabs, accessibilityLabel: row.name,
                                      colors: .notch(palette), style: .notch(palette)))
        let bar = control
            .frame(width: track.width, height: track.height)
            .padding(4)
            .background(Color(nsColor: NSColor(white: dark ? 0.09 : 0.90, alpha: 1)))
            .environment(\.colorScheme, dark ? .dark : .light)
            .environment(\.controlActiveState, key ? .key : .inactive)
            .environment(\.appearsActive, key)
            .environment(\.accessibilityReduceMotion, state == "reduce-motion")
            .environment(\.glassTabPreviewPress, press)
            .environment(\.glassTabFrameAudit, frames != nil)
            .onPreferenceChange(GlassTabFramesKey.self) { frames?($0) }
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
        for row in rows where row.name != "Window-History" {
            let view = host(row, selection: 0, key: false)
            XCTAssertNil(descendant(NSSegmentedControl.self, in: view),
                         "\(row.name): the row draws its own capsule; an AppKit bezel brings dividers and a key-state look")
        }
    }

    func testOneLookInKeyAndNonKeyWindows() throws {
        for row in rows where row.name != "Window-History" {
            let key = try bitmap(host(row, selection: 1, key: true))
            let other = try bitmap(host(row, selection: 1, key: false))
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
            let rep = try bitmap(host(row, selection: 0, key: false))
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
                let rep = try bitmap(host(row, selection: selection, key: false))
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

    func testRenderedTrackAndLabelGeometryUsesReferenceMetrics() throws {
        let metrics = GlassTabMetrics.reference
        XCTAssertEqual(metrics.titleFont.pointSize, 11)
        XCTAssertEqual(metrics.titleFont, NSFont.systemFont(ofSize: 11, weight: .regular))
        XCTAssertEqual(metrics.trackRadius, 10)
        XCTAssertEqual(metrics.pillRadius, 8)
        XCTAssertEqual(NotchSettingsDrawerPresentation.tabBarHeight, 46)
        XCTAssertEqual(NotchHistoryPresentation.categorySelectorHeight + NotchHistoryPresentation.categorySelectorGap, 32)
        for row in rows {
            var frames: [GlassTabFramesKey.Part: CGRect] = [:]
            let rep = try bitmap(host(row, selection: 1, key: false, dark: false) { frames = $0 })
            let track = try XCTUnwrap(frames[.container(row.name == "Window-History" ? "History scope" : row.name)])
            let first = try XCTUnwrap(frames[.label(row.tabs[0].title)])
            let last = try XCTUnwrap(frames[.label(row.tabs[row.tabs.count - 1].title)])
            let leading = first.minX - track.minX
            let trailing = track.maxX - last.maxX
            XCTAssertEqual(track.height, 20, accuracy: 0.5, row.name)
            XCTAssertEqual(leading, trailing, accuracy: 0.5, row.name)
            XCTAssertEqual(leading, 12.5, accuracy: 0.5, row.name)
            let slots = metrics.slotFrames(row.tabs)
            XCTAssertEqual(slots[1].height, 16)
            let fillY = track.height / 2
            XCTAssertGreaterThan(luma(rep, slots[1].minX + 5, fillY),
                                 luma(rep, slots[0].minX + 5, fillY), row.name)
        }
    }

    /// Writes the candidate renders at 2× for comparison with main and the committed BrainBar references.
    func testRenderRowsForReview() throws {
        guard let dir = ProcessInfo.processInfo.environment["VOICEBAR_TABS_COHERENCE_RENDER_DIR"], !dir.isEmpty else {
            throw XCTSkip("set VOICEBAR_TABS_COHERENCE_RENDER_DIR to write the review renders")
        }
        let output = URL(fileURLWithPath: dir, isDirectory: true)
        for row in rows {
            for dark in [true, false] {
                for key in [true, false] {
                    let states = ["rest", "hover", "pressed", "mid-swipe", "reduce-motion"]
                        .map { (name: $0, selection: 0) }
                        + row.tabs.indices.map { (name: "selected-\($0)", selection: $0) }
                    for state in states {
                        let rep = try bitmap(host(row, selection: state.selection, key: key, dark: dark, state: state.name))
                        let data = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                        let name = "\(row.name)-\(dark ? "dark" : "light")-\(key ? "key" : "nonkey")-\(state.name).png"
                        try data.write(to: output.appendingPathComponent(name))
                        windows.last?.contentView = nil
                        windows.last?.close()
                        windows.removeLast()
                    }
                }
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
