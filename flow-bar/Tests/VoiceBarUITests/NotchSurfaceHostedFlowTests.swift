import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// 2.4 Lane A flows, end to end in the real BarView inside the real non-activating FloatingPillPanel, offscreen.
/// Events go to the panel with `sendEvent` (the same harness as NotchHistoryHandleDragHostTests); the pointer never
/// moves and nothing is ever key. Each test drives one user flow through the surface machine and checks both the
/// machine and what the notch reports to the app (the presentation model's History-panel state).
@MainActor
final class NotchSurfaceHostedFlowTests: XCTestCase {
    private var windows: [NSWindow] = []

    override func tearDown() {
        MainActor.assumeIsolated {
            for window in windows {
                window.isReleasedWhenClosed = false
                window.orderOut(nil)
                window.close()
            }
            windows.removeAll()
        }
        super.tearDown()
    }

    private final class Router: BarCommandRouting {
        var actions: [String] = []
        var commands: [[String: Any]] = []
        func handlePrimaryTap() { actions.append("primary") }
        func handleCancel() { actions.append("cancel") }
        func handleStop() { actions.append("stop") }
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    private struct Harness {
        let state: VoiceState
        let router: Router
        let model: VoiceBarNotchPresentationModel
        let surface: NotchSurfaceModel
        let host: PillHostingView<BarView>
        let panel: FloatingPillPanel
        let rects: [CGRect]
        let paneRequests: PaneRequests
        let menuRequests: MenuRequests
    }

    /// How often the notch asked the app for its menu.
    final class MenuRequests { var count = 0 }

    /// The requests the Settings drawer hands its panes (the microphone control's scroll target, 0510 N9 / F4).
    final class PaneRequests { var byTab: [SettingsTab: SettingsTabRequest] = [:] }

    func testHideResetsMountedDrawerAndShowCanOpenSettingsAndSelectATab() throws {
        let harness = makeHarness()
        harness.surface.send(.openHistory)
        drain(0.5)
        XCTAssertTrue(harness.model.isHistoryPanelOpen)
        harness.state.snooze()
        harness.surface.hide()
        harness.panel.orderOut(nil)
        drain(0.1)
        XCTAssertNil(harness.surface.drawer)
        XCTAssertFalse(harness.model.isHistoryPanelOpen, "hidden drawer must unmount without waiting for a spring")
        harness.state.unsnooze()
        harness.panel.orderBack(nil)
        harness.surface.send(.openSettings(.general))
        drain(0.5)
        XCTAssertTrue(harness.model.isHistoryPanelOpen)
        harness.surface.send(.selectSettingsTab(.transcription))
        XCTAssertEqual(harness.surface.drawer, .settings(.transcription))
    }

    func testFirstClickSelectsSettingsTabInNonKeyPanel() throws {
        let h = makeHarness()
        openSettings(.general, in: h)
        let point = try settingsTabPoint(.history, in: h)
        try firstClick(point, in: h)
        wait({ h.surface.drawer == .settings(.history) }, seconds: 1)
        XCTAssertEqual(h.surface.drawer, .settings(.history))
    }

    func testFirstClickSelectsHistoryCategoryInNonKeyPanel() throws {
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let h = makeHarness(historyArchive: archive)
        try openHistory(h)
        XCTAssertEqual(archive.selectedScope, .recording)

        try firstClick(try historyCategoryPoint(in: h), in: h)
        wait({ archive.selectedScope == .ask }, seconds: 1)
        XCTAssertEqual(archive.selectedScope, .ask)
    }

    func testFirstClickSelectsHistoryCategoryInsideSettingsInNonKeyPanel() throws {
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let h = makeHarness(historyArchive: archive)
        openSettings(.history, in: h)
        XCTAssertEqual(archive.selectedScope, .recording)
        try firstClick(try historyCategoryPoint(in: h), in: h)
        wait({ archive.selectedScope == .ask }, seconds: 1)
        XCTAssertEqual(archive.selectedScope, .ask)
    }

    func testSettingsTabHostDoesNotAddAKeyViewStop() throws {
        let h = makeHarness()
        openSettings(.general, in: h)
        let point = try settingsTabPoint(.history, in: h)
        let hit = try XCTUnwrap(h.host.hitTest(point))
        let row = try XCTUnwrap(sequence(first: hit, next: \.superview).lazy
            .compactMap { $0 as? NotchTabBarHost.Host }.first)
        XCTAssertFalse(row.canBecomeKeyView)
        XCTAssertFalse(row.acceptsFirstResponder)
        try firstClick(point, in: h)
        wait({ h.surface.drawer == .settings(.history) }, seconds: 1)
        XCTAssertEqual(h.surface.drawer, .settings(.history))
        if let responder = h.panel.firstResponder as? NSView {
            XCTAssertFalse(responder === row || responder.isDescendant(of: row))
        }
    }

    func testPullFromUnselectedSettingsTabClosesWithoutChangingSelection() throws {
        let h = makeHarness()
        openSettings(.general, in: h, forPull: true)
        let point = try settingsTabPoint(.history, in: h)
        XCTAssertFalse(h.panel.isKeyWindow)
        try drag(from: point, dy: 180, in: h.panel, timedFlick: true)
        XCTAssertFalse(h.panel.isKeyWindow)
        XCTAssertNil(h.surface.drawer)
        XCTAssertEqual(h.surface.journal.last?.event, .dismiss(.dragUp))
        XCTAssertFalse(h.surface.journal.contains { $0.event == .selectSettingsTab(.history) })
    }

    func testPullFromSelectedSettingsTabClosesWithSidewaysWobble() throws {
        let h = makeHarness()
        openSettings(.dictionary, in: h, forPull: true)
        let point = try settingsTabPoint(.dictionary, in: h)
        try drag(from: point, dy: 180, in: h.panel, dx: 2, timedFlick: true)
        XCTAssertFalse(h.panel.isKeyWindow)
        XCTAssertNil(h.surface.drawer)
        XCTAssertEqual(h.surface.journal.last?.event, .dismiss(.dragUp))
        XCTAssertFalse(h.surface.journal.contains { entry in
            if case .selectSettingsTab = entry.event { return true }
            return false
        })
    }

