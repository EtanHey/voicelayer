import AppKit
import SwiftUI

/// 2.4 Lane A: how an open notch drawer (History or Settings) is dismissed from outside the notch. It never
/// decides anything itself: every decision becomes `NotchSurfaceEvent.dismiss(reason)` on the one surface model.
///
/// - Any mouse-down outside the notch closes the drawer, and the click still does whatever it was for:
///   - in another app (a global monitor sees only events going elsewhere);
///   - in VoiceBar's own Settings window, the menu-bar popover or any other VoiceBar window (a local monitor;
///     2.3 treated those as inside and left the drawer open, Etan's bug).
///   Both monitors check the painted drawer footprint, including when AppKit sends the press to the window below.
/// - Esc closes the drawer whichever app is frontmost. Inside VoiceBar it is consumed, except while a sheet or
///   modal owns it or a text field is composing (marked text), which keep their Esc.
///
/// NATIVE-U4's missing Esc receipt, root cause: the 2.3 local monitor only acted on Esc whose `event.window`
/// was the notch panel. The panel is non-activating and a click on History never makes it key (the U2 no-key
/// invariant), so a key event delivered to VoiceBar always carries the KEY window (Settings) or none, never the
/// panel. Every Esc that reached VoiceBar, including XCUI's `typeKey(.escape)` aimed at the app, fell through
/// unconsumed and closed nothing. The global monitor only sees keys going to other apps, so it never fired
/// either. Now the local path decides by modality, not by the event's window.
@MainActor
public final class NotchDrawerDismissal {
    public static let escapeKeyCode: UInt16 = 53

    private let onDismiss: (NotchDismissReason) -> Void
    private var monitors: [Any] = []
    /// The notch panel: presses that reach it are inside the drawn notch.
    public weak var panelWindow: NSWindow?
    public var livePanelWindow: (() -> NSWindow?)?
    public var logOutsideClick: (String) -> Void = { NSLog("%@", $0) }
    /// Whether Esc inside VoiceBar belongs to someone else right now (a sheet, a modal, IME composition).
    public var escapeIsOwnedElsewhere: () -> Bool = NotchDrawerDismissal.escapeIsOwnedByModalOrComposition
    /// A cover inside the drawer (Dictionary's term editor) that takes Esc before the drawer does (0510 review F2).
    public var escapeOwnership: NotchEscapeOwnership = .shared

    public init(onDismiss: @escaping (NotchDismissReason) -> Void) {
        self.onDismiss = onDismiss
    }

    public var isMonitoring: Bool {
        !monitors.isEmpty
    }

