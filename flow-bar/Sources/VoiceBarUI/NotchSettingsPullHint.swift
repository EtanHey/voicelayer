import SwiftUI

/// Reserve the same footer band when the armed hint replaces the resize control.
struct NotchDrawerFooter<Grip: View>: View {
    let replacesGrip: Bool
    let hint: NotchSettingsPullHint?
    @ViewBuilder var grip: () -> Grip

    var body: some View {
        ZStack {
            if !replacesGrip { grip() }
            if let hint { hint }
        }
        .frame(maxWidth: .infinity)
        .frame(height: NotchDragBarMetrics.bandHeight)
    }
}

/// The pull fades the hint in at the center of the resize band.
struct NotchSettingsPullHint: View {
    let ink: Color
    var progress: CGFloat = 1
    @State private var identity = UUID()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static func phase(_ progress: CGFloat, reduceMotion: Bool) -> CGFloat {
        reduceMotion ? (progress >= 1 ? 1 : 0) : min(1, max(0, progress))
    }

    var body: some View {
        let p = Self.phase(progress, reduceMotion: reduceMotion)
        HStack(spacing: 4) {
            Image(systemName: "gearshape")
            Text(NotchHistoryPresentation.settingsPullHint)
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(ink)
        .padding(.horizontal, 8)
        .frame(height: NotchHistoryPresentation.settingsPullHintHeight)
        .fixedSize()
        .background(ink.opacity(0.14), in: Capsule())
        .opacity(p)
            #if DEBUG
            .background {
                GeometryReader { proxy in
                    let frame = proxy.frame(in: .global)
                    Color.clear.onChange(of: frame, initial: true) { _, frame in
                        NotchPullHintProbe.rectObserver?(frame)
                    }
                }
            }
            #endif
            .animation(reduceMotion ? nil : .spring(response: NotchHistoryMorph.springResponse,
                       dampingFraction: NotchHistoryMorph.springDampingFraction), value: p)
            #if DEBUG
            .onChange(of: progress, initial: true) { _, value in
                NotchPullHintProbe.observer?(identity, value)
            }
            #endif
            .allowsHitTesting(false)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(NotchHistoryPresentation.settingsPullHint)
            .accessibilityHidden(p < 1)
            .accessibilityIdentifier(NotchHistoryPresentation.settingsPullHintIdentifier)
    }
}

#if DEBUG
@MainActor enum NotchPullHintProbe {
    static var observer: ((UUID, CGFloat) -> Void)?
    static var rectObserver: ((CGRect) -> Void)?
}
#endif