    func testSelectedTabPullUsesTravelDeliveredOnlyOnMouseUp() throws {
        let h = makeHarness()
        openSettings(.dictionary, in: h, forPull: true)
        let start = try settingsTabPoint(.dictionary, in: h)
        // Deliver a queued gesture in one turn. The last drag still points down.
        // No intermediate move reports the reversal before the terminal sample.
        let t = ProcessInfo.processInfo.systemUptime - 1
        try send(.leftMouseDown, at: start, to: h.panel, timestamp: t)
        try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - 8), to: h.panel, timestamp: t + 0.05)
        XCTAssertTrue(h.model.isHistoryPullActive)
        try send(.leftMouseUp, at: NSPoint(x: start.x, y: start.y + 300), to: h.panel, timestamp: t + 0.10)
        wait { h.surface.drawer == nil }
        XCTAssertNil(h.surface.drawer)
        XCTAssertEqual(h.surface.journal.last?.event, .dismiss(.dragUp))
        XCTAssertFalse(h.panel.isKeyWindow)
    }

    func testPullFromUnselectedHistoryCategoryClosesWithoutChangingSelection() throws {
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let h = makeHarness(historyArchive: archive)
        try openHistory(h, forPull: true)
        XCTAssertFalse(h.panel.isKeyWindow)
        try drag(from: try historyCategoryPoint(in: h), dy: 180, in: h.panel, timedFlick: true)
        XCTAssertFalse(h.panel.isKeyWindow)
        XCTAssertNil(h.surface.drawer)
        XCTAssertEqual(h.surface.journal.last?.event, .dismiss(.dragUp))
        XCTAssertEqual(archive.selectedScope, .recording)
    }

    func testPullFromSelectedHistoryCategoryClosesWithSidewaysWobble() throws {
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let h = makeHarness(historyArchive: archive)
        try openHistory(h, forPull: true)
        XCTAssertEqual(archive.selectedScope, .recording)
        let point = try historyCategoryPoint(in: h, scope: .recording)
        try drag(from: point, dy: 180, in: h.panel, dx: 2, timedFlick: true)
        XCTAssertFalse(h.panel.isKeyWindow)
        XCTAssertNil(h.surface.drawer)
        XCTAssertEqual(h.surface.journal.last?.event, .dismiss(.dragUp))
        XCTAssertEqual(archive.selectedScope, .recording)
    }

    private func waitForPullRow(in h: Harness, history: Bool) {
        // AppKit can hit the native row before BarView admits a body drag. The drawer
        // has reported mounting, so a spring started here bounds its progress from below.
        let opening = NotchHistorySpringFlight(
            from: 0, to: 1, velocity: 0, start: NotchHistoryClock.now(),
            response: NotchHistoryMorph.openResponse, dampingFraction: NotchHistoryMorph.openDampingFraction
        )
        func findRow(_ view: NSView) -> NotchTabBarHost.Host? {
            if let row = view as? NotchTabBarHost.Host,
               (row.identifier?.rawValue == "history-selector-keyboard-host") == history { return row }
            return view.subviews.lazy.compactMap(findRow).first
        }
        func ready() -> Bool {
            guard opening.value(at: NotchHistoryClock.now()) > 0.98 else { return false }
            h.host.layoutSubtreeIfNeeded()
            guard let row = findRow(h.host), !row.bounds.isEmpty else { return false }
            let point = row.convert(NSPoint(x: row.bounds.midX, y: row.bounds.midY), to: nil)
            guard let hit = h.host.hitTest(point) else { return false }
            return hit === row || hit.isDescendant(of: row)
        }
        wait(ready)
        XCTAssertTrue(ready(), "The tab row must receive hits before the pull")
    }

    private func openSettings(_ tab: SettingsTab, in h: Harness, forPull: Bool = false) {
        h.surface.send(.openSettings(tab))
        wait { h.model.isHistoryPanelOpen }
        resize(h)
        if forPull { waitForPullRow(in: h, history: false) } else { drain(0.8) }
        XCTAssertEqual(h.surface.drawer, .settings(tab))
    }

    private func settingsTabPoint(_ tab: SettingsTab, in h: Harness) throws -> NSPoint {
        let probe = try XCTUnwrap(descendant(NotchSettingsTabSwipeMonitor.Probe.self, in: h.host))
        let metrics = NotchTabLayout.metrics(width: probe.bounds.width)
        let index = try XCTUnwrap(SettingsTab.allCases.firstIndex(of: tab))
        let slot = metrics.slotFrames(NotchSettingsDrawer.glassTabs)[index]
        return probe.convert(NSPoint(x: slot.midX, y: metrics.height / 2), to: nil)
    }

    private func historyCategoryPoint(in h: Harness, scope: SettingsHistoryScope = .ask) throws -> NSPoint {
        func find(_ view: NSView) -> NSView? {
            if view.identifier?.rawValue == "history-selector-keyboard-host" { return view }
            return view.subviews.lazy.compactMap(find).first
        }
        let row = try XCTUnwrap(find(h.host))
        let scopes = SettingsHistoryScope.allCases
        let tabs = scopes.map { GlassTab(title: $0.title, spokenLabel: $0.title) }
        let index = try XCTUnwrap(scopes.firstIndex(of: scope))
        let metrics = NotchTabLayout.historyMetrics(width: row.bounds.width)
        let slot = metrics.slotFrames(tabs)[index]
        return row.convert(NSPoint(x: slot.midX, y: row.bounds.midY), to: nil)
    }

    private func firstClick(_ point: NSPoint, in h: Harness,
                            file: StaticString = #filePath, line: UInt = #line) throws {
        XCTAssertFalse(h.panel.isKeyWindow, file: file, line: line)
        let down = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: h.panel.windowNumber, context: nil,
            eventNumber: 1, clickCount: 1, pressure: 1))
        let target = try XCTUnwrap(h.host.hitTest(point), file: file, line: line)
        // Constructed events sent directly to NSWindow bypass AppKit's click-through check.
        // Apply that check to the actual hit view before dispatching the complete click.
        guard target.acceptsFirstMouse(for: down) else {
            XCTFail("\(type(of: target)) rejected the first mouse-down", file: file, line: line)
            return
        }
        h.panel.sendEvent(down)
        drain()
        try send(.leftMouseUp, at: point, to: h.panel)
        XCTAssertFalse(h.panel.isKeyWindow, file: file, line: line)
    }

    private func descendant<T: NSView>(_ type: T.Type, in view: NSView) -> T? {
        if let match = view as? T { return match }
        return view.subviews.lazy.compactMap { self.descendant(type, in: $0) }.first
    }

    private func drain(_ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private func send(_ type: NSEvent.EventType, at point: NSPoint, to panel: NSWindow,
                      clickCount: Int = 1, timestamp: TimeInterval? = nil) throws {
        panel.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(
            with: type, location: point, modifierFlags: [], timestamp: timestamp ?? ProcessInfo.processInfo.systemUptime,
            windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: clickCount,
            pressure: type == .leftMouseUp ? 0 : 1
        )))
    }

    private func click(_ point: NSPoint, in panel: NSWindow) throws {
        try send(.leftMouseDown, at: point, to: panel)
        try send(.leftMouseUp, at: point, to: panel)
    }

    /// A press, then a drag in `steps` to `dy` (window space: negative is down the screen), then release.
    private func drag(from start: NSPoint, dy: CGFloat, steps: Int = 12, in panel: NSWindow, dx: CGFloat = 0,
                      timedFlick: Bool = false, beforeRelease: () -> Void = {}) throws {
        // The 180 pt Settings pull needs flick velocity. Rendering must not set input speed.
        let t = ProcessInfo.processInfo.systemUptime
        try send(.leftMouseDown, at: start, to: panel, timestamp: timedFlick ? t : nil)
        drain()
        for step in 1 ... steps {
            let progress = CGFloat(step) / CGFloat(steps)
            try send(.leftMouseDragged, at: NSPoint(x: start.x + dx * progress, y: start.y + dy * progress),
                     to: panel, timestamp: timedFlick ? t + 0.05 + Double(step - 1) * 0.02 : nil)
            drain(0.02)
        }
        beforeRelease()
        try send(.leftMouseUp, at: NSPoint(x: start.x + dx, y: start.y + dy), to: panel,
                 timestamp: timedFlick ? t + 0.05 + Double(steps) * 0.02 : nil)
        drain(0.8)
    }

    private func wait(_ condition: () -> Bool, seconds: TimeInterval = 3) {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline { drain() }
    }

    private func layout(_ model: VoiceBarNotchPresentationModel) -> VoiceBarPanelLayout {
        VoiceBarPanelLayout.make(
            presentation: model.presentation,
            interactionConfiguration: VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, trailingControlCountFromCore: 2),
            canvasGeometry: VoiceBarNotchMorphCanvasLayout.resolve(for: model.presentation).canvasGeometry
        )
    }

    private func resize(_ harness: Harness) {
        let size = layout(harness.model).panelSize
        harness.panel.setContentSize(size)
        harness.host.frame = NSRect(origin: .zero, size: size)
        harness.host.layoutSubtreeIfNeeded()
    }

    private func makeHarness(
        entries: Int = 20, usesPresentationModel: Bool = true,
        historyArchive: NotchHistoryArchiveStore? = nil, pane: ((SettingsTab) -> AnyView)? = nil,
        batchLauncher: Bool = false
    ) -> Harness {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
            keepsExpandedInDevState: false
        )
        state.isConnected = true
        state.isCollapsed = false
        state.isHovering = true
        state.recentTranscriptionEntries = (0 ..< entries).map { index in
            RecentTranscriptionEntry(text: "Synthetic history row \(index + 1).", recordingPath: "/synthetic/\(index).wav",
                                     createdAt: Date().addingTimeInterval(Double(-60 * index)))
        }
        let router = Router()
        state.sendCommand = { router.commands.append($0) }
        state.recordingTimingClock = { 100 }
        let model = VoiceBarNotchPresentationModel()
        let surface = NotchSurfaceModel()
        surface.log = { _ in }
        let paneRequests = PaneRequests()
        let menuRequests = MenuRequests()
        let context = NotchSettingsDrawerContext(updates: nil, pane: { tab, request in
            paneRequests.byTab[tab] = request
            return pane?(tab) ?? AnyView(EmptyView())
        })
        var bar = BarView(
            state: state, commandRouter: router, onOpenSettings: {}, onOpenHistory: {},
            presentationModel: usesPresentationModel ? model : nil, includesPanelOutsets: true,
            onOpenNotchMenu: { menuRequests.count += 1 }, surface: surface, settingsDrawer: context
        )
        if let historyArchive { bar = bar.historyCategories(archive: historyArchive) }
        let host = PillHostingView(rootView: bar)
        host.activeHitTestProvider = { _ in true }
        host.renderedSurfaceHitTestProvider = { _ in true }
        let panel = FloatingPillPanel(content: host)
        panel.isPillDragEnabled = false
        panel.setFrameOrigin(NSPoint(x: -100_000, y: -100_000))
        panel.orderBack(nil)
        windows.append(panel)
        model.setHovered(true)
        let launcher = layout(model)
        panel.setContentSize(launcher.panelSize)
        host.frame = NSRect(origin: .zero, size: launcher.panelSize)
        host.layoutSubtreeIfNeeded()
        if !batchLauncher { drain(0.3) }
        let rects = VoiceBarNotchHitRegion(
            geometry: launcher.presentation.geometry,
            configuration: VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, trailingControlCountFromCore: 2)
        ).rects.map { $0.offsetBy(dx: launcher.visibleContentRect.minX, dy: launcher.visibleContentRect.minY) }
        return Harness(state: state, router: router, model: model, surface: surface, host: host, panel: panel, rects: rects,
                       paneRequests: paneRequests, menuRequests: menuRequests)
    }

    private func center(_ rect: CGRect) -> NSPoint { NSPoint(x: rect.midX, y: rect.midY) }

    /// The control rects for the window as it is sized NOW (the window grows when a drawer opens, and window
    /// space is unflipped, so the band moves up in window coordinates).
    private func control(_ index: Int, _ harness: Harness) -> NSPoint {
        let current = layout(harness.model)
        let rects = VoiceBarNotchHitRegion(
            geometry: current.presentation.geometry,
            configuration: VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, trailingControlCountFromCore: 2)
        ).rects.map { $0.offsetBy(dx: current.visibleContentRect.minX, dy: current.visibleContentRect.minY) }
        return center(rects[index])
    }

    private func openHistory(_ harness: Harness, forPull: Bool = false) throws {
        try click(center(harness.rects[2]), in: harness.panel)
        wait { harness.model.isHistoryPanelOpen }
        resize(harness)
        if forPull { waitForPullRow(in: harness, history: true) } else { drain(1.0) }
    }

    /// The point `fromTop` points below the top of the screen on the notch's centre line, in window space.
    private func notchPoint(_ harness: Harness, fromTop: CGFloat) -> NSPoint {
        let height = harness.panel.contentView?.bounds.height ?? harness.host.bounds.height
        let core = harness.rects[0].union(harness.rects[harness.rects.count - 1])
        return NSPoint(x: core.midX, y: height - 17 - fromTop)
    }

    func testTheHistoryControlOpensHistoryCollapsedAtSixRows() throws {
        let harness = makeHarness()
        try openHistory(harness)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
        XCTAssertEqual(harness.model.historyRows, 6)
        try click(control(2, harness), in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer, "the History control toggles it closed")
        XCTAssertEqual(harness.surface.journal.last?.event, .dismiss(.toggle))
    }

    /// Dismissal wins over the release of a drag that began before it, including an armed Settings pull.
    func test0449OutsideDismissalCannotBeUndoneByAnInFlightDrawerRelease() throws {
        for dy: CGFloat in [-140, 80] {
            let h = makeHarness()
            try openHistory(h)
            let start = notchPoint(h, fromTop: 120)
            try send(.leftMouseDown, at: start, to: h.panel)
            drain()
            let end = NSPoint(x: start.x, y: start.y + dy)
            try send(.leftMouseDragged, at: end, to: h.panel)
            drain(0.05)
            let dismissal = NotchDrawerDismissal { h.surface.send(.dismiss($0)) }
            dismissal.handleGlobalMouseDown()
            // Release in the same turn, before SwiftUI can observe the dismissal.
            XCTAssertNil(h.surface.drawer)
            let count = h.surface.journal.count
            try send(.leftMouseUp, at: end, to: h.panel)
            drain(1)
            XCTAssertNil(h.surface.drawer, "[0449] a late release must not reopen after outside dismissal")
            XCTAssertFalse(h.model.isHistoryPanelOpen, "[0449] no drawn drawer remains after dismissal")
            XCTAssertFalse(h.surface.journal.dropFirst(count).contains { entry in
                if case .openHistory = entry.event { return true }
                if case .openSettings = entry.event { return true }
                return false
            }, "[0449] dismissal wins over an older pointer gesture")
        }
    }

    /// 2.4 design: an upward drag on open History rows closes the drawer.
    func testDraggingTheOpenHistoryBodyUpClosesIt() throws {
        let harness = makeHarness()
        try openHistory(harness)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
        try drag(from: notchPoint(harness, fromTop: 200), dy: 180, in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer)
        XCTAssertEqual(harness.surface.journal.last?.event, .dismiss(.dragUp))
        wait { !harness.model.isHistoryPanelOpen }
        XCTAssertFalse(harness.model.isHistoryPanelOpen, "the panel unmounts once the spring settles")
    }

    /// 2.4 design: pulling open History farther downward switches to Settings.
    func testPullingHistoryFurtherDownOpensTheSettingsDrawer() throws {
        let harness = makeHarness()
        try openHistory(harness)
        try drag(from: notchPoint(harness, fromTop: 120), dy: -140, in: harness.panel)
        wait { harness.surface.drawer == .settings(.general) }
        XCTAssertEqual(harness.surface.drawer, .settings(.general))
        XCTAssertEqual(harness.model.historyRows, NotchSettingsDrawerPresentation.rows, "Settings has its own height")
    }

    func testTheGearOpensSettingsInTheNotchAndClosesItAgain() throws {
        let harness = makeHarness()
        try click(center(harness.rects[3]), in: harness.panel)
        wait { harness.surface.drawer != nil }
        XCTAssertEqual(harness.surface.drawer, .settings(.general))
        wait { harness.model.isHistoryPanelOpen }
        resize(harness)
        drain(1.0)
        try click(control(3, harness), in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer)
    }

    /// 0510 R3/N8: a capture starting under an open drawer keeps it, and a drawer opens during one.
    func testRecordingKeepsAnOpenDrawerAndAllowsANewOne() throws {
        let harness = makeHarness()
        try click(center(harness.rects[3]), in: harness.panel)
        wait { harness.surface.drawer != nil }
        harness.surface.send(.recordingChanged(true))
        XCTAssertEqual(harness.surface.drawer, .settings(.general))
        XCTAssertEqual(harness.surface.send(.openHistory).isRefusal, false)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
    }
}

