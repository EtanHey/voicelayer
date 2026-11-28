import AppKit
import SwiftUI

/// The same bottom-edge control in the reader and both drawers. Surface adapters
/// own their content bounds and commit the nearest valid line or row on release.
struct NotchDragBar<Accessibility: View>: View {
    static var size: CGSize { NotchDragBarMetrics.size }

    let tooltip: String
    let onDrag: (DragGesture.Value) -> Void
    let onEnd: (Bool) -> Void
    @ViewBuilder var accessibility: () -> Accessibility

    @Environment(\.voiceBarNotchAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var isGestureActive = false
    @State private var isHovered = false
    @State private var lastTranslation: CGSize?

    var body: some View {
        ZStack {
            Capsule()
                .fill(Self.ink(appearance: appearance, hovered: isHovered))
                .frame(width: Self.size.width, height: Self.size.height)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isHovered)
                .accessibilityHidden(true)
            accessibility()
        }
        .frame(width: NotchDragBarMetrics.hitWidth, height: NotchDragBarMetrics.bandHeight)
        .contentShape(Rectangle())
        .background(PillControlTooltip(text: tooltip, cursor: .resizeUpDown))
        .onHover { isHovered = $0 }
        // Global coordinates keep the origin stationary while the footer moves.
        .gesture(DragGesture(minimumDistance: NotchDragBarMetrics.minimumTravel, coordinateSpace: .global)
            .updating($isGestureActive) { _, active, _ in active = true }
            .onChanged { value in
                lastTranslation = value.translation
                onDrag(value)
            }
            .onEnded { value in
                if let lastTranslation, lastTranslation != value.translation { onDrag(value) }
                finish(cancelled: false)
            })
        .onChange(of: isGestureActive) { _, active in if !active { finish(cancelled: true) } }
        .onDisappear {
            isHovered = false
            finish(cancelled: true)
        }
    }

    static func ink(appearance: VoiceBarNotchAppearance, hovered: Bool) -> Color {
        let palette = VoiceBarNotchContrastPalette.resolve(for: appearance)
        return hovered ? palette.primary.color : palette.tertiary.color
    }

    private func finish(cancelled: Bool) {
        guard lastTranslation != nil else { return }
        lastTranslation = nil
        onEnd(cancelled)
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
