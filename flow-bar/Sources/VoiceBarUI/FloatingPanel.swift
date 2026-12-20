// FloatingPanel.swift — NSPanel subclass for non-focus-stealing floating pill.
//
// Follows the user's mouse across multiple monitors.
// .nonactivatingPanel MUST be in the styleMask at init time (FB16484811).

import AppKit
import SwiftUI

public enum VoiceBarBackingScaleReadiness: Equatable {
    case waitingForScreen
    case rerasterize(targetScale: CGFloat)
    case ready(scale: CGFloat)

    public static func evaluate(
        screenScale: CGFloat?,
        windowScale: CGFloat,
        contentScale: CGFloat?,
        descendantScales: [CGFloat] = []
    ) -> Self {
        guard let screenScale, screenScale > 0 else { return .waitingForScreen }
        let tolerance: CGFloat = 0.01
        guard abs(windowScale - screenScale) <= tolerance,
              let contentScale,
              abs(contentScale - screenScale) <= tolerance,
              descendantScales.allSatisfy({ abs($0 - screenScale) <= tolerance })
        else {
            return .rerasterize(targetScale: screenScale)
        }
        return .ready(scale: screenScale)
    }
}

public enum VoiceBarBackingScaleSynchronizer {
    @discardableResult
    public static func synchronize(_ view: NSView, to scale: CGFloat) -> CGFloat? {
        guard scale > 0 else { return view.layer?.contentsScale }
        view.wantsLayer = true
        view.layerContentsRedrawPolicy = .onSetNeedsDisplay
        view.needsLayout = true
        view.layoutSubtreeIfNeeded()
        apply(scale, to: view.layer)
        view.needsDisplay = true
        view.displayIfNeeded()
        return view.layer?.contentsScale
    }

    public static func layerScales(in view: NSView) -> [CGFloat] {
        layerScales(in: view.layer)
    }

    private static func apply(_ scale: CGFloat, to layer: CALayer?) {
        guard let layer else { return }
        layer.contentsScale = scale
        layer.sublayers?.forEach { apply(scale, to: $0) }
        // N12: only a layer that owns its drawing is asked to draw again. One whose contents were handed to it
        // has nothing to draw with, so `setNeedsDisplay()` empties it. SwiftUI's SF Symbol `ImageLayer` is such
        // a layer (every symbol on macOS 27, the bitmap ones on macOS 26): SwiftUI refills it only when that one
        // glyph next changes. This pass runs after every panel layout change, so the drawer's tab icons vanished
        // until their tab was selected.
        guard canRedraw(layer) else { return }
        layer.setNeedsDisplay()
    }