private extension NotchSurfaceOutcome {
    var isRefusal: Bool {
        if case .refused = self { return true }
        return false
    }
}

extension NotchSurfaceHostedFlowTests {
    /// A pull measured from the top of the screen, the panel resized before every event as the app does (its top
    /// stays pinned while the drawer grows it), so the pointer stays where the user's would be.
    private func pull(_ harness: Harness, fromTop start: CGFloat, toTop end: CGFloat, steps: Int = 12) throws {
        resize(harness)
        try send(.leftMouseDown, at: notchPoint(harness, fromTop: start), to: harness.panel)
        drain()
        for step in 1 ... steps {
            resize(harness)
            let top = start + (end - start) * CGFloat(step) / CGFloat(steps)
            try send(.leftMouseDragged, at: notchPoint(harness, fromTop: top), to: harness.panel)
            drain(0.02)
        }
        resize(harness)
        try send(.leftMouseUp, at: notchPoint(harness, fromTop: end), to: harness.panel)
        drain(0.8)
    }

    enum Activity: String, CaseIterable { case launcher, recording, transcribing, typed }

    /// Puts the notch in `activity` the way the app feeds it (VoiceState plus the presentation model's envelope).
    private func enter(_ activity: Activity, _ harness: Harness, batchRecording: Bool = false) {
        let fixed = VoiceBarNotchContract.fixedWingWidth
        // Owner r2: the app sends the launcher's left wing for transcribing and an idle notice (VoiceBarPresentation).
        let left = VoiceBarNotchContract.launcherLeadingWingWidth
        switch activity {
        case .launcher:
            return
        case .recording:
            harness.state.mode = .recording
            harness.model.updateOperationalEnvelope(
                hasTeleprompter: false, isRecording: true, hasCompactStatus: false,
                recordingLeadingWingWidth: fixed, recordingTrailingWingWidth: VoiceBarNotchContract.recordingTrailingWingWidth)
        case .transcribing:
            harness.state.mode = .transcribing
            harness.model.updateOperationalEnvelope(
                hasTeleprompter: false, isRecording: false, hasCompactStatus: true,
                compactStatusLeadingWingWidth: left, compactStatusTrailingWingWidth: fixed)
        case .typed:
            harness.state.mode = .idle
            harness.state.confirmationText = "Typed"
            harness.model.updateOperationalEnvelope(
                hasTeleprompter: false, isRecording: false, hasCompactStatus: true,
                compactStatusLeadingWingWidth: left, compactStatusTrailingWingWidth: 60)
        }
        resize(harness)
        if !batchRecording { drain(0.6) }
    }

    /// 0510 N7 (R3): History pulls down from the notch while recording, transcribing and on Typed, not only from
    /// the launcher; the band keeps the activity's own wings above it.
    func testN7HistoryPullsDownInEveryNonSpeechState() throws {
        for activity in Activity.allCases {
            let harness = makeHarness()
            enter(activity, harness)
            try pull(harness, fromTop: 12, toTop: 230)
            wait { harness.surface.drawer != nil }
            XCTAssertEqual(harness.surface.drawer?.isHistory, true, "[N7] History pulls down while \(activity)")
            if activity != .launcher {
                XCTAssertEqual(harness.model.presentation.visualState, .history, "[N7] the drawer shows (\(activity))")
                XCTAssertNotEqual(harness.model.presentation.bandState, .hoverLauncher,
                                  "[N7] the band keeps the \(activity) wings above the drawer")
            }
            harness.panel.orderOut(nil)
        }
    }

    /// Review F3: with no History rows, the pull is Settings' own route while recording, transcribing and on the
    /// launcher (the recording wing has no gear); History never opens empty.
    func testF3WithNoHistoryThePullOpensSettingsEvenWhileRecording() throws {
        for activity in [Activity.launcher, .recording, .transcribing] {
            let harness = makeHarness(entries: 0)
            enter(activity, harness)
            try pull(harness, fromTop: 12, toTop: 300)
            wait { harness.surface.drawer != nil }
            XCTAssertEqual(harness.surface.drawer, .settings(.general), "[F3] Settings pulls down while \(activity)")
            harness.panel.orderOut(nil)
        }
    }

    func testTranscribingButtonsOpenBothDrawersWithoutRecordingCommands() throws {
        for tooltip in ["Settings", "History"] {
            let h = makeHarness()
            enter(.transcribing, h)
            try click(try drawnControl(tooltip, h), in: h.panel)
            wait { h.surface.drawer != nil }
            if tooltip == "Settings" { XCTAssertEqual(h.surface.drawer, .settings(.general)) }
            else { XCTAssertTrue(h.surface.drawer?.isHistory == true) }
            XCTAssertEqual(h.state.mode, .transcribing)
            XCTAssertTrue(h.router.commands.isEmpty)
            XCTAssertTrue(h.router.actions.isEmpty)
        }
    }

    /// 0510 N9 (R4): the microphone opens Settings › General in each allowed state. While transcribing it sits
    /// one pitch outside the decorative spinner; launcher and Typed keep the usual core-side slot.
    func testN9TheMicrophoneControlOpensTheNotchMicrophoneSettingEverywhere() throws {
        for activity in [Activity.launcher, .transcribing, .typed] {
            let harness = makeHarness()
            enter(activity, harness)
            XCTAssertEqual(harness.model.presentation.geometry.leadingWingWidth,
                           VoiceBarNotchContract.launcherLeadingWingWidth,
                           "[N9] \(activity): the same two-slot left wing")
            let current = layout(harness.model)
            // VoiceBarApp.notchInteractionConfiguration is in the executable target, which this UI test target
            // does not import. Mirror its transcribing-only inset using the same presentation constant.
            let configuration = activity == .transcribing
                ? VoiceBarNotchInteractionConfiguration(
                    leadingControlCount: 1, leadingCoreInset: VoiceBarPresentation.transcribingMicrophoneCoreInset)
                : VoiceBarNotchInteractionConfiguration(leadingControlCount: 1)
            let chevron = VoiceBarNotchHitRegion(
                geometry: current.presentation.geometry,
                configuration: configuration
            ).rects[0].offsetBy(dx: current.visibleContentRect.minX, dy: current.visibleContentRect.minY)
            let clickPoint = center(chevron)
            if activity == .transcribing {
                let spinnerRect = VoiceBarNotchHitRegion(
                    geometry: current.presentation.geometry,
                    configuration: VoiceBarNotchInteractionConfiguration(
                        leadingControlCount: 1, leadingCoreInset: VoiceBarPresentation.transcribingSpinnerCoreInset)
                ).rects[0].offsetBy(dx: current.visibleContentRect.minX, dy: current.visibleContentRect.minY)
                XCTAssertFalse(spinnerRect.contains(clickPoint), "[N9] click the microphone, outside the decorative spinner")
            }
            try click(clickPoint, in: harness.panel)
            wait { harness.surface.drawer != nil }
            XCTAssertEqual(harness.surface.drawer, .settings(.general), "[N9] \(activity): the chevron opens General")
            wait { harness.paneRequests.byTab[.general]?.focus != nil }
            XCTAssertEqual(harness.paneRequests.byTab[.general]?.focus, .microphonePriority,
                           "[N9] \(activity): General is asked to scroll to Microphone priority")
            harness.panel.orderOut(nil)
        }
    }

    // MARK: C7-W (reported 2026-11-11): short notch clicks must register

    /// A point on the band's right wing (the recording time and meter), `fromTop` points below the screen's top.
    private func wingPoint(_ harness: Harness, fromTop: CGFloat = 16) -> NSPoint {
        let point = notchPoint(harness, fromTop: fromTop)
        let geometry = harness.model.presentation.geometry
        return NSPoint(x: point.x + geometry.coreWidth / 2 + 40, y: point.y)
    }

