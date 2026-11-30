import AppKit
import SwiftUI

/// SwiftUI host for the system's segmented control. The macOS SwiftUI Picker uses the same control,
/// but it doesn't expose segment widths and its Label-backed options supply only the title.
@available(macOS 26.0, *)
struct NativeGlassSegmentedControl: NSViewRepresentable {
    let titles: [String]
    let symbols: [String?]
    let widths: [CGFloat]
    let font: NSFont
    let symbolSize: CGFloat
    let controlSize: NSControl.ControlSize
    @Binding var selection: Int
    @Environment(\.isEnabled) private var isEnabled

    final class Control: NSSegmentedControl {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }

    @MainActor final class Coordinator: NSObject {
        var selection: Binding<Int>

        init(selection: Binding<Int>) { self.selection = selection }

        @objc func selectSegment(_ control: NSSegmentedControl) {
            guard control.selectedSegment >= 0 else { return }
            selection.wrappedValue = control.selectedSegment
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }

    func makeNSView(context: Context) -> Control {
        let control = Control()
        control.segmentStyle = .automatic
        control.segmentDistribution = .fit
        control.trackingMode = .selectOne
        control.target = context.coordinator
        control.action = #selector(Coordinator.selectSegment(_:))
        return control
    }

    func updateNSView(_ control: Control, context: Context) {
        context.coordinator.selection = $selection
        if control.segmentCount != titles.count { control.segmentCount = titles.count }
        control.isEnabled = isEnabled
        control.controlSize = controlSize
        control.font = font
        for index in titles.indices {
            let title = titles[index]
            if control.label(forSegment: index) != title { control.setLabel(title, forSegment: index) }
            if control.width(forSegment: index) != widths[index] { control.setWidth(widths[index], forSegment: index) }
            if control.image(forSegment: index) == nil, let symbol = symbols[index] {
                let config = NSImage.SymbolConfiguration(pointSize: symbolSize, weight: .semibold)
                control.setImage(NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
                    .withSymbolConfiguration(config), forSegment: index)
            }
        }
        if control.selectedSegment != selection { control.selectedSegment = selection }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: Control, context: Context) -> CGSize? {
        CGSize(width: widths.reduce(0, +), height: nsView.intrinsicContentSize.height)
    }
}
