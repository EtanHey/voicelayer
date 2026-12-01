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

extension EnvironmentValues {
    /// Attach the drawer pull inside the AppKit host that receives the tab row's mouse events.
    @Entry var notchTabBarDrawerPull: AnyGesture<DragGesture.Value>? = nil
}

/// The drawer’s NSHostingView inside VoiceBarGlassMaterial refuses the first mouse-down over the Settings tabs.
/// Give the row its own first-mouse host so the click reaches its gesture while the panel stays non-key.
struct NotchTabBarHost: NSViewRepresentable {
    let content: AnyView
    let focus: NotchHistorySelectorFocus?
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.notchTabBarDrawerPull) private var drawerPull

    func makeNSView(context: Context) -> Host {
        let view = Host(rootView: hostedContent)
        view.isFocusEnabled = isEnabled && focus != nil
        if let focus {
            view.identifier = NSUserInterfaceItemIdentifier("history-selector-keyboard-host")
            focus.host = view
        }
        return view
    }
    func updateNSView(_ view: Host, context: Context) {
        view.isFocusEnabled = isEnabled && focus != nil
        view.rootView = hostedContent
        focus?.host = view
    }
    private var hostedContent: AnyView {
        if isEnabled, let drawerPull { return AnyView(content.simultaneousGesture(drawerPull)) }
        // Keep the nested buttons disabled with their pane.
        return AnyView(content.disabled(!isEnabled))
    }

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
