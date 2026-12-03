import SwiftUI

/// The single affordance at the center of a drawer's resize band: "Release for Settings" on History's downward
/// pull, "Release to close" on either drawer's grip pushed up past its minimum (Etan QA 1203).
struct NotchSettingsPullHint: View {
    enum Kind { case settings, close }

    let ink: Color
    var progress: CGFloat = 1
    var kind: Kind = .settings
    var bottomClearance: CGFloat = 0
    var gripInk: Color?
    @State private var identity = UUID()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.self) private var environment

    func replacingGrip(ink: Color) -> Self {
        var hint = self
        hint.gripInk = ink
        return hint
    }

    var body: some View {
        let phase = NotchHistoryMorph.clamp(progress)
        Group {
            if let gripInk, reduceMotion {
                reducedMotionGrip(ink: gripInk, phase: phase)
            } else {
                morphingGrip(phase: phase)
            }
        }
        #if DEBUG
        .onChange(of: progress, initial: true) { _, value in
            NotchPullHintProbe.observer?(identity, value)
        }
        #endif
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text)
        .accessibilityHidden(phase < 1)
        .accessibilityIdentifier(kind == .close ? NotchHistoryPresentation.closePullHintIdentifier
            : NotchHistoryPresentation.settingsPullHintIdentifier)
    }

    /// The pointer drives one silhouette. The label comes in after its background
    /// has taken over the grip's fill, so there is no separate bar behind the text.
    private func morphingGrip(phase: CGFloat) -> some View {
        let labelStart: CGFloat = 0.8
        let fillPhase = NotchHistoryMorph.clamp(phase / labelStart)
        let size = NotchDragBarMetrics.size
        return label
            .opacity(NotchHistoryMorph.clamp((phase - labelStart) / (1 - labelStart)))
            .background {
                if let gripInk {
                    GeometryReader { pill in
                        Capsule().fill(blendedFill(from: gripInk, phase: fillPhase))
                            .animation(.easeOut(duration: 0.12), value: gripInk)
                            .frame(width: NotchHistoryMorph.lerp(size.width, pill.size.width, phase),
                                   height: NotchHistoryMorph.lerp(size.height, pill.size.height, phase))
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                } else {
                    Capsule().fill(ink.opacity(0.14)).opacity(phase)
                }
            }
            .modifier(NotchPullHintFrame())
            .offset(y: -bottomClearance)
    }

    private func blendedFill(from gripInk: Color, phase: CGFloat) -> Color {
        let grip = gripInk.resolve(in: environment)
        let pill = ink.opacity(0.14).resolve(in: environment)
        func blend(_ from: Float, _ to: Float) -> Double {
            Double(NotchHistoryMorph.lerp(CGFloat(from), CGFloat(to), phase))
        }
        return Color(.sRGBLinear, red: blend(grip.linearRed, pill.linearRed),
                     green: blend(grip.linearGreen, pill.linearGreen), blue: blend(grip.linearBlue, pill.linearBlue),
                     opacity: blend(grip.opacity, pill.opacity))
    }

    /// In Reduce Motion the grip retains its size and the prompt fades in. While
    /// the bar is visible, the new fill is clipped above it. The label appears
    /// after the bar has faded, when the pill has the full band available.
    private func reducedMotionGrip(ink gripInk: Color, phase: CGFloat) -> some View {
        let pillOpacity = NotchHistoryMorph.clamp(phase * 2)
        let labelOpacity = NotchHistoryMorph.clamp(phase * 2 - 1)
        let height = NotchHistoryPresentation.settingsPullHintHeight
        let gripTop = (height + NotchDragBarMetrics.size.height) / 2
        let overlap = max(0, gripTop - bottomClearance)
        return ZStack {
            Capsule().fill(gripInk)
                .frame(width: NotchDragBarMetrics.size.width, height: NotchDragBarMetrics.size.height)
                .opacity(1 - pillOpacity)
            label.opacity(labelOpacity)
                .background(ink.opacity(0.14), in: Capsule())
                .mask(alignment: .top) {
                    Rectangle().frame(height: height - overlap * (1 - labelOpacity))
                }
                .opacity(pillOpacity)
                .modifier(NotchPullHintFrame())
                .offset(y: -bottomClearance)
        }
    }

    private var text: String {
        kind == .close ? NotchHistoryPresentation.closePullHint : NotchHistoryPresentation.settingsPullHint
    }

    private var label: some View {
        HStack(spacing: 4) {
            // The symbol names where release takes you: Settings, or back up into the notch.
            Image(systemName: kind == .close ? "chevron.up" : "gearshape")
            Text(text)
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(ink)
        .padding(.horizontal, 8)
        .frame(height: NotchHistoryPresentation.settingsPullHintHeight)
        .fixedSize()
    }
}

private struct NotchPullHintFrame: ViewModifier {
    func body(content: Content) -> some View {
        #if DEBUG
        content.background {
            GeometryReader { proxy in
                let frame = proxy.frame(in: .global)
                Color.clear.onChange(of: frame, initial: true) { _, frame in
                    NotchPullHintProbe.rectObserver?(frame)
                }
            }
        }
        #else
        content
        #endif
    }
}

#if DEBUG
@MainActor enum NotchPullHintProbe {
    static var observer: ((UUID, CGFloat) -> Void)?
    static var rectObserver: ((CGRect) -> Void)?
}
#endif
