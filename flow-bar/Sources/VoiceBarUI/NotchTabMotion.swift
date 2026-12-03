import AppKit
import QuartzCore
import SwiftUI

/// One tab behaviour for both notch tab rows (History's Dictations / Ask / Narration and the Settings drawer's tabs):
/// the shared tab-swipe spec, docs/tab-swipe.md. `GlassTabPager` moves the pill and the pages; this file connects it to
/// VoiceBar's scroll-event monitors, axis lock and focus rules.
///
/// Two rules from BrainBar's 120 fps recording, kept here:
/// 1. The selection reaches the app's state only at REST (`GlassTabPager.onSelect`), never on the frame a motion
///    starts: a publish there rebuilt every view and froze frames.
/// 2. Every page stays built and laid out. Only the small `NotchTabPage` wrapper observes the pager, so a frame of
///    motion re-runs that wrapper's body (an offset), never a page's.

/// The two selectors draw one look (`GlassTabStyle.a8`) with the same inset, type and page stride. Settings spans the
/// cards and History hugs its labels at the A8 control's metrics (QA 1203 VB-6: 11 pt labels in a 22 pt capsule).
enum NotchTabLayout {
    static let settingsRowHeight: CGFloat = 46
    /// The Settings capsule sits in its 46 pt row with this much room above and below.
    static let settingsRowPadding = (settingsRowHeight - metrics(width: .infinity).trackHeight) / 2
    /// A8: 11 pt labels, an 18 pt pill inset 2 pt in a 22 pt capsule, 10 pt either side of a label.
    static let a8FontSize: CGFloat = 11
    static let a8PillHeight: CGFloat = 18
    static let a8Padding: CGFloat = 10
    // Grouped Settings forms overhang their viewport on each side. Use the same stride for the History pages.
    private static let pageGap = 2 * NotchSettingsDrawerPresentation.groupedFormInset

    static func metrics(width: CGFloat) -> GlassTabMetrics {
        var metrics = baseMetrics(width: width)
        metrics.height = settingsRowHeight - 8
        metrics.fillsWidth = true
        let tabs = NotchSettingsDrawer.glassTabs
        if let segment = metrics.slotWidths(tabs).first {
            // Keep the labels taller at narrow widths by condensing them before scaling the point size.
            let labelSpace = segment - 2 * metrics.padding
            if tabs.map(metrics.labelWidth).contains(where: { $0 > labelSpace }) {
                metrics.titleWidth = .condensed
            }
            if let widest = tabs.map(metrics.labelWidth).max() {
                let scale = min(1, max(0.65, labelSpace / widest))
                metrics.fontSize *= scale
                metrics.symbolSize *= scale
                metrics.symbolGap *= scale
            }
        }
        return metrics
    }

    static func historyMetrics(width: CGFloat) -> GlassTabMetrics {
        var metrics = baseMetrics(width: width)
        metrics.height = a8PillHeight
        metrics.padding = a8Padding
        return metrics
    }

    private static func baseMetrics(width: CGFloat) -> GlassTabMetrics {
        var metrics = GlassTabMetrics()
        metrics.fontSize = a8FontSize
        metrics.maxWidth = width
        return metrics
    }

    static func pageStride(width: CGFloat) -> CGFloat { width + pageGap }
}

/// The gesture state a tab row keeps between scroll events. A reference held in `@State`, so updating it never asks
/// SwiftUI to rebuild the row.
@MainActor final class NotchTabGesture {
    private(set) var axis = NotchHistoryCategoryPager()
    private var edgeSwipe: NotchSettingsEdgeSwipe?
    private var edgeGeneration = 0

    var isForwardingScroll: Bool { edgeSwipe != nil }
    private var canForward: Bool { edgeSwipe?.fence.generation == edgeGeneration }
    /// When the last sideways swipe let go (the `CACurrentMediaTime` clock): a click just after one is not a row click.
    private(set) var endedAt: Double = -.infinity

    static let clickCooldown = 0.35

    var isSwiping: Bool { axis.isSwiping }

    func begin(at time: Double) {
        if axis.isSwiping { endedAt = time }
        axis.begin()
        edgeSwipe = nil
    }