    /// His fast attempts were clicks on the timer and the waveform, and nothing happened: only a pull opened History.
    /// A click there opens History, and the same click closes it.
    func testC7WAClickOnTheRecordingWingOpensHistoryAndClosesIt() throws {
        let harness = makeHarness()
        enter(.recording, harness)
        try click(wingPoint(harness), in: harness.panel)
        wait { harness.surface.drawer != nil }
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed), "[C7-W] a click on the recording wing opens History")
        wait { harness.model.isHistoryPanelOpen }
        resize(harness)
        drain(1.0)
        try click(wingPoint(harness), in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer, "[C7-W] the same click closes it")
        XCTAssertEqual(harness.menuRequests.count, 0, "a wing click never asks for the notch menu")
    }

    /// A burst of quick clicks (60 ms apart) is handled click by click: open, close, open, close, open.
    func testC7WABurstOfFastWingClicksIsHandledClickByClick() throws {
        let harness = makeHarness()
        enter(.recording, harness)
        for index in 1 ... 5 {
            resize(harness)
            try click(wingPoint(harness), in: harness.panel)
            drain(0.06)
            XCTAssertEqual(harness.surface.drawer != nil, index % 2 == 1, "[C7-W] click \(index) of the burst")
        }
        let toggles = harness.surface.journal.filter { entry in
            if case .openHistory = entry.event { return true }
            if case .dismiss(.toggle) = entry.event { return true }
            return false
        }
        XCTAssertEqual(toggles.count, 5, "[C7-W] every click of the burst reached the surface")
    }

    /// A short dab (the pointer slips a few points while clicking) is still a click; a real flick stays a pull.
    func testC7WAShortDabOnTheWingIsAClick() throws {
        for travel: CGFloat in [3, 6, 10] {
            let harness = makeHarness()
            enter(.recording, harness)
            let start = wingPoint(harness)
            try send(.leftMouseDown, at: start, to: harness.panel)
            try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - travel / 2), to: harness.panel)
            try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - travel), to: harness.panel)
            try send(.leftMouseUp, at: NSPoint(x: start.x, y: start.y - travel), to: harness.panel)
            wait({ harness.surface.drawer != nil }, seconds: 1)
            XCTAssertEqual(harness.surface.drawer, .history(.collapsed), "[C7-W] a \(travel) pt dab opens History")
            harness.panel.orderOut(nil)
        }
    }

    /// VB-009: real BarView events, with exactly one surface action per press/release.
    func testVB009FortyMillisecondClickMatchesSlowClick() throws {
        for duration in [0.04, 0.3] {
            for recording in [false, true] {
                let h = makeHarness()
                if recording { enter(.recording, h) }
                let start = recording ? wingPoint(h) : notchPoint(h, fromTop: 16)
                let journalStart = h.surface.journal.count
                try send(.leftMouseDown, at: start, to: h.panel)
                drain(duration)
                try send(.leftMouseUp, at: start, to: h.panel)
                drain(0.1)
                if recording {
                    XCTAssertEqual(h.surface.drawer, .history(.collapsed))
                    XCTAssertEqual(h.surface.journal.dropFirst(journalStart).filter {
                        if case .openHistory = $0.event { return true }; return false
                    }.count, 1)
                    XCTAssertEqual(h.menuRequests.count, 0)
                } else {
                    XCTAssertEqual(h.menuRequests.count, 1)
                    XCTAssertNil(h.surface.drawer)
                }
                resize(h)
                try terminalShot("vb009-click-\(duration)-recording-\(recording)", h)
            }
        }
    }

    func testVB009BareShortFlickAndBandEdgePullMatchSlowOpen() throws {
        for fromTop: CGFloat in [16, VoiceBarNotchContract.topHeight - 1] {
            for distance: CGFloat in [6, 8, 10, 220] {
                let h = makeHarness()
                // The layout has a bottom shadow, no top shadow. The legacy notchPoint helper
                // subtracts that 17 pt from the top too, putting a nominal y=31 at y=48.
                let current = layout(h.model)
                let geometry = current.presentation.geometry
                let start = NSPoint(
                    x: current.visibleContentRect.minX + geometry.coreOriginX + geometry.coreWidth / 2,
                    y: current.visibleContentRect.maxY - fromTop
                )
                let canvasY = current.panelSize.height - start.y
                XCTAssertEqual(canvasY, fromTop, accuracy: 0.001, "press the actual band edge")
                XCTAssertTrue(NotchHistoryPull.accepts(y: canvasY), "the fixture must start inside the pull band")
                let end = NSPoint(x: start.x, y: start.y - distance)
                let journalStart = h.surface.journal.count
                // Gesture speed comes from event timestamps, independent of runner scheduling and rendering.
                let t0 = ProcessInfo.processInfo.systemUptime
                let duration = distance == 220 ? 0.3 : 0.01
                try send(.leftMouseDown, at: start, to: h.panel, timestamp: t0)
                // Deliberately delay handling beyond a short flick's velocity threshold. Event timestamps still
                // describe a 10 ms flick, so handler-clock product code must fail even on a fast test host.
                drain(0.2)
                // Only one changed sample: no later event can repair a lost initial velocity.
                try send(.leftMouseDragged, at: end, to: h.panel, timestamp: t0 + duration)
                try send(.leftMouseUp, at: end, to: h.panel, timestamp: t0 + duration)
                drain(0.1)
                XCTAssertEqual(h.surface.drawer, .history(.collapsed), "start \(fromTop), travel \(distance)")
                XCTAssertEqual(h.surface.journal.dropFirst(journalStart).filter {
                    if case .openHistory = $0.event { return true }; return false
                }.count, 1, "exactly one open")
                XCTAssertEqual(h.menuRequests.count, 0, "a pull must not become a menu click")
                resize(h)
                try terminalShot("vb009-pull-y\(fromTop)-d\(distance)", h)
            }
        }
    }

    func testVB009ClickImmediatelyAfterHoverInOpensMenuOnce() throws {
        let h = makeHarness()
        h.state.isHovering = false
        h.model.setHovered(false)
        drain(0.3)
        h.state.isHovering = true
        h.model.setHovered(true)
        resize(h)
        try click(notchPoint(h, fromTop: 16), in: h.panel)
        drain(0.1)
        XCTAssertEqual(h.menuRequests.count, 1)
        XCTAssertNil(h.surface.drawer)
        try terminalShot("vb009-immediate-hover", h)
    }

    /// Give each gesture its own panel, state and router. Start each full wait
    /// after the last panel begins its transition. Deliver mouse events serially.
    private func recordingPanels(_ mode: String, count: Int, drawerOpen: Bool = false) -> [Harness] {
        let panels = (0 ..< count).map { _ in makeHarness(batchLauncher: true) }
        drain(0.3)
        for h in panels {
            h.state.handleEvent(["type": "state", "state": "recording", "mode": mode, "capture_id": 73])
            h.state.handleEvent(["type": "audio_level", "rms": 0.0])
            enter(.recording, h, batchRecording: true)
        }
        drain(0.6)
        for h in panels {
            h.router.actions.removeAll()
            h.router.commands.removeAll()
        }
        if drawerOpen {
            for h in panels {
                XCTAssertNil(h.surface.drawer)
                assertTakeUnchanged(h, mode: mode)
                h.surface.send(.openHistory)
            }
            drain(1)
            for h in panels { resize(h) }
        }
        return panels
    }

    private func recordingHarness(_ mode: String, drawerOpen: Bool = false, panel: Harness? = nil) -> Harness {
        let h = panel ?? recordingPanels(mode, count: 1, drawerOpen: drawerOpen)[0]
        // A gesture in an earlier panel must not have reached this one.
        XCTAssertTrue(h.host.window === h.panel)
        XCTAssertEqual(h.surface.drawer, drawerOpen ? .history(.collapsed) : nil)
        XCTAssertEqual(h.model.isHistoryPanelOpen, drawerOpen)
        assertTakeUnchanged(h, mode: mode)
        return h
    }

    /// Resolve the actual drawn control's native tooltip view, including its production inset and slot count.
    private func drawnControl(_ tooltip: String, _ h: Harness) throws -> NSPoint {
        func find(_ view: NSView) -> NSView? {
            if view.toolTip == tooltip, !view.visibleRect.isEmpty { return view }
            return view.subviews.lazy.compactMap(find).first
        }
        h.host.layoutSubtreeIfNeeded()
        let view = try XCTUnwrap(find(h.host), "\(tooltip) must be drawn")
        return center(view.convert(view.bounds, to: nil))
    }

    private func assertTakeUnchanged(_ h: Harness, mode: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(h.state.mode, .recording, file: file, line: line)
        XCTAssertEqual(h.state.recordingMode, mode, file: file, line: line)
        XCTAssertTrue(h.state.isRecordingCaptureOpen, file: file, line: line)
        XCTAssertFalse(h.state.isRecordingPaused, file: file, line: line)
        XCTAssertFalse(h.state.isRecordingHoldEngaged, file: file, line: line)
        XCTAssertEqual(h.state.recordingActiveElapsedMilliseconds(), 0, file: file, line: line)
        XCTAssertTrue(h.router.actions.isEmpty, "no recording router action", file: file, line: line)
        XCTAssertTrue(h.router.commands.isEmpty, "no daemon intent", file: file, line: line)
    }

    func testC7WDrawnRecordingControlsDeliverExactlyTheirOwnAction() throws {
        for mode in ["ptt", "vad"] {
            for open in [false, true] {
                let extra = mode == "ptt" ? "Mute microphone" : "Lock recording"
                let labels = ["Stop recording", extra, "Cancel recording"]
                let panels = recordingPanels(mode, count: labels.count, drawerOpen: open)
                for (index, label) in labels.enumerated() {
                    let h = recordingHarness(mode, drawerOpen: open, panel: panels[index])
                    let drawer = h.surface.drawer
                    let journalCount = h.surface.journal.count
                    try click(drawnControl(label, h), in: h.panel)
                    drain(0.2)
                    XCTAssertEqual(h.surface.drawer, drawer, "\(mode) \(label), open=\(open)")
                    XCTAssertEqual(h.surface.journal.count, journalCount, "a control must not toggle a drawer")
                    XCTAssertEqual(h.router.actions, label == extra ? [] : [label == "Stop recording" ? "stop" : "cancel"])
                    XCTAssertEqual(h.router.commands.count, label == extra ? 1 : 0)
                    if label == extra {
                        let command = try XCTUnwrap(h.router.commands.first)
                        XCTAssertEqual(command["cmd"] as? String, mode == "ptt" ? "set_recording_pause" : "set_recording_hold")
                        XCTAssertNotNil(command["id"] as? String)
                        if mode == "ptt" {
                            XCTAssertEqual(command["capture_id"] as? Int, 73)
                            XCTAssertEqual(command["paused"] as? Bool, true)
                        } else {
                            XCTAssertEqual(command["engaged"] as? Bool, true)
                        }
                    }
                    XCTAssertEqual(h.state.isRecordingPaused, mode == "ptt" && label == extra)
                    XCTAssertEqual(h.state.isRecordingHoldEngaged, mode == "vad" && label == extra)
                    XCTAssertEqual(h.state.mode, .recording)
                    XCTAssertEqual(h.state.recordingMode, mode)
                    XCTAssertTrue(h.state.isRecordingCaptureOpen)
                    h.panel.orderOut(nil)
                }
            }
        }
    }

    func testC7WNonControlClicksDabsAndBurstNeverMutateTheTake() throws {
        for mode in ["ptt", "vad"] {
            for open in [false, true] {
                let travels: [CGFloat] = [0, 3, 6, 10]
                let panels = recordingPanels(mode, count: travels.count + 1, drawerOpen: open)
                for (index, travel) in travels.enumerated() {
                    let h = recordingHarness(mode, drawerOpen: open, panel: panels[index])
                    let start = wingPoint(h)
                    try send(.leftMouseDown, at: start, to: h.panel)
                    if travel > 0 {
                        try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - travel), to: h.panel)
                    }
                    try send(.leftMouseUp, at: NSPoint(x: start.x, y: start.y - travel), to: h.panel)
                    drain(0.3)
                    XCTAssertEqual(h.surface.drawer != nil, !open, "\(mode) \(travel) pt, open=\(open)")
                    assertTakeUnchanged(h, mode: mode)
                    h.panel.orderOut(nil)
                }
                let h = recordingHarness(mode, drawerOpen: open, panel: panels[travels.count])
                for index in 1 ... 5 {
                    resize(h)
                    let point = wingPoint(h)
                    try send(.leftMouseDown, at: point, to: h.panel, clickCount: index == 2 ? 2 : 1)
                    try send(.leftMouseUp, at: point, to: h.panel, clickCount: index == 2 ? 2 : 1)
                    drain(0.06)
                    XCTAssertEqual(h.surface.drawer != nil, open != (index % 2 == 1))
                    assertTakeUnchanged(h, mode: mode)
                }
                drain(1)
                XCTAssertEqual(h.surface.drawer != nil, !open, "the burst settles in its final state")
                XCTAssertEqual(h.model.isHistoryPanelOpen, !open)
                assertTakeUnchanged(h, mode: mode)
                h.panel.orderOut(nil)
            }
        }
    }

    func testC7WLeftWingOffControlsDoesNotMutateTheTake() throws {
        for mode in ["ptt", "vad"] {
            for open in [false, true] {
                let h = recordingHarness(mode, drawerOpen: open)
                let g = h.model.presentation.geometry
                let core = notchPoint(h, fromTop: 16)
                let point = NSPoint(x: core.x - g.coreWidth / 2 - g.leadingWingWidth + 3, y: core.y)
                try click(point, in: h.panel)
                drain(0.3)
                // The rounded outer edge may reject the drawer gesture, but must never reach a capture control.
                assertTakeUnchanged(h, mode: mode)
                h.panel.orderOut(nil)
            }
        }
    }

    func testC7WSampledWingFlickAndSettingsPullKeepTheirRoutes() throws {
        let routes: [(CGFloat, NotchDrawer?)] = [(-30, .history(.collapsed)), (-400, .settings(.general)), (30, nil)]
        let panels = recordingPanels("ptt", count: routes.count)
        for (index, route) in routes.enumerated() {
            let (dy, expected) = route
            let h = recordingHarness("ptt", panel: panels[index])
            try send(.leftMouseDown, at: wingPoint(h), to: h.panel)
            for step in 1 ... 2 {
                resize(h)
                try send(.leftMouseDragged, at: wingPoint(h, fromTop: 16 - dy * CGFloat(step) / 2), to: h.panel)
                drain(0.02)
            }
            resize(h)
            try send(.leftMouseUp, at: wingPoint(h, fromTop: 16 - dy), to: h.panel)
            drain(1)
            XCTAssertEqual(h.surface.drawer, expected)
            assertTakeUnchanged(h, mode: "ptt")
            h.panel.orderOut(nil)
        }
    }

    /// Optional native hosted snapshots; this M1 does not paint glass in cacheDisplay. The caption makes that
    /// limitation explicit and records the observed surface state, rather than substituting painted glass.
    private func terminalShot(_ name: String, _ h: Harness) throws {
        guard let directory = ProcessInfo.processInfo.environment["VOICEBAR_W3_SHOTS"],
              let prefix = ProcessInfo.processInfo.environment["VOICEBAR_W3_SHOT_PREFIX"] else { return }
        let bitmap = try XCTUnwrap(h.host.bitmapImageRepForCachingDisplay(in: h.host.bounds))
        h.host.cacheDisplay(in: h.host.bounds, to: bitmap)
        let image = NSImage(size: NSSize(width: h.host.bounds.width, height: h.host.bounds.height + 64))
        image.lockFocus()
        NSColor.darkGray.setFill()
        NSRect(origin: .zero, size: image.size).fill()
        NSImage(cgImage: try XCTUnwrap(bitmap.cgImage), size: h.host.bounds.size)
            .draw(in: NSRect(x: 0, y: 64, width: h.host.bounds.width, height: h.host.bounds.height))
        let caption = "\(prefix) \(name) — M1 macOS 26.5.1: glass unavailable in cacheDisplay\nHosted synthetic events; drawer = \(String(describing: h.surface.drawer))"
        (caption as NSString).draw(in: NSRect(x: 8, y: 4, width: image.size.width - 16, height: 56),
                                   withAttributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.white])
        image.unlockFocus()
        let png = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(image.tiffRepresentation))?.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(prefix)-\(name).png"))
    }

    /// The last drag sample is a dab; mouse-up moves beyond the click allowance without another drag sample.
    func testC7WTerminalUpwardTravelIsADragNotAClick() throws {
        let h = recordingHarness("ptt")
        let start = wingPoint(h)
        try send(.leftMouseDown, at: start, to: h.panel)
        try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y + 6), to: h.panel)
        drain(0.05)
        resize(h)
        try send(.leftMouseUp, at: wingPoint(h, fromTop: 16 - 30), to: h.panel)
        drain(1)
        try terminalShot("terminal-upward", h)
        XCTAssertNil(h.surface.drawer, "a terminal upward drag must not toggle closed History open")
        XCTAssertFalse(h.model.isHistoryPanelOpen)
        assertTakeUnchanged(h, mode: "ptt")
    }

    func testC7WTerminalTravelPastSettingsThresholdOpensSettings() throws {
        let h = recordingHarness("vad")
        let start = wingPoint(h)
        try send(.leftMouseDown, at: start, to: h.panel)
        try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - 6), to: h.panel)
        drain(0.05)
        resize(h)
        try send(.leftMouseUp, at: wingPoint(h, fromTop: 16 + 400), to: h.panel)
        drain(1)
        try terminalShot("terminal-settings", h)
        XCTAssertEqual(h.surface.drawer, .settings(.general), "terminal travel must arm Settings, not toggle History")
        assertTakeUnchanged(h, mode: "vad")
    }

    /// A click on the bare notch with a drawer open only closes the drawer. It used to ask for the notch menu as
    /// well (the app then closed History and popped the menu, which the next press dismissed: V01's 75 ms menu).
    func testC7WABareNotchClickWithADrawerOpenOnlyClosesIt() throws {
        let harness = makeHarness()
        try openHistory(harness)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
        try click(notchPoint(harness, fromTop: 14), in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer, "[C7-W] the click closes the drawer")
        drain(0.5)
        XCTAssertEqual(harness.menuRequests.count, 0, "[C7-W] and shows no notch menu within 500 ms")
        wait { !harness.model.isHistoryPanelOpen }
        resize(harness)
        try click(notchPoint(harness, fromTop: 14), in: harness.panel)
        drain(0.2)
        XCTAssertEqual(harness.menuRequests.count, 1, "with no drawer open the notch click still asks for the menu")
    }

    /// The open History panel's extend handle, in window space (its native AX adapter is a real NSView).
    private func historyHandle(_ harness: Harness) throws -> NSPoint {
        func find(_ view: NSView) -> NSView? {
            if view.accessibilityIdentifier() == "notch-history-extend-handle" { return view }
            return view.subviews.lazy.compactMap(find).first
        }
        harness.host.layoutSubtreeIfNeeded()
        let handle = try XCTUnwrap(find(harness.host), "the open panel mounts its extend handle")
        let frame = handle.convert(handle.bounds, to: nil)
        return NSPoint(x: frame.midX, y: frame.midY)
    }

    /// 0510 N5: a quick grab of the handle (two drag samples) extends History to eight rows, like a slow one.
    func testN5AQuickHandleGrabExtendsHistoryLikeASlowOne() throws {
        for steps in [12, 2] {
            let harness = makeHarness()
            try openHistory(harness)
            XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
            try drag(from: historyHandle(harness), dy: -65, steps: steps, in: harness.panel)
            wait { harness.surface.drawer == .history(.expanded) }
            XCTAssertEqual(harness.surface.drawer, .history(.expanded), "[N5] \(steps)-sample grab of the handle")
            harness.panel.orderOut(nil)
        }
    }

    func testMouseDownDeliveredBelowTheDrawerUsesTheDrawnFootprint() throws {
        let harness = makeHarness()
        try openHistory(harness)
        let grip = try historyHandle(harness)
        let underneath = NSPanel(contentRect: harness.panel.frame, styleMask: [.borderless, .nonactivatingPanel],
                                 backing: .buffered, defer: false)
        underneath.isReleasedWhenClosed = false
        underneath.orderBack(nil)
        defer { underneath.orderOut(nil); underneath.close() }

        func routedMouseDown(at point: CGPoint) throws {
            let converted = underneath.convertPoint(fromScreen: harness.panel.convertPoint(toScreen: point))
            let event = try XCTUnwrap(NSEvent.mouseEvent(
                with: .leftMouseDown, location: converted, modifierFlags: [], timestamp: 0,
                windowNumber: underneath.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1
            ))
            NSApp.sendEvent(event)
        }

        try routedMouseDown(at: grip)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed),
                       "A press inside the drawn grip strip cannot dismiss History")
        try routedMouseDown(at: CGPoint(x: grip.x, y: 1))
        XCTAssertNil(harness.surface.drawer, "A press on the shadow beneath the drawer still dismisses")
    }

    func testReaderPressesDoNotDismissHistoryBehindTheTeleprompter() throws {
        // Standalone presentation lets the reader cover History while the surface model still owns drawer intent.
        let harness = makeHarness(usesPresentationModel: false)
        defer {
            harness.surface.send(.dismiss(.toggle))
            drain(0.8)
        }
        harness.surface.send(.openHistory)
        drain()
        try mountDragBar(.teleprompter, in: harness)
        harness.state.canReplay = true
        drain()
        XCTAssertEqual(harness.model.presentation.visualState, .teleprompter)

        let presses = [
            ("Stop", try drawnControl("Stop speaking", harness)),
            ("Replay", try drawnControl("Replay", harness)),
            ("grip", center(try XCTUnwrap(dragBarRect(in: harness))))
        ]
        let dismissal = NotchDrawerDismissal { reason in harness.surface.send(.dismiss(reason)) }
        dismissal.panelWindow = harness.panel
        dismissal.logOutsideClick = { _ in }
        for (name, point) in presses {
            // Model the overlapping intent independently of the normal speech-transition dismissal.
            harness.surface.send(.teleprompterChanged(false))
            harness.surface.send(.openHistory)
            drain()
            XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
            _ = try drawnControl("Stop speaking", harness)

            dismissal.handleLocalMouseDown(in: harness.panel, screenPoint: harness.panel.convertPoint(toScreen: point))
            XCTAssertEqual(harness.surface.drawer, .history(.collapsed),
                           "A press on the reader's \(name) keeps History's intent")
        }
    }

    /// While held, the grip never shrinks either drawer below its minimum; released past the close line it closes it.
    func testGripClampsEitherDrawerAtMinimumWhileHeldAndClosesOnRelease() throws {
        for (settings, steps) in [(false, 12), (false, 3), (true, 12), (true, 3)] {
            let harness = makeHarness()
            try openHistory(harness)
            var grip = try historyHandle(harness)
            if settings {
                // The gear swaps History for Settings on the same shell; the grip sits two rows lower.
                try click(control(3, harness), in: harness.panel)
                wait { harness.surface.drawer == .settings(.general) }
                resize(harness)
                drain(1.0)
                grip.y -= NotchSettingsDrawerPresentation.lowerSurfaceHeight - NotchHistoryMorph.lowerSurfaceHeight(rows: 6)
            }
            let top = notchPoint(harness, fromTop: 1)
            let expected = harness.surface.drawer
            try click(grip, in: harness.panel)
            XCTAssertEqual(harness.surface.drawer, expected, "A grip click leaves the drawer open")
            let before = try XCTUnwrap(dragBarRect(in: harness)).midY
            try drag(from: grip, dy: top.y - grip.y, steps: steps, in: harness.panel) {
                XCTAssertEqual(dragBarRect(in: harness)?.midY ?? .infinity, before, accuracy: 1,
                               "The edge stays at the minimum while the grip is held")
            }
            wait { harness.surface.drawer == nil }
            XCTAssertNil(harness.surface.drawer, "QA 1203: released past the close line, the grip closes the drawer")
            XCTAssertEqual(harness.surface.journal.last?.event, .dismiss(.dragUp), "the body pull's dismissal, not a second path")
            harness.panel.orderOut(nil)
        }
    }
}

