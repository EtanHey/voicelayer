import AppKit
import QuartzCore
import SwiftUI

// A tab bar whose glass selection and pages follow the fingers (tab-swipe spec, agreed by BrainBar and VoiceBar,
// 27 Nov 2026). Self-contained on purpose: no app types, so this one file can be handed to VoiceBar as it is.
//
// 1. Live tracking: the pill and the content follow the fingers 1:1; the pill's frame (x, width) interpolates between
//    neighbouring labels by `progress`.
// 2. Release: one spring settles both to the tab picked by position + projected velocity; the pill ends at the
//    destination label's resting size.
// 3. Click: the same spring, from the presented position; long press and drag take the same path.
// 4. No layout shift: fixed slot widths measured at the selected weight; the pill is an overlay; a selection never
//    re-lays out a label.
// 5. Interruptible: a new gesture or click retargets from the presented position, carrying velocity.
// 6. Reduce Motion: the content cross-fades; the pill moves without overshoot.
//
// VoiceBar copy: ported from brainlayer main d7f08eff (brain-bar/Sources/BrainBar/NewDesign/GlassTabPager.swift, PR
// #1896). The spring and the clock are shared. VoiceBar's changes (see docs/tab-swipe.md):
// - `GlassTab.symbol`: the notch Settings tabs draw a glyph beside the title.
// - AppKit draws the segmented bezel. System text and symbols stay in front of the native glass selection.
//   The lens follows fractional progress from swipe, pointer press-drag, and settle without SwiftUI gesture slop.
// - `GlassTabMetrics` gives the moving thumb and the track concentric corners and equal insets.
// - `GlassTabMetrics.titleWeight` and `symbolSize`/`symbolGap`: the notch's own type sizes.
// - `GlassTabBar.handlesKeyboard`: VoiceBar's Left/Right come from its own focus-gated monitor, and SwiftUI
//   `.focusable()` once aborted the hosted notch panel on close, so the notch bars opt out of the bar's own focus.
// - `GlassTabPager.onPick`: a click during a two-finger swipe ends that swipe (VoiceBar's monitor drops its tail).
// - A cancelled drag settles back to its captured start. A swipe releases within one tab of the position it grabbed.
// - The presented step is capped after a missed display frame. Snap tolerances cover a four-slot Settings click
//   from a rubber-banded end.
// - The clock finishes a settle even if the display stops delivering frames.

/// The one spring every settle uses: critically damped (damping ratio 1.0), response 0.30 s, velocity carried in.
/// Solved exactly per step, so the result does not depend on the frame rate.
struct GlassTabSpring: Equatable {
    static let standard = GlassTabSpring(response: 0.30)

    /// Seconds for one undamped period (SwiftUI's `response`).
    let response: Double
    var omega: Double { 2 * .pi / response }

    /// The offset from the target and the velocity after `dt` seconds (critically damped: no oscillation, and no
    /// overshoot at all when the incoming velocity is zero).
    func advance(offset x0: Double, velocity v0: Double, by dt: Double) -> (offset: Double, velocity: Double) {
        let w = omega
        let c2 = v0 + w * x0
        let decay = exp(-w * dt)
        return ((x0 + c2 * dt) * decay, (v0 - w * c2 * dt) * decay)
    }
}

/// The pager: one continuous `progress` (0 ... count-1) that the tab bar's pill and the pages both draw. It is moved by
/// tracking (fingers, a dragged pill) and by the spring (release, click, keyboard, an outside change). Every input
/// carries its own timestamp (seconds on the `CACurrentMediaTime` clock, as `NSEvent.timestamp` and display links are),
/// so tests drive it deterministically.
@MainActor final class GlassTabPager: ObservableObject {
    enum Phase: Equatable { case resting, tracking, settling }

    /// UIScrollView's normal deceleration rate (0.998 per ms) projects a release velocity this many seconds ahead.
    static let projection = 0.998 / (1 - 0.998) / 1000
    /// Velocity is measured over the last samples within this window; a pause longer than it means no flick.
    static let velocityWindow = 0.1
    /// A settle never starts faster than this (tabs per second): one frame at 120 Hz moves under 1/3 of a tab. (A click
    /// on a tab two away peaks near 15 on its own, so a retarget mid-settle keeps its real velocity.)
    static let maximumSpeed = 20.0
    /// How far a single spring update can move the displayed pill and pages (tabs).
    private static let maximumFrameTravel = 1.0 / 3
    /// Snap the final subpixel tail. A four-slot click from half a tab of overscroll at 120 Hz rests by 500 ms.
    static let restDistance = 0.0015 // tabs
    static let restSpeed = 0.029 // tabs per second
    /// Rubber band past the first and last tab (Apple's constant; one tab is the dimension).
    static let rubberBand = 0.55

    let count: Int
    let spring: GlassTabSpring
    /// The presented position: what the pill and the pages draw now.
    @Published private(set) var progress: Double
    /// The selected tab: the settle's target, and what VoiceOver and the app read.
    @Published private(set) var selection: Int
    private(set) var phase: Phase = .resting
    /// Tabs per second.
    private(set) var velocity: Double = 0