    /// Redraw ownership, not what the contents are (R886). A layer that can render itself is re-rendered at the
    /// new scale even when it currently holds an image.
    /// - A view's backing layer follows its view: `layerContentsRedrawPolicy == .never` is AppKit's contract
    ///   for "never mark this layer for display, its contents are managed". In the live panel SwiftUI's
    ///   `ImageLayer` belongs to an `_NSGraphicsView` that declares exactly that and overrides no drawing
    ///   method; its text `CGDrawingView`, button bezels and labels declare a redrawing policy.
    /// - Any other layer draws when its class overrides `display()` or `draw(in:)`, or its delegate implements
    ///   `display(_:)` or `draw(_:in:)` (the scroller's knob is such a layer). A bare `ImageLayer` under
    ///   `_SwiftUILayerDelegate`, as an offscreen host makes it, has neither.
    /// Measured on macOS 26.5 and 27.0.
    static func canRedraw(_ layer: CALayer) -> Bool {
        if let view = layer.delegate as? NSView, view.layer === layer {
            return view.layerContentsRedrawPolicy != .never
        }
        let layerClass: AnyClass = type(of: layer)
        for selector in [#selector(CALayer.display), #selector(CALayer.draw(in:))]
            where class_getMethodImplementation(layerClass, selector)
            != class_getMethodImplementation(CALayer.self, selector) {
            return true
        }
        guard let delegate = layer.delegate else { return false }
        return delegate.responds(to: #selector(CALayerDelegate.display(_:)))
            || delegate.responds(to: #selector(CALayerDelegate.draw(_:in:)))
    }

    private static func layerScales(in layer: CALayer?) -> [CGFloat] {
        guard let layer else { return [] }
        return [layer.contentsScale] + (layer.sublayers ?? []).flatMap {
            layerScales(in: $0)
        }
    }
}

public final class PillHostingView<Content: View>: NSHostingView<Content> {
    public var activeHitTestProvider: ((NSPoint) -> Bool)?
    public var renderedSurfaceHitTestProvider: ((NSPoint) -> Bool)?
    public var hoverExpansionHitTestProvider: ((NSPoint) -> Bool)?
    public var hoverRetentionHitTestProvider: ((NSPoint) -> Bool)?
    public var onHoverChanged: ((Bool) -> Void)?
    public var onPointerMoved: ((NSPoint) -> Void)?

    private var hoverHysteresis = VoiceBarHoverHysteresis()
    private var hoverExitTask: Task<Void, Never>?
    private var hoverTrackingArea: NSTrackingArea?

    @discardableResult
    public func synchronizeBackingScale(to scale: CGFloat) -> CGFloat? {
        VoiceBarBackingScaleSynchronizer.synchronize(self, to: scale)
    }

    /// PILL1: accept the first mouse-down when hit testing returns this host itself (the glass
    /// between controls, via the `self` fallback below), so it acts even while another app is
    /// active. Controls answer for themselves: their hit view is the nested NSHostingView inside
    /// the glass host, which already accepts the first mouse. The nonactivating panel can still
    /// take keyboard focus without activating VoiceBar (`becomesKeyOnlyIfNeeded`); this override
    /// changes neither that nor which points `hitTest` claims.
    override public func acceptsFirstMouse(for _: NSEvent?) -> Bool {
        true
    }

    override public func hitTest(_ point: NSPoint) -> NSView? {
        let containsRenderedSurface = renderedSurfaceHitTestProvider?(point)
            ?? activeHitTestProvider?(point)
            ?? true
        guard containsRenderedSurface else {
            return nil
        }
        // Returning nil makes AppKit continue hit testing windows underneath
        // this nonactivating panel. Claim only VoiceBar's exact rendered path;
        // `self` is the fallback when SwiftUI has no child at a glass pixel.
        return super.hitTest(point) ?? self
    }

    override public func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTrackingArea {
            removeTrackingArea(hoverTrackingArea)
        }
        let trackingArea = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self
        )
        addTrackingArea(trackingArea)
        hoverTrackingArea = trackingArea
    }

    override public func mouseEntered(with event: NSEvent) {
        handlePointerMovement(at: event.locationInWindow)
    }

    override public func mouseMoved(with event: NSEvent) {
        handlePointerMovement(at: event.locationInWindow)
    }

    /// Provider geometry is expressed in the panel's unflipped window space,
    /// matching `NSEvent.locationInWindow` and `FloatingPillPanel` hit tests.
    public func handlePointerMovement(at point: NSPoint) {
        onPointerMoved?(point)
        updateHover(at: point)
        (window as? FloatingPillPanel)?.updateDragBarHover(at: point)
    }

    override public func mouseExited(with event: NSEvent) {
        // A tracking area can exit while the pointer is still on the painted shell.
        updateHover(at: window?.mouseLocationOutsideOfEventStream ?? event.locationInWindow)
    }

    /// Drops hover and any pending exit, reporting the exit like a settled one (`VoiceBarHoverHysteresis.reset`).
    public func resetHover() {
        hoverExitTask?.cancel()
        hoverExitTask = nil
        applyHoverEffects(hoverHysteresis.reset())
    }

    public func updateHover(at point: NSPoint) {
        let insideDrawer = (window as? FloatingPillPanel)?.drawnDrawerHitTestProvider?(point) ?? false
        applyHoverEffects(
            hoverHysteresis.update(
                isInsideExpansionZone: hoverExpansionHitTestProvider?(point) ?? false,
                isInsideRetentionZone: insideDrawer || (hoverRetentionHitTestProvider?(point) ?? false)
            )
        )
    }

    private func applyHoverEffects(_ effects: [VoiceBarHoverHysteresisEffect]) {
        for effect in effects {
            switch effect {
            case let .hoverChanged(isHovering):
                onHoverChanged?(isHovering)
            case .cancelExit:
                hoverExitTask?.cancel()
                hoverExitTask = nil
            case let .scheduleExit(delay):
                hoverExitTask?.cancel()
                hoverExitTask = Task { @MainActor [weak self] in
                    do {
                        try await Task.sleep(for: .seconds(delay))
                    } catch {
                        return
                    }
                    guard let self, !Task.isCancelled else { return }
                    hoverExitTask = nil
                    // Re-entry can happen between tracking events or while the window is click-through.
                    if let point = window?.mouseLocationOutsideOfEventStream {
                        updateHover(at: point)
                    }
                    applyHoverEffects(hoverHysteresis.exitDelayElapsed())
                    recheckHoverWhileClickThrough()
                }
            }
        }
    }

    private func recheckHoverWhileClickThrough() {
        guard hoverExitTask == nil, hoverHysteresis.isHovering, window?.ignoresMouseEvents == true else { return }
        hoverExitTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(100))
            guard let self, !Task.isCancelled else { return }
            hoverExitTask = nil
            // AppKit tracking can miss the next departure too. A sample outside arms the usual exit delay.
            guard let point = window?.mouseLocationOutsideOfEventStream else { return }
            updateHover(at: point)
            recheckHoverWhileClickThrough()
        }
    }
}