    /// A two-finger step of `dx`/`dy` points over pages `stride` points apart. Returns whether it is a tab swipe (the
    /// event is then kept from the list).
    func move(dx: CGFloat, dy: CGFloat, stride: CGFloat, pager: GlassTabPager,
              at time: Double, historyEdge: NotchSettingsEdgeSwipe? = nil) -> Bool {
        let wasSwiping = axis.isSwiping
        guard let step = axis.move(dx: dx, dy: dy) else { return false }
        if !wasSwiping, pager.phase != .settling, let historyEdge, historyEdge.canGrab(movingBy: step),
           (step > 0 && pager.progress <= 0 || step < 0 && pager.progress >= Double(pager.lastIndex)) {
            edgeSwipe = historyEdge
            edgeGeneration = historyEdge.fence.generation
        }
        if let edgeSwipe {
            // After an outer tab pick, the fence stops these deltas from driving either pager while History owns them.
            if canForward {
                drive(step, grab: !wasSwiping, stride: edgeSwipe.stride, pager: edgeSwipe.pager, at: time)
            }
        } else {
            drive(step, grab: !wasSwiping, stride: stride, pager: pager, at: time)
        }
        return true
    }

    /// A pointer drag's whole translation so far.
    func drag(to translation: CGSize, stride: CGFloat, pager: GlassTabPager, at time: Double) {
        let wasSwiping = axis.isSwiping
        guard edgeSwipe == nil, let step = axis.move(to: translation) else { return }
        drive(step, grab: !wasSwiping, stride: stride, pager: pager, at: time)
    }

    /// The fingers lifted: the pager settles on the tab at its position plus the projected velocity, one tab at most.
    func release(pager: GlassTabPager, at time: Double) {
        guard axis.end() else { return }
        endedAt = time
        finishScroll(on: pager)?.release(at: time)
    }

    /// Only a pointer gesture may finish here. Scroll terminal events stay with the AppKit monitor.
    func releasePointer(pager: GlassTabPager, at time: Double) {
        guard edgeSwipe == nil else { return }
        release(pager: pager, at: time)
    }

    /// The system cancelled the gesture: settle back on the tab it started from, so a cancel never changes tab.
    func cancel(pager: GlassTabPager, at time: Double, suppressRowActions: Bool = true) {
        guard axis.end() else { return }
        endedAt = suppressRowActions ? time : -.infinity
        finishScroll(on: pager)?.cancel(at: time)
    }

    private func finishScroll(on pager: GlassTabPager) -> GlassTabPager? {
        guard let edgeSwipe else { return pager }
        defer { self.edgeSwipe = nil }
        return canForward ? edgeSwipe.pager : nil
    }

    /// A click or key chose a tab: the rest of the gesture in progress moves nothing.
    func interrupt(at time: Double) {
        if axis.isSwiping { endedAt = time }
        if canForward { edgeSwipe?.pager.cancel(at: time) }
        edgeSwipe = nil
        axis.interrupt()
    }

    func justSwiped(pager: GlassTabPager, at time: Double) -> Bool {
        pager.phase == .tracking || axis.isSwiping || time - endedAt < Self.clickCooldown
    }

    /// A text field, or a scroll view whose content is wider than it, keeps its own sideways scrolling.
    static func beginsOverOwnHorizontalScroller(in window: NSWindow, at location: NSPoint) -> Bool {
        guard let content = window.contentView else { return false }
        var view = content.hitTest(content.convert(location, from: nil))
        while let current = view {
            if current is NSTextView || current is NSTextField { return true }
            if let scroll = current as? NSScrollView, let document = scroll.documentView,
               document.frame.width > scroll.contentView.bounds.width + 1 { return true }
            view = current.superview
        }
        return false
    }

    private func drive(_ step: CGFloat, grab: Bool, stride: CGFloat, pager: GlassTabPager, at time: Double) {
        if grab { pager.grab(at: time) }
        // Fingers moving left (negative dx) bring the next tab in, exactly as far as they moved.
        pager.drag(by: -Double(step) / Double(max(stride, 1)), at: time)
    }
}

/// One page of a tab row, placed by the pager's progress: `stride` points per tab. All pages exist at all times;
/// off-screen ones take no hits and are hidden from VoiceOver. Reduce Motion: in place, cross-faded by the progress.
/// Only this wrapper observes the pager, so a frame of motion never rebuilds `content`.
///
/// Each page is its own accessibility container: an outer page's visibility must not override a nested row's own
/// (the Settings drawer's Dictation page holds the History category pages). Only the foreground page's controls
/// can take keyboard focus.
struct NotchTabPage<Content: View>: View {
    @ObservedObject var pager: GlassTabPager
    let index: Int
    let stride: CGFloat
    let content: Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let distance = Double(index) - pager.progress
        let onScreen = abs(distance) < 0.5
        content
            .offset(x: reduceMotion ? 0 : CGFloat(distance) * stride)
            .opacity(reduceMotion ? max(0, 1 - abs(distance)) : 1)
            .allowsHitTesting(onScreen && pager.phase != .tracking)
            .disabled(!onScreen)
            .accessibilityElement(children: .contain)
            .accessibilityHidden(!onScreen)
    }
}