    /// Reduce Motion: no velocity is carried into a settle (so the pill never overshoots), and no rubber band.
    var reduceMotion = false
    /// Whether frames are being drawn now (a visible window). When not, a change of selection lands at once.
    var isLive: () -> Bool = { false }
    /// A selection the user made here (click, release, keyboard, dragged pill), delivered when the pill and pages come
    /// to REST on it, never mid-motion: whatever the app does on a selection (publish, rebuild, refit) can never cost
    /// a frame of the motion. Not called for `follow` (the app already has that selection).
    var onSelect: ((Int) -> Void)?
    /// The selection the app last has (reported through `onSelect`, or given by `follow`).
    private(set) var committed: Int
    /// The clock: true when a settle starts or is retargeted, false when it stops needing frames.
    var onNeedsFrames: ((Bool) -> Void)?
    /// The pill and the pages came to rest on `selection` (after a settle, a jump or a release that needed none). The
    /// app moves anything that must not move mid-swipe here (BrainBar: the window's height).
    var onRest: (() -> Void)?
    /// The pill and the pages leave rest (a swipe or a pressed pill takes hold, or a settle starts). The app finishes
    /// anything still moving from the last rest here (BrainBar: a running window resize).
    var onMove: (() -> Void)?
    /// VoiceBar: a tab was picked (click, key, VoiceOver: `select`), before its settle starts. The host ends a swipe in
    /// progress here, so the rest of that swipe's events move nothing.
    var onPick: ((Int) -> Void)?

    private var raw: Double = 0
    /// The selected tab at grab, where cancellation returns.
    private var gestureStart = 0
    /// The nearest displayed tab at grab, the anchor for a one-step release.
    private var releaseAnchor = 0
    private var samples: [(time: Double, raw: Double)] = []
    private var lastTick: Double = 0

    init(count: Int, selection: Int = 0, spring: GlassTabSpring = .standard) {
        precondition(count > 0)
        self.count = count
        self.spring = spring
        let index = min(max(selection, 0), count - 1)
        self.selection = index
        committed = index
        progress = Double(index)
    }

    var lastIndex: Int { count - 1 }
    var needsFrames: Bool { phase == .settling }

    // MARK: Tracking (two fingers, or a dragged pill)

    /// A gesture takes hold: from the presented position, interrupting any settle.
    func grab(at time: Double) {
        raw = unrubber(progress)
        gestureStart = selection
        releaseAnchor = min(max(Int(progress.rounded()), 0), lastIndex)
        samples = [(time, raw)]
        velocity = 0
        setPhase(.tracking)
    }

    /// The fingers moved by `delta` tabs.
    func drag(by delta: Double, at time: Double) {
        if phase != .tracking { grab(at: time) }
        raw += delta
        record(time)
    }

    /// The fingers are at `position` (in tabs): a dragged pill.
    func drag(to position: Double, at time: Double) {
        if phase != .tracking { grab(at: time) }
        raw = position
        record(time)
    }

    /// The fingers lifted: settle on the tab at the presented position plus the projected velocity. `oneStep` limits a
    /// trackpad flick to the neighbouring tab; a dragged pill may land on any tab.
    func release(at time: Double, oneStep: Bool = true) {
        guard phase == .tracking else { return }
        let v = measuredVelocity(at: time)
        var target = Int((progress + v * Self.projection).rounded())
        if oneStep { target = min(max(target, releaseAnchor - 1), releaseAnchor + 1) }
        target = min(max(target, 0), lastIndex)
        settle(to: target, velocity: v, at: time)
    }

    /// The gesture was cancelled. Settle back to the tab captured by this grab.
    func cancel(at time: Double, carryingVelocity: Bool = true) {
        guard phase == .tracking else { return }
        settle(to: gestureStart, velocity: carryingVelocity ? measuredVelocity(at: time) : 0, at: time)
    }

    // MARK: Selection (click, keyboard, outside)

    /// The user picked tab `index`: the spring runs from the presented position, carrying the present velocity.
    func select(_ index: Int, at time: Double, carryingVelocity: Bool = true) {
        let index = min(max(index, 0), lastIndex)
        onPick?(index)
        let currentVelocity = phase == .tracking ? measuredVelocity(at: time) : velocity
        settle(to: index, velocity: carryingVelocity ? currentVelocity : 0, at: time)
    }

    /// Something else changed the selection (a menu item, the app's state). Animated only while frames are drawn.
    func follow(_ index: Int, at time: Double = CACurrentMediaTime()) {
        let index = min(max(index, 0), lastIndex)
        // The app has this selection now, whatever happens next: recorded before the guard, so a request for the tab
        // already being settled to (which must not restart the spring) still counts (CodeRabbit C1).
        let changed = index != committed
        committed = index
        guard index != selection || (phase == .tracking && changed) else { return }
        if isLive() {
            settle(to: index, velocity: velocity, at: time)
        } else {
            jump(to: index)
        }
    }

    /// Land on `index` at once.
    func jump(to index: Int) {
        let index = min(max(index, 0), lastIndex)
        if selection != index { selection = index }
        progress = Double(index)
        velocity = 0
        samples = []
        setPhase(.resting)
    }

