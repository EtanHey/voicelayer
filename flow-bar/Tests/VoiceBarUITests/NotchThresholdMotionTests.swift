import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// C6 L2 (S9, N17): the History → Settings threshold and the drawer's tab switch replaced their content in one
/// frame ("tabbed History at 186.867 s becomes blank at 186.900 s"; "Release History at 189.542 s becomes General at
/// 189.567 s"), and the grip became "Release for Settings" between two consecutive frames (60.597 → 60.613 s).
///
/// Each switch is now one crossfade: the outgoing content stays on screen while it fades out under the incoming
/// one (`NotchDrawerMotion`). The real BarView in the real panel, offscreen, driven by real pointer events; the
/// swap modifier's environment probe records the frames SwiftUI actually draws. (The accessibility tree cannot
/// show this: SwiftUI drops a view from it the moment its removal transition starts.)
@MainActor
final class NotchThresholdMotionTests: XCTestCase {
    private var windows: [NSWindow] = []
    private var restoreAccessibility: (() -> Void)?
    private var restoreReduceMotion: (() -> Void)?

    override func setUp() {
        super.setUp()
        // These tests prove the full-motion crossfade, so they pin Reduce Motion OFF in this process (#860's hosted
        // runner has it ON, and SwiftUI then never runs a custom transition; see ReduceMotionOverride).
        restoreReduceMotion = ReduceMotionOverride.pin(false)
        MainActor.assumeIsolated {
            // Offscreen SwiftUI builds its accessibility tree only for an AX client; this enables it in this test
            // process only (TeleprompterAWholeWordsTests' pattern). No AX client, setting or live app is touched.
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
            NotchDrawerSwapProbe.observer = nil
            NotchDrawerSwapProbe.transactionObserver = nil
            for window in windows {
                window.isReleasedWhenClosed = false
                window.orderOut(nil)
                window.close()
            }
            windows.removeAll()
        }
        restoreReduceMotion?()
        restoreReduceMotion = nil
        super.tearDown()
    }

    private final class Router: BarCommandRouting {
        func handlePrimaryTap() {}
        func handleCancel() {}
        func handleStop() {}
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    private struct Harness {
        let model: VoiceBarNotchPresentationModel
        let surface: NotchSurfaceModel
        let host: PillHostingView<AnyView>
        let frames: FrameLog
        let panel: FloatingPillPanel
    }

    final class FrameLog {
        var frames: [NotchDrawerSwapFrame] = []
        var transactions: [(phase: NotchDrawerSwapPhase, animation: Animation?)] = []
        func reset() { frames.removeAll(); transactions.removeAll() }
        /// Frames strictly between hidden and shown: the content was drawn part-way through a fade.
        func midway(_ phase: NotchDrawerSwapPhase) -> [NotchDrawerSwapFrame] {
            frames.filter { $0.phase == phase && $0.opacity > 0.02 && $0.opacity < 0.98 }
        }
    }

    private func drain(_ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private func send(_ type: NSEvent.EventType, at point: NSPoint, to panel: NSWindow) throws {
        panel.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(
            with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
            pressure: type == .leftMouseUp ? 0 : 1
        )))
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

    private func makeHarness(settingsAvailable: Bool = true) -> Harness {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
            keepsExpandedInDevState: false
        )
        state.isConnected = true
        state.isCollapsed = false
        state.isHovering = true
        state.recentTranscriptionEntries = (0 ..< 20).map { index in
            RecentTranscriptionEntry(text: "Synthetic history row \(index + 1).", recordingPath: "/synthetic/\(index).wav",
                                     createdAt: Date().addingTimeInterval(Double(-60 * index)))
        }
        let model = VoiceBarNotchPresentationModel()
        let surface = NotchSurfaceModel()
        surface.log = { _ in }
        let context: NotchSettingsDrawerContext? = settingsAvailable ? NotchSettingsDrawerContext(updates: nil, pane: { tab, _ in
            AnyView(Text("\(tab.title) pane").accessibilityIdentifier("pane-\(tab.title.lowercased())"))
        }) : nil
        let frames = FrameLog()
        let host = PillHostingView(rootView: AnyView(BarView(
            state: state, commandRouter: Router(), onOpenSettings: {}, onOpenHistory: {},
            presentationModel: model, includesPanelOutsets: true, surface: surface, settingsDrawer: context
        )))
        NotchDrawerSwapProbe.observer = { frames.frames.append($0) }
        NotchDrawerSwapProbe.transactionObserver = { frames.transactions.append(($0, $1)) }
        host.activeHitTestProvider = { _ in true }
        host.renderedSurfaceHitTestProvider = { _ in true }
        let panel = FloatingPillPanel(content: host)
        panel.isPillDragEnabled = false
        panel.setFrameOrigin(NSPoint(x: -100_000, y: -100_000))
        panel.orderBack(nil)
        windows.append(panel)
        model.setHovered(true)
        let harness = Harness(model: model, surface: surface, host: host, frames: frames, panel: panel)
        resize(harness)
        drain(0.3)
        return harness
    }