extension NotchSurfaceHostedFlowTests {
    func testHistoryRowAccessibilityIdentifiersRemainStable() {
        XCTAssertEqual(NotchHistoryPresentation.rowAccessibilityIdentifier(index: 0), "history-row-1")
        XCTAssertEqual(NotchHistoryPresentation.rowAccessibilityIdentifier(index: 19), "history-row-20")
    }
}

// MARK: - C6 L2c (N16): the Settings drawer grows downwards and keeps its height

extension NotchSurfaceHostedFlowTests {
    /// Opens Settings over History with the gear and returns its grip's centre at eight rows, in window space (History's
    /// handle, found by its accessibility element, moved down by the two rows Settings adds; as in N4 above).
    private func openSettingsFromHistory(_ harness: Harness) throws -> NSPoint {
        try openHistory(harness)
        var grip = try historyHandle(harness)
        try click(control(3, harness), in: harness.panel)
        wait { harness.surface.drawer == .settings(.general) }
        resize(harness)
        drain(1.0)
        grip.y -= NotchHistoryMorph.lowerSurfaceHeight(rows: 8) - NotchHistoryMorph.lowerSurfaceHeight(rows: 6)
        return grip
    }

    /// The grip's centre at `rows`, from its centre at eight rows (window space is unflipped: down is negative).
    private func grip(_ atEight: NSPoint, rows: Int) -> NSPoint {
        NSPoint(x: atEight.x, y: atEight.y - CGFloat(rows - 8) * NotchHistoryMorph.rowHeight)
    }