    /// Renders only: draw the pager at `position` without changing the selection.
    func present(_ position: Double) {
        progress = position
        velocity = 0
        setPhase(.resting)
    }

    // MARK: The clock

    /// One frame: advance the spring to `time`.
    func tick(at time: Double) {
        guard phase == .settling else { return }
        // A clock that is behind the input (or a frame after a long stall) never runs the spring backwards or leaps.
        let dt = min(max(time - lastTick, 0), 0.1)
        lastTick = max(lastTick, time)
        let target = Double(selection)
        let next = spring.advance(offset: progress - target, velocity: velocity, by: dt)
        let atRest = abs(next.offset) < Self.restDistance && abs(next.velocity) < Self.restSpeed
        let proposed = atRest ? target : target + next.offset
        let travel = proposed - progress
        if abs(travel) > Self.maximumFrameTravel {
            progress += Self.maximumFrameTravel * travel.sign.unit
            velocity = next.velocity
        } else {
            progress = proposed
            velocity = atRest ? 0 : next.velocity
            if atRest { setPhase(.resting) }
        }
    }

    // MARK: Private

    private func settle(to index: Int, velocity v: Double, at time: Double) {
        samples = []
        velocity = reduceMotion ? 0 : min(max(v, -Self.maximumSpeed), Self.maximumSpeed)
        // At the first and last tab there is nothing past the target to show: carried-in velocity toward it is capped
        // at ω·|offset|, the most a critically damped spring can take without crossing the target.
        if index == 0 || index == lastIndex {
            let offset = progress - Double(index)
            let limit = spring.omega * abs(offset)
            if offset != 0, velocity * offset < 0, abs(velocity) > limit { velocity = -limit * offset.sign.unit }
            if offset == 0, (index == 0 && velocity < 0) || (index == lastIndex && velocity > 0) { velocity = 0 }
        }
        lastTick = time
        if selection != index { selection = index }
        if progress == Double(index), velocity == 0 {
            setPhase(.resting)
        } else if isLive() {
            setPhase(.settling)
        } else {
            jump(to: index)
        }
    }

    private func record(_ time: Double) {
        let shown = rubber(raw)
        if shown != progress { progress = shown }
        // Two inputs at one instant (a take-hold and its first step) are one sample: the later position.
        if let last = samples.last, last.time == time { samples.removeLast() }
        samples.append((time, raw))
        samples.removeAll { time - $0.time > Self.velocityWindow }
    }

    /// The least-squares slope of the recent samples (tabs per second); none when the fingers paused before lifting.
    private func measuredVelocity(at time: Double) -> Double {
        let recent = samples.filter { time - $0.time <= Self.velocityWindow }
        guard recent.count >= 2, let first = recent.first, let last = recent.last, last.time - first.time > 0.004 else { return 0 }
        let n = Double(recent.count)
        let meanT = recent.reduce(0) { $0 + $1.time } / n
        let meanX = recent.reduce(0) { $0 + $1.raw } / n
        var covariance = 0.0, variance = 0.0
        for sample in recent {
            covariance += (sample.time - meanT) * (sample.raw - meanX)
            variance += (sample.time - meanT) * (sample.time - meanT)
        }
        return variance > 0 ? covariance / variance : 0
    }

    private func setPhase(_ next: Phase) {
        let wasSettling = needsFrames
        let rests = next == .resting && phase != .resting
        let moves = next != .resting && phase == .resting
        let trackingChanged = (phase == .tracking) != (next == .tracking)
        if phase != next { phase = next }
        if trackingChanged {
            // Page hit testing depends on tracking even when a release needs no progress update.
            // Some cancels happen during a SwiftUI view update, so invalidate on the next main turn.
            DispatchQueue.main.async { [weak self] in self?.objectWillChange.send() }
        }
        if wasSettling || needsFrames { onNeedsFrames?(needsFrames) }
        if moves { onMove?() }
        if next == .resting, selection != committed {
            committed = selection
            onSelect?(selection)
        }
        if rests { onRest?() }
    }

    /// Past an end the presented position moves less the further the fingers go.
    private func rubber(_ x: Double) -> Double {
        let top = Double(lastIndex)
        if reduceMotion { return min(max(x, 0), top) }
        func band(_ over: Double) -> Double { 1 - 1 / (over * Self.rubberBand + 1) }
        if x < 0 { return -band(-x) }
        if x > top { return top + band(x - top) }
        return x
    }

    private func unrubber(_ shown: Double) -> Double {
        let top = Double(lastIndex)
        func inverse(_ f: Double) -> Double { (1 / (1 - min(f, 0.999)) - 1) / Self.rubberBand }
        if shown < 0 { return -inverse(-shown) }
        if shown > top { return top + inverse(shown - top) }
        return shown
    }
}

private extension FloatingPointSign {
    var unit: Double { self == .minus ? -1 : 1 }
}

// MARK: - The tab bar

/// One tab: its title, an optional count drawn in a small pill after it, and what VoiceOver says.
struct GlassTab: Equatable {
    var title: String
    var count = 0
    var spokenLabel: String
    /// VoiceBar: an SF Symbol drawn beside the title (the notch Settings tabs).
    var symbol: String? = nil
}

