import AppKit
import QuartzCore
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// go-1126 vl-swipe: one tab behaviour for both notch tab rows (docs/tab-swipe.md). The pill's frame follows the
/// pager's progress, a release picks its tab from position plus projected velocity, a click runs the same spring from
/// where the pill is drawn, no slot changes width with the selection, the selection reaches the app only at rest, and
/// no page is rebuilt while the pages move.
@MainActor
final class NotchTabMotionTests: XCTestCase {
    private var windows: [NSWindow] = []
    private let frame = 1.0 / 120
    private var restoreAccessibility: (() -> Void)?

    override func setUp() {
        super.setUp()
        MainActor.assumeIsolated {
            // Offscreen SwiftUI builds its accessibility tree only for an AX client (NotchHistoryCategoriesTests).
            let app = NSApplication.shared
            let setter = NSSelectorFromString("setAccessibilityEnhancedUserInterface:")
            guard app.responds(to: setter) else { return }
            let was = app.value(forKey: "accessibilityEnhancedUserInterface") as? Bool ?? false
            typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
            let set = unsafeBitCast(app.method(for: setter), to: Setter.self)
            set(app, setter, true)
            restoreAccessibility = { set(app, setter, was) }
        }
    }

    override func tearDown() {
        MainActor.assumeIsolated {
            restoreAccessibility?()
            restoreAccessibility = nil
            for window in windows {
                window.isReleasedWhenClosed = false
                window.orderOut(nil)
                window.close()
            }
            windows.removeAll()
        }
        super.tearDown()
    }

    private var historyTabs: [GlassTab] { SettingsHistoryScope.allCases.map { GlassTab(title: $0.title, spokenLabel: $0.title) } }

    private func historyMetrics(width: CGFloat = 404) -> GlassTabMetrics {
        NotchTabLayout.historyMetrics(width: width)
    }