    /// QA X1-45: the drawer must expand downward. Its grip
    /// drags the drawer taller one row per 46 pt, stops at the window's eleven rows, and the hit region follows.
    /// The window never resizes. Written against API that exists on the base, so it runs RED there (the grip only
    /// pushed the drawer closed, so a downward drag left it at eight rows).
    func testN16TheSettingsGripDragsTheDrawerTallerWithoutResizingTheWindow() throws {
        let harness = makeHarness()
        let eight = try openSettingsFromHistory(harness)
        XCTAssertEqual(harness.model.historyRows, 8, "Settings opens at expanded History's eight rows")
        let window = harness.panel.frame.size
        let panelSize = layout(harness.model).panelSize

        try drag(from: grip(eight, rows: 8), dy: -2 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.model.historyRows == 10 }
        XCTAssertEqual(harness.model.historyRows, 10, "[N16] two rows down: ten rows")
        XCTAssertEqual(harness.surface.drawer, .settings(.general), "a downward drag never closes or swaps the drawer")

        // Past the ceiling the grip stretches and settles back on it.
        try drag(from: grip(eight, rows: 10), dy: -4 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.model.historyRows == 11 }
        XCTAssertEqual(harness.model.historyRows, 11, "[N16] the drawer stops at eleven rows")

        XCTAssertEqual(layout(harness.model).panelSize, panelSize, "the window holds every Settings height")
        XCTAssertEqual(harness.panel.frame.size, window)
        let drawn = layout(harness.model)
        let lastRow = grip(eight, rows: 11)
        XCTAssertTrue(drawn.containsVisibleSurface(NSPoint(x: lastRow.x, y: lastRow.y)),
                      "[N16] the hit region covers the drawer down to its grip")
    }

    /// The height it was let go at is remembered. Pushed well above eight rows the grip closes the drawer (QA 1203).
    func testN16TheSettingsDrawerReopensAtTheHeightItWasLeftAt() throws {
        let harness = makeHarness()
        let eight = try openSettingsFromHistory(harness)
        try drag(from: grip(eight, rows: 8), dy: -3 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.surface.settingsRows == 11 }
        XCTAssertEqual(harness.surface.settingsRows, 11)

        try click(control(3, harness), in: harness.panel) // the gear closes it
        wait { harness.surface.drawer == nil }
        wait { !harness.model.isHistoryPanelOpen }
        harness.surface.send(.openSettings(.general))
        wait { harness.model.historyRows == 11 }
        XCTAssertEqual(harness.model.historyRows, 11, "[N16] it reopens at the height it was left at")
        resize(harness)
        drain(1.0)

        try drag(from: grip(eight, rows: 11), dy: 2 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.surface.settingsRows == 9 }
        XCTAssertEqual(harness.surface.settingsRows, 9, "a short push up makes it shorter")
        XCTAssertEqual(harness.surface.drawer, .settings(.general))

        try drag(from: grip(eight, rows: 9), dy: 4 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer, "pushed 3 rows above eight the grip closes the drawer")
        XCTAssertEqual(harness.surface.settingsRows, 9, "closing keeps the remembered height")
    }
}

extension NotchSurfaceHostedFlowTests {
    /// C6 L2c (Q-F48): letting go of the Settings grip tells the app how tall the drawer is drawn, before its rows
    /// change, so the hit gate settles from the drawn shell.
    func testQF48LettingGoOfTheGripReportsTheDrawnDrawerHeight() throws {
        let harness = makeHarness()
        let eight = try openSettingsFromHistory(harness)
        var now: TimeInterval = 0
        harness.model.drawnHistoryClock = { now }
        _ = harness.model.takeDrawnHistoryLowerSurface()
        try drag(from: grip(eight, rows: 8), dy: -2 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.model.historyRows == 10 }
        now = 0.1
        let drawn = try XCTUnwrap(harness.model.takeDrawnHistoryLowerSurface(), "the release reported the drawn height")
        XCTAssertEqual(drawn.rows, 10, "bound to the resize it was made for")
        XCTAssertEqual(drawn.lowerSurfaceHeight, NotchHistoryMorph.lowerSurfaceHeight(rows: 10),
                       accuracy: NotchHistoryMorph.rowHeight / 2, "the drawer was drawn about ten rows tall when it was let go")
    }
}

extension NotchSurfaceHostedFlowTests {
    /// R891 P2: a same-row release (the grip stretched past 11 and let go) changes no rows, so it must leave no
    /// drawn-height report behind for a later, unrelated same-size change (a note) to consume. The note's change
    /// must settle from the actual 11-row layout, through the same consumption the app runs.
    func testR891ASameRowReleaseLeavesNothingForALaterNoteChange() throws {
        let harness = makeHarness()
        let eight = try openSettingsFromHistory(harness)
        var now: TimeInterval = 0
        harness.model.drawnHistoryClock = { now }
        try drag(from: grip(eight, rows: 8), dy: -3 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.model.historyRows == 11 }
        _ = harness.model.takeDrawnHistoryLowerSurface()

        let settled = layout(harness.model)
        try drag(from: grip(eight, rows: 11), dy: -0.4 * NotchHistoryMorph.rowHeight, steps: 4, in: harness.panel)
        XCTAssertEqual(harness.model.historyRows, 11, "a stretch past the ceiling settles back on the same rows")
        now = 0.2 // inside the 500 ms window

        var gate = VoiceBarPanelHitGate(layout: settled)
        var noted = VoiceBarNotchOperationalInput(mode: .idle, isHovered: true)
        noted.isHistoryPanelOpen = true
        noted.historyRows = 11
        noted.transientNote = "Busy. Selection not read"
        let presentation = VoiceBarPresentation.notchPresentation(from: noted)
        let note = VoiceBarPanelLayout.make(
            presentation: presentation,
            interactionConfiguration: VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, trailingControlCountFromCore: 2),
            canvasGeometry: VoiceBarNotchMorphCanvasLayout.resolve(for: presentation).canvasGeometry
        )
        XCTAssertTrue(gate.settles(into: note))
        XCTAssertNil(harness.model.takeDrawnHistoryLowerSurface(), "a same-row release reports nothing")
        gate.update(to: note, now: 0, takingDrawnReportFrom: harness.model) // the app's consumption
        XCTAssertEqual(gate.settlingFrom, [settled], "the note settles from the drawer as it actually rests")
    }
}

// MARK: - R890 P3: a pulled-taller drawer shows more of a real, scrollable pane

/// Where each row of the probe pane and the pane's scroll viewport are drawn (same nested hosting view, so the
/// `.global` frames are comparable).
final class PaneProbe {
    var viewport: CGRect = .zero
    var rows: [Int: CGRect] = [:]
    /// The highest row drawn entirely inside the viewport.
    var lastFullyVisibleRow: Int? {
        rows.filter { viewport.contains($0.value.insetBy(dx: 1, dy: 1)) }.keys.max()
    }
}

private struct ProbePane: View {
    let probe: PaneProbe
    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(0 ..< 24, id: \.self) { index in
                    Text("Probe row \(index)").frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                        .background(GeometryReader { proxy in
                            Color.clear.onChange(of: proxy.frame(in: .global), initial: true) { _, frame in
                                probe.rows[index] = frame
                            }
                        })
                }
            }
        }
        .background(GeometryReader { proxy in
            Color.clear.onChange(of: proxy.frame(in: .global), initial: true) { _, frame in probe.viewport = frame }
        })
    }
}