/// The bar's measurements. The labels use one weight and the selection never changes a slot's width (spec 4).
struct GlassTabMetrics: Equatable {
    var fontSize: CGFloat = 13
    var countFontSize: CGFloat = 11
    var padding: CGFloat = 6
    var height: CGFloat = 28
    /// The pill's inset from the track.
    var inset: CGFloat = 2
    var countGap: CGFloat = 6
    var maxWidth: CGFloat = .infinity
    var fillsWidth = false
    var titleWeight: NSFont.Weight = .medium
    var titleWidth: NSFont.Width = .standard
    var symbolSize: CGFloat = 13
    var symbolGap: CGFloat = 3

    /// One weight for every label, selected or not: the pill splits labels on colour only, never mid-word on weight.
    var titleFont: NSFont { .systemFont(ofSize: fontSize, weight: titleWeight, width: titleWidth) }
    var countFont: NSFont { .monospacedDigitSystemFont(ofSize: countFontSize, weight: .semibold) }

    func countWidth(_ count: Int) -> CGFloat {
        guard count > 0 else { return 0 }
        let numeral = NSAttributedString(string: String(count), attributes: [.font: countFont]).size().width
        return max(16, ceil(numeral) + 8)
    }

    /// The label's width, count included.
    func labelWidth(_ tab: GlassTab) -> CGFloat {
        let title = NSAttributedString(string: tab.title, attributes: [.font: titleFont]).size().width
        let textWidth = title + (tab.count > 0 ? countGap + countWidth(tab.count) : 0)
        return ceil(textWidth + (tab.symbol == nil ? 0 : symbolSize + symbolGap))
    }

    func slotWidths(_ tabs: [GlassTab]) -> [CGFloat] {
        let available = max(0, maxWidth - 2 * inset)
        if fillsWidth, available.isFinite, !tabs.isEmpty {
            return Array(repeating: available / CGFloat(tabs.count), count: tabs.count)
        }
        let labels = tabs.map(labelWidth)
        let desired = labels.reduce(0, +) + 2 * padding * CGFloat(labels.count)
        guard desired > 0 else { return [] }
        let scale = min(1, available / desired)
        return labels.map { ($0 + 2 * padding) * scale }
    }

    /// Each slot's frame along the bar (x from the bar's leading edge).
    func slotFrames(_ tabs: [GlassTab]) -> [CGRect] {
        var x = inset
        return slotWidths(tabs).map { width in
            defer { x += width }
            return CGRect(x: x, y: inset, width: width, height: height)
        }
    }

    func trackFrame(_ tabs: [GlassTab]) -> CGRect {
        CGRect(x: 0, y: 0, width: slotWidths(tabs).reduce(0, +) + 2 * inset, height: trackHeight)
    }

    var trackHeight: CGFloat { height + 2 * inset }
    var trackRadius: CGFloat { trackHeight / 2 }
    var pillRadius: CGFloat { height / 2 }

    /// The pill at `progress`: between neighbouring labels, x and width interpolate; past an end it stays on that end.
    func pillFrame(_ tabs: [GlassTab], progress: Double) -> CGRect {
        let frames = slotFrames(tabs)
        guard !frames.isEmpty else { return .zero }
        let p = min(max(progress, 0), Double(frames.count - 1))
        let lower = Int(p.rounded(.down))
        let upper = min(lower + 1, frames.count - 1)
        let t = CGFloat(p - Double(lower))
        let a = frames[lower], b = frames[upper]
        let x = a.minX + (b.minX - a.minX) * t
        let width = a.width + (b.width - a.width) * t
        return CGRect(x: x, y: a.minY, width: width, height: a.height)
    }

    /// The position (in tabs) whose pill centre is at `x`, for a dragged pill.
    func progress(forPillCentre x: CGFloat, _ tabs: [GlassTab]) -> Double {
        let centres = slotFrames(tabs).map(\.midX)
        guard let first = centres.first, let last = centres.last else { return 0 }
        if x <= first { return Double((x - first) / max(slotWidths(tabs).first ?? 1, 1)) }
        if x >= last { return Double(centres.count - 1) + Double((x - last) / max(slotWidths(tabs).last ?? 1, 1)) }
        for i in 0..<(centres.count - 1) where x <= centres[i + 1] {
            return Double(i) + Double((x - centres[i]) / (centres[i + 1] - centres[i]))
        }
        return Double(centres.count - 1)
    }

    /// The slot under `x`, if any.
    func slot(at x: CGFloat, _ tabs: [GlassTab]) -> Int? {
        slotFrames(tabs).firstIndex { x >= $0.minX && x < $0.maxX }
    }
}

/// Painted-glyph and alignment tests read the mounted frames without painting a marker into the capture.
struct GlassTabFramesKey: PreferenceKey {
    enum Part: Hashable {
        case container(String)
        case glyph(String)
    }

    static let defaultValue: [Part: CGRect] = [:]