/// A synchronous fence for AppKit scroll events that arrive before SwiftUI updates the monitor.
final class NotchTabSwipeFence {
    var generation = 0
}

/// The outer pager offered to History for a scroll that starts by moving past a category edge.
struct NotchSettingsEdgeSwipe {
    let pager: GlassTabPager
    let fence: NotchTabSwipeFence
    let stride: CGFloat
    let historyIndex: Int

    @MainActor func canGrab(movingBy step: CGFloat) -> Bool {
        guard pager.committed == historyIndex, pager.selection == historyIndex, pager.phase != .tracking else {
            return false
        }
        return step > 0 ? historyIndex > 0 : historyIndex < pager.lastIndex
    }
}

extension EnvironmentValues {
    @Entry var notchSettingsEdgeSwipe: NotchSettingsEdgeSwipe? = nil
}

/// The notch tab rows' per-tab controls, laid over the bar at its fixed slots: a transparent plain button per tab, with
/// its tooltip, its own identifier (UI tests click it by frame) and the selected trait. They keep what the old tab
/// buttons gave: a key-view stop and an accessibility button per tab, whose press goes through the same pager path as
/// a click. The bar itself is hidden from VoiceOver. Never hit-tested: the bar's own gesture takes the pointer.
struct NotchTabSlots: View {
    @ObservedObject var pager: GlassTabPager
    let tabs: [GlassTab]
    let metrics: GlassTabMetrics
    var identifier: (Int) -> String? = { _ in nil }
    var tooltip: (Int) -> String? = { _ in nil }
    var onSelect: (Int) -> Void

    var body: some View {
        let frames = metrics.slotFrames(tabs)
        let track = metrics.trackFrame(tabs)
        return ZStack(alignment: .topLeading) {
            ForEach(tabs.indices, id: \.self) { index in
                Button { onSelect(index) } label: {
                    Color.clear.frame(width: frames[index].width, height: metrics.height)
                }
                .buttonStyle(.plain)
                .background(PillControlTooltip(text: tooltip(index)))
                .accessibilityLabel(tabs[index].spokenLabel)
                .accessibilityIdentifier(identifier(index) ?? "")
                .accessibilityAddTraits(pager.selection == index ? .isSelected : [])
                .offset(x: frames[index].minX, y: frames[index].minY)
            }
        }
        .frame(width: track.width, height: track.height, alignment: .topLeading)
        .allowsHitTesting(false)
    }
}

/// A notch tab bar: the A8 capsule plus its accessible slots.
struct NotchGlassTabBar: View {
    let pager: GlassTabPager
    let tabs: [GlassTab]
    let accessibilityLabel: String
    let metrics: GlassTabMetrics
    let colors: GlassTabColors
    var style = GlassTabStyle.a8(dark: true)
    var identifier: (Int) -> String? = { _ in nil }
    var tooltip: (Int) -> String? = { _ in nil }

    var body: some View {
        GlassTabBar(pager: pager, tabs: tabs, accessibilityLabel: accessibilityLabel, metrics: metrics, colors: colors,
                    style: style, handlesKeyboard: false)
            .accessibilityHidden(true)
            .overlay(alignment: .topLeading) {
                NotchTabSlots(pager: pager, tabs: tabs, metrics: metrics, identifier: identifier, tooltip: tooltip) {
                    pager.select($0, at: CACurrentMediaTime())
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(accessibilityLabel)
    }
}

extension GlassTabColors {
    static func notch(_ palette: VoiceBarNotchContrastPalette) -> GlassTabColors {
        GlassTabColors(text: palette.secondary.color, selectedText: palette.primary.color,
                       countFill: palette.primary.color.opacity(0.12), countText: palette.primary.color)
    }
}

extension GlassTabStyle {
    /// The A8 capsule in the notch palette's ink (light ink means a dark notch).
    static func notch(_ palette: VoiceBarNotchContrastPalette) -> GlassTabStyle {
        let ink = palette.primary
        return .a8(dark: ink.red > 0.5, ink: Color(red: ink.red, green: ink.green, blue: ink.blue))
    }
}
