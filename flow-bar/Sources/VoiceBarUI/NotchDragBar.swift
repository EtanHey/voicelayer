import AppKit
import SwiftUI

struct NotchDragBarSample {
    let translation: CGFloat
    let time: TimeInterval
}

/// Surface adapters own their content bounds and settle to a line or row on release.
struct NotchDragBar<Accessibility: View>: View {
    let tooltip: String
    let onDrag: (NotchDragBarSample) -> Void
    let onEnd: (Bool) -> Void
    var settingsHint: NotchSettingsPullHint? = nil
    var isResizable = true
    @ViewBuilder var accessibility: () -> Accessibility

    @Environment(\.voiceBarNotchAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        let ink = Self.ink(appearance: appearance, hovered: isHovered)
        ZStack {
            if settingsHint == nil {
                Capsule()
                    .fill(ink)
                    .frame(width: NotchDragBarMetrics.size.width, height: NotchDragBarMetrics.size.height)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isHovered)
                    .accessibilityHidden(true)
            }
            if isResizable { accessibility() }
        }
        .frame(width: NotchDragBarMetrics.hitWidth, height: NotchDragBarMetrics.bandHeight)
        .overlay {
            settingsHint?.replacingGrip(ink: ink)
        }
        .overlay {
            NotchDragBarPointer(tooltip: tooltip, isEnabled: isResizable,
                                onHover: { isHovered = $0 }, onDrag: onDrag, onEnd: onEnd)
        }
    }

    static func ink(appearance: VoiceBarNotchAppearance, hovered: Bool) -> Color {
        let palette = VoiceBarNotchContrastPalette.resolve(for: appearance)
        return hovered ? palette.primary.color : palette.tertiary.color
    }
}

/// The native hit view takes a first press in the non-key glass panel without
/// competing with SwiftUI focus or with the drawer's canvas gesture.
struct NotchDragBarPointer: NSViewRepresentable {
    let tooltip: String
    let isEnabled: Bool
    let onHover: (Bool) -> Void
    let onDrag: (NotchDragBarSample) -> Void
    let onEnd: (Bool) -> Void

    func makeNSView(context: Context) -> HitView { HitView() }

    func updateNSView(_ view: HitView, context: Context) {
        let activeTooltip = isEnabled ? tooltip : nil
        if view.toolTip != activeTooltip { view.toolTip = activeTooltip }
        view.onHover = onHover
        view.onDrag = onDrag
        view.onEnd = onEnd
        view.resizeEnabled = isEnabled
    }

    final class HitView: NSView {
        var onHover: (Bool) -> Void = { _ in }
        var onDrag: (NotchDragBarSample) -> Void = { _ in }
        var onEnd: (Bool) -> Void = { _ in }
        private var previousCursor: NSCursor?
        private var startY: CGFloat?
        private var lastY: CGFloat?
        var resizeEnabled = true {
            didSet {
                guard resizeEnabled != oldValue else { return }
                if !resizeEnabled {
                    finish(cancelled: true)
                    clearHover()
                }
            }
        }

        var isPressed: Bool { startY != nil }

        override var needsPanelToBecomeKey: Bool { false }
        override func acceptsFirstMouse(for _: NSEvent?) -> Bool { resizeEnabled }

        override func hitTest(_ point: NSPoint) -> NSView? {
            resizeEnabled ? super.hitTest(point) : nil
        }

        override func mouseDown(with event: NSEvent) {
            guard resizeEnabled else { return }
            finish(cancelled: true)
            startY = screenY(event)
            updateHover(isInside: bounds.contains(convert(event.locationInWindow, from: nil)))
        }

        override func mouseDragged(with event: NSEvent) {
            guard startY != nil else { return }
            NSCursor.resizeUpDown.set()
            sample(event)
        }

        override func mouseUp(with event: NSEvent) {
            sample(event)
            finish(cancelled: false)
            updateHover(isInside: bounds.contains(convert(event.locationInWindow, from: nil)))
        }

        override func cancelOperation(_ sender: Any?) {
            finish(cancelled: true)
            clearHover()
        }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            if newWindow !== window {
                finish(cancelled: true)
                clearHover()
            }
            super.viewWillMove(toWindow: newWindow)
        }

        func updateHover(isInside: Bool) {
            guard resizeEnabled, startY != nil || isInside else {
                clearHover()
                return
            }
            if previousCursor == nil {
                previousCursor = NSCursor.current
                onHover(true)
            }
            NSCursor.resizeUpDown.set()
        }

        private func clearHover() {
            guard let previousCursor else { return }
            self.previousCursor = nil
            if NSCursor.current === NSCursor.resizeUpDown { previousCursor.set() }
            onHover(false)
        }

        private func screenY(_ event: NSEvent) -> CGFloat? {
            window.map { -$0.convertPoint(toScreen: event.locationInWindow).y }
        }

        private func sample(_ event: NSEvent) {
            guard let startY, let y = screenY(event), y != lastY else { return }
            guard lastY != nil || abs(y - startY) >= NotchDragBarMetrics.minimumTravel else { return }
            lastY = y
            onDrag(NotchDragBarSample(translation: y - startY, time: event.timestamp))
        }

        private func finish(cancelled: Bool) {
            startY = nil
            guard lastY != nil else { return }
            lastY = nil
            onEnd(cancelled)
        }
    }
}

enum NotchDragBarMetrics {
    static let size = CGSize(width: 34, height: 4)
    static let hitWidth: CGFloat = 88
    static let bandHeight: CGFloat = 18
    static let minimumTravel: CGFloat = 1

    /// One point of pointer travel moves the edge by one point, until it reaches a content bound.
    static func height(start: CGFloat, translation: CGFloat, limits: ClosedRange<CGFloat>) -> CGFloat {
        min(limits.upperBound, max(limits.lowerBound, start + translation))
    }
}