extension NotchSurfaceHostedFlowTests {
    /// R890 P3: N16 must reveal more of the real pane, not only a longer background. A populated scrollable
    /// General pane: a row clipped at eight rows is fully visible after the grip pulls the drawer to eleven, and
    /// still after closing and reopening.
    func testN16APulledTallerDrawerShowsRowsTheShortDrawerClipped() throws {
        let probe = PaneProbe()
        let harness = makeHarness(pane: { tab in tab == .general ? AnyView(ProbePane(probe: probe)) : AnyView(EmptyView()) })
        let eight = try openSettingsFromHistory(harness)
        wait { probe.lastFullyVisibleRow != nil }
        let atEight = try XCTUnwrap(probe.lastFullyVisibleRow, "the probe pane is drawn in the drawer")

        try drag(from: grip(eight, rows: 8), dy: -3 * NotchHistoryMorph.rowHeight, in: harness.panel)
        wait { harness.model.historyRows == 11 }
        drain(0.5)
        let atEleven = try XCTUnwrap(probe.lastFullyVisibleRow)
        XCTAssertGreaterThanOrEqual(atEleven, atEight + 2,
                                    "[N16] three more drawer rows (138 pt) reveal at least two more 40 pt pane rows")
        let revealed = atEight + 1
        let revealedFrame = try XCTUnwrap(probe.rows[revealed])
        XCTAssertTrue(probe.viewport.contains(revealedFrame.insetBy(dx: 1, dy: 1)),
                      "row \(revealed), clipped at eight drawer rows, is fully visible at eleven")
        print("[R890 P3] last fully visible pane row: \(atEight) at 8 drawer rows, \(atEleven) at 11; viewport \(probe.viewport.height) pt")

        try click(control(3, harness), in: harness.panel) // the gear closes it
        wait { !harness.model.isHistoryPanelOpen }
        harness.surface.send(.openSettings(.general))
        wait { harness.model.historyRows == 11 }
        resize(harness)
        drain(1.0)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(probe.lastFullyVisibleRow), atEight + 2,
                                    "[N16] reopened at eleven rows, the extra pane rows are still visible")
    }
}


extension NotchSurfaceHostedFlowTests {
    private enum DragBarSurface: String, CaseIterable {
        case teleprompter, history, settings
    }

    private func dragBarView(in harness: Harness) -> NSView? {
        func find(_ view: NSView) -> NSView? {
            if let tip = view.toolTip, ["Drag to resize", "Drag to show more or fewer lines"].contains(tip) { return view }
            return view.subviews.lazy.compactMap(find).first
        }
        harness.host.layoutSubtreeIfNeeded()
        return find(harness.host)
    }

    private func dragBarRect(in harness: Harness) -> CGRect? {
        dragBarView(in: harness).map { $0.convert($0.bounds, to: nil) }
    }

    private func mountDragBar(_ surface: DragBarSurface, in harness: Harness) throws {
        switch surface {
        case .teleprompter:
            harness.state.handleEvent(["type": "state", "state": "speaking",
                "text": String(repeating: "Synthetic reading sample. ", count: 25), "duration_ms": 600_000])
            harness.model.updateOperationalEnvelope(hasTeleprompter: true, isRecording: false, hasCompactStatus: false)
            resize(harness)
            drain(0.8)
        case .history:
            try openHistory(harness)
        case .settings:
            _ = try openSettingsFromHistory(harness)
        }
    }

    func testDragBarRendersInHistoryAndFollowsTheSameTravelOnAllSurfaces() throws {
        for surface in DragBarSurface.allCases {
            let name = surface.rawValue
            let harness = makeHarness()
            defer { harness.panel.orderOut(nil) }
            try mountDragBar(surface, in: harness)

            guard let rect = dragBarRect(in: harness) else {
                XCTFail("\(name) must mount the visible shared resize control")
                continue
            }
            XCTAssertEqual(rect.width, 88, accuracy: 0.5, name)
            XCTAssertEqual(rect.height, 18, accuracy: 0.5, name)
            let start = center(rect)
            let drawer = harness.surface.drawer
            try click(start, in: harness.panel)
            XCTAssertEqual(harness.surface.drawer, drawer, "\(name) stays open on a grip click")
            XCTAssertNotEqual(harness.router.actions.last, "stop", "The reader grip must never dispatch Stop")
            XCTAssertFalse(harness.state.isTeleprompterDismissed)
            try send(.leftMouseDown, at: start, to: harness.panel)
            drain(0.15)
            for distance: CGFloat in [12, 36] {
                try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - distance), to: harness.panel)
                drain(0.15)
            }
            XCTAssertTrue(harness.model.isPointerHeldByPull, "\(name) owns the drag")
            XCTAssertFalse(harness.panel.isKeyWindow, "\(name) does not take keyboard focus")
            let drawn = try XCTUnwrap(dragBarRect(in: harness))
            XCTAssertEqual(rect.midY - drawn.midY, 36, accuracy: 1, "\(name) live edge travel")
            try send(.leftMouseUp, at: NSPoint(x: start.x, y: start.y - 36), to: harness.panel)
            drain(0.8)
            XCTAssertFalse(harness.model.isPointerHeldByPull, "\(name) releases its pointer hold")
        }
    }

    func testDragBarHoverBrightensGripAndSetsResizeCursorOnAllSurfaces() throws {
        let originalCursor = NSCursor.current
        defer { originalCursor.set() }
        for surface in DragBarSurface.allCases {
            let name = surface.rawValue
            let harness = makeHarness()
            defer { harness.panel.orderOut(nil) }
            harness.panel.appearance = NSAppearance(named: .darkAqua)
            try mountDragBar(surface, in: harness)

            guard let view = dragBarView(in: harness) else {
                XCTFail("\(name) must expose a resize control to pointer tracking")
                continue
            }
            let gate = VoiceBarPanelHitGate(layout: layout(harness.model))
            let now = ProcessInfo.processInfo.systemUptime
            harness.panel.configureNotchDragging(screenKind: .hardwareNotch, allowsFreeDrag: false,
                                                mode: harness.state.mode)
            harness.host.renderedSurfaceHitTestProvider = { gate.containsVisibleSurface($0, now: now) }
            harness.host.activeHitTestProvider = { gate.containsInteractiveContent($0, now: now) }
            harness.host.hoverExpansionHitTestProvider = { gate.layout.containsHoverExpansion($0) }
            harness.host.hoverRetentionHitTestProvider = { gate.layout.containsHoverRetention($0) }
            harness.host.onPointerMoved = { [weak panel = harness.panel] point in
                panel?.ignoresMouseEvents = !gate.containsMouseTrackingSurface(point, now: now)
            }

            let band = view.convert(view.bounds, to: nil)
            let inside = center(band)
            let outside = NSPoint(x: band.maxX + 1, y: inside.y)
            let transparent = NSPoint(x: 1, y: 1)
            let gripHost = dragBarContentHost(for: view, outerHost: harness.host)
            XCTAssertTrue(gate.containsMouseTrackingSurface(inside, now: now), "\(name) admits grip movement")
            XCTAssertTrue(harness.host.hitTest(inside) === view, "\(name) hits the grip under the painted-surface gate")
            XCTAssertFalse(gate.containsMouseTrackingSurface(transparent, now: now), "\(name) passes through the margin")
            let rest = try gripBrightness(at: inside, in: gripHost)

            // The global mouse monitor sees the first move while the panel is click-through.
            harness.host.handlePointerMovement(at: transparent)
            XCTAssertTrue(harness.panel.ignoresMouseEvents, name)
            harness.host.handlePointerMovement(at: outside)
            XCTAssertFalse(harness.panel.ignoresMouseEvents, name)
            NSCursor.arrow.set()
            try send(.mouseMoved, at: inside, to: harness.panel)
            XCTAssertTrue(NSCursor.current === NSCursor.resizeUpDown, "\(name) hover cursor")
            drain(0.25)
            let hover = try gripBrightness(at: inside, in: gripHost)
            XCTAssertGreaterThan(hover, rest + 0.10, "\(name) hovered grip brightens")

            try send(.leftMouseDown, at: inside, to: harness.panel)
            try send(.leftMouseDragged, at: outside, to: harness.panel)
            try send(.mouseMoved, at: outside, to: harness.panel)
            XCTAssertTrue(NSCursor.current === NSCursor.resizeUpDown, "\(name) keeps the cursor after leaving while pressed")
            drain(0.25)
            XCTAssertEqual(try gripBrightness(at: inside, in: gripHost), hover, accuracy: 0.03,
                           "\(name) keeps the ink after leaving while pressed")

            try send(.leftMouseUp, at: outside, to: harness.panel)
            XCTAssertTrue(NSCursor.current === NSCursor.arrow, "\(name) restores the cursor on release outside")
            drain(0.25)
            XCTAssertEqual(try gripBrightness(at: inside, in: gripHost), rest, accuracy: 0.03,
                           "\(name) restores the resting ink")
            XCTAssertFalse(harness.panel.isKeyWindow, "\(name) hover and press leave the panel non-key")
        }
    }

    private func dragBarContentHost(for grip: NSView, outerHost: NSView) -> NSView {
        if #available(macOS 26.0, *) {
            var ancestor = grip.superview
            while let view = ancestor, view !== outerHost {
                if let glass = view as? NSGlassEffectView, let content = glass.contentView {
                    return content
                }
                ancestor = view.superview
            }
        }
        return outerHost
    }

    private func gripBrightness(at point: NSPoint, in host: NSView) throws -> CGFloat {
        let center = host.convert(point, from: nil)
        let sample = NSRect(x: center.x - 1, y: center.y - 1, width: 2, height: 2)
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: sample))
        host.cacheDisplay(in: sample, to: bitmap)
        let color = try XCTUnwrap(bitmap.colorAt(x: bitmap.pixelsWide / 2, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB))
        // Cache the content inside native glass directly. An empty pixel is not grip ink.
        XCTAssertGreaterThan(color.alphaComponent, 0, "The grip sample must contain painted ink")
        return color.alphaComponent * (color.redComponent + color.greenComponent + color.blueComponent) / 3
    }
}

extension NotchSurfaceHostedFlowTests {
    /// Etan QA 2026-12-03 (installed 2.4.9, rec2 6.5–10.5 s and 15.5–18.2 s): he pressed the bottom grip of the open
    /// History drawer, and later of the Settings drawer, and pushed it up past the notch to the top of the screen,
    /// once going down first and then up. The drawer stayed open every time. 0510 N4 had made exactly this push
    /// close the drawer on release; 2.4.8 (5e25e2611) removed that close. Fails on 2.4.8, 2.4.9 and main until
    /// the push-to-the-top close comes back.
    func testEtanQA1203GripPushedToTheTopClosesEitherDrawer() throws {
        for (settings, downFirst) in [(false, false), (false, true), (true, false), (true, true)] {
            let harness = makeHarness()
            try openHistory(harness)
            var grip = try historyHandle(harness)
            if settings {
                // The gear swaps History for Settings on the same shell; the grip sits two rows lower.
                try click(control(3, harness), in: harness.panel)
                wait { harness.surface.drawer == .settings(.general) }
                resize(harness)
                drain(1.0)
                grip.y -= NotchSettingsDrawerPresentation.lowerSurfaceHeight - NotchHistoryMorph.lowerSurfaceHeight(rows: 6)
            }
            let top = notchPoint(harness, fromTop: 1)
            let label = "\(settings ? "Settings" : "History") grip pushed to the top\(downFirst ? " after a pull down" : "")"
            try send(.leftMouseDown, at: grip, to: harness.panel)
            drain()
            var path: [CGFloat] = []
            if downFirst { path += (1 ... 6).map { grip.y - CGFloat($0) * 15 } }
            let from = path.last ?? grip.y
            path += (1 ... 12).map { from + (top.y - from) * CGFloat($0) / 12 }
            for y in path {
                try send(.leftMouseDragged, at: NSPoint(x: grip.x, y: y), to: harness.panel)
                drain(0.02)
            }
            try send(.leftMouseUp, at: top, to: harness.panel)
            drain(0.8)
            wait { harness.surface.drawer == nil }
            XCTAssertNil(harness.surface.drawer, "[QA 1203] \(label) closes the drawer on release")
            harness.panel.orderOut(nil)
        }
    }