    static func reduce(value: inout [Part: CGRect], nextValue: () -> [Part: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

#if DEBUG
@available(macOS 26.0, *)
struct GlassTabSelectionPaint: Equatable {
    var material: Glass?
    var frame: CGRect
    var radius: CGFloat
}

@available(macOS 26.0, *)
struct GlassTabSelectionPaintKey: PreferenceKey {
    static let defaultValue: [GlassTabSelectionPaint] = []

    static func reduce(value: inout [GlassTabSelectionPaint], nextValue: () -> [GlassTabSelectionPaint]) {
        value.append(contentsOf: nextValue())
    }
}

@available(macOS 26.0, *)
private extension View {
    @ViewBuilder
    func auditGlassSelection(_ material: Glass?, radius: CGFloat, enabled: Bool) -> some View {
        if enabled {
            background {
                GeometryReader { proxy in
                    Color.clear.preference(key: GlassTabSelectionPaintKey.self, value: [
                        GlassTabSelectionPaint(material: material, frame: proxy.frame(in: .global), radius: radius)
                    ])
                }
            }
        } else {
            self
        }
    }
}
#endif

private extension View {
    @ViewBuilder
    func glassTabFrame(_ part: GlassTabFramesKey.Part, when enabled: Bool) -> some View {
        if enabled {
            background {
                GeometryReader { proxy in
                    Color.clear.preference(key: GlassTabFramesKey.self, value: [part: proxy.frame(in: .global)])
                }
            }
        } else {
            self
        }
    }
}

/// Colours the bar draws with; the host passes its own.
struct GlassTabColors {
    var text: Color = .secondary
    var selectedText: Color = .primary
    /// The pill's fill before macOS 26 and in offscreen tests.
    var pill: Color = Color(nsColor: .controlBackgroundColor)
    var countFill: Color = Color.primary.opacity(0.12)
    var countText: Color = .primary
}

/// AppKit draws the bezel. A single glass lens follows the selection below the system titles and symbols.
struct GlassTabBar: View {
    @ObservedObject var pager: GlassTabPager
    let tabs: [GlassTab]
    var accessibilityLabel: String
    var metrics = GlassTabMetrics()
    var colors = GlassTabColors()
    /// Time source for clicks and drags (tests replace it).
    var now: () -> Double = CACurrentMediaTime
    /// VoiceBar: false leaves keyboard focus and Left/Right to the host (see the file header).
    var handlesKeyboard = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.glassTabSolidPill) private var solidPill
    @Environment(\.glassTabFrameAudit) private var frameAudit
    #if DEBUG
    @Environment(\.glassTabPillStyleObserver) private var pillStyleObserver
    #endif
    @State private var livePress: GlassTabPress?
    @Environment(\.glassTabPreviewPress) private var previewPress
    private var press: GlassTabPress? { livePress ?? previewPress }

    var body: some View {
        let track = metrics.trackFrame(tabs)
        let pill = metrics.pillFrame(tabs, progress: pager.progress)
        Group {
            if #available(macOS 26.0, *), !solidPill {
                nativeBar(track: track, pill: pill)
            } else {
                solidBar(track: track, pill: pill)
                    .overlay { pointerSurface() }
            }
        }
        .frame(width: track.width, height: track.height, alignment: .topLeading)
        .glassTabFrame(.container(accessibilityLabel), when: frameAudit)
        .modifier(GlassTabKeyboard(isOn: handlesKeyboard, pager: pager, now: now))
        .onDisappear { GlassTabPress.gestureDidReset(&livePress, pager: pager, time: now()) }
        .onAppear {
            pager.reduceMotion = reduceMotion
            #if DEBUG
            if #available(macOS 26.0, *) { pillStyleObserver?(!solidPill) }
            else { pillStyleObserver?(false) }
            #endif
        }
        .onChange(of: reduceMotion) { _, value in pager.reduceMotion = value }
        .accessibilityRepresentation {
            Picker(accessibilityLabel, selection: Binding(get: { pager.selection }, set: { pager.select($0, at: now()) })) {
                ForEach(tabs.indices, id: \.self) { i in Text(tabs[i].spokenLabel).tag(i) }
            }
            .pickerStyle(.segmented)
        }
    }

    private func pointerSurface(passingThrough glass: CGRect? = nil) -> some View {
        GlassTabPointerSurface(
            down: { point, time in
                livePress = GlassTabPress.begin(at: point, pager: pager, tabs: tabs, metrics: metrics, time: time)
            },
            drag: { point, time in
                livePress?.move(to: point, pager: pager, tabs: tabs, metrics: metrics, time: time)
            },
            up: { point, time in
                livePress?.end(at: point, pager: pager, tabs: tabs, metrics: metrics, time: time)
                livePress = nil
            },
            glass: glass
        )
        .accessibilityHidden(true)
    }

    @available(macOS 26.0, *)
    private func nativeBar(track: CGRect, pill: CGRect) -> some View {
        var widths = metrics.slotWidths(tabs)
        if metrics.fillsWidth {
            widths = Array(repeating: track.width / CGFloat(max(tabs.count, 1)), count: tabs.count)
        } else if !widths.isEmpty {
            widths[0] += metrics.inset
            widths[widths.count - 1] += metrics.inset
        }
        let hasSymbols = tabs.contains { $0.symbol != nil }
        let bezelHeight = hasSymbols ? NativeGlassSegmentedControl.extraLargeHeight
            : NativeGlassSegmentedControl.regularHeight
        let bezelTop = (track.height - bezelHeight) / 2
        let restingLens = CGRect(x: pill.minX, y: bezelTop + metrics.inset,
                                 width: pill.width, height: bezelHeight - 2 * metrics.inset)
        let lift: CGFloat = press?.onPill == true && !reduceMotion ? 1 : 0
        return ZStack(alignment: .topLeading) {
            NativeGlassSegmentedControl(widths: widths, controlSize: hasSymbols ? .extraLarge : .regular)
                .frame(width: track.width, height: bezelHeight)
                .clipShape(.capsule)
                .offset(y: bezelTop)
                .allowsHitTesting(false)

            GlassEffectContainer {
                GlassTabLens(resting: restingLens, track: track.size,
                             lift: lift, frameAudit: frameAudit) { pointerSurface() }
                    .animation(.easeInOut(duration: 0.09), value: lift)
            }
        }
        .frame(width: track.width, height: track.height, alignment: .topLeading)
        .overlay(alignment: .topLeading) {
            // AppKit segment labels are part of the bezel image. A window-composited glass effect
            // can cover them even if the AppKit view comes last in its container.
            labelLayers(track: track, pill: restingLens)
        }
        .overlay { pointerSurface(passingThrough: restingLens) }
    }

    private func solidBar(track: CGRect, pill: CGRect) -> some View {
        let held = press?.onPill == true && !reduceMotion
        return ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: metrics.pillRadius)
                .fill(colors.pill)
                .frame(width: pill.width, height: pill.height)
                .scaleEffect(held ? 1.03 : 1)
                .animation(.spring(response: GlassTabSpring.standard.response, dampingFraction: 1), value: held)
                .offset(x: pill.minX, y: pill.minY)
                .allowsHitTesting(false)
            labelLayers(track: track, pill: pill)
        }
        .frame(width: track.width, height: track.height)
        .clipShape(.rect(cornerRadius: metrics.trackRadius))
    }

    private func labelLayers(track: CGRect, pill: CGRect) -> some View {
        let frames = metrics.slotFrames(tabs)
        return ZStack(alignment: .topLeading) {
            labels(selected: false, frames: frames, track: track)
                .compositingGroup()
                .mask { PillCutout(pill: pill, radius: metrics.pillRadius, inverted: true) }
            labels(selected: true, frames: frames, track: track)
                .compositingGroup()
                .mask { PillCutout(pill: pill, radius: metrics.pillRadius, inverted: false) }
        }
        .allowsHitTesting(false)
    }

    private func labels(selected: Bool, frames: [CGRect], track: CGRect) -> some View {
        ZStack(alignment: .topLeading) {
            ForEach(tabs.indices, id: \.self) { i in
                label(tabs[i], selected: selected)
                    .frame(width: frames[i].width, height: metrics.height)
                    .opacity(press?.slot == i ? GlassTabPress.pressedLabelOpacity : 1)
                    .offset(x: frames[i].minX, y: frames[i].minY)
            }
        }
        .frame(width: track.width, height: track.height, alignment: .topLeading)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    @ViewBuilder private func label(_ tab: GlassTab, selected: Bool) -> some View {
        if let symbol = tab.symbol {
            HStack(spacing: metrics.symbolGap) {
                Image(systemName: symbol)
                    .font(.system(size: metrics.symbolSize, weight: .semibold))
                    .foregroundStyle(selected ? colors.selectedText : colors.text)
                    .glassTabFrame(.glyph(tab.title), when: frameAudit && !selected)
                titleRow(tab, selected: selected)
            }
        } else {
            titleRow(tab, selected: selected)
        }
    }

    private func titleRow(_ tab: GlassTab, selected: Bool) -> some View {
        HStack(spacing: metrics.countGap) {
            Text(tab.title)
                .font(Font(metrics.titleFont))
                .foregroundStyle(selected ? colors.selectedText : colors.text)
                .lineLimit(1)
                .fixedSize()
            if tab.count > 0 {
                Text(String(tab.count))
                    .font(Font(metrics.countFont))
                    .foregroundStyle(colors.countText)
                    .frame(width: metrics.countWidth(tab.count), height: 16)
                    .background(Capsule().fill(colors.countFill))
            }
        }
    }
}