/// R0856-12: whether the key window is one of VoiceBar's own windows other than the notch panel itself.
public enum VoiceBarWindowFocus {
    public static func holdsIdleWings(keyWindow: NSWindow?, notchPanel: NSWindow?) -> Bool {
        guard let keyWindow, keyWindow.isVisible else { return false }
        return keyWindow !== notchPanel
    }
}

public final class FloatingPillPanel: NSPanel {
    public var contextMenuProvider: (() -> NSMenu)?
    public var activeHitTestProvider: ((NSPoint) -> Bool)?
    public var contextMenuHitTestProvider: ((NSPoint) -> Bool)?
    /// Observes a press, scroll or key press delivered to the panel, after it was handled. Observation only:
    /// it never consumes or changes an event (the finished read's idle clock reads it). One exception to
    /// "after": a handled right-click calls it once before the context menu starts tracking, so the menu
    /// may still be about to open when it runs.
    public var onUserInteraction: (() -> Void)?
    /// Shows the context menu. Defaults to `NSMenu.popUpContextMenu`; tests pass a stub so no menu tracks.
    public var contextMenuPresenter: (NSMenu, NSEvent, NSView) -> Void = { menu, event, view in
        NSMenu.popUpContextMenu(menu, with: event, for: view)
    }
    // The SwiftUI drawer supplies its current painted path in window coordinates, or nil when absent.
    var drawnDrawerHitTestProvider: ((NSPoint) -> Bool?)?
    public var isPillDragEnabled = true
    private var dragStartWasInVisiblePill = false
    private weak var hoveredDragBar: NotchDragBarPointer.HitView?
    /// Set once the panel is configured as a notch surface (C6 L2, Q-F02). A notch never moves its window: every
    /// drag on it belongs to the notch's own gestures (the History/Settings pull, the grips). Later writes to
    /// `isPillDragEnabled` or `isMovableByWindowBackground` (the app's mode-change handler wrote the anchor's
    /// free-drag flag on every voice-mode change) cannot turn window dragging back on.
    public private(set) var notchScreenKind: VoiceBarNotchScreenKind?

    override public var isMovableByWindowBackground: Bool {
        get { super.isMovableByWindowBackground }
        set { super.isMovableByWindowBackground = notchScreenKind == nil && newValue }
    }

    public init(content: NSView) {
        super.init(
            contentRect: NSRect(
                x: 0, y: 0,
                width: max(content.frame.width, 1),
                height: max(content.frame.height, 1)
            ),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        // --- Floating behaviour ---
        isFloatingPanel = true
        level = .statusBar // physically occupies the menu-bar / housing region
        becomesKeyOnlyIfNeeded = true // don't eagerly grab key

        // --- Visibility ---
        hidesOnDeactivate = false // stay visible when app loses focus
        // U1: as a regular app, Hide VoiceBar (⌘H, the Dock menu's Hide) hides Settings, not the notch. The notch
        // hides only through "Hide for 1 hour".
        canHide = false
        isReleasedWhenClosed = false // keep in memory for reuse
        collectionBehavior = [
            .canJoinAllSpaces, // visible on every Space
            .fullScreenAuxiliary, // visible over full-screen apps
            .stationary, // don't move with Spaces transitions
        ]
        animationBehavior = .utilityWindow

        // --- Transparent chrome ---
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false // SwiftUI adds its own shadow

        // --- Interaction ---
        isMovableByWindowBackground = false
        ignoresMouseEvents = false // NOT click-through
        acceptsMouseMovedEvents = true
        // PILL1: VoiceBar is usually not the active app, so the controls' `.help` tooltips need this.
        allowsToolTipsWhenApplicationIsInactive = true

        contentView = content
    }

    /// Allow key so SwiftUI Buttons respond to clicks.
    /// .nonactivatingPanel prevents the app from activating regardless.
    override public var canBecomeKey: Bool {
        true
    }

    /// Override sendEvent to handle right-click context menu.
    /// Note: removed makeKey() on left click — it was stealing focus from the
    /// user's active app. .nonactivatingPanel + canBecomeKey=true is sufficient
    /// for SwiftUI buttons to respond without activation.
    override public func sendEvent(_ event: NSEvent) {
        if event.type == .rightMouseDown,
           shouldHandleContextMenu(at: event.locationInWindow),
           let contentView,
           let menu = contextMenuProvider?() {
            // Menu tracking blocks and this path returns early: count the right-click before the menu opens.
            onUserInteraction?()
            contextMenuPresenter(menu, event, contentView)
            return
        }

        if event.type == .leftMouseDown {
            let startedInVisiblePill = startsDrag(at: event.locationInWindow)
            dragStartWasInVisiblePill = shouldHandlePillDrag(startedInVisiblePill: startedInVisiblePill)
        } else if event.type == .leftMouseDragged,
                  shouldHandlePillDrag(startedInVisiblePill: dragStartWasInVisiblePill) {
            performDrag(with: event)
            return
        } else if event.type == .leftMouseUp {
            dragStartWasInVisiblePill = false
        }

        super.sendEvent(event)

        if Self.isUserInteraction(event.type) {
            onUserInteraction?()
        }

        switch event.type {
        case .mouseMoved, .leftMouseDown, .leftMouseUp:
            updateDragBarHover(at: event.locationInWindow)
        case .mouseExited:
            updateDragBarHover(at: mouseLocationOutsideOfEventStream)
        default:
            break
        }
    }

    /// Pointer movement is not here: the app counts it as hover only over the painted surface.
    public static func isUserInteraction(_ type: NSEvent.EventType) -> Bool {
        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown: true
        default: false
        }
    }

