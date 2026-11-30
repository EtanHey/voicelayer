import AppKit
import SwiftUI

/// Only the History selector belongs to the focus subtree that handles category arrow keys.
final class NotchHistorySelectorFocus {
    weak var host: NSView?
    func owns(_ responder: NSResponder?) -> Bool {
        guard let host, let view = responder as? NSView else { return false }
        return view === host || view.isDescendant(of: host)
    }
}

/// The native glass hosting view rejects a first mouse-down over custom gestures. Host each row separately
/// to receive the click without making the nonactivating panel key.
struct NotchTabBarHost: NSViewRepresentable {
    let content: AnyView
    let focus: NotchHistorySelectorFocus?
    @Environment(\.isEnabled) private var isEnabled

    func makeNSView(context: Context) -> Host {
        let view = Host(rootView: hostedContent)
        view.isFocusEnabled = isEnabled
        if let focus {
            view.identifier = NSUserInterfaceItemIdentifier("history-selector-keyboard-host")
            focus.host = view
        }
        return view
    }
    func updateNSView(_ view: Host, context: Context) {
        view.isFocusEnabled = isEnabled
        view.rootView = hostedContent
        focus?.host = view
    }
    // Keep the nested buttons disabled with their pane.
    private var hostedContent: AnyView { AnyView(content.disabled(!isEnabled)) }

    static func dismantleNSView(_ view: Host, coordinator: ()) {
        view.releaseOwnedFocus()
    }

    final class Host: NSHostingView<AnyView> {
        var isFocusEnabled = true {
            didSet {
                if !isFocusEnabled { releaseOwnedFocus() }
            }
        }
        override var acceptsFirstResponder: Bool { isFocusEnabled }
        override func becomeFirstResponder() -> Bool { isFocusEnabled && super.becomeFirstResponder() }
        override var canBecomeKeyView: Bool { isFocusEnabled }
        override var needsPanelToBecomeKey: Bool { false }
        override var isOpaque: Bool { false }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        func releaseOwnedFocus() {
            if let view = window?.firstResponder as? NSView,
               view === self || view.isDescendant(of: self) { window?.makeFirstResponder(nil) }
        }
        override func viewWillMove(toWindow newWindow: NSWindow?) {
            if newWindow !== window { releaseOwnedFocus() }
            super.viewWillMove(toWindow: newWindow)
        }
    }
}