/// Press changes only the lens profile. Its origin follows the pager outside the lift animation, on every event.
@available(macOS 26.0, *)
private struct GlassTabLens<Content: View>: View, Animatable {
    let resting: CGRect
    let track: CGSize
    var lift: CGFloat
    let frameAudit: Bool
    @ViewBuilder let content: () -> Content
    @Environment(\.colorScheme) private var colorScheme

    var animatableData: CGFloat {
        get { lift }
        set { lift = newValue }
    }

    var body: some View {
        let presented = resting.insetBy(dx: -2 * lift, dy: -5 * lift)
        let radius = presented.height / 2
        let tint: Color = colorScheme == .dark ? .white.opacity(0.14) : .black.opacity(0.07)
        let material = Glass.clear.tint(tint).interactive()
        content()
            .frame(width: track.width, height: track.height)
            .glassEffect(material, in: GlassTabLensShape(frame: presented))
            #if DEBUG
            .overlay(alignment: .topLeading) {
                Color.clear.frame(width: presented.width, height: presented.height)
                    .auditGlassSelection(material, radius: radius, enabled: frameAudit)
                    .offset(x: presented.minX, y: presented.minY)
                    .allowsHitTesting(false)
            }
            #endif
            .transaction { $0.animation = nil }
    }
}