    /// QA 1203: the close arms only past the line. Pushed past it (the "Release to close" prompt reaches 1) and
    /// brought back below it, the grip disarms and the drawer settles at its minimum, still open.
    func testEtanQA1203GripCloseDisarmsWhenPulledBackBelowTheLine() throws {
        for settings in [false, true] {
            let harness = makeHarness()
            try openHistory(harness)
            var grip = try historyHandle(harness)
            if settings {
                try click(control(3, harness), in: harness.panel)
                wait { harness.surface.drawer == .settings(.general) }
                resize(harness)
                drain(1.0)
                grip.y -= NotchSettingsDrawerPresentation.lowerSurfaceHeight - NotchHistoryMorph.lowerSurfaceHeight(rows: 6)
            }
            let expected = harness.surface.drawer
            var hint: [CGFloat] = []
            NotchPullHintProbe.observer = { _, value in hint.append(value) }
            defer { NotchPullHintProbe.observer = nil }
            let line = NotchHistoryMorph.gripCloseRows * NotchHistoryMorph.rowHeight
            try send(.leftMouseDown, at: grip, to: harness.panel)
            drain()
            // Window space is unflipped: up the screen is a larger y.
            for y in stride(from: grip.y + 10, through: grip.y + line + 30, by: 10) {
                try send(.leftMouseDragged, at: NSPoint(x: grip.x, y: y), to: harness.panel)
                drain(0.02)
            }
            drain(0.1)
            XCTAssertEqual(hint.last ?? 0, 1, accuracy: 0.001, "past the line the close prompt is armed")
            for y in stride(from: grip.y + line + 30, through: grip.y + line / 2, by: -10) {
                try send(.leftMouseDragged, at: NSPoint(x: grip.x, y: y), to: harness.panel)
                drain(0.02)
            }
            drain(0.1)
            XCTAssertLessThan(hint.last ?? 1, 1, "back below the line the prompt disarms")
            try send(.leftMouseUp, at: NSPoint(x: grip.x, y: grip.y + line / 2), to: harness.panel)
            drain(0.8)
            XCTAssertEqual(harness.surface.drawer, expected, "released below the line, the drawer stays open")
            XCTAssertEqual(harness.model.historyRows, settings ? 8 : 6, "and rests at its minimum")
            harness.panel.orderOut(nil)
        }
    }

    func testCanvasGripReleaseBackBelowCloseLineKeepsHistoryOpen() throws {
        try assertCanvasGripRelease(lastDrag: 70, release: 50, closes: false)
    }

    func testCanvasGripReleaseAcrossCloseLineClosesHistory() throws {
        try assertCanvasGripRelease(lastDrag: 50, release: 70, closes: true)
    }

    private func assertCanvasGripRelease(lastDrag: CGFloat, release: CGFloat, closes: Bool,
                                         file: StaticString = #filePath, line: UInt = #line) throws {
        let harness = makeHarness()
        try openHistory(harness)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed), file: file, line: line)
        let grip = try historyHandle(harness)
        let nativeGrip = try XCTUnwrap(descendant(NotchDragBarPointer.HitView.self, in: harness.host))
        // Route this offscreen press through SwiftUI. AppKit already samples mouse-up.
        nativeGrip.resizeEnabled = false
        var hint: [CGFloat] = []
        NotchPullHintProbe.observer = { _, value in hint.append(value) }
        defer { NotchPullHintProbe.observer = nil }

        try send(.leftMouseDown, at: grip, to: harness.panel)
        drain()
        XCTAssertFalse(nativeGrip.isPressed, file: file, line: line)
        for dy in stride(from: CGFloat(10), through: lastDrag, by: 10) {
            try send(.leftMouseDragged, at: NSPoint(x: grip.x, y: grip.y + dy), to: harness.panel)
            drain(0.02)
        }
        let progress = try XCTUnwrap(hint.last, "the canvas gesture drives the grip cue", file: file, line: line)
        XCTAssertEqual(progress == 1, !closes, "arm state before mouse-up", file: file, line: line)

        try send(.leftMouseUp, at: NSPoint(x: grip.x, y: grip.y + release), to: harness.panel)
        drain(0.8)
        XCTAssertEqual(harness.surface.drawer, closes ? nil : .history(.collapsed),
                       "the drawer follows the mouse-up position", file: file, line: line)
    }

    func testGripCloseKeepsHistoryClampedUntilUnmountAndReopensExpanded() throws {
        let harness = makeHarness()
        try openHistory(harness)
        harness.surface.send(.setHistoryDetent(.expanded))
        resize(harness)
        drain(1.0)
        try assertGripCloseKeepsExtent(harness, from: 8, at: 6) {
            harness.surface.send(.openHistory)
        }
        XCTAssertEqual(harness.surface.drawer, .history(.expanded), "the remembered detent reopens")
        XCTAssertEqual(harness.model.historyRows, 8)
    }

    func testGripCloseKeepsSettingsClampedUntilUnmountAndReopensAtSavedHeight() throws {
        let harness = makeHarness()
        harness.surface.setSettingsRows(10)
        openSettings(.general, in: harness)
        try assertGripCloseKeepsExtent(harness, from: 10, at: 8) {
            openSettings(.general, in: harness)
        }
        XCTAssertEqual(harness.surface.settingsRows, 10, "the grip close keeps the saved height")
        XCTAssertEqual(harness.model.historyRows, 10)
    }

    func testGripCloseAndHistoryOpenInSameUpdateRestoreRows() throws {
        let harness = makeHarness()
        harness.surface.setSettingsRows(10)
        openSettings(.general, in: harness)
        XCTAssertEqual(harness.model.historyRows, 10)
        XCTAssertEqual(harness.surface.historyDetent, .collapsed)

        let nativeGrip = try XCTUnwrap(descendant(NotchDragBarPointer.HitView.self, in: harness.host))
        let grip = nativeGrip.convert(NSPoint(x: nativeGrip.bounds.midX, y: nativeGrip.bounds.midY), to: nil)
        let release = NSPoint(x: grip.x, y: grip.y + 2 * NotchHistoryMorph.rowHeight + 70)
        var drawnRows: CGFloat?
        NotchHistoryRowsExtentProbe.observer = { drawnRows = $0 }
        defer { NotchHistoryRowsExtentProbe.observer = nil }

        try send(.leftMouseDown, at: grip, to: harness.panel)
        drain()
        try send(.leftMouseDragged, at: release, to: harness.panel)
        drain()
        XCTAssertEqual(drawnRows, 8, "Settings reaches its minimum while held")
        try send(.leftMouseUp, at: release, to: harness.panel)
        XCTAssertNil(harness.surface.drawer, "release dismisses Settings")
        harness.surface.send(.openHistory)

        wait { drawnRows == 6 }
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
        XCTAssertTrue(harness.model.isHistoryPanelOpen)
        XCTAssertEqual(harness.model.historyRows, 6)
        XCTAssertEqual(drawnRows, 6, "History draws its collapsed detent after a same-update reopen")

        drawnRows = nil
        harness.surface.send(.setHistoryDetent(.expanded))
        wait { drawnRows == 8 }
        XCTAssertEqual(harness.model.historyRows, 8)
        XCTAssertEqual(drawnRows, 8, "Later detent changes still reach the drawn extent")
    }

    private func assertGripCloseKeepsExtent(_ harness: Harness, from startingRows: CGFloat, at minimumRows: CGFloat,
                                           file: StaticString = #filePath, line: UInt = #line,
                                           reopen: () -> Void) throws {
        let nativeGrip = try XCTUnwrap(descendant(NotchDragBarPointer.HitView.self, in: harness.host),
                                       file: file, line: line)
        let grip = nativeGrip.convert(NSPoint(x: nativeGrip.bounds.midX, y: nativeGrip.bounds.midY), to: nil)
        let travel = (startingRows - minimumRows) * NotchHistoryMorph.rowHeight + 70
        var mountedRowExtents: [CGFloat] = []
        NotchHistoryRowsExtentProbe.observer = { mountedRowExtents.append($0) }
        defer { NotchHistoryRowsExtentProbe.observer = nil }

        try send(.leftMouseDown, at: grip, to: harness.panel)
        drain()
        let release = NSPoint(x: grip.x, y: grip.y + travel)
        try send(.leftMouseDragged, at: release, to: harness.panel)
        drain()
        XCTAssertEqual(mountedRowExtents.last, minimumRows, "the held grip reaches the clamp", file: file, line: line)
        mountedRowExtents.removeAll()

        try send(.leftMouseUp, at: release, to: harness.panel)
        XCTAssertNil(harness.surface.drawer, "release dismisses the drawer", file: file, line: line)
        XCTAssertTrue(harness.model.isHistoryPanelOpen, "the shell is still mounted for the spring", file: file, line: line)
        wait { !harness.model.isHistoryPanelOpen }
        XCTAssertFalse(harness.model.isHistoryPanelOpen, file: file, line: line)
        XCTAssertTrue(mountedRowExtents.isEmpty, "the closing shell changed its row extent: \(mountedRowExtents)",
                      file: file, line: line)

        reopen()
        wait { mountedRowExtents.last == startingRows }
        XCTAssertEqual(mountedRowExtents.last, startingRows, "reopening restores the remembered extent",
                       file: file, line: line)
    }

    /// QA 1203: Etan was dictating. A grip pushed to the top closes History during a recording, and the push
    /// sends nothing to the recorder.
    func testEtanQA1203GripPushedToTheTopClosesHistoryWhileRecording() throws {
        let harness = makeHarness()
        try openHistory(harness)
        enter(.recording, harness)
        harness.surface.send(.recordingChanged(true))
        resize(harness)
        drain(1.0)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed), "recording keeps the open drawer")
        let commands = harness.router.commands.count
        let grip = try historyHandle(harness)
        let top = notchPoint(harness, fromTop: 1)
        try drag(from: grip, dy: top.y - grip.y, in: harness.panel)
        wait { harness.surface.drawer == nil }
        XCTAssertNil(harness.surface.drawer, "[QA 1203] the grip push closes History while recording")
        XCTAssertEqual(harness.router.commands.count, commands, "closing the drawer sends no recording command")
        harness.panel.orderOut(nil)
    }
}