    func testBothRowsHaveEqualInsetsAndConcentricCornersDuringSwipe() throws {
        for (tabs, metrics) in [(historyTabs, historyMetrics()),
                                (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388))] {
            let track = metrics.trackFrame(tabs)
            let first = metrics.pillFrame(tabs, progress: 0)
            let last = metrics.pillFrame(tabs, progress: Double(tabs.count - 1))
            let midSwipe = metrics.pillFrame(tabs, progress: 0.5)
            let inset = midSwipe.minY - track.minY
            XCTAssertGreaterThan(inset, 0, "the highlight is inset from the outside edge")
            XCTAssertEqual(track.maxY - midSwipe.maxY, inset, accuracy: 0.01, "bottom inset")
            XCTAssertEqual(first.minX - track.minX, inset, accuracy: 0.01, "leading inset")
            XCTAssertEqual(track.maxX - last.maxX, inset, accuracy: 0.01, "trailing inset")
            XCTAssertEqual(metrics.pillRadius, metrics.trackRadius - inset, accuracy: 0.01,
                           "the highlight's corner follows the outer corner")

            if #available(macOS 26.0, *) {
                let bar = NotchGlassTabBar(
                    pager: GlassTabPager(count: tabs.count), tabs: tabs, accessibilityLabel: "Tabs",
                    metrics: metrics, colors: .notch(.resolve(for: .dark))
                )
                let host = hostView(bar, size: track.size)
                let control = try XCTUnwrap(descendant(NSSegmentedControl.self, in: host))
                let bounds = control.convert(control.bounds, to: host)
                XCTAssertEqual(bounds.minX, host.bounds.minX, accuracy: 1)
                XCTAssertEqual(host.bounds.maxX, bounds.maxX, accuracy: 1)
                XCTAssertEqual(control.borderShape, .capsule)
                XCTAssertEqual(bounds.midY, host.bounds.midY, accuracy: 1)
                XCTAssertEqual(control.segmentCount, tabs.count)
                for index in tabs.indices {
                    XCTAssertTrue(control.label(forSegment: index)?.isEmpty ?? true)
                    XCTAssertNil(control.image(forSegment: index))
                    let width = metrics.fillsWidth ? track.width / CGFloat(tabs.count) : metrics.slotWidths(tabs)[index]
                    let endPadding = !metrics.fillsWidth && (index == 0 || index == tabs.count - 1) ? inset : 0
                    XCTAssertEqual(control.width(forSegment: index), width + endPadding, accuracy: 0.01)
                }
            }
        }
    }

    func testHistoryPillsFitLabelsAndReturnSpaceToTheList() {
        let metrics = historyMetrics()
        for (index, tab) in historyTabs.enumerated() {
            let slot = metrics.slotFrames(historyTabs)[index]
            let pill = metrics.pillFrame(historyTabs, progress: Double(index))
            XCTAssertEqual(pill.midX, slot.midX, accuracy: 0.01)
            XCTAssertEqual(pill.width, metrics.labelWidth(tab) + 12, accuracy: 0.5, tab.title)
        }
        let historyPill = historyMetrics().pillFrame(historyTabs, progress: 0)
        XCTAssertTrue((22...28).contains(historyPill.height))
        XCTAssertLessThanOrEqual(NotchHistoryPresentation.categorySelectorHeight, 28)
        XCTAssertEqual(NotchTabLayout.metrics(width: 388).pillFrame(NotchSettingsDrawer.glassTabs, progress: 0).height, 38)
    }

    func testMountedNativeSettingsDrawsEveryInlineGlyphAtTheRequestedSize() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("Liquid Glass requires macOS 26") }
        let tabs = NotchSettingsDrawer.glassTabs
        let pager = GlassTabPager(count: tabs.count)
        var frames: [GlassTabFramesKey.Part: CGRect] = [:]

        func bar(symbolSize: CGFloat) -> some View {
            var metrics = NotchTabLayout.metrics(width: 388)
            metrics.symbolSize = symbolSize
            return NotchGlassTabBar(pager: pager, tabs: tabs, accessibilityLabel: "Tabs",
                                   metrics: metrics, colors: .notch(.resolve(for: .dark)))
                .environment(\.glassTabFrameAudit, true)
                .onPreferenceChange(GlassTabFramesKey.self) { frames = $0 }
        }

        let root = AnyView(bar(symbolSize: 13))
        let host = try XCTUnwrap(hostView(root, size: NSSize(width: 388, height: 42)) as? NSHostingView<AnyView>)
        let before = frames
        host.rootView = AnyView(bar(symbolSize: 9))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        render(host)

        for tab in tabs {
            let id = GlassTabFramesKey.Part.glyph(tab.title)
            let earlier = try XCTUnwrap(before[id])
            let updated = try XCTUnwrap(frames[id])
            XCTAssertLessThan(updated.height, earlier.height, tab.title)
            XCTAssertEqual(updated.midY, earlier.midY, accuracy: 1, tab.title)
        }
    }

    func testBothMountedRowsFollowFirstPixelAndHalfTabPressDrag() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("Liquid Glass requires macOS 26") }
        for (tabs, metrics) in [(historyTabs, historyMetrics()),
                                (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388))] {
            let pager = GlassTabPager(count: tabs.count)
            pager.isLive = { true }
            var drawn: [GlassTabSelectionPaint] = []
            let host = hostGlassRow(tabs, metrics: metrics, pager: pager) { drawn = $0 }
            let window = try XCTUnwrap(host.window)
            let a = metrics.pillFrame(tabs, progress: 0)
            let b = metrics.pillFrame(tabs, progress: 1)
            let halfway = (b.midX - a.midX) / 2
            let start = host.convert(NSPoint(x: a.midX, y: host.bounds.midY), to: nil)
            let nativeControl = try XCTUnwrap(descendant(NSSegmentedControl.self, in: host))
            XCTAssertEqual(nativeControl.selectedSegment, -1)
            let hit = window.contentView?.hitTest(start)
            let entersNativeTracking = hit === nativeControl || hit?.isDescendant(of: nativeControl) == true
            // A native control starts a modal mouse loop. Leave its input undispatched in that
            // case so the same fractional-position checks can report the regression.
            if entersNativeTracking {
                print("Momentary AppKit control receives the press for \(tabs[0].title)")
            } else {
                sendMouse(.leftMouseDown, at: start, in: window)
            }
            XCTAssertEqual(pager.phase, .tracking, "button-down takes hold without changing position")
            XCTAssertEqual(pager.progress, 0)
            for distance in [CGFloat(1), halfway] {
                if !entersNativeTracking {
                    sendMouse(.leftMouseDragged, at: NSPoint(x: start.x + distance, y: start.y), in: window)
                }
                render(host)
                let expected = metrics.progress(forPillCentre: a.midX + distance, tabs)
                XCTAssertEqual(pager.progress, expected, accuracy: 0.001, "the page moves on this event")
                XCTAssertEqual(drawn.count, 1)
                if let selection = drawn.first {
                    XCTAssertEqual(selection.frame.midX,
                                   a.midX + distance, accuracy: 1, "the drawn pill follows this event")
                }
            }
            if !entersNativeTracking {
                sendMouse(.leftMouseUp, at: NSPoint(x: start.x + halfway, y: start.y), in: window)
            }
            XCTAssertNotEqual(pager.phase, .tracking)
        }
    }

    func testBothMountedRowsKeepShortPointerWobblesAsClicks() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("Liquid Glass requires macOS 26") }
        for (tabs, metrics, index) in [(historyTabs, historyMetrics(), 1),
                                       (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388), 2)] {
            let pager = GlassTabPager(count: tabs.count, selection: index)
            pager.isLive = { true }
            let host = hostGlassRow(tabs, metrics: metrics, pager: pager) { _ in }
            let window = try XCTUnwrap(host.window)
            let pill = metrics.pillFrame(tabs, progress: Double(index))
            let start = host.convert(NSPoint(x: pill.midX, y: host.bounds.midY), to: nil)
            for wobble in [CGFloat(1), 2] {
                pager.jump(to: index)
                render(host)
                let time = CACurrentMediaTime()
                let end = NSPoint(x: start.x + wobble, y: start.y)
                sendMouse(.leftMouseDown, at: start, in: window, timestamp: time)
                sendMouse(.leftMouseDragged, at: end, in: window, timestamp: time + 0.008)
                XCTAssertGreaterThan(pager.progress, Double(index), "\(tabs[index].title) follows a \(wobble) pt move")
                sendMouse(.leftMouseUp, at: end, in: window, timestamp: time + 0.060)
                XCTAssertEqual(pager.selection, index, "\(tabs[index].title) keeps a \(wobble) pt wobble as a click")
                XCTAssertEqual(pager.velocity, 0, "a click starts its spring without the wobble's velocity")
            }
        }
    }

    func testBothMountedRowsRestorePageClicksAfterDragReturnsToStart() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("Liquid Glass requires macOS 26") }
        for (tabs, metrics, index) in [(historyTabs, historyMetrics(), 1),
                                       (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388), 2)] {
            let pager = GlassTabPager(count: tabs.count, selection: index)
            pager.isLive = { true }
            let track = metrics.trackFrame(tabs)
            let pageHeight: CGFloat = 64
            var clicks = 0
            let view = VStack(spacing: 0) {
                NotchGlassTabBar(pager: pager, tabs: tabs, accessibilityLabel: tabs[index].title,
                                 metrics: metrics, colors: .notch(.resolve(for: .dark)))
                NotchTabPage(pager: pager, index: index, stride: track.width,
                             content: Button { clicks += 1 } label: {
                                 Text("Page control").frame(width: 96, height: 36)
                             }.buttonStyle(.plain).accessibilityIdentifier("return-drag-page-control"))
                    .frame(width: track.width, height: pageHeight)
            }
            let host = hostView(view, size: NSSize(width: track.width, height: track.height + pageHeight))
            let window = try XCTUnwrap(host.window)
            let pill = metrics.pillFrame(tabs, progress: Double(index))
            let bezel = try XCTUnwrap(descendant(NSSegmentedControl.self, in: host))
            let start = bezel.convert(NSPoint(x: pill.midX, y: bezel.bounds.midY), to: nil)
            let frame = try XCTUnwrap(element("return-drag-page-control", in: host)).frame
            let control = window.convertPoint(fromScreen: NSPoint(x: frame.midX, y: frame.midY))
            click(at: control, in: window)
            XCTAssertEqual(clicks, 1, "\(tabs[index].title) page control works before a drag")

            for displacements in [[CGFloat(1), 0], [4, 8, 4, 0]] {
                let previous = clicks
                let time = CACurrentMediaTime()
                sendMouse(.leftMouseDown, at: start, in: window, timestamp: time)
                for (step, dx) in displacements.enumerated() {
                    let point = NSPoint(x: start.x + dx, y: start.y)
                    sendMouse(.leftMouseDragged, at: point, in: window, timestamp: time + Double(step + 1) * 0.008)
                    RunLoop.main.run(until: Date().addingTimeInterval(0.02))
                    render(host)
                }
                XCTAssertEqual(pager.progress, Double(index))
                XCTAssertEqual(pager.phase, .tracking)
                sendMouse(.leftMouseUp, at: start, in: window,
                          timestamp: time + (displacements.count == 2 ? 0.060 : 0.360))
                XCTAssertEqual(pager.phase, .resting)
                RunLoop.main.run(until: Date().addingTimeInterval(0.05))
                render(host)
                click(at: control, in: window)
                XCTAssertEqual(clicks, previous + 1,
                               "\(tabs[index].title) page receives the click after \(displacements) pt return")
            }
        }
    }

    func testBothMountedRowsKeepOffCentreGrabDisplacement() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("Liquid Glass requires macOS 26") }
        for (tabs, metrics, index) in [(historyTabs, historyMetrics(), 1),
                                       (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388), 2)] {
            let pager = GlassTabPager(count: tabs.count, selection: index)
            pager.isLive = { true }
            var drawn: [GlassTabSelectionPaint] = []
            let host = hostGlassRow(tabs, metrics: metrics, pager: pager) { drawn = $0 }
            let window = try XCTUnwrap(host.window)
            let pill = metrics.pillFrame(tabs, progress: Double(index))
            for (edgeX, direction) in [(pill.minX + 2, CGFloat(-1)), (pill.maxX - 2, CGFloat(1))] {
                pager.jump(to: index)
                render(host)
                let start = host.convert(NSPoint(x: edgeX, y: host.bounds.midY), to: nil)
                var position = start
                sendMouse(.leftMouseDown, at: start, in: window)
                render(host)
                var centre = try XCTUnwrap(drawn.first).frame.midX
                XCTAssertEqual(centre, pill.midX, accuracy: 1, "mouse-down keeps the presented centre")
                var maxError: CGFloat = 0
                for delta in [CGFloat(1), 2, 4] {
                    position.x += direction * delta
                    sendMouse(.leftMouseDragged, at: position, in: window)
                    render(host)
                    let next = try XCTUnwrap(drawn.first).frame.midX
                    XCTAssertEqual(next - centre, direction * delta, accuracy: 1,
                                   "\(tabs[index].title), \(direction < 0 ? "leading" : "trailing") grab, pointer moved \(delta) pt")
                    maxError = max(maxError, abs(next - centre - direction * delta))
                    centre = next
                }
                let edge = direction < 0 ? "leading" : "trailing"
                print("Off-centre \(tabs[index].title) \(edge) grab, largest frame travel error: \(maxError) pt")
                sendMouse(.leftMouseUp, at: position, in: window)
            }
        }
    }

    func testBothMountedRowsKeepOneGlassSelectionAcrossDragAndSettle() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("Liquid Glass requires macOS 26") }
        // This proves the full-motion lift. GitHub's hosted runner has Reduce Motion ON, where the held lens keeps its
        // resting profile by design, so pin the setting this test proves (see ReduceMotionOverride).
        let restoreReduceMotion = ReduceMotionOverride.pin(false)
        defer { restoreReduceMotion() }
        for (tabs, metrics) in [(historyTabs, historyMetrics()),
                                (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388))] {
            let pager = GlassTabPager(count: tabs.count)
            pager.isLive = { true }
            var drawn: [GlassTabSelectionPaint] = []
            let host = hostGlassRow(tabs, metrics: metrics, pager: pager) { drawn = $0 }
            let control = try XCTUnwrap(descendant(NSSegmentedControl.self, in: host))
            let bezel = control.convert(control.bounds, to: host)
            let base = metrics.pillFrame(tabs, progress: 0)
            let window = try XCTUnwrap(host.window)
            let start = host.convert(NSPoint(x: base.midX, y: host.bounds.midY), to: nil)

            func inspect(at progress: Double, lifted: Bool = false, stage: String) throws {
                XCTAssertTrue(descendant(NSSegmentedControl.self, in: host) === control, stage)
                XCTAssertEqual(control.selectedSegment, -1, "native track cannot paint a second selection: \(stage)")
                XCTAssertEqual(drawn.count, 1, stage)
                guard let pill = drawn.first else { return }
                XCTAssertEqual(pill.material, .clear.tint(.white.opacity(0.14)).interactive(), stage)
                let frame = metrics.pillFrame(tabs, progress: progress)
                XCTAssertEqual(pill.frame.midX, frame.midX, accuracy: 1, stage)
                XCTAssertEqual(pill.frame.midY, host.bounds.midY, accuracy: 1, stage)
                XCTAssertEqual(pill.radius, pill.frame.height / 2, accuracy: 1, stage)
                if lifted {
                    XCTAssertGreaterThan(pill.frame.height, bezel.height, "lens spills over the bezel: \(stage)")
                } else {
                    XCTAssertEqual(pill.frame.minY - bezel.minY, metrics.inset, accuracy: 1, stage)
                    XCTAssertEqual(bezel.maxY - pill.frame.maxY, metrics.inset, accuracy: 1, stage)
                    XCTAssertEqual(pill.frame.width, frame.width, accuracy: 1, stage)
                    XCTAssertEqual(pill.radius, bezel.height / 2 - metrics.inset, accuracy: 1, stage)
                    if progress == 0 {
                        XCTAssertEqual(pill.frame.minX - bezel.minX, metrics.inset, accuracy: 1, "leading inset")
                    }
                    if progress == Double(tabs.count - 1) {
                        XCTAssertEqual(bezel.maxX - pill.frame.maxX, metrics.inset, accuracy: 1, "trailing inset")
                    }
                }
            }

            try inspect(at: 0, stage: "rest")
            pager.grab(at: 1)
            pager.drag(to: 0.5, at: 1.05)
            render(host)
            try inspect(at: 0.5, stage: "two-finger motion keeps the resting profile")
            pager.release(at: 1.2)
            render(host)
            try inspect(at: 0.5, stage: "first settle frame")
            pager.jump(to: 0)
            render(host)
            try inspect(at: 0, stage: "rest after swipe")
            guard control.selectedSegment == -1 else { continue }

            sendMouse(.leftMouseDown, at: start, in: window)
            render(host)
            try inspect(at: 0, stage: "first press frame")
            RunLoop.main.run(until: Date().addingTimeInterval(0.16))
            render(host)
            try inspect(at: 0, lifted: true, stage: "held")
            sendMouse(.leftMouseDragged, at: NSPoint(x: start.x + 12, y: start.y), in: window)
            render(host)
            try inspect(at: pager.progress, lifted: true, stage: "press-drag")
            let beforeRelease = try XCTUnwrap(drawn.first)
            sendMouse(.leftMouseUp, at: NSPoint(x: start.x + 12, y: start.y), in: window)
            render(host)
            let afterRelease = try XCTUnwrap(drawn.first)
            XCTAssertEqual(afterRelease.frame.height, beforeRelease.frame.height, accuracy: 1, "lens begins a morph")
            XCTAssertEqual(afterRelease.radius, beforeRelease.radius, accuracy: 1, "release begins at the presented radius")
            for step in 1...120 { pager.tick(at: CACurrentMediaTime() + Double(step) * frame) }
            RunLoop.main.run(until: Date().addingTimeInterval(0.16))
            render(host)
            try inspect(at: pager.progress, stage: "rest after press-drag")
            pager.jump(to: tabs.count - 1)
            render(host)
            try inspect(at: Double(tabs.count - 1), stage: "last tab at rest")
        }
    }

    @available(macOS 26.0, *)
    private func hostGlassRow(_ tabs: [GlassTab], metrics: GlassTabMetrics, pager: GlassTabPager,
                              paint: @escaping ([GlassTabSelectionPaint]) -> Void) -> NSView {
        let track = metrics.trackFrame(tabs)
        let bar = NotchGlassTabBar(pager: pager, tabs: tabs, accessibilityLabel: tabs[0].title,
                                 metrics: metrics, colors: .notch(.resolve(for: .dark)))
            .environment(\.colorScheme, .dark)
            .environment(\.glassTabFrameAudit, true)
            .onPreferenceChange(GlassTabSelectionPaintKey.self, perform: paint)
        return hostView(bar.frame(width: track.width, height: track.height + 24),
                        size: NSSize(width: track.width, height: track.height + 24))
    }

    // MARK: Spec 4: fixed slots

    func testSlotWidthsAreFixedAndNeverDependOnTheSelection() throws {
        let history = historyMetrics()
        XCTAssertEqual(history.slotWidths(historyTabs), historyTabs.map { history.labelWidth($0) + 2 * history.padding })
        XCTAssertLessThan(history.trackFrame(historyTabs).width, history.maxWidth, "History fits its contents")
        let settingsTabs = NotchSettingsDrawer.glassTabs
        for width: CGFloat in [374, 388, 404] {
            let settings = NotchTabLayout.metrics(width: width)
            let expected = (width - 2 * settings.inset) / CGFloat(settingsTabs.count)
            for slotWidth in settings.slotWidths(settingsTabs) {
                XCTAssertEqual(slotWidth, expected, accuracy: 0.01, "Settings segments are equal")
            }
            XCTAssertEqual(settings.trackFrame(settingsTabs).width, width, accuracy: 0.01, "Settings spans its cards")
        }
        // On screen: the selector's slots sit at the same frames whatever is selected, at rest and mid-settle.
        var seen: [[NSRect]] = []
        for selection in 0 ..< 3 {
            for progress in [Double(selection), Double(selection) + 0.5] where progress <= 2 {
                let pager = GlassTabPager(count: 3, selection: selection)
                pager.present(progress)
                let host = hostSelector(pager)
                seen.append(try SettingsHistoryScope.allCases.map { scope in
                    try XCTUnwrap(element(NotchHistoryPresentation.categoryIdentifier(scope), in: host)).frame
                })
            }
        }
        for frames in seen { XCTAssertEqual(frames, seen[0], "no slot moves or resizes with the selection") }
    }

    // MARK: Spec 1 and 2: progress -> pill frame

    func testThePillInterpolatesBetweenTheFittedFrames() {
        for (tabs, metrics) in [(historyTabs, historyMetrics()),
                                (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388))] {
            let slots = tabs.indices.map { metrics.pillFrame(tabs, progress: Double($0)) }
            for p in Swift.stride(from: 0.0, through: Double(slots.count - 1), by: 0.125) {
                let lower = Int(p.rounded(.down)), upper = min(lower + 1, slots.count - 1)
                let t = CGFloat(p - Double(lower))
                let pill = metrics.pillFrame(tabs, progress: p)
                XCTAssertEqual(pill.minX, slots[lower].minX + (slots[upper].minX - slots[lower].minX) * t, accuracy: 1e-9)
                XCTAssertEqual(pill.width, slots[lower].width + (slots[upper].width - slots[lower].width) * t, accuracy: 1e-9)
            }
            XCTAssertEqual(metrics.pillFrame(tabs, progress: -0.3), slots[0], "past an end it stays on that end")
        }
    }

    // MARK: Spec 2: the release target

    func testTheReleasePicksThePositionPlusTheProjectedVelocity() {
        /// A swipe of `steps` points per 120 Hz step, a pause, then the release: the tab it settles on.
        func release(start: Int, steps: [Double], pause: Double) -> Int {
            let pager = GlassTabPager(count: 5, selection: start)
            var time = 0.0
            pager.grab(at: time)
            for dx in steps {
                time += frame
                pager.drag(by: -dx / 400, at: time)
            }
            pager.release(at: time + pause)
            return pager.selection
        }
        XCTAssertEqual(release(start: 2, steps: Array(repeating: -4, count: 45), pause: 0.2), 2, "45 % of a page, still: back")
        XCTAssertEqual(release(start: 2, steps: Array(repeating: -4, count: 55), pause: 0.2), 3, "55 %, still: on")
        XCTAssertEqual(release(start: 2, steps: Array(repeating: -4, count: 20), pause: 0), 3,
                       "20 % but moving at 480 pt/s: the projection carries it on")
        XCTAssertEqual(release(start: 2, steps: Array(repeating: 4, count: 20), pause: 0), 1, "the same flick back")
        XCTAssertEqual(release(start: 2, steps: Array(repeating: -4, count: 30) + Array(repeating: 2, count: 12), pause: 0), 2,
                       "out 30 %, then moving back at release: the velocity wins")
        XCTAssertEqual(release(start: 2, steps: Array(repeating: -40, count: 30), pause: 0), 3, "never more than one tab")
    }

    // MARK: Spec 3: a click runs the same spring

    func testAClickIsTheSameSpringAsAReleaseFromThePresentedPosition() {
        func trajectory(_ start: (GlassTabPager) -> Void) -> [Double] {
            let pager = GlassTabPager(count: 3, selection: 0)
            pager.isLive = { true }
            start(pager)
            var time = 1.0
            var out: [Double] = []
            for _ in 0 ..< 60 {
                time += frame
                pager.tick(at: time)
                out.append(pager.progress)
            }
            XCTAssertEqual(pager.phase, .resting)
            return out
        }
        let click = trajectory { pager in
            pager.present(0.6)
            pager.select(1, at: 1)
        }
        let release = trajectory { pager in
            pager.grab(at: 0.5)
            pager.drag(to: 0.6, at: 0.5)
            pager.release(at: 1) // half a second still: no velocity, the same start as the click; 0.6 rounds to 1
        }
        XCTAssertEqual(click, release, "a click and a still release run frame for frame the same spring")
        XCTAssertEqual(click.last, 1)
        XCTAssertLessThanOrEqual(click.firstIndex(of: 1) ?? .max, 60, "at rest within 0.5 s")
    }

    func testAReleasedSwipeCommitsEvenWithoutDisplayFrames() {
        let (pager, clock) = stalledDisplayPager()
        defer { clock.stop() }
        var committed: [Int] = []
        pager.onSelect = { committed.append($0) }

        let time = CACurrentMediaTime()
        pager.grab(at: time - 0.2)
        pager.drag(by: 0.75, at: time - 0.2)
        pager.release(at: time)
        XCTAssertEqual(pager.phase, .settling)
        XCTAssertEqual(committed, [], "the tab is only committed at rest")

        let deadline = CACurrentMediaTime() + 2
        while pager.phase == .settling && CACurrentMediaTime() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(pager.phase, .resting)
        XCTAssertEqual(pager.progress, 1)
        XCTAssertEqual(pager.velocity, 0)
        XCTAssertEqual(committed, [1])
    }

    func testRetargetingAStalledSettleRestartsItsDeadline() throws {
        let (pager, clock) = stalledDisplayPager()
        defer { clock.stop() }
        var committed: [Int] = []
        pager.onSelect = { committed.append($0) }

        pager.select(1, at: CACurrentMediaTime())
        let original = try XCTUnwrap(clock.settleDeadline)
        XCTAssertTrue(original.isValid)
        pager.select(2, at: CACurrentMediaTime())
        let replacement = try XCTUnwrap(clock.settleDeadline)
        guard replacement !== original else {
            return XCTFail("Retargeting must arm a new deadline")
        }

        // Fire the real timers in order without depending on wall-clock scheduling.
        XCTAssertFalse(original.isValid)
        original.fire()
        XCTAssertEqual(pager.phase, .settling)
        XCTAssertEqual(committed, [])
        XCTAssertTrue(replacement.isValid)
        replacement.fire()
        XCTAssertEqual(pager.phase, .resting)
        XCTAssertEqual(pager.progress, 2)
        XCTAssertEqual(committed, [2])
    }

    func testAGestureTakingOverARetargetedSettleCancelsItsDeadline() throws {
        let (pager, clock) = stalledDisplayPager()
        defer { clock.stop() }
        var committed: [Int] = []
        pager.onSelect = { committed.append($0) }

        pager.select(1, at: CACurrentMediaTime())
        let original = try XCTUnwrap(clock.settleDeadline)
        pager.select(2, at: CACurrentMediaTime())
        let deadline = try XCTUnwrap(clock.settleDeadline)
        XCTAssertTrue(deadline.isValid)

        let grabTime = CACurrentMediaTime()
        pager.grab(at: grabTime)
        pager.drag(by: 0.25, at: grabTime + frame)
        XCTAssertFalse(deadline === original, "The gesture must take over a settle with a restarted deadline")
        XCTAssertFalse(deadline.isValid, "Taking over invalidates the active deadline")
        XCTAssertNil(clock.settleDeadline)
        deadline.fire()
        XCTAssertEqual(pager.phase, .tracking)
        XCTAssertEqual(pager.progress, 0.25)
        XCTAssertEqual(committed, [])
    }

    private func stalledDisplayPager() -> (GlassTabPager, GlassTabPagerClock.ClockView) {
        let pager = GlassTabPager(count: 3)
        let clock = GlassTabPagerClock.ClockView()
        clock.attach(pager)
        // Simulate a visible pager whose clock never receives a display frame.
        XCTAssertNil(clock.window)
        pager.isLive = { true }
        return (pager, clock)
    }

    func testCancelledPillDragReturnsToStartingTab() {
        for (tabs, metrics) in [(historyTabs, historyMetrics()),
                                (NotchSettingsDrawer.glassTabs, NotchTabLayout.metrics(width: 388))] {
            let pager = GlassTabPager(count: tabs.count)
            pager.isLive = { true }
            var committed: [Int] = []
            pager.onSelect = { committed.append($0) }
            let pill = metrics.pillFrame(tabs, progress: 0)
            let next = metrics.pillFrame(tabs, progress: 1)
            var press: GlassTabPress? = GlassTabPress.begin(
                at: CGPoint(x: pill.midX, y: pill.midY), pager: pager, tabs: tabs, metrics: metrics, time: 1
            )
            let point = CGPoint(x: pill.midX + (next.midX - pill.midX) * 0.6, y: pill.midY)
            press?.move(to: point, pager: pager, tabs: tabs, metrics: metrics, time: 1.02)
            XCTAssertGreaterThan(pager.progress, 0.5)
            GlassTabPress.gestureDidReset(&press, pager: pager, time: 1.2)
            XCTAssertNil(press)
            XCTAssertEqual(pager.phase, .settling)
            XCTAssertEqual(pager.selection, 0)
            for step in 1 ... 120 { pager.tick(at: 1.2 + Double(step) * frame) }
            XCTAssertEqual(pager.phase, .resting)
            XCTAssertEqual(pager.progress, 0)
            XCTAssertEqual(committed, [])
        }
    }

    func testSwipeReleaseAnchorsToThePresentedTabBeforeTheFirstClickFrame() {
        let pager = GlassTabPager(count: 5)
        pager.isLive = { true }
        pager.select(4, at: 1)
        XCTAssertEqual(pager.progress, 0)

        pager.grab(at: 1.001)
        pager.drag(by: 0.2, at: 1.01)
        pager.release(at: 1.2) // The pause leaves no flick velocity.
        XCTAssertEqual(pager.selection, 0)
    }

    func testAMissedFrameBoundsTheNextPresentedStep() {
        let pager = GlassTabPager(count: 5)
        pager.isLive = { true }
        pager.select(4, at: 1)
        pager.tick(at: 1.1)
        XCTAssertGreaterThan(pager.progress, 0)
        XCTAssertLessThanOrEqual(pager.progress, 1.0 / 3 + 1e-12)
        for step in 1 ... 70 {
            let previous = pager.progress
            pager.tick(at: 1.1 + Double(step) * frame)
            XCTAssertLessThanOrEqual(abs(pager.progress - previous), 1.0 / 3 + 1e-12)
        }
        XCTAssertEqual(pager.progress, 4)
        XCTAssertEqual(pager.phase, .resting)
    }

    func testReleaseAtEitherEndDropsOutwardVelocity() {
        for end in [0, 4] {
            let outward = end == 0 ? -1.0 : 1.0
            let start = Double(end) - outward * 0.2
            let pager = GlassTabPager(count: 5, selection: end)
            pager.isLive = { true }
            pager.grab(at: 1)
            pager.drag(to: start, at: 1.01)
            pager.drag(to: Double(end), at: 1.03)
            pager.release(at: 1.04, oneStep: false)
            XCTAssertEqual(pager.phase, .resting)
            pager.tick(at: 1.04 + frame)
            XCTAssertEqual(pager.progress, Double(end))
        }
    }

    func testClickFromEitherRubberBandedEndRestsWithinHalfASecond() {
        let tabs = NotchSettingsDrawer.glassTabs
        let metrics = NotchTabLayout.metrics(width: 388)
        for (start, target) in [(0, 4), (4, 0)] {
            let pager = GlassTabPager(count: tabs.count, selection: start)
            pager.isLive = { true }
            let position = start == 0 ? -0.5 : 4.5
            pager.grab(at: 1)
            // Raw overscroll of one rubber-band dimension produces half a tab of displayed overscroll.
            let overscroll = 1 / GlassTabPager.rubberBand
            pager.drag(by: start == 0 ? -overscroll : overscroll, at: 1.01)
            XCTAssertEqual(pager.progress, position, accuracy: 1e-12)
            pager.select(target, at: 1.2)
            for step in 1 ... 60 {
                let previous = pager.progress
                pager.tick(at: 1.2 + Double(step) * frame)
                XCTAssertLessThanOrEqual(abs(pager.progress - previous), 1.0 / 3)
            }
            XCTAssertEqual(pager.phase, .resting)
            XCTAssertEqual(pager.progress, Double(target))
            XCTAssertEqual(metrics.pillFrame(tabs, progress: pager.progress),
                           metrics.pillFrame(tabs, progress: Double(target)))
        }
    }

    func testFourSlotSettingsClickRestsWithinHalfASecond() {
        let tabs = NotchSettingsDrawer.glassTabs
        let metrics = NotchTabLayout.metrics(width: 388)
        let pager = GlassTabPager(count: tabs.count)
        pager.isLive = { true }
        var committed: [Int] = []
        pager.onSelect = { committed.append($0) }
        let target = tabs.count - 1
        let slot = metrics.pillFrame(tabs, progress: Double(target))
        let point = CGPoint(x: slot.midX, y: slot.midY)
        let press = GlassTabPress.begin(at: point, pager: pager, tabs: tabs, metrics: metrics, time: 0)
        press.end(at: point, pager: pager, tabs: tabs, metrics: metrics, time: 0)
        XCTAssertEqual(pager.selection, target)
        XCTAssertEqual(pager.progress, 0)

        var steps = 0
        while pager.phase != .resting && steps < 120 {
            let previous = pager.progress
            steps += 1
            pager.tick(at: Double(steps) * frame)
            XCTAssertLessThanOrEqual(abs(pager.progress - previous), 1.0 / 3)
            if pager.phase != .resting { XCTAssertTrue(committed.isEmpty) }
        }
        print("[tab-motion] click Dictation→General: \(steps) frames to rest at 120 Hz")
        XCTAssertLessThanOrEqual(steps, 60)
        XCTAssertEqual(metrics.pillFrame(tabs, progress: pager.progress), slot)
        XCTAssertEqual(pager.progress, Double(target))
        XCTAssertEqual(committed, [target])
    }

    /// A click on a category in the real History panel: from the presented position, on the shared spring, the lists
    /// and the selector moving together; nothing is committed (no publish, no rebuilt row) until the motion rests.
    func testAClickOnACategoryMovesWithoutRebuildingAndCommitsAtRest() throws {
        let counter = RowBuildCounter()
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let pager = GlassTabPager(count: 3, selection: 0)
        let host = hostPanel(archive: archive, pager: pager, counter: counter)
        // The test is the clock: frames come from the ticks below, never from a display link.
        pager.isLive = { true }
        pager.onNeedsFrames = { _ in }

        let speech = try XCTUnwrap(element(NotchHistoryPresentation.categoryIdentifier(.speech), in: host)).frame
        let window = try XCTUnwrap(host.window)
        let point = window.convertPoint(fromScreen: NSPoint(x: speech.midX, y: speech.midY))
        counter.builds = 0
        click(at: point, in: window)
        XCTAssertEqual(pager.selection, 2)
        XCTAssertEqual(pager.phase, .settling, "a click starts the spring")
        XCTAssertEqual(pager.progress, 0, "from where it was drawn: no jump on the click")
        XCTAssertEqual(archive.selectedScope, .recording, "nothing is published on the frame the motion starts")

        var time = CACurrentMediaTime()
        var previous = pager.progress
        var steps = 0
        var buildsWhileMoving = 0
        while pager.phase != .resting, steps < 120 {
            time += frame
            pager.tick(at: time)
            render(host)
            XCTAssertLessThanOrEqual(abs(pager.progress - previous), 1.0 / 3, "no frame moves more than a third of a tab")
            previous = pager.progress
            steps += 1
            if pager.phase != .resting {
                XCTAssertEqual(archive.selectedScope, .recording, "still moving: not committed")
                buildsWhileMoving = counter.builds
            }
        }
        XCTAssertLessThanOrEqual(Double(steps) * frame, 0.5, "at rest within half a second")
        XCTAssertEqual(pager.progress, 2)
        XCTAssertEqual(archive.selectedScope, .speech, "committed at rest")
        XCTAssertEqual(buildsWhileMoving, 0, "no Dictations row was rebuilt while the lists moved")
        print("[tab-motion] click Dictations→Narration: \(steps) frames to rest, rows rebuilt while moving \(buildsWhileMoving)")
    }

    // MARK: Settings drawer

    /// Every pane is built up front and none while the panes move; the tab reaches the app at rest.
    func testTheSettingsDrawerKeepsEveryPaneBuiltAndCommitsAtRest() throws {
        var built: [SettingsTab] = []
        var selected: [SettingsTab] = []
        let pager = GlassTabPager(count: SettingsTab.allCases.count, selection: SettingsTab.allCases.firstIndex(of: .speech)!)
        let drawer = NotchSettingsDrawer(
            selectedTab: .speech, appearance: .dark,
            context: NotchSettingsDrawerContext(updates: nil, pane: { tab, _ in
                built.append(tab)
                return AnyView(Text("\(tab.title) pane").frame(maxWidth: .infinity, maxHeight: .infinity))
            }),
            history: {
                built.append(.history)
                return AnyView(Text("history rows"))
            },
            pager: pager, onSelectTab: { selected.append($0) }
        )
        let host = hostView(drawer.frame(width: 404, height: 360), size: NSSize(width: 404, height: 360))
        pager.isLive = { true }
        pager.onNeedsFrames = { _ in }
        XCTAssertEqual(Set(built), Set(SettingsTab.allCases), "every pane is laid out up front")
        built = []
        pager.select(4, at: CACurrentMediaTime()) // a click on History, three tabs away
        var time = CACurrentMediaTime()
        for _ in 0 ..< 120 where pager.phase != .resting {
            time += frame
            pager.tick(at: time)
            render(host)
            if pager.phase != .resting { XCTAssertEqual(selected, [], "not committed mid-motion") }
        }
        XCTAssertEqual(built, [], "no pane is built while the panes move")
        XCTAssertEqual(selected, [.history], "committed once, at rest")
    }

    func testOffViewportSettingsControlsCannotBecomeFirstResponder() throws {
        let pager = GlassTabPager(count: SettingsTab.allCases.count, selection: 1)
        let drawer = NotchSettingsDrawer(
            selectedTab: .speech, appearance: .dark,
            context: NotchSettingsDrawerContext(updates: nil, pane: { tab, _ in
                AnyView(FocusTestPane(title: tab.title))
            }),
            pager: pager, onSelectTab: { _ in }
        )
        let host = hostView(drawer.frame(width: 404, height: 360), size: NSSize(width: 404, height: 360))
        let window = try XCTUnwrap(host.window)
        let viewport = host.bounds.insetBy(dx: NotchSettingsDrawerPresentation.horizontalInset, dy: 0)
        let fieldValues = Set(SettingsTab.allCases.filter { $0 != .history }.map { "\($0.title) field" })
        func fields(in view: NSView) -> [NSTextField] {
            let controls = view.subviews.flatMap { fields(in: $0) }
            guard let field = view as? NSTextField, fieldValues.contains(field.stringValue) else { return controls }
            return [field] + controls
        }
        func ownsFocus(_ field: NSTextField) -> Bool {
            if window.firstResponder === field { return true }
            let editor = window.firstResponder as? NSTextView
            return editor?.isFieldEditor == true && editor?.delegate === field
        }
        func assertFocus() throws {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            render(host)
            let controls = fields(in: host)
            let foreground = try XCTUnwrap(controls.first {
                viewport.intersects($0.convert($0.bounds, to: host)) && $0.isEnabled
            }, "the foreground field is enabled")
            XCTAssertTrue(window.makeFirstResponder(foreground))
            XCTAssertTrue(ownsFocus(foreground), "the foreground field can actually take focus")
            for control in controls where !viewport.intersects(control.convert(control.bounds, to: host)) {
                window.makeFirstResponder(nil)
                window.makeFirstResponder(control)
                XCTAssertFalse(control.isEnabled, "an off-viewport field must be disabled")
                XCTAssertFalse(ownsFocus(control), "an off-viewport field cannot acquire first responder")
            }
            window.makeFirstResponder(nil)
        }

        try assertFocus()
        pager.onNeedsFrames = { _ in }
        pager.isLive = { true }
        pager.select(2, at: 0)
        pager.tick(at: 0.017) // Dictionary is less than one stride away, but still outside the viewport.
        XCTAssertEqual(pager.phase, .settling)
        XCTAssertGreaterThan(pager.progress, 1)
        XCTAssertLessThan(pager.progress, 2 - 388.0 / 428.0)
        try assertFocus()
        for step in 3 ... 120 { pager.tick(at: Double(step) * frame) }
        XCTAssertEqual(pager.phase, .resting)
        try assertFocus()
    }

    private struct MountedHistorySwipe {
        let host: NSView
        let window: NSWindow
        let monitor: NotchHistorySwipeMonitor.Probe
        let settingsMonitor: NotchSettingsTabSwipeMonitor.Probe
        let historyPager: GlassTabPager
        let settingsPager: GlassTabPager
        let archive: NotchHistoryArchiveStore
        let historyIndex: Int

        var stride: CGFloat { NotchTabLayout.pageStride(width: monitor.bounds.width) }

        func scroll(_ phase: Int64, dx: Int = 0) throws -> Bool {
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                           wheel1: 0, wheel2: Int32(dx), wheel3: 0))
            cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            let event = try XCTUnwrap(NSEvent(cgEvent: cg))
            let point = monitor.convert(NSPoint(x: monitor.bounds.midX, y: monitor.bounds.midY), to: nil)
            XCTAssertFalse(settingsMonitor.route(event, in: window, at: point),
                           "the outer monitor must leave the nested stream to History")
            return monitor.route(event, in: window, at: point)
        }
    }

    private func mountHistorySwipe(category: SettingsHistoryScope = .recording,
                                   onSelect: @escaping (SettingsTab) -> Void) throws -> MountedHistorySwipe {
        let order = SettingsTab.allCases
        let historyIndex = try XCTUnwrap(order.firstIndex(of: .history))
        let categories = SettingsHistoryScope.allCases
        let categoryIndex = try XCTUnwrap(categories.firstIndex(of: category))
        let historyPager = GlassTabPager(count: categories.count, selection: categoryIndex)
        let settingsPager = GlassTabPager(count: order.count, selection: historyIndex)
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        archive.selectedScope = category
        let panel = NotchHistoryCategoryPanel(
            dictations: NotchHistoryPanel(entries: [], activeRetranscriptionPath: nil, palette: .resolve(for: .dark),
                                          onCopy: { _ in true }, onPaste: { _ in }, onRetranscribe: { _ in }),
            archive: archive, pager: historyPager
        )
        let drawer = NotchSettingsDrawer(
            selectedTab: .history, appearance: .dark, context: NotchSettingsDrawerContext(updates: nil),
            history: { AnyView(panel) }, pager: settingsPager, onSelectTab: onSelect
        ).environment(\.glassTabSolidPill, true)
        let host = hostView(drawer, size: NSSize(width: 404, height: 360))
        for pager in [settingsPager, historyPager] {
            pager.isLive = { true }
            pager.onNeedsFrames = { _ in }
        }
        return MountedHistorySwipe(
            host: host, window: try XCTUnwrap(host.window),
            monitor: try XCTUnwrap(descendant(NotchHistorySwipeMonitor.Probe.self, in: host)),
            settingsMonitor: try XCTUnwrap(descendant(NotchSettingsTabSwipeMonitor.Probe.self, in: host)),
            historyPager: historyPager, settingsPager: settingsPager, archive: archive, historyIndex: historyIndex
        )
    }

    func testHistoryOutwardScrollTracksTheNeighbourAndConsumesTheWholeStream() throws {
        // Proves the full-motion rubber band at the true end. GitHub's hosted runner has Reduce Motion ON, where the
        // pager clamps at its ends by design (GlassTabPager.rubber), so pin the setting this test proves.
        let restoreReduceMotion = ReduceMotionOverride.pin(false)
        defer { restoreReduceMotion() }
        let order = SettingsTab.allCases
        let categories = SettingsHistoryScope.allCases
        for (category, step) in [(categories[0], -1), (categories[categories.count - 1], 1)] {
            var selected: [SettingsTab] = []
            let swipe = try mountHistorySwipe(category: category) { selected.append($0) }
            let historyPager = swipe.historyPager
            let settingsPager = swipe.settingsPager
            let categoryStart = historyPager.progress
            let neighbour = swipe.historyIndex + step
            let hasNeighbour = order.indices.contains(neighbour)
            let travel = Int(swipe.stride * 0.66)

            _ = try swipe.scroll(1)
            XCTAssertTrue(try swipe.scroll(2, dx: -step * travel))
            if hasNeighbour {
                XCTAssertEqual(settingsPager.phase, .tracking)
                XCTAssertEqual(historyPager.phase, .resting)
                let displacement = (settingsPager.progress - Double(swipe.historyIndex)) * Double(step)
                XCTAssertEqual(displacement, Double(CGFloat(travel) / swipe.stride), accuracy: 0.01)
                RunLoop.main.run(until: Date().addingTimeInterval(0.05))
                render(swipe.host)
                XCTAssertFalse(swipe.monitor.canInteract, "the outgoing list still loses focus and hit testing")
            } else {
                XCTAssertEqual(historyPager.phase, .tracking)
                XCTAssertEqual(settingsPager.phase, .resting)
                XCTAssertEqual(settingsPager.progress, Double(swipe.historyIndex))
                let displacement = (historyPager.progress - categoryStart) * Double(step)
                XCTAssertGreaterThan(displacement, 0)
                XCTAssertLessThan(displacement, 0.5, "the category row rubber-bands at the true end")
            }
            XCTAssertTrue(try swipe.scroll(2, dx: -step * 8), "the active scroll stream still has an owner")
            XCTAssertTrue(selected.isEmpty)
            _ = try swipe.scroll(4)
            XCTAssertNotEqual((hasNeighbour ? settingsPager : historyPager).phase, .tracking,
                              "the lift still reaches the active pager")
            XCTAssertEqual(settingsPager.selection, hasNeighbour ? neighbour : swipe.historyIndex)
            XCTAssertEqual(swipe.archive.selectedScope, category)
            XCTAssertTrue(selected.isEmpty, "the selected Settings tab changes only at rest")
            let now = CACurrentMediaTime()
            for tick in 1...120 {
                settingsPager.tick(at: now + Double(tick) * frame)
                historyPager.tick(at: now + Double(tick) * frame)
            }
            XCTAssertEqual(settingsPager.phase, .resting)
            XCTAssertEqual(historyPager.phase, .resting)
            XCTAssertEqual(historyPager.progress, categoryStart)
            XCTAssertEqual(swipe.archive.selectedScope, category)
            XCTAssertEqual(selected, hasNeighbour ? [order[neighbour]] : [])

            // Returning toward the category row stays in it, even if there is a Settings neighbour.
            settingsPager.follow(swipe.historyIndex)
            settingsPager.jump(to: swipe.historyIndex)
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            render(swipe.host)
            _ = try swipe.scroll(1)
            XCTAssertTrue(try swipe.scroll(2, dx: step * travel))
            XCTAssertEqual(historyPager.phase, .tracking)
            XCTAssertEqual(settingsPager.phase, .resting)
            _ = try swipe.scroll(8)
            XCTAssertEqual(swipe.archive.selectedScope, category)
        }
    }

    func testHistoryForwardedScrollCancellationSettlesBackOnHistory() throws {
        var selected: [SettingsTab] = []
        let swipe = try mountHistorySwipe { selected.append($0) }
        let pager = swipe.settingsPager
        _ = try swipe.scroll(1)
        XCTAssertTrue(try swipe.scroll(2, dx: Int(swipe.stride * 0.66)))
        XCTAssertEqual(pager.phase, .tracking)
        XCTAssertLessThan(pager.progress, Double(swipe.historyIndex) - 0.5)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        render(swipe.host)
        XCTAssertFalse(swipe.monitor.canInteract, "cancellation must reach the forward after History loses interaction")

        _ = try swipe.scroll(8) // Quartz cancellation is delivered as NSEvent.Phase.cancelled.
        XCTAssertEqual(pager.phase, .settling)
        let now = CACurrentMediaTime()
        for tick in 1...120 { pager.tick(at: now + Double(tick) * frame) }
        XCTAssertEqual(pager.phase, .resting)
        XCTAssertEqual(pager.progress, Double(swipe.historyIndex))
        XCTAssertEqual(pager.committed, swipe.historyIndex)
        XCTAssertEqual(selected, [])
        XCTAssertEqual(swipe.historyPager.phase, .resting)
        XCTAssertEqual(swipe.historyPager.progress, 0)
        XCTAssertEqual(swipe.archive.selectedScope, .recording)
    }

    func testHistoryForwardedScrollStopsDrivingPagersAfterSettingsTabClick() throws {
        var selected: [SettingsTab] = []
        let swipe = try mountHistorySwipe { selected.append($0) }
        let pager = swipe.settingsPager
        _ = try swipe.scroll(1)
        XCTAssertTrue(try swipe.scroll(2, dx: Int(swipe.stride * 0.25)))
        XCTAssertEqual(pager.phase, .tracking)

        let general = try XCTUnwrap(SettingsTab.allCases.firstIndex(of: .general))
        let metrics = NotchTabLayout.metrics(width: swipe.settingsMonitor.bounds.width)
        let tabs = NotchSettingsDrawer.glassTabs
        let slot = metrics.slotFrames(tabs)[general]
        let left = (swipe.settingsMonitor.bounds.width - metrics.trackFrame(tabs).width) / 2
        let point = NSPoint(x: left + slot.midX, y: NotchSettingsDrawerPresentation.tabBarHeight / 2)
        click(at: swipe.settingsMonitor.convert(point, to: nil), in: swipe.window)
        XCTAssertEqual(pager.selection, general)
        XCTAssertEqual(pager.phase, .settling)
        let presented = pager.progress

        _ = try swipe.scroll(2, dx: 80)
        _ = try swipe.scroll(4)
        XCTAssertEqual(pager.progress, presented, "the old stream must not move the Settings pager")
        XCTAssertEqual(pager.selection, general)
        XCTAssertEqual(pager.phase, .settling)
        XCTAssertEqual(swipe.historyPager.phase, .resting)
        XCTAssertEqual(swipe.historyPager.progress, 0)
        let now = CACurrentMediaTime()
        for tick in 1...120 { pager.tick(at: now + Double(tick) * frame) }
        XCTAssertEqual(pager.phase, .resting)
        XCTAssertEqual(pager.committed, general)
        XCTAssertEqual(selected, [.general])
        XCTAssertEqual(swipe.archive.selectedScope, .recording)
    }

    func testHistoryOutwardScrollDoesNotSpillFromASettlingCategoryPick() throws {
        // Proves the full-motion rubber band at the true end. GitHub's hosted runner has Reduce Motion ON, where the
        // pager clamps at its ends by design (GlassTabPager.rubber), so pin the setting this test proves.
        let restoreReduceMotion = ReduceMotionOverride.pin(false)
        defer { restoreReduceMotion() }
        let swipe = try mountHistorySwipe { _ in }
        let pager = swipe.historyPager
        pager.select(1, at: CACurrentMediaTime())
        XCTAssertEqual(pager.phase, .settling)
        XCTAssertEqual(pager.progress, 0, "the click has picked the next scope before the first spring frame")

        _ = try swipe.scroll(1)
        XCTAssertTrue(try swipe.scroll(2, dx: 80))
        XCTAssertEqual(pager.phase, .tracking)
        XCTAssertLessThan(pager.progress, 0)
        XCTAssertEqual(swipe.settingsPager.phase, .resting)
        XCTAssertEqual(swipe.settingsPager.progress, Double(swipe.historyIndex))
        _ = try swipe.scroll(8)
    }

    func testNewVerticalHistoryStreamCancelsAnUnfinishedSidewaysSwipe() throws {
        let pager = GlassTabPager(count: SettingsHistoryScope.allCases.count)
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let host = hostPanel(archive: archive, pager: pager, counter: RowBuildCounter())
        let window = try XCTUnwrap(host.window)
        let monitor = try XCTUnwrap(descendant(NotchHistorySwipeMonitor.Probe.self, in: host))
        pager.isLive = { false }

        func route(_ phase: Int64, dx: Int32 = 0, dy: Int32 = 0) throws -> Bool {
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                           wheel1: dy, wheel2: dx, wheel3: 0))
            cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            let point = monitor.convert(NSPoint(x: monitor.bounds.midX, y: monitor.bounds.midY), to: nil)
            return monitor.route(try XCTUnwrap(NSEvent(cgEvent: cg)), in: window, at: point)
        }

        _ = try route(1)
        XCTAssertTrue(try route(2, dx: -260))
        XCTAssertEqual(pager.phase, .tracking)
        XCTAssertGreaterThan(pager.progress, 0.5)

        _ = try route(1) // A new .began arrives without the previous terminal event.
        XCTAssertFalse(try route(2, dy: -120))
        _ = try route(4)
        XCTAssertEqual(pager.phase, .resting)
        XCTAssertEqual(pager.progress, 0)
        XCTAssertEqual(archive.selectedScope, .recording)
    }

    func testLeavingDictationDuringHistorySwipeCancelsItAndReenablesRowActions() throws {
        let settingsPager = GlassTabPager(count: SettingsTab.allCases.count, selection: 4)
        let historyPager = GlassTabPager(count: SettingsHistoryScope.allCases.count)
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let entry = RecentTranscriptionEntry(text: "Synthetic dictation.")
        let dictations = NotchHistoryPanel(
            entries: [entry], activeRetranscriptionPath: nil, palette: .resolve(for: .dark),
            onCopy: { _ in true }, onPaste: { _ in }, onRetranscribe: { _ in }
        )
        let panel = NotchHistoryCategoryPanel(dictations: dictations, archive: archive, pager: historyPager)
        let drawer = HistorySwipeTestDrawer(pager: settingsPager, history: AnyView(panel))
        let host = hostView(drawer, size: NSSize(width: 404, height: 360))
        let window = try XCTUnwrap(host.window)
        let historyMonitor = try XCTUnwrap(descendant(NotchHistorySwipeMonitor.Probe.self, in: host))
        let settingsMonitor = try XCTUnwrap(descendant(NotchSettingsTabSwipeMonitor.Probe.self, in: host))
        settingsPager.isLive = { true }
        settingsPager.onNeedsFrames = { _ in }
        historyPager.isLive = { true }
        historyPager.onNeedsFrames = { _ in }

        func swipeEvent(_ phase: Int64, dx: Int32 = 0) throws -> Bool {
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                           wheel1: 0, wheel2: dx, wheel3: 0))
            cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            let point = historyMonitor.convert(NSPoint(x: historyMonitor.bounds.midX, y: historyMonitor.bounds.midY),
                                               to: nil)
            return historyMonitor.route(try XCTUnwrap(NSEvent(cgEvent: cg)), in: window, at: point)
        }

        func clickSettingsTab(_ tab: SettingsTab) throws {
            let index = try XCTUnwrap(SettingsTab.allCases.firstIndex(of: tab))
            let metrics = NotchTabLayout.metrics(width: settingsMonitor.bounds.width)
            let labels = NotchSettingsDrawer.glassTabs
            let slot = metrics.slotFrames(labels)[index]
            let left = (settingsMonitor.bounds.width - metrics.trackFrame(labels).width) / 2
            let point = NSPoint(x: left + slot.midX, y: NotchSettingsDrawerPresentation.tabBarHeight / 2)
            click(at: settingsMonitor.convert(point, to: nil), in: window)
            XCTAssertEqual(settingsPager.selection, index)
            XCTAssertEqual(settingsPager.phase, .settling)
        }

        XCTAssertTrue(historyMonitor.canInteract)
        _ = try swipeEvent(1)
        XCTAssertTrue(try swipeEvent(2, dx: -260))
        XCTAssertEqual(historyPager.phase, .tracking)
        XCTAssertGreaterThan(historyPager.progress, 0.5, "releasing here would advance History without cancellation")

        try clickSettingsTab(.speech)
        var time = CACurrentMediaTime()
        for _ in 0 ..< 30 where settingsPager.progress >= 3.45 {
            time += frame
            settingsPager.tick(at: time)
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        render(host)
        XCTAssertLessThan(settingsPager.progress, 3.5)
        XCTAssertEqual(settingsPager.committed, 4, "History is still the committed Settings tab when the fingers lift")
        XCTAssertFalse(historyMonitor.canInteract, "the outgoing pane has already lost interaction")
        XCTAssertFalse(try swipeEvent(4), "the disabled monitor no longer receives the release")

        for _ in 0 ..< 120 {
            time += frame
            settingsPager.tick(at: time)
            historyPager.tick(at: time)
        }
        XCTAssertEqual(settingsPager.committed, 1)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        render(host)

        // A real click's clock starts at wall time, independently of the previous manually advanced settle.
        try clickSettingsTab(.history)
        time = CACurrentMediaTime()
        for _ in 0 ..< 120 {
            time += frame
            settingsPager.tick(at: time)
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        render(host)
        XCTAssertEqual(settingsPager.committed, 4)
        XCTAssertTrue(historyMonitor.canInteract)
        XCTAssertEqual(archive.selectedScope, .recording)
        XCTAssertEqual(historyPager.phase, .resting)
        XCTAssertEqual(historyPager.progress, 0, "Dictations is at its exact resting position")
        let rowID = NotchHistoryPresentation.rowAccessibilityIdentifier(index: 0)
        let row = try XCTUnwrap(element(rowID, in: host), "the starting category's row is visible").frame
        let point = window.convertPoint(fromScreen: NSPoint(x: row.minX + 30, y: row.midY))
        click(at: point, in: window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        render(host)
        XCTAssertEqual(element(entry.text, in: host, byLabel: true)?.id, NotchHistoryDetailView.textIdentifier,
                       "the reopened History row presents its text in the detail")
        XCTAssertNil(element(rowID, in: host), "the detail replaces the list")
    }

    private struct HistorySwipeTestDrawer: View {
        let pager: GlassTabPager
        let history: AnyView
        var width: CGFloat = 404
        @State private var selectedTab: SettingsTab = .history

        var body: some View {
            NotchSettingsDrawer(
                selectedTab: selectedTab, appearance: .dark,
                context: NotchSettingsDrawerContext(updates: nil, pane: { _, _ in AnyView(EmptyView()) }),
                history: { history }, pager: pager, onSelectTab: { selectedTab = $0 }
            )
            .frame(width: width, height: 360)
        }
    }

    private struct FocusTestPane: View {
        @State private var text: String

        init(title: String) {
            _text = State(initialValue: "\(title) field")
        }

        var body: some View {
            TextField("", text: $text)
                .textFieldStyle(.plain)
                .frame(width: 48)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    func testHostedHistorySelectorHonorsFocusAndSolidPillEnvironment() throws {
        let focus = NotchHistorySelectorFocus()
        var drewSolidPill = false
        let selector = NotchTabBarHost(
            content: AnyView(SolidPillEnvironmentProbe { drewSolidPill = $0 }), focus: focus
        )
        .disabled(true)
        .environment(\.glassTabSolidPill, true)
        let host = hostView(selector, size: NSSize(width: 404, height: 40))
        let selectorHost = try XCTUnwrap(focus.host)
        let window = try XCTUnwrap(host.window)
        XCTAssertTrue(drewSolidPill)
        XCTAssertFalse(selectorHost.canBecomeKeyView)
        window.makeFirstResponder(selectorHost)
        XCTAssertFalse(focus.owns(window.firstResponder))
    }

    #if DEBUG
    func testBothNotchRowsUseGlassAndMoveEquallyForTheSameSwipe() throws {
        guard #available(macOS 26.0, *) else {
            throw XCTSkip("testing glass requires macOS 26 or newer")
        }
        let settingsStart = try XCTUnwrap(SettingsTab.allCases.firstIndex(of: .history))
        let historyStart = try XCTUnwrap(SettingsHistoryScope.allCases.firstIndex(of: .speech))
        let settingsPager = GlassTabPager(count: SettingsTab.allCases.count, selection: settingsStart)
        let historyPager = GlassTabPager(count: SettingsHistoryScope.allCases.count, selection: historyStart)
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        archive.selectedScope = .speech
        let history = NotchHistoryCategoryPanel(
            dictations: NotchHistoryPanel(entries: [], activeRetranscriptionPath: nil, palette: .resolve(for: .dark),
                                          onCopy: { _ in true }, onPaste: { _ in }, onRetranscribe: { _ in }),
            archive: archive, pager: historyPager
        )
        let width = 78 * CGFloat(SettingsTab.allCases.count) + 2 * NotchSettingsDrawerPresentation.horizontalInset
        var styles: [Bool] = []
        let drawer = HistorySwipeTestDrawer(pager: settingsPager, history: AnyView(history), width: width)
            .environment(\.glassTabPillStyleObserver, { styles.append($0) })
        let host = hostView(drawer, size: NSSize(width: width, height: 360))
        let window = try XCTUnwrap(host.window)
        let settingsMonitor = try XCTUnwrap(descendant(NotchSettingsTabSwipeMonitor.Probe.self, in: host))
        let historyMonitor = try XCTUnwrap(descendant(NotchHistorySwipeMonitor.Probe.self, in: host))
        XCTAssertGreaterThanOrEqual(styles.count, 2)
        XCTAssertTrue(styles.allSatisfy { $0 }, "both production tab bars default to glass")

        let settingsSlot = try XCTUnwrap(element(SettingsTab.history.title, in: host, byLabel: true)).frame.size
        let historySlot = try XCTUnwrap(element(NotchHistoryPresentation.categoryIdentifier(.recording), in: host)).frame.size
        XCTAssertLessThan(historySlot.height, settingsSlot.height)

        func event(_ phase: Int64, dx: Int32) throws -> NSEvent {
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                           wheel1: 0, wheel2: dx, wheel3: 0))
            cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            return try XCTUnwrap(NSEvent(cgEvent: cg))
        }

        let settingsPoint = settingsMonitor.convert(NSPoint(x: settingsMonitor.bounds.midX, y: 12), to: nil)
        let historyPoint = historyMonitor.convert(
            NSPoint(x: historyMonitor.bounds.midX, y: historyMonitor.bounds.midY), to: nil
        )
        _ = try settingsMonitor.route(event(1, dx: 0), in: window, at: settingsPoint)
        _ = try historyMonitor.route(event(1, dx: 0), in: window, at: historyPoint)
        for translation: Int32 in [24, 48, 72] {
            let step = try event(2, dx: 24)
            XCTAssertTrue(settingsMonitor.route(step, in: window, at: settingsPoint))
            XCTAssertTrue(historyMonitor.route(step, in: window, at: historyPoint))
            XCTAssertEqual(settingsPager.phase, .tracking)
            XCTAssertEqual(historyPager.phase, .tracking)
            let settingsTravel = Double(settingsStart) - settingsPager.progress
            let historyTravel = Double(historyStart) - historyPager.progress
            XCTAssertGreaterThan(settingsTravel, 0, "both pages follow the swipe at \(translation) pt")
            XCTAssertEqual(settingsTravel, historyTravel, accuracy: 1e-9, "relative pill travel at \(translation) pt")
        }
    }

    func testRasterFallbackDoesNotChangeDrawerWindowGlass() throws {
        guard #available(macOS 26.0, *) else {
            throw XCTSkip("testing glass requires macOS 26 or newer")
        }
        let size = NSSize(width: 420, height: 120)
        var rendersGlass: Bool?
        let drawer = NotchSettingsDrawer(
            selectedTab: .general, appearance: .dark, context: NotchSettingsDrawerContext(updates: nil),
            onSelectTab: { _ in }
        )
        .environment(\.glassTabPillStyleObserver, { rendersGlass = $0 })

        _ = try NotchDesignPixels.render(drawer, size: size)
        XCTAssertEqual(rendersGlass, false, "the bitmap renderer uses the solid fallback")
        rendersGlass = nil
        _ = hostView(drawer, size: size)
        XCTAssertEqual(rendersGlass, true, "the same drawer uses glass when hosted in a window without raster capture")
    }

    func testNotchTabBarHonorsCallersSolidPillOverride() throws {
        guard #available(macOS 26.0, *) else {
            throw XCTSkip("testing the override requires a system that supports the glass pill")
        }
        for forceSolidPill in [true, false] {
            var renderedGlass: Bool?
            let bar = NotchGlassTabBar(
                pager: GlassTabPager(count: historyTabs.count), tabs: historyTabs,
                accessibilityLabel: "History categories", metrics: historyMetrics(),
                colors: .notch(.resolve(for: .dark))
            )
            .environment(\.glassTabSolidPill, forceSolidPill)
            .environment(\.glassTabPillStyleObserver, { renderedGlass = $0 })
            _ = hostView(bar, size: NSSize(width: 404, height: NotchHistoryPresentation.categorySelectorHeight))
            XCTAssertEqual(try XCTUnwrap(renderedGlass), !forceSolidPill,
                           "the real bar draws a solid pill only when the caller requests it")
        }
    }
    #endif

    private struct SolidPillEnvironmentProbe: View {
        @Environment(\.glassTabSolidPill) private var solidPill
        let observed: (Bool) -> Void

        var body: some View {
            Color.clear.onAppear { observed(solidPill) }
        }
    }

    // MARK: Reduce Motion

    func testReduceMotionNeverOvershootsTheTarget() {
        let pager = GlassTabPager(count: 3, selection: 0)
        pager.isLive = { true }
        pager.reduceMotion = true
        var time = 0.0
        pager.grab(at: time)
        for _ in 0 ..< 6 {
            time += frame
            pager.drag(by: 0.15, at: time)
        }
        time += frame
        pager.release(at: time)
        XCTAssertEqual(pager.selection, 1)
        for _ in 0 ..< 120 {
            time += frame
            pager.tick(at: time)
            XCTAssertLessThanOrEqual(pager.progress, 1 + 1e-12, "no overshoot")
        }
        XCTAssertEqual(pager.progress, 1)
    }

    // MARK: Helpers

    final class RowBuildCounter { var builds = 0 }

    private func hostSelector(_ pager: GlassTabPager) -> NSView {
        let bar = NotchGlassTabBar(
            pager: pager, tabs: historyTabs, accessibilityLabel: NotchHistoryPresentation.categorySelectorLabel,
            metrics: historyMetrics(), colors: .notch(.resolve(for: .dark)),
            identifier: { NotchHistoryPresentation.categoryIdentifier(SettingsHistoryScope.allCases[$0]) }
        )
        .environment(\.glassTabSolidPill, true)
        return hostView(bar, size: NSSize(width: 404, height: NotchHistoryPresentation.categorySelectorHeight))
    }

    private func hostPanel(archive: NotchHistoryArchiveStore, pager: GlassTabPager, counter: RowBuildCounter) -> NSView {
        let entries = (0 ..< 12).map {
            RecentTranscriptionEntry(text: "Synthetic dictation \($0).", recordingPath: "/synthetic/\($0).wav",
                                     createdAt: Date(timeIntervalSince1970: 1_794_400_000 + Double($0) * 60))
        }
        let dictations = NotchHistoryPanel(
            entries: entries, activeRetranscriptionPath: nil, palette: .resolve(for: .dark),
            onCopy: { _ in true }, onPaste: { _ in }, onRetranscribe: { _ in },
            rowHeader: { index in
                counter.builds += 1
                return "\(index) min ago"
            }
        )
        let panel = NotchHistoryCategoryPanel(dictations: dictations, archive: archive, pager: pager)
            .environment(\.glassTabSolidPill, true)
        return hostView(panel, size: NSSize(width: 404, height: 276))
    }

    private func hostView<V: View>(_ view: V, size: NSSize) -> NSView {
        let host = NSHostingView(rootView: view)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        window.orderBack(nil)
        windows.append(window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        return host
    }

    /// One drawn frame: SwiftUI's update, layout and display, as a display cycle runs them.
    private func render(_ host: NSView) {
        RunLoop.main.run(until: Date())
        host.layoutSubtreeIfNeeded()
        host.displayIfNeeded()
    }

    private func click(at point: NSPoint, in window: NSWindow) {
        sendMouse(.leftMouseDown, at: point, in: window)
        sendMouse(.leftMouseUp, at: point, in: window)
    }

    private func sendMouse(_ type: NSEvent.EventType, at point: NSPoint, in window: NSWindow,
                           timestamp: Double = CACurrentMediaTime()) {
        guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                                             timestamp: timestamp, windowNumber: window.windowNumber,
                                             context: nil, eventNumber: 1, clickCount: 1,
                                             pressure: type == .leftMouseUp ? 0 : 1)
        else { return XCTFail("Could not make the window-local mouse event") }
        window.sendEvent(event)
    }

    private func descendant<View: NSView>(_ type: View.Type, in root: NSView) -> View? {
        if let match = root as? View { return match }
        for subview in root.subviews {
            if let match = descendant(type, in: subview) { return match }
        }
        return nil
    }

    /// The accessibility element with this identifier, with its frame in screen points.
    private func element(_ id: String, in root: NSView, byLabel: Bool = false) -> (id: String, frame: NSRect)? {
        func walk(_ node: Any, depth: Int) -> (id: String, frame: NSRect)? {
            guard depth < 40, let object = node as? NSObject else { return nil }
            let identifier = object.value(forKey: "accessibilityIdentifier") as? String ?? ""
            let frame = (object.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue ?? .zero
            let value = byLabel ? object.value(forKey: "accessibilityLabel") as? String : identifier
            if value == id, frame.width > 0 { return (identifier, frame) }
            for child in (object.value(forKey: "accessibilityChildren") as? [Any]) ?? [] {
                if let found = walk(child, depth: depth + 1) { return found }
            }
            return nil
        }
        return walk(root, depth: 0)
    }
}