@available(macOS 26.0, *)
private struct GlassTabLensShape: Shape {
    let frame: CGRect

    func path(in _: CGRect) -> Path {
        Path(roundedRect: frame, cornerRadius: frame.height / 2, style: .continuous)
    }
}

/// NSView delivers button-down and the first mouseDragged directly. SwiftUI's DragGesture can wait for the
/// recognizer to resolve even at minimumDistance zero. Scroll events still go through the host's scroll monitors.
private struct GlassTabPointerSurface: NSViewRepresentable {
    var down: (CGPoint, Double) -> Void
    var drag: (CGPoint, Double) -> Void
    var up: (CGPoint, Double) -> Void
    var glass: CGRect?
    @Environment(\.isEnabled) private var isEnabled

    func makeNSView(context: Context) -> Surface { Surface() }

    func updateNSView(_ view: Surface, context: Context) {
        view.isEnabled = isEnabled
        view.down = down
        view.drag = drag
        view.up = up
        view.glass = glass
    }

    final class Surface: NSView {
        var isEnabled = false
        var down: ((CGPoint, Double) -> Void)?
        var drag: ((CGPoint, Double) -> Void)?
        var up: ((CGPoint, Double) -> Void)?
        var glass: CGRect?

        override var isFlipped: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard isEnabled else { return nil }
            if let glass {
                let lens = CGPath(roundedRect: glass, cornerWidth: glass.height / 2, cornerHeight: glass.height / 2,
                                  transform: nil)
                if lens.contains(convert(point, from: superview)) { return nil }
            }
            return super.hitTest(point)
        }

        override func mouseDown(with event: NSEvent) {
            down?(convert(event.locationInWindow, from: nil), event.timestamp)
        }

        override func mouseDragged(with event: NSEvent) {
            drag?(convert(event.locationInWindow, from: nil), event.timestamp)
        }

        override func mouseUp(with event: NSEvent) {
            up?(convert(event.locationInWindow, from: nil), event.timestamp)
        }
    }
}

/// Keyboard focus and Left/Right for the bar, like the system control (only with keyboard navigation on). VoiceBar's
/// notch bars turn it off (`GlassTabBar.handlesKeyboard`).
private struct GlassTabKeyboard: ViewModifier {
    let isOn: Bool
    let pager: GlassTabPager
    let now: () -> Double

    func body(content: Content) -> some View {
        if isOn {
            content
                .focusable(interactions: .activate)
                .onMoveCommand { direction in
                    switch direction {
                    case .left: pager.select(pager.selection - 1, at: now())
                    case .right: pager.select(pager.selection + 1, at: now())
                    default: break
                    }
                }
        } else {
            content
        }
    }
}

/// What a pointer press on the bar does to the pager (drawing aside), so tests drive it without a window.
struct GlassTabPress: Equatable {
    private static let clickSlop: CGFloat = 3
    static let pressedLabelOpacity: Double = 0.6

    /// Pressed on the pill: the pill is held where it is drawn (a settle under it stops there) and moving drags it.
    var onPill: Bool
    /// The tab under a press that is not on the pill: its label dims until release; the click commits on release.
    var slot: Int?
    let origin: CGPoint
    let grabOffset: CGFloat
    private var horizontalTravel: CGFloat = 0

    @MainActor static func begin(at location: CGPoint, pager: GlassTabPager, tabs: [GlassTab], metrics: GlassTabMetrics,
                                 time: Double) -> GlassTabPress {
        let pill = metrics.pillFrame(tabs, progress: pager.progress)
        let onPill = pill.contains(location)
        // Hold the pill at its presented position now, so a drag that starts after a pause moves from where it is drawn.
        if onPill { pager.grab(at: time) }
        return GlassTabPress(onPill: onPill, slot: onPill ? nil : metrics.slot(at: location.x, tabs),
                             origin: location, grabOffset: pill.midX - location.x)
    }

    @MainActor mutating func move(to point: CGPoint, pager: GlassTabPager, tabs: [GlassTab], metrics: GlassTabMetrics,
                                  time: Double) {
        guard onPill else { return }
        let distance = abs(point.x - origin.x)
        guard distance > 0 || horizontalTravel > 0 else { return }
        horizontalTravel = max(horizontalTravel, distance)
        let centre = point.x + grabOffset
        pager.drag(to: metrics.progress(forPillCentre: centre, tabs), at: time)
    }

    /// The bar disappeared before mouse-up. Return a held pill to its starting tab.
    @MainActor static func gestureDidReset(_ live: inout GlassTabPress?, pager: GlassTabPager, time: Double) {
        guard let press = live else { return }
        live = nil
        if press.onPill { pager.cancel(at: time) }
    }

