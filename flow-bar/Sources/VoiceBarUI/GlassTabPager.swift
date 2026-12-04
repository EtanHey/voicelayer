import AppKit
import QuartzCore
import SwiftUI

// Native selection from BrainLayer #1950 (8d33d7cdd). AppKit draws the track, labels and selection.
// VoiceBar keeps its page motion, one-step release anchored at the visible page, rubber band and rest-only commit.
// Notch pointer presses keep their grab offset and click slop; the Settings window uses native pointer and key handling.
// Notch accessibility slots and Left/Right routing stay with their hosts. A new pick fences the previous swipe.
// The capped spring steps, cancellation and run-loop settle deadline stay with the pager and clock.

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
    @Published private(set) var shownSelection: Int
    @Published private(set) var committed: Int
    private static let returnHysteresis = 0.1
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

    private var tracksPointer = false
    private var grabGeneration = 0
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
        shownSelection = index
        committed = index
        progress = Double(index)
    }

    var lastIndex: Int { count - 1 }
    var needsFrames: Bool { phase == .settling }

    // MARK: Tracking (two fingers, or a dragged pill)

    /// A gesture takes hold: from the presented position, interrupting any settle.
    func grab(at time: Double, pointer: Bool = false) {
        grabGeneration += 1
        tracksPointer = pointer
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
    func cancel(at time: Double, carryingVelocity: Bool = true, afterViewUpdate: Bool = false) {
        guard phase == .tracking else { return }
        if afterViewUpdate {
            // SwiftUI can deactivate or detach a monitor during layout. Defer the observable
            // writes, including the shown selection, and let a newer grab supersede this cancel.
            let generation = grabGeneration
            DispatchQueue.main.async { [weak self] in
                guard let self, self.grabGeneration == generation else { return }
                self.cancel(at: time, carryingVelocity: carryingVelocity)
            }
            return
        }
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
        updateShownSelection()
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
        updateShownSelection()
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

    /// Match #1950's halfway switch and return hysteresis while the page follows the pointer continuously.
    private func updateShownSelection() {
        var next = selection
        if phase == .tracking {
            let lower = max(0, releaseAnchor - (tracksPointer ? lastIndex : 1))
            let upper = min(lastIndex, releaseAnchor + (tracksPointer ? lastIndex : 1))
            next = min(max(shownSelection, lower), upper)
            let nearest = min(max(Int(progress.rounded()), lower), upper)
            let returning = abs(nearest - releaseAnchor) < abs(next - releaseAnchor)
            let threshold = 0.5 + (returning ? Self.returnHysteresis : 0)
            if nearest != next, abs(progress - Double(next)) >= threshold { next = nearest }
        }
        if shownSelection != next { shownSelection = next }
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

// MARK: - Tabs

/// One tab: its title, an optional count drawn in a small pill after it, what VoiceOver says, and an optional SF Symbol
/// drawn above the title (VoiceBar 2.4.8's Settings row; the system's tab bar draws the pair in the segment's image slot).
struct GlassTab: Equatable {
    var title: String
    var count = 0
    var spokenLabel: String
    var symbol: String?
}

// MARK: - The system's tab bar

/// Where the tabs' capsule comes from.
enum GlassTabCapsule: Equatable {
    /// Inside the system's glass (a toolbar's capsule, macOS 26 and later) the system's own; anywhere else the control
    /// draws its own capsule (`hosted`). BrainBar's page tabs and its range switch both use this, so they are one look.
    case automatic
    /// The system's plain segmented look wherever it is, with no capsule of its own.
    case system
    /// The control's own capsule, even inside a glass surface: `borderShape` capsule (macOS 26), the tabs role (macOS 27:
    /// no dividers, a neutral selection concentric inside the capsule), and before 27 the neutral selection colour.
    case hosted
}

/// The tabs: one system segmented control, whose selection, press, lens, hover, focus ring and arrow keys are all
/// AppKit’s. It is the same control
/// for the page tabs and the range switch; they differ only in labels, size and what a pick does.
///
/// `selected` is the one tab the control shows. The control never shows a selection between two tabs, never shows two,
/// and never shows none: there is no indicator of ours to disagree with the system's own.
struct GlassTabControl: View {
    let labels: [String]
    /// Optional symbols from the shared control; VoiceBar passes text alone.
    var symbols: [String?] = []
    let selected: Int
    let accessibilityLabel: String
    var capsule: GlassTabCapsule = .automatic
    /// nil: the environment's (a toolbar asks for large).
    var size: ControlSize?
    var handlesKeyboard = true
    var tooltips: [String?] = []
    var pointer: GlassTabNotchPointer?
    let pick: (Int) -> Void

    var body: some View {
        // SwiftUI hands its environment's control size to a hosted AppKit control over one set on it, so a given size
        // goes through the environment.
        if let size {
            Control(labels: labels, symbols: symbols, selected: selected, accessibilityLabel: accessibilityLabel,
                    capsule: capsule, handlesKeyboard: handlesKeyboard, tooltips: tooltips, pointer: pointer, pick: pick)
                .controlSize(size)
        } else {
            Control(labels: labels, symbols: symbols, selected: selected, accessibilityLabel: accessibilityLabel,
                    capsule: capsule, handlesKeyboard: handlesKeyboard, tooltips: tooltips, pointer: pointer, pick: pick)
        }
    }

    struct Control: NSViewRepresentable {
        let labels: [String]
        let symbols: [String?]
        let selected: Int
        let accessibilityLabel: String
        let capsule: GlassTabCapsule
        let handlesKeyboard: Bool
        let tooltips: [String?]
        let pointer: GlassTabNotchPointer?
        let pick: (Int) -> Void

        func makeNSView(context: Context) -> GlassTabSegmentedControl {
            let control = GlassTabSegmentedControl(labels: labels)
            update(control, context: context)
            return control
        }

        func updateNSView(_ control: GlassTabSegmentedControl, context: Context) { update(control, context: context) }

        /// The control's own size, whatever is proposed: its segments are sized to their labels (`.fit`).
        /// Read only: sizing runs inside a layout pass, so nothing here may configure or lay out the control.
        func sizeThatFits(_ proposal: ProposedViewSize, nsView control: GlassTabSegmentedControl, context: Context) -> CGSize? {
            let size = control.intrinsicContentSize
            return size.width > 0 && size.height > 0 ? size : nil
        }

        private func update(_ control: GlassTabSegmentedControl, context: Context) {
            control.configure(labels: labels, selected: selected, accessibilityLabel: accessibilityLabel,
                              controlSize: Self.controlSize(context.environment.controlSize), capsule: capsule,
                              symbols: symbols)
            control.pick = pick
            control.handlesKeyboard = handlesKeyboard
            control.isEnabled = context.environment.isEnabled
            control.notchPointer = pointer
            control.updateTooltips(tooltips)
        }

        static func controlSize(_ size: ControlSize) -> NSControl.ControlSize {
            switch size {
            case .mini: return .mini
            case .small: return .small
            case .large: return .large
            case .extraLarge:
                if #available(macOS 26.0, *) { return .extraLarge }
                return .large
            default: return .regular
            }
        }
    }
}

/// VoiceBar's pager adapter. The native index updates only when it changes; pages can still animate every frame.
struct GlassTabBar: View {
    let pager: GlassTabPager
    let tabs: [GlassTab]
    let accessibilityLabel: String
    var handlesKeyboard = true
    var tooltips: [String?] = []
    var pointer: GlassTabNotchPointer?
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.voiceBarReduceMotionOverride) private var reduceMotionOverride
    @State private var shown: Int?
    @State private var committed: Int?

    var body: some View {
        let reduceMotion = reduceMotionOverride ?? systemReduceMotion
        GlassTabControl(labels: tabs.map { $0.count > 0 ? "\($0.title) \($0.count)" : $0.title },
                        symbols: tabs.map(\.symbol), selected: shown ?? pager.shownSelection,
                        accessibilityLabel: accessibilityLabel, size: .small, handlesKeyboard: handlesKeyboard,
                        tooltips: tooltips, pointer: pointer) { [pager] index in
            pager.select(index, at: CACurrentMediaTime())
        }
        .fixedSize()
        .onReceive(pager.$shownSelection.removeDuplicates()) { shown = $0 }
        .onReceive(pager.$committed.removeDuplicates()) { committed = $0 }
        .onAppear { pager.reduceMotion = reduceMotion }
        .onChange(of: reduceMotion) { _, value in pager.reduceMotion = value }
        .accessibilityRepresentation {
            Picker(accessibilityLabel, selection: Binding(get: { committed ?? pager.committed },
                set: { pager.select($0, at: CACurrentMediaTime()) })) {
                ForEach(tabs.indices, id: \.self) { index in Text(tabs[index].spokenLabel).tag(index) }
            }
            .pickerStyle(SegmentedPickerStyle())
        }
    }
}

/// VoiceBar keeps its direct notch press path. The native slots supply the hit and grab geometry.
@MainActor final class GlassTabNotchPointer: ObservableObject {
    private struct Press {
        let origin: CGPoint
        let slot: Int?
        let grabOffset: CGFloat
        let frames: [CGRect]
        var horizontalTravel: CGFloat = 0
    }

    private let pager: GlassTabPager
    @Published private(set) var frames: [CGRect] = []
    private var press: Press?
    var isPressed: Bool { press != nil }

    init(pager: GlassTabPager) { self.pager = pager }

    func updateFrames(_ frames: [CGRect]) {
        if self.frames != frames { self.frames = frames }
    }

    func down(_ point: CGPoint, frames: [CGRect], time: Double) {
        guard frames.indices.contains(pager.shownSelection) else { return }
        let selected = frames[pager.shownSelection]
        let slot = selected.contains(point) ? pager.shownSelection : nil
        let centres = frames.map(\.midX)
        // Re-grabbing a settle must start at the page's presented offset, even after the native selection flipped.
        let last = centres.count - 1
        let axis: CGFloat = centres[0] <= centres[last] ? 1 : -1
        let progress = pager.progress
        let lower = min(max(Int(progress.rounded(.down)), 0), last)
        let spacing: CGFloat
        if progress < 0 || lower == last {
            spacing = frames[lower].width * axis
        } else {
            spacing = centres[lower + 1] - centres[lower]
        }
        let centre = centres[lower] + CGFloat(progress - Double(lower)) * spacing
        if slot != nil { pager.grab(at: time, pointer: true) }
        press = Press(origin: point, slot: slot, grabOffset: centre - point.x, frames: frames)
    }

    func drag(_ point: CGPoint, time: Double) {
        guard var press, press.slot != nil else { return }
        let distance = abs(point.x - press.origin.x)
        guard distance > 0 || press.horizontalTravel > 0 else { return }
        press.horizontalTravel = max(press.horizontalTravel, distance)
        self.press = press
        let centres = press.frames.map(\.midX)
        let axis: CGFloat = centres[0] <= centres[centres.count - 1] ? 1 : -1
        let x = (point.x + press.grabOffset) * axis
        let positions = centres.map { $0 * axis }
        if x < positions[0] {
            pager.drag(to: Double((x - positions[0]) / max(1, press.frames[0].width)), at: time)
        } else if let upper = positions.indices.dropFirst().first(where: { x <= positions[$0] }) {
            let lower = upper - 1
            pager.drag(to: Double(lower) + Double((x - positions[lower]) / max(1, positions[upper] - positions[lower])), at: time)
        } else {
            let last = positions.count - 1
            pager.drag(to: Double(last) + Double((x - positions[last]) / max(1, press.frames[last].width)), at: time)
        }
    }

    func up(_ point: CGPoint, time: Double) {
        guard let active = press else { return }
        press = nil
        let height = active.frames[0].height
        let inRow = point.y >= -8 && point.y <= height + 8
        let isDrawerPull = !inRow && abs(point.y - active.origin.y) > active.horizontalTravel
        if active.horizontalTravel >= 3 && !isDrawerPull {
            pager.release(at: time, oneStep: false)
        } else if inRow, let slot = active.slot ?? active.frames.firstIndex(where: { point.x >= $0.minX && point.x < $0.maxX }) {
            pager.select(slot, at: time, carryingVelocity: false)
        } else if active.slot != nil {
            pager.cancel(at: time, carryingVelocity: false)
        }
    }

    func cancel(afterViewUpdate: Bool = false) {
        guard let active = press else { return }
        press = nil
        if active.slot != nil { pager.cancel(at: CACurrentMediaTime(), afterViewUpdate: afterViewUpdate) }
    }
}

/// The control itself. `selectedSegment` is always one of its segments once it has any: it shows `selected` and nothing
/// else, and AppKit draws that selection, the press and the lens.
final class GlassTabSegmentedControl: NSSegmentedControl {
    /// What a pick (click, press-drag release, Space, arrow keys, VoiceOver) does.
    var pick: ((Int) -> Void)?
    var handlesKeyboard = true
    var notchPointer: GlassTabNotchPointer?
    private var tooltips: [String?] = []
    private var nativePressPoint: NSPoint?
    private(set) var capsule: GlassTabCapsule = .automatic
    /// Whether the control draws its own capsule now (`GlassTabCapsule.hosted`'s look).
    private(set) var drawsOwnCapsule = false
    /// The titles and symbols as last configured (a tab with an icon draws its title inside its image).
    private(set) var titles: [String] = []
    private(set) var symbols: [String?] = []
    /// The width and height this control reports, measured on `sizer` (see `remeasure`).
    private var measured: NSSize?
    /// An identical control that is never drawn, laid out to measure this one. AppKit re-measures a segmented control only
    /// when it lays itself out, and laying the shown control out before the system does makes it draw its selected
    /// segment as a blank pill with no label (w436 look round 2: "1 h" vanished). So the shown control is never laid
    /// out here; its twin is.
    private lazy var sizer: NSSegmentedControl = {
        let twin = NSSegmentedControl(labels: [], trackingMode: .selectOne, target: nil, action: nil)
        twin.segmentStyle = .automatic
        twin.segmentDistribution = .fit
        return twin
    }()

    /// `NSSegmentedControl.Role.tabs`. The release build's SDK (Xcode 26) has no `role`, so it is set by name where the
    /// running AppKit has it; with a macOS 27 SDK this becomes `if #available(macOS 27, *) { role = .tabs }`.
    static let tabsRole = 1
    static let automaticRole = 0

    /// Built with its labels: a control built empty measures 0 × 0 until it is laid out (see `configure`).
    convenience init(labels: [String]) {
        self.init(labels: labels, trackingMode: .selectOne, target: nil, action: nil)
        target = self
        action = #selector(picked(_:))
        segmentStyle = .automatic
        segmentDistribution = .fit
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    func configure(labels: [String], selected: Int, accessibilityLabel: String,
                   controlSize: NSControl.ControlSize, capsule: GlassTabCapsule, symbols: [String?] = []) {
        var changed = false
        if self.controlSize != controlSize {
            self.controlSize = controlSize
            changed = true
        }
        let font = NSFont.systemFont(ofSize: NSFont.systemFontSize(for: controlSize))
        if self.font != font { self.font = font }
        if segmentCount != labels.count {
            segmentCount = labels.count
            changed = true
        }
        let symbols = labels.indices.map { symbols.indices.contains($0) ? symbols[$0] : nil }
        let labelsChanged = changed || titles != labels || self.symbols != symbols
        if labelsChanged {
            titles = labels
            self.symbols = symbols
            Self.applyLabels(titles, symbols: symbols, controlSize: controlSize, to: self)
        }
        if self.accessibilityLabel() != accessibilityLabel { setAccessibilityLabel(accessibilityLabel) }
        if self.capsule != capsule { self.capsule = capsule }
        // The look before the measure below: a capsule's padding changes the control's width.
        if applyLook() { changed = true }
        if segmentCount > 0 {
            let shown = min(max(selected, 0), segmentCount - 1)
            if selectedSegment != shown { selectedSegment = shown }
        }
        if changed || labelsChanged || measured == nil { remeasure() }
    }

    override var intrinsicContentSize: NSSize { measured ?? super.intrinsicContentSize }

    #if DEBUG
    /// AppKit's own measurement of this control after layout, independent of the measuring twin.
    var laidOutIntrinsicWidthForTesting: CGFloat { super.intrinsicContentSize.width }
    #endif

    /// Measures the current labels, size and look on `sizer`, then tells SwiftUI the size changed. Until a segmented
    /// control lays itself out its intrinsic size is the one from its old labels and size (measured, w436: 63.5 pt for
    /// "1 h / 3 h / 24 h" set on three empty segments, 115.5 pt after a layout).
    private func remeasure() {
        let twin = sizer
        twin.controlSize = controlSize
        twin.font = font
        if twin.segmentCount != segmentCount { twin.segmentCount = segmentCount }
        Self.applyLabels(titles, symbols: symbols, controlSize: controlSize, to: twin)
        Self.setLook(drawsOwnCapsule, on: twin)
        twin.needsLayout = true
        twin.layoutSubtreeIfNeeded()
        measured = twin.intrinsicContentSize
        invalidateIntrinsicContentSize()
    }

    /// Each tab's title, or its icon above its title as one template image in the segment's image slot (the system lays
    /// an image beside a label, never above it). An empty or unknown symbol name resolves to none: that tab keeps its title.
    private static func applyLabels(_ titles: [String], symbols: [String?], controlSize: NSControl.ControlSize,
                                    to control: NSSegmentedControl) {
        let icons = symbols.map { $0.flatMap { Self.symbolIcon($0, controlSize: controlSize) } }
        // One icon box for the row, the tallest symbol's height, so the titles under the icons share one baseline.
        let iconBox = icons.compactMap { $0?.size.height }.max() ?? 0
        for (i, title) in titles.enumerated() {
            let image = icons[i].map { stackedImage(icon: $0, iconBox: iconBox, title: title, controlSize: controlSize) }
            let shown = image == nil ? title : ""
            if control.label(forSegment: i) != shown { control.setLabel(shown, forSegment: i) }
            guard image != nil || control.image(forSegment: i) != nil else { continue }
            control.setImage(image, forSegment: i)
            // Never clipped by the control's height: a taller image is scaled down to fit it.
            control.setImageScaling(.scaleProportionallyDown, forSegment: i)
            control.setToolTip(image == nil ? nil : title, forSegment: i)
        }
    }

    func updateTooltips(_ values: [String?]) {
        guard tooltips != values else { return }
        tooltips = values
        for index in values.indices where index < segmentCount {
            setToolTip(values[index], forSegment: index)
        }
    }

    override var acceptsFirstResponder: Bool { handlesKeyboard && super.acceptsFirstResponder }
    override var needsPanelToBecomeKey: Bool { handlesKeyboard && super.needsPanelToBecomeKey }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        !handlesKeyboard || super.acceptsFirstMouse(for: event)
    }

    override func layout() {
        super.layout()
        guard let notchPointer else { return }
        let frames = segmentFrames()
        guard !frames.isEmpty else { return }
        // SwiftUI owns the independently mounted AX slots. Publish after AppKit finishes layout.
        DispatchQueue.main.async { notchPointer.updateFrames(frames) }
    }

    /// AppKit's radio buttons give the system-owned hit boundaries, in segment order (including RTL).
    func segmentFrames() -> [CGRect] {
        guard let window else { return [] }
        func frames(_ element: Any) -> [CGRect] {
            let object = element as AnyObject
            if object.accessibilityRole?() == .radioButton, let screen = object.accessibilityFrame?() {
                return [convert(window.convertFromScreen(screen), from: nil)]
            }
            return (object.accessibilityChildren?() ?? []).flatMap { frames($0) }
        }
        let hits = (accessibilityChildren() ?? []).flatMap { frames($0) }
        guard hits.count == segmentCount, let first = hits.map(\.minX).min(),
              let last = hits.map(\.maxX).max(), last > first, bounds.width > 0 else { return [] }
        let scale = bounds.width / (last - first)
        return hits.map { CGRect(x: ($0.minX - first) * scale, y: 0, width: $0.width * scale, height: bounds.height) }
    }

    override func mouseDown(with event: NSEvent) {
        guard let notchPointer, isEnabled else { return super.mouseDown(with: event) }
        let frames = segmentFrames()
        guard !frames.isEmpty else { return super.mouseDown(with: event) }
        let point = convert(event.locationInWindow, from: nil)
        if cell?.startTracking(at: point, in: self) == true { nativePressPoint = point }
        notchPointer.down(point, frames: frames, time: event.timestamp)
    }

    override func mouseDragged(with event: NSEvent) {
        guard let notchPointer, notchPointer.isPressed else { return super.mouseDragged(with: event) }
        let point = convert(event.locationInWindow, from: nil)
        if let previous = nativePressPoint {
            _ = cell?.continueTracking(last: previous, current: point, in: self)
            nativePressPoint = point
        }
        notchPointer.drag(point, time: event.timestamp)
    }

    override func mouseUp(with event: NSEvent) {
        guard let notchPointer, notchPointer.isPressed else { return super.mouseUp(with: event) }
        let point = convert(event.locationInWindow, from: nil)
        endNativePress(at: point)
        notchPointer.up(point, time: event.timestamp)
    }

    private func endNativePress(at point: NSPoint) {
        guard let previous = nativePressPoint else { return }
        nativePressPoint = nil
        // The cell owns press feedback. The notch pager owns the pick, including cancellation and click slop.
        cell?.stopTracking(last: previous, current: point, in: self, mouseIsUp: false)
    }

    override func viewDidMoveToSuperview() {
        super.viewDidMoveToSuperview()
        updateLook()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            if let point = nativePressPoint { endNativePress(at: point) }
            notchPointer?.cancel(afterViewUpdate: true)
        }
        updateLook()
    }

    /// The system's glass around the control (a toolbar's capsule on macOS 26 and later).
    var insideSystemGlass: Bool {
        guard #available(macOS 26.0, *) else { return false }
        return sequence(first: superview, next: { $0?.superview }).contains { $0 is NSGlassEffectView }
    }

    /// Gives the control its own capsule, or hands the look back to the system, as `capsule` and its place ask, and
    /// re-measures it when that changed its look (moved into or out of a toolbar's glass).
    func updateLook() {
        guard applyLook() else { return }
        remeasure()
    }

    /// Sets the look `capsule` and the control's place ask for; returns whether it changed.
    @discardableResult private func applyLook() -> Bool {
        let wants: Bool
        switch capsule {
        case .system: wants = false
        case .hosted: wants = true
        case .automatic: wants = !insideSystemGlass
        }
        guard wants != drawsOwnCapsule else { return false }
        drawsOwnCapsule = wants
        Self.setLook(wants, on: self)
        needsDisplay = true
        return true
    }

    /// The capsule look (`wants`) or the system's, on `control`.
    private static func setLook(_ wants: Bool, on control: NSSegmentedControl) {
        if #available(macOS 26.0, *) { control.borderShape = wants ? .capsule : .automatic }
        if control.responds(to: NSSelectorFromString("setRole:")) {
            control.setValue(wants ? tabsRole : automaticRole, forKey: "role")
        } else {
            control.selectedSegmentBezelColor = wants ? .unemphasizedSelectedContentBackgroundColor : nil
        }
    }

    @objc private func picked(_ sender: NSSegmentedControl) {
        guard selectedSegment >= 0 else { return }
        pick?(selectedSegment)
    }

    /// The gap between an icon and the title under it (VoiceBar 2.4.8: 3 pt).
    static let stackedGap: CGFloat = 2

    /// A tab's icon: the symbol at the label size, semibold (VoiceBar 2.4.8's Settings row).
    static func symbolIcon(_ name: String, controlSize: NSControl.ControlSize) -> NSImage? {
        guard !name.isEmpty else { return nil }
        let configuration = NSImage.SymbolConfiguration(pointSize: NSFont.systemFontSize(for: controlSize), weight: .semibold)
        return NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(configuration)
    }

    /// A tab's icon above its title, centred on each other, as one template image (the title 3 pt smaller than the label
    /// size, medium; `stackedGap` between). The icon is centred in an `iconBox`-tall box shared by the row. The image's
    /// accessibility description is the title, so the segment keeps its name.
    static func stackedImage(icon: NSImage, iconBox: CGFloat, title: String, controlSize: NSControl.ControlSize) -> NSImage {
        let base = NSFont.systemFontSize(for: controlSize)
        let font = NSFont.systemFont(ofSize: max(base - 3, 9), weight: .medium)
        let text = NSAttributedString(string: title, attributes: [.font: font, .foregroundColor: NSColor.black])
        let textSize = text.size()
        let box = max(iconBox, icon.size.height)
        let size = NSSize(width: ceil(max(icon.size.width, textSize.width)), height: ceil(box + stackedGap + textSize.height))
        let image = NSImage(size: size, flipped: true) { rect in
            let iconRect = NSRect(x: (rect.width - icon.size.width) / 2, y: (box - icon.size.height) / 2,
                                  width: icon.size.width, height: icon.size.height)
            icon.draw(in: iconRect, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            text.draw(at: NSPoint(x: (rect.width - textSize.width) / 2, y: box + stackedGap))
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = title
        return image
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
