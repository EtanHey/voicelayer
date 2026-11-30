import AppKit
import SwiftUI

/// The native segmented bezel. Its empty segments let SwiftUI keep the labels above the window's glass layer.
@available(macOS 26.0, *)
struct NativeGlassSegmentedControl: NSViewRepresentable {
    let widths: [CGFloat]
    let controlSize: NSControl.ControlSize

    static let regularHeight = bezelHeight(.regular)
    static let extraLargeHeight = bezelHeight(.extraLarge)

    private static func bezelHeight(_ size: NSControl.ControlSize) -> CGFloat {
        let control = makeControl(size)
        control.segmentCount = 1
        return control.intrinsicContentSize.height
    }

    func makeNSView(context: Context) -> NSSegmentedControl { Self.makeControl(controlSize) }

    private static func makeControl(_ size: NSControl.ControlSize) -> NSSegmentedControl {
        let control = NSSegmentedControl()
        control.segmentStyle = .capsule
        control.borderShape = .capsule
        control.segmentDistribution = .fit
        control.trackingMode = .momentary
        control.controlSize = size
        return control
    }

    func updateNSView(_ control: NSSegmentedControl, context: Context) {
        if control.controlSize != controlSize { control.controlSize = controlSize }
        if control.segmentCount != widths.count { control.segmentCount = widths.count }
        for (index, width) in widths.enumerated() where control.width(forSegment: index) != width {
            control.setWidth(width, forSegment: index)
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSSegmentedControl, context: Context) -> CGSize? {
        CGSize(width: widths.reduce(0, +), height: proposal.height ?? nsView.intrinsicContentSize.height)
    }
}
