import AppKit
import SwiftUI

/// The custom SwiftUI grip lost its AXValue in the native U4 run. A native slider adapter exposes
/// the value and adjustment actions; the existing canvas gesture retains all pointer events.
struct NotchHistoryExtendAccessibility: NSViewRepresentable {
    let rows: Int
    let maximumRows: Int
    let onAdjust: (Int) -> Void

    func makeNSView(context _: Context) -> NotchHistoryExtendAXView { NotchHistoryExtendAXView() }

    func updateNSView(_ view: NotchHistoryExtendAXView, context _: Context) {
        view.rows = rows
        view.maximumRows = maximumRows
        view.onAdjust = onAdjust
        view.setAccessibilityElement(true)
        view.setAccessibilityRole(.slider)
        view.setAccessibilityIdentifier("notch-history-extend-handle")
        view.setAccessibilityLabel(NotchHistoryPresentation.extendHandleLabel)
        view.setAccessibilityValue("\(rows) of \(maximumRows) rows")
    }
}

private final class NotchHistoryExtendAXView: NSView {
    var rows = NotchHistoryMorph.visibleRows
    var maximumRows = NotchHistoryMorph.visibleRows
    var onAdjust: (Int) -> Void = { _ in }

    override var acceptsFirstResponder: Bool { false }
    override var needsPanelToBecomeKey: Bool { false }
    override func hitTest(_: NSPoint) -> NSView? { nil }

    override func accessibilityPerformIncrement() -> Bool {
        guard rows < maximumRows else { return false }
        onAdjust(1)
        return true
    }

    override func accessibilityPerformDecrement() -> Bool {
        guard rows > NotchHistoryMorph.visibleRows else { return false }
        onAdjust(-1)
        return true
    }
}