    /// The grip is hit-testable even when AppKit does not forward movement to the nested glass content.
    /// Use the same painted-surface hit test as a press, after the host has synchronized click-through.
    func updateDragBarHover(at point: NSPoint) {
        let grip = ignoresMouseEvents ? nil : contentView?.hitTest(point) as? NotchDragBarPointer.HitView
        if hoveredDragBar !== grip {
            guard hoveredDragBar?.isPressed != true else { return }
            hoveredDragBar?.updateHover(isInside: false)
            hoveredDragBar = grip
        }
        grip?.updateHover(isInside: true)
    }

    override public var canBecomeMain: Bool {
        false
    }

    public func shouldHandlePillDrag(startedInVisiblePill: Bool) -> Bool {
        notchScreenKind == nil && isPillDragEnabled && startedInVisiblePill
    }

    /// Shared by the resident app and UIE2E host: notch gestures must never move the whole window.
    public func configureNotchDragging(screenKind: VoiceBarNotchScreenKind, allowsFreeDrag: Bool, mode: VoiceMode) {
        notchScreenKind = screenKind
        if screenKind == .flatDisplayFallback {
            isPillDragEnabled = false
            isMovableByWindowBackground = false
            return
        }
        let usesPhysicalHousing = screenKind == .hardwareNotch
        let pillDragEnabled = !usesPhysicalHousing && allowsFreeDrag
        let movableByWindowBackground = !usesPhysicalHousing && allowsFreeDrag
            && VoiceBarPresentation.isPanelDraggable(mode: mode)
        if isPillDragEnabled != pillDragEnabled { isPillDragEnabled = pillDragEnabled }
        if isMovableByWindowBackground != movableByWindowBackground {
            isMovableByWindowBackground = movableByWindowBackground
        }
    }

    public func startsDrag(at point: NSPoint) -> Bool {
        activeHitTestProvider?(point) ?? true
    }

    public func shouldHandleContextMenu(at point: NSPoint) -> Bool {
        contextMenuHitTestProvider?(point)
            ?? activeHitTestProvider?(point)
            ?? true
    }

    /// Position pill on the given screen (or the screen containing the mouse).
    /// macOS coordinates: origin at bottom-left, Y increases upward.
    /// - Parameters:
    ///   - horizontalOffset: 0.0–1.0 fraction of screen width for pill center.
    ///   - verticalOffset: 0.0–1.0 fraction of screen height for pill center.
    ///     nil = fixed top-center island placement.
    public func positionOnScreen(
        _ screen: NSScreen? = nil,
        horizontalOffset: CGFloat = Theme.horizontalOffset,
        verticalOffset: CGFloat? = nil
    ) {
        let target = screen ?? screenContainingMouse() ?? NSScreen.main
        guard let target else { return }
        let visible = target.visibleFrame // excludes Dock & menu bar
        let size = frame.size
        let x = visible.origin.x + (visible.width * horizontalOffset) - (size.width / 2)
        let y: CGFloat = if let vOffset = verticalOffset {
            visible.origin.y + (visible.height * vOffset) - (size.height / 2)
        } else {
            visible.maxY - Theme.topPadding - size.height
        }
        setFrameOrigin(NSPoint(x: x, y: y))
    }

    /// Find which screen currently contains the mouse cursor.
    private func screenContainingMouse() -> NSScreen? {
        let mouseLocation = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(mouseLocation, $0.frame, false) }
    }
}