    private static let mouseDownMask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]

    public func start() {
        guard monitors.isEmpty else { return }
        if let mouse = NSEvent.addGlobalMonitorForEvents(matching: Self.mouseDownMask, handler: { [weak self] event in
            MainActor.assumeIsolated {
                self?.handleGlobalMouseDown(windowNumber: event.windowNumber, screenPoint: Self.screenPoint(for: event))
            }
        }) {
            monitors.append(mouse)
        }
        if let localMouse = NSEvent.addLocalMonitorForEvents(matching: Self.mouseDownMask, handler: { [weak self] event in
            _ = MainActor.assumeIsolated {
                self?.handleLocalMouseDown(in: event.window, windowNumber: event.windowNumber,
                                           screenPoint: Self.screenPoint(for: event))
            }
            return event // the click still lands where it was aimed
        }) {
            monitors.append(localMouse)
        }
        if let globalKey = NSEvent.addGlobalMonitorForEvents(matching: .keyDown, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.handleGlobalKeyDown(keyCode: event.keyCode) }
        }) {
            monitors.append(globalKey)
        }
        if let localKey = NSEvent.addLocalMonitorForEvents(matching: .keyDown, handler: { [weak self] event in
            let keyCode = event.keyCode
            let consumed = MainActor.assumeIsolated { self?.handleLocalKeyDown(keyCode: keyCode) == true }
            return consumed ? nil : event
        }) {
            monitors.append(localKey)
        }
    }

    public func stop() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
    }

    // MARK: Decisions (the monitors call these; tests call them directly)

    /// A mouse-down in another app.
    public func handleGlobalMouseDown(windowNumber: Int = 0, screenPoint: CGPoint? = nil) {
        guard containsDrawnMouseDown(screenPoint, panel: currentPanelWindow) != true else { return }
        recordOutsideClick(eventWindowNumber: windowNumber)
        onDismiss(.outsideClick)
    }

    @discardableResult
    public func handleLocalMouseDown(
        in window: NSWindow?, windowNumber: Int? = nil, screenPoint: CGPoint? = nil
    ) -> Bool {
        let live = currentPanelWindow
        let isInside = containsDrawnMouseDown(screenPoint, panel: live) ?? !Self.isOutside(window: window, panel: live)
        guard !isInside else { return false }
        recordOutsideClick(eventWindowNumber: windowNumber ?? window?.windowNumber ?? 0)
        onDismiss(.outsideClick)
        return true
    }

    private static func screenPoint(for event: NSEvent) -> CGPoint {
        let location = event.locationInWindow
        return event.window?.convertPoint(toScreen: location) ?? location
    }

    private func containsDrawnMouseDown(_ screenPoint: CGPoint?, panel: NSWindow?) -> Bool? {
        guard let screenPoint, let panel = panel as? FloatingPillPanel,
              let contains = panel.drawnDrawerHitTestProvider else { return nil }
        return contains(panel.convertPoint(fromScreen: screenPoint))
    }

    private var currentPanelWindow: NSWindow? {
        if let livePanelWindow { return livePanelWindow() }
        return panelWindow
    }

    private func recordOutsideClick(eventWindowNumber: Int) {
        let live = currentPanelWindow
        logOutsideClick("[VoiceBar] drawer_outside_click eventWindow=\(eventWindowNumber) storedPanelWindow=\(panelWindow?.windowNumber ?? 0) livePanelWindow=\(live?.windowNumber ?? 0) panelKey=\(live?.isKeyWindow ?? false) ignoresMouseEvents=\(live?.ignoresMouseEvents ?? false)")
    }

    public static func isOutside(window: NSWindow?, panel: NSWindow?) -> Bool {
        guard let window, let panel else { return true }
        return window !== panel
    }

    /// Esc going to another app.
    public func handleGlobalKeyDown(keyCode: UInt16) {
        guard keyCode == Self.escapeKeyCode else { return }
        onDismiss(.escape)
    }

    /// Esc delivered to VoiceBar, whichever window it was routed to. Returns whether it was consumed. A cover inside
    /// the drawer cancels first and the drawer stays (0510 review F2); the next Esc closes the drawer.
    public func handleLocalKeyDown(keyCode: UInt16) -> Bool {
        guard keyCode == Self.escapeKeyCode, !escapeIsOwnedElsewhere() else { return false }
        if escapeOwnership.cancelNewest() { return true }
        onDismiss(.escape)
        return true
    }

    public static func escapeIsOwnedByModalOrComposition() -> Bool {
        if NSApp.modalWindow != nil { return true }
        guard let key = NSApp.keyWindow else { return false }
        if key.attachedSheet != nil || key.isSheet { return true }
        if let editor = key.firstResponder as? NSTextView, editor.hasMarkedText() { return true }
        return false
    }
}

/// 0510 review F2: a cover inside a notch drawer (Dictionary's Add/Edit term editor) owns Esc while it shows, the
/// way an AppKit sheet owns it by modality: Esc cancels the cover and the drawer stays. A cover is not a sheet (a
/// sheet on the notch panel would close the drawer it belongs to), so it claims Esc here instead.
@MainActor
public final class NotchEscapeOwnership {
    public static let shared = NotchEscapeOwnership()
    private var owners: [(id: UUID, cancel: () -> Void)] = []

    public init() {}

    public var isOwned: Bool { !owners.isEmpty }

    public func claim(_ id: UUID, cancel: @escaping () -> Void) {
        release(id)
        owners.append((id, cancel))
    }

    public func release(_ id: UUID) {
        owners.removeAll { $0.id == id }
    }

    /// Runs the newest owner's cancel; whether one did.
    @discardableResult
    public func cancelNewest() -> Bool {
        guard let newest = owners.last else { return false }
        newest.cancel()
        return true
    }
}

/// Reports the window a SwiftUI view is hosted in (the notch panel for the drawer dismissal).
struct HostWindowReader: NSViewRepresentable {
    let onWindow: (NSWindow?) -> Void

    func makeNSView(context _: Context) -> NSView {
        let view = WindowReportingView()
        view.onWindow = onWindow
        return view
    }

    func updateNSView(_ view: NSView, context _: Context) {
        (view as? WindowReportingView)?.onWindow = onWindow
        onWindow(view.window)
    }

    private final class WindowReportingView: NSView {
        var onWindow: ((NSWindow?) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindow?(window)
        }
    }
}

/// Holds the host window for a SwiftUI view without retaining it.
public final class HostWindowBox {
    public private(set) weak var window: NSWindow?
    public var livePanelWindow: (() -> NSWindow?)?
    private weak var dismissal: NotchDrawerDismissal?

    public init() {}

    @MainActor public func rebind(_ reportedWindow: NSWindow?) {
        if let livePanelWindow { window = livePanelWindow() }
        else { window = reportedWindow }
        dismissal?.panelWindow = window
    }

    @MainActor public func bind(_ dismissal: NotchDrawerDismissal) {
        self.dismissal = dismissal
        dismissal.panelWindow = window
        dismissal.livePanelWindow = { [weak self] in
            guard let self else { return nil }
            if let livePanelWindow { return livePanelWindow() }
            return window
        }
    }

    @MainActor public func stop() { dismissal?.stop() }
}