    private func identifiers(_ root: Any, depth: Int = 0) -> Set<String> {
        guard depth < 40, let object = root as? NSObject,
              object.responds(to: NSSelectorFromString("accessibilityRole")) else { return [] }
        var found: Set<String> = []
        if let identifier = object.value(forKey: "accessibilityIdentifier") as? String, !identifier.isEmpty {
            found.insert(identifier)
        }
        for child in object.value(forKey: "accessibilityChildren") as? [Any] ?? [] {
            found.formUnion(identifiers(child, depth: depth + 1))
        }
        return found
    }

    /// The window point at the centre of the first accessibility element labelled `label`.
    private func point(labelled label: String, _ harness: Harness, _ root: Any? = nil, depth: Int = 0) -> NSPoint? {
        guard depth < 40, let object = (root ?? harness.host) as? NSObject,
              object.responds(to: NSSelectorFromString("accessibilityRole")) else { return nil }
        if object.value(forKey: "accessibilityLabel") as? String == label,
           let frame = (object.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue, frame.width > 0 {
            return harness.panel.convertPoint(fromScreen: NSPoint(x: frame.midX, y: frame.midY))
        }
        for child in object.value(forKey: "accessibilityChildren") as? [Any] ?? [] {
            if let found = point(labelled: label, harness, child, depth: depth + 1) { return found }
        }
        return nil
    }

    /// History's body, `fromTop` points below the top of the notch, on its centre line (window space is unflipped).
    private func bodyPoint(_ harness: Harness, fromTop: CGFloat) -> NSPoint {
        let current = layout(harness.model)
        let x = current.visibleContentRect.minX + current.presentation.geometry.coreMidX
        return NSPoint(x: x, y: harness.host.bounds.height - 17 - fromTop)
    }

    private func visible(_ harness: Harness) -> Set<String> {
        harness.host.layoutSubtreeIfNeeded()
        return identifiers(harness.host)
    }

    private func wait(_ condition: () -> Bool, seconds: TimeInterval = 3) {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline { drain() }
    }

    private func openDrawer(_ harness: Harness, _ event: NotchSurfaceEvent) {
        harness.surface.send(event)
        wait { harness.model.isHistoryPanelOpen }
        resize(harness)
        drain(1.0)
        resize(harness)
    }

    private let firstRow = NotchHistoryPresentation.rowAccessibilityIdentifier(index: 0)

    // MARK: Two halves of every motion check
    //
    // 1. Deterministic, everywhere: the switch reaches each swap side inside a transaction that carries THE motion's
    //    animation (the incoming side its in-curve, the leaving side its out-curve). SwiftUI applies a transaction on
    //    the update itself, not per display frame, so this holds on a headless runner too. Before the crossfade the
    //    lower content had no swap modifier and no transaction reached it, so these checks fail on 40d704bc.
    // 2. Drawn frames, where a display link ticks: the frames SwiftUI actually drew pass through the middle of the
    //    fade. #860's hosted macOS runner never ticks one for an offscreen window (its 3 tests failed only on these
    //    assertions while every final-state assertion passed; M1 and M4 pass them). Those assertions run behind a
    //    capability probe and skip LOUDLY, with a GitHub warning annotation, where the probe sees no drawn frame.

    /// The swap sides' transactions since the last reset that carry exactly `animation` in `phase`.
    private func updates(_ harness: Harness, _ phase: NotchDrawerSwapPhase, _ animation: Animation) -> Int {
        harness.frames.transactions.filter { $0.phase == phase && $0.animation == animation }.count
    }

    private func assertAnimatedSwitch(
        _ harness: Harness, in inDuration: Double, out outDuration: Double, _ what: String,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertGreaterThan(updates(harness, .leaving, NotchDrawerMotion.easeOut(outDuration)), 0,
                             "\(what): the leaving side is removed under its \(outDuration) s fade",
                             file: file, line: line)
        XCTAssertGreaterThan(updates(harness, .resting, NotchDrawerMotion.easeOut(inDuration)), 0,
                             "\(what): the incoming side settles under its \(inDuration) s fade",
                             file: file, line: line)
    }

    /// The ease-out curve (`cubic-bezier(0.23, 1, 0.32, 1)`) at the middle of a fade: a real interpolation, never a
    /// step, so a frame drawn mid-fade shows both sides part-way.
    func testTheFadeCurvePassesThroughTheMiddle() {
        let curve = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.23, y: 1), endControlPoint: UnitPoint(x: 0.32, y: 1))
        for progress in [0.05, 0.1, 0.25] {
            let value = curve.value(at: progress)
            XCTAssertGreaterThan(value, 0.02, "\(progress)")
            XCTAssertLessThan(value, 0.98, "\(progress)")
        }
        XCTAssertEqual(curve.value(at: 1), 1, accuracy: 0.0001)
    }

    private static var drawsFramesCache: Bool?

    /// Whether this process draws SwiftUI animation frames for an offscreen nonactivating panel, measured with a known
    /// good 0.3 s linear animation on the same kind of window the harness uses.
    private func drawsAnimationFrames() -> Bool {
        // Exercises the hosted-runner path on a machine that does draw frames (the skip and its annotation).
        if ProcessInfo.processInfo.environment["VOICEBAR_TEST_ASSUME_NO_DRAWN_FRAMES"] == "1" { return false }
        if let cached = Self.drawsFramesCache { return cached }
        let probe = FrameProbeState()
        let host = NSHostingView(rootView: FrameProbeView(state: probe))
        host.frame = NSRect(x: 0, y: 0, width: 40, height: 40)
        let panel = NSPanel(contentRect: NSRect(x: -100_000, y: -100_000, width: 40, height: 40),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = host
        panel.orderBack(nil)
        windows.append(panel)
        drain(0.2)
        withAnimation(.linear(duration: 0.3)) { probe.target = 1 }
        drain(0.6)
        let drawn = probe.seen.contains { $0 > 0.02 && $0 < 0.98 }
        Self.drawsFramesCache = drawn
        return drawn
    }

    private func requireDrawnAnimationFrames() throws {
        guard drawsAnimationFrames() else {
            let reason = "No SwiftUI animation frame is drawn for an offscreen window in this process (no display link "
                + "ticks; #860's hosted runner). The deterministic transaction checks above ran; the drawn-frame "
                + "checks run on the M1 and M4."
            print("::warning title=NotchThresholdMotionTests skipped drawn-frame checks::\(reason)")
            throw XCTSkip("LOUD SKIP: \(reason)")
        }
    }

    /// Releasing a pull past open swaps History's list for the Settings drawer: the list fades out under General.
    func testTheThresholdSwitchCrossfadesHistoryIntoSettings() throws {
        // (A release, not a programmatic open: only the user's switch is a content swap.)
        let harness = makeHarness()
        openDrawer(harness, .openHistory)
        XCTAssertTrue(visible(harness).contains(firstRow), "History's list is open")

        // Exercise a body pull beyond open History and release it into Settings.
        let start = bodyPoint(harness, fromTop: 120)
        try send(.leftMouseDown, at: start, to: harness.panel)
        drain()
        for step in 1 ... 12 {
            try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - CGFloat(step) * 140 / 12), to: harness.panel)
            drain(0.02)
        }
        harness.frames.reset()
        try send(.leftMouseUp, at: NSPoint(x: start.x, y: start.y - 140), to: harness.panel)
        // The nested host mirrors the drawer key on a later update. One busy turn can consume a fixed delay.
        wait {
            updates(harness, .leaving, NotchDrawerMotion.easeOut(NotchDrawerMotion.contentOutDuration)) > 0
                && updates(harness, .resting, NotchDrawerMotion.easeOut(NotchDrawerMotion.contentInDuration)) > 0
        }
        XCTAssertEqual(harness.surface.drawer, .settings(.general), "the release opened Settings")
        assertAnimatedSwitch(harness, in: NotchDrawerMotion.contentInDuration, out: NotchDrawerMotion.contentOutDuration,
                             "History -> Settings")
        wait {
            let ids = visible(harness)
            return !ids.contains(firstRow) && ids.contains("pane-general")
        }
        let after = visible(harness)
        XCTAssertFalse(after.contains(firstRow), "the crossfade finishes")
        XCTAssertTrue(after.contains("pane-general"))

        try requireDrawnAnimationFrames()
        XCTAssertFalse(harness.frames.midway(.leaving).isEmpty,
                       "History's list fades out across frames instead of vanishing in one")
        XCTAssertFalse(harness.frames.midway(.resting).isEmpty, "General fades in across frames")
    }

    /// A tab switch inside the drawer (History tab → General). Since go-1126 vl-swipe the panes slide with the tab bar's
    /// pill on one spring (docs/tab-swipe.md; `NotchTabMotionTests` pins the motion); the click lands on General and
    /// History's list leaves the screen.
    func testATabSwitchSlidesTheDrawerContentToTheClickedTab() throws {
        let harness = makeHarness()
        openDrawer(harness, .openSettings(.history))
        XCTAssertTrue(visible(harness).contains(firstRow), "the History tab shows History's list")

        let general = try XCTUnwrap(point(labelled: SettingsTab.general.title, harness), "the General tab")
        try send(.leftMouseDown, at: general, to: harness.panel)
        try send(.leftMouseUp, at: general, to: harness.panel)
        drain(0.8)
        XCTAssertEqual(harness.surface.drawer, .settings(.general), "the click selected General")
        XCTAssertTrue(visible(harness).contains("pane-general"))
        XCTAssertFalse(visible(harness).contains(firstRow))
    }

    /// Reduce Motion ON, as on #860's hosted runner. SwiftUI on macOS 26 then never runs the drawer's custom
    /// transition (the swap modifier is never evaluated), so the switch lands in one update. This pins what must
    /// still hold there: the switch lands, the old list is gone and the new pane is shown. (A Reduce Motion
    /// opacity-only crossfade would need the swap driven without a transition; tracked in the C6 L2c report.)
    func testUnderReduceMotionATabSwitchStillLands() throws {
        restoreReduceMotion?()
        restoreReduceMotion = ReduceMotionOverride.pin(true)
        let harness = makeHarness()
        openDrawer(harness, .openSettings(.history))
        XCTAssertTrue(visible(harness).contains(firstRow), "the History tab shows History's list")
        let general = try XCTUnwrap(point(labelled: SettingsTab.general.title, harness), "the General tab")
        try send(.leftMouseDown, at: general, to: harness.panel)
        try send(.leftMouseUp, at: general, to: harness.panel)
        drain(0.6)
        XCTAssertEqual(harness.surface.drawer, .settings(.general), "the click selected General")
        XCTAssertTrue(visible(harness).contains("pane-general"))
        XCTAssertFalse(visible(harness).contains(firstRow))
    }

    func testAHostWithoutSettingsNeverOffersTheSettingsReleaseHint() throws {
        var phases: [CGFloat] = []
        NotchPullHintProbe.observer = { _, phase in phases.append(phase) }
        defer { NotchPullHintProbe.observer = nil }
        let h = makeHarness(settingsAvailable: false)
        openDrawer(h, .openHistory)
        let start = bodyPoint(h, fromTop: 120)
        try send(.leftMouseDown, at: start, to: h.panel)
        for dy in stride(from: CGFloat(12), through: 240, by: 12) {
            try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - dy), to: h.panel)
            drain(0.02)
        }
        drain(0.4)
        XCTAssertFalse(phases.isEmpty, "the production grip was observed")
        XCTAssertTrue(phases.allSatisfy { $0 == 0 }, "no unavailable Settings destination may be advertised")
        XCTAssertFalse(visible(h).contains(NotchHistoryPresentation.settingsPullHintIdentifier))
        try send(.leftMouseUp, at: NSPoint(x: start.x, y: start.y - 240), to: h.panel)
        drain(0.5)
        if let drawer = h.surface.drawer, case .settings = drawer { XCTFail("the missing destination cannot open") }
    }

    func testTheArmedReleaseHintReplacesTheResizeTargetAndRestoresItOnReversal() throws {
        var identities: [UUID] = []
        var phases: [CGFloat] = []
        var hintFrame: CGRect?
        NotchPullHintProbe.observer = { id, phase in identities.append(id); phases.append(phase) }
        NotchPullHintProbe.rectObserver = { hintFrame = $0 }
        defer {
            NotchPullHintProbe.observer = nil
            NotchPullHintProbe.rectObserver = nil
        }

        let harness = makeHarness()
        openDrawer(harness, .openHistory)
        let hint = NotchHistoryPresentation.settingsPullHintIdentifier
        let grip = "notch-history-extend-handle"
        let gripLabel = NotchHistoryPresentation.extendHandleLabel
        let restingGrip = try XCTUnwrap(point(labelled: gripLabel, harness))
        let restingHint = try XCTUnwrap(hintFrame)
        func resizeTarget(in view: NSView) -> NSView? {
            if view.toolTip == "Drag to resize" { return view }
            return view.subviews.lazy.compactMap { resizeTarget(in: $0) }.first
        }

        XCTAssertTrue(visible(harness).contains(grip))
        XCTAssertFalse(visible(harness).contains(hint))
        let nativeGrip = try XCTUnwrap(resizeTarget(in: harness.host))
        let nativeCenter = nativeGrip.convert(
            NSPoint(x: nativeGrip.bounds.midX, y: nativeGrip.bounds.midY), to: nativeGrip.superview
        )
        XCTAssertTrue(nativeGrip.hitTest(nativeCenter) === nativeGrip)

        // Window space is unflipped: drag the body down across the existing Settings threshold.
        let start = bodyPoint(harness, fromTop: 120)
        try send(.leftMouseDown, at: start, to: harness.panel)
        drain()
        var dy: CGFloat = 0
        while !visible(harness).contains(hint), dy < 400 {
            dy += 12
            try send(.leftMouseDragged, at: NSPoint(x: start.x, y: start.y - dy), to: harness.panel)
            drain(0.02)
        }
        drain(0.4)
        XCTAssertFalse(visible(harness).contains(grip), "the armed footer drops the resize accessibility target")
        XCTAssertNil(resizeTarget(in: harness.host), "the armed footer drops the native resize hit target")
        XCTAssertNil(nativeGrip.hitTest(nativeCenter), "an allocated native adapter must pass presses through while armed")
        XCTAssertTrue(visible(harness).contains(hint), "pulling past open arms the Settings hint")
        let armedHint = try XCTUnwrap(hintFrame)
        XCTAssertEqual(armedHint.midX, restingGrip.x, accuracy: 1, "the prompt takes the grip’s horizontal center")
        XCTAssertEqual(armedHint.midY - restingHint.midY, 8, accuracy: 1, "the prompt follows half the stretch")

        let reversal = NSPoint(x: start.x, y: start.y - 6)
        try send(.leftMouseDragged, at: reversal, to: harness.panel)
        drain(0.6)
        XCTAssertFalse(visible(harness).contains(hint))
        XCTAssertTrue(visible(harness).contains(grip))
        try send(.leftMouseUp, at: reversal, to: harness.panel)
        drain(0.5)
        XCTAssertEqual(harness.surface.drawer, .history(.collapsed))
        XCTAssertNotNil(resizeTarget(in: harness.host), "the grip takes presses again after release")
        XCTAssertEqual(Set(identities).count, 1, "the hint survives the threshold and reversal")
        XCTAssertTrue(phases.contains { $0 > 0 && $0 < 1 }, "the same hint still fades in during the pull")
    }

}

/// The capability probe's animated value: a known-good animation, reported on every frame SwiftUI draws.
@Observable final class FrameProbeState {
    var target: Double = 0
    var seen: [Double] = []
}

private struct FrameProbeView: View {
    let state: FrameProbeState
    var body: some View {
        Color.gray.modifier(FrameProbeModifier(value: state.target, state: state))
    }
}

private struct FrameProbeModifier: ViewModifier, Animatable {
    var value: Double
    let state: FrameProbeState
    var animatableData: Double {
        get { value }
        set { value = newValue }
    }

    func body(content: Content) -> some View {
        content.opacity(0.5 + value / 2).onChange(of: value, initial: true) { _, new in state.seen.append(new) }
    }
}