    @MainActor func end(at location: CGPoint, pager: GlassTabPager, tabs: [GlassTab], metrics: GlassTabMetrics, time: Double) {
        let inRow = location.y >= -8 && location.y <= metrics.height + 8
        let isDrawerPull = !inRow && abs(location.y - origin.y) > horizontalTravel
        if horizontalTravel >= Self.clickSlop && !isDrawerPull {
            return pager.release(at: time, oneStep: false)
        }
        if inRow, let index = metrics.slot(at: onPill ? origin.x : location.x, tabs) {
            pager.select(index, at: time, carryingVelocity: false)
        } else if onPill {
            pager.cancel(at: time, carryingVelocity: false)
        }
    }
}

extension EnvironmentValues {
    /// Draw the pill as a solid capsule instead of Liquid Glass. Offscreen renders only: `cacheDisplay` cannot capture
    /// glass, which the window server composites on screen.
    @Entry var glassTabSolidPill = false
    @Entry var glassTabFrameAudit = false
    #if DEBUG
    /// Observes the style drawn by the real bar on mount, including any host environment overrides.
    @Entry var glassTabPillStyleObserver: ((Bool) -> Void)? = nil
    #endif
    /// Renders only: draw the bar as if this press were held.
    @Entry var glassTabPreviewPress: GlassTabPress? = nil
}

/// The pill's shape as a mask: inside only, or everything but the inside.
private struct PillCutout: View {
    let pill: CGRect
    let radius: CGFloat
    let inverted: Bool
    var body: some View {
        Canvas { context, size in
            var path = Path(roundedRect: pill, cornerRadius: radius, style: .continuous)
            if inverted {
                var all = Path(CGRect(origin: .zero, size: size))
                all.addPath(path)
                path = all
                context.fill(path, with: .color(.black), style: FillStyle(eoFill: true))
            } else {
                context.fill(path, with: .color(.black))
            }
        }
    }
}

// MARK: - The clock

/// Drives the pager's spring from the display's own frames while a settle runs, and tells the pager whether frames are
/// being drawn (a visible window). Put it once in the window, behind the content.
struct GlassTabPagerClock: NSViewRepresentable {
    let pager: GlassTabPager

    func makeNSView(context: Context) -> ClockView {
        let view = ClockView()
        view.attach(pager)
        return view
    }

    func updateNSView(_ view: ClockView, context: Context) { view.attach(pager) }

    static func dismantleNSView(_ view: ClockView, coordinator: ()) { view.stop() }

    final class ClockView: NSView {
        // A settle can take about 0.55 s with regular frame delivery. Frame gaps over 100 ms
        // are clamped by tick(at:), so the deadline can finish a spring that has received some frames.
        private static let settleLimit: TimeInterval = 0.65
        private weak var pager: GlassTabPager?
        private var link: CADisplayLink?
        private(set) var settleDeadline: Timer?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        func attach(_ pager: GlassTabPager) {
            guard self.pager !== pager else { return }
            self.pager = pager
            pager.isLive = { [weak self] in
                guard let window = self?.window else { return false }
                return window.isVisible && window.occlusionState.contains(.visible)
            }
            pager.onNeedsFrames = { [weak self] needs in self?.run(needs) }
            run(pager.needsFrames)
        }

        private var closeObserver: NSObjectProtocol?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            link?.invalidate()
            link = nil
            if let closeObserver { NotificationCenter.default.removeObserver(closeObserver) }
            closeObserver = nil
            if let window {
                // A closed window draws no frames: a settle still running lands at once, so it never waits mid-way
                // (and nothing waiting for its rest, like a window height, waits with it).
                closeObserver = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window,
                                                                       queue: nil) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let pager = self?.pager, pager.phase != .resting else { return }
                        pager.jump(to: pager.selection)
                    }
                }
            }
            run(pager?.needsFrames ?? false)
        }

        func stop() {
            settleDeadline?.invalidate()
            settleDeadline = nil
            link?.invalidate()
            link = nil
            if let closeObserver { NotificationCenter.default.removeObserver(closeObserver) }
            closeObserver = nil
        }

        private func run(_ needs: Bool) {
            if needs, link == nil, window != nil {
                let link = displayLink(target: self, selector: #selector(frame(_:)))
                link.add(to: .main, forMode: .common)
                self.link = link
            }
            link?.isPaused = !needs

            settleDeadline?.invalidate()
            settleDeadline = nil
            guard needs else { return }
            // A visible window can stop receiving display callbacks (for example, if the display sleeps).
            // Use the main run loop to land on the current target and commit through the normal rest path.
            let deadline = Timer(timeInterval: Self.settleLimit, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let pager = self?.pager, pager.needsFrames else { return }
                    pager.jump(to: pager.selection)
                }
            }
            settleDeadline = deadline
            RunLoop.main.add(deadline, forMode: .common)
        }

        @objc private func frame(_ link: CADisplayLink) {
            pager?.tick(at: link.targetTimestamp)
        }
    }
}
