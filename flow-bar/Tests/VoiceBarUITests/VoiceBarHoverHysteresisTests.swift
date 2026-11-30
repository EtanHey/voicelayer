import SwiftUI
@testable import VoiceBarUI
import XCTest

final class VoiceBarHoverHysteresisTests: XCTestCase {
    private var windows: [NSWindow] = []

    @MainActor
    func testMouseMovedKeepsUnflippedWindowYForVisibleSurfaceAdmission() throws {
        let presentation = VoiceBarNotchPresentation.resolve(
            hasTeleprompter: false,
            isRecording: true,
            hasCompactStatus: false,
            isHovered: false,
            isKeyboardFocused: false
        )
        let interactionConfiguration = VoiceBarNotchInteractionConfiguration(
            leadingControlCount: 3
        )
        let layout = VoiceBarPanelLayout.make(
            presentation: presentation,
            interactionConfiguration: interactionConfiguration
        )
        let host = PillHostingView(rootView: EmptyView())
        host.frame = NSRect(origin: .zero, size: layout.panelSize)
        let window = NSWindow(
            contentRect: host.frame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.contentView = host
        window.orderBack(nil)
        windows.append(window)

        var admitted: [Bool] = []
        var providerPoints: [NSPoint] = []
        var hoverExpansionPoints: [NSPoint] = []
        var hoverRetentionPoints: [NSPoint] = []
        host.onPointerMoved = { point in
            providerPoints.append(point)
            admitted.append(layout.containsVisibleSurface(point))
        }
        host.hoverExpansionHitTestProvider = { point in
            hoverExpansionPoints.append(point)
            return false
        }
        host.hoverRetentionHitTestProvider = { point in
            hoverRetentionPoints.append(point)
            return false
        }

        let holdRect = try XCTUnwrap(
            VoiceBarNotchHitRegion(
                geometry: presentation.geometry,
                configuration: interactionConfiguration
            ).rects.first
        ).offsetBy(
            dx: layout.visibleContentRect.minX,
            dy: layout.visibleContentRect.minY
        )
        let visibleControlTop = NSPoint(x: holdRect.midX, y: holdRect.maxY - 1)
        let bottomShadow = NSPoint(
            x: visibleControlTop.x,
            y: layout.visibleContentRect.minY - 1
        )
        for point in [visibleControlTop, bottomShadow] {
            let event = try XCTUnwrap(
                NSEvent.mouseEvent(
                    with: .mouseMoved,
                    location: point,
                    modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber,
                    context: nil,
                    eventNumber: 1,
                    clickCount: 0,
                    pressure: 0
                )
            )
            host.mouseMoved(with: event)
        }

        XCTAssertTrue(host.isFlipped)
        XCTAssertTrue(layout.containsInteractiveContent(visibleControlTop))
        XCTAssertEqual(providerPoints, [visibleControlTop, bottomShadow])
        XCTAssertEqual(hoverExpansionPoints, [visibleControlTop, bottomShadow])
        XCTAssertEqual(hoverRetentionPoints, [visibleControlTop, bottomShadow])
        XCTAssertEqual(
            admitted,
            [true, false],
            "the visible top must capture and the bottom-only shadow lane must pass through"
        )
    }

    @MainActor
    func testSharedPointerPathCarriesHoverFromActiveThroughRetentionToOutside() async {
        let host = PillHostingView(rootView: EmptyView())
        let expansion = CGRect(x: 20, y: 20, width: 100, height: 32)
        let retention = expansion.insetBy(dx: -12, dy: -12)
        let exitExpectation = expectation(description: "hover exit completed")
        var pointerUpdates: [CGPoint] = []
        var hoverUpdates: [Bool] = []
        host.hoverExpansionHitTestProvider = { expansion.contains($0) }
        host.hoverRetentionHitTestProvider = { retention.contains($0) }
        host.onPointerMoved = { pointerUpdates.append($0) }
        host.onHoverChanged = { hovering in
            hoverUpdates.append(hovering)
            if !hovering {
                exitExpectation.fulfill()
            }
        }

        let activePoint = CGPoint(x: 40, y: 36)
        let retentionPoint = CGPoint(x: 12, y: 36)
        let outsidePoint = CGPoint(x: 2, y: 2)
        host.handlePointerMovement(at: activePoint)
        host.handlePointerMovement(at: retentionPoint)
        host.handlePointerMovement(at: outsidePoint)
        await fulfillment(
            of: [exitExpectation],
            timeout: VoiceBarHoverHysteresis.exitDelay + 1
        )

        XCTAssertEqual(pointerUpdates, [activePoint, retentionPoint, outsidePoint])
        XCTAssertEqual(hoverUpdates, [true, false])
    }

    private final class PointerWindow: NSWindow {
        var pointer = CGPoint.zero
        override var mouseLocationOutsideOfEventStream: NSPoint { pointer }
    }

    @MainActor
    func testHoverExpiresAfterAnUnreportedDepartureFromAClickThroughPanel() async {
        let host = PillHostingView(rootView: EmptyView())
        let window = PointerWindow(
            contentRect: CGRect(x: -20000, y: -20000, width: 200, height: 100),
            styleMask: .borderless, backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.ignoresMouseEvents = true
        defer { window.close() }

        let inside = CGPoint(x: 100, y: 50)
        let outside = CGPoint(x: 100, y: -10)
        let reentrySample = expectation(description: "exit deadline samples the returned pointer")
        let departure = expectation(description: "hover closes without a tracking event")
        var waitingForReentrySample = false
        var hoverUpdates: [Bool] = []
        host.hoverExpansionHitTestProvider = { point in
            if waitingForReentrySample && point == inside {
                waitingForReentrySample = false
                reentrySample.fulfill()
            }
            return point == inside
        }
        host.onHoverChanged = { isHovering in
            hoverUpdates.append(isHovering)
            if !isHovering { departure.fulfill() }
        }

        host.updateHover(at: inside)
        host.updateHover(at: outside)
        waitingForReentrySample = true
        window.pointer = inside
        await fulfillment(of: [reentrySample], timeout: VoiceBarHoverHysteresis.exitDelay + 1)
        XCTAssertEqual(hoverUpdates, [true], "The re-entry sample must keep hover")

        window.pointer = outside
        await fulfillment(of: [departure], timeout: VoiceBarHoverHysteresis.exitDelay + 1)
        XCTAssertEqual(hoverUpdates, [true, false])
    }

    private enum HoverExitScenario: CaseIterable {
        case insideTrackingExit
        case deliveredReentry
        case missedReentry
        case departure
    }

    @MainActor
    func testHistoryAndReaderHoverSurviveInsideExitAndMissedReentry() throws {
        for isReader in [false, true] {
            let presentation = VoiceBarNotchPresentation.resolve(
                hasTeleprompter: isReader, isRecording: false, hasCompactStatus: false,
                hasHistoryPanel: !isReader, isHovered: true, isKeyboardFocused: false
            )
            let settled = VoiceBarPanelLayout.make(
                presentation: presentation,
                interactionConfiguration: isReader
                    ? .init(lowerControlCount: 2, lowerTerminalControl: true, lowerControlBottomInset: 36)
                    : .historyPanel,
                canvasGeometry: VoiceBarNotchMorphCanvasLayout.resolve(for: presentation).canvasGeometry
            )
            let drawn = isReader ? settled
                : settled.withDrawnLowerSurface(presentation.geometry.lowerSurfaceHeight + 30)
            let grip = CGPoint(x: drawn.visibleContentRect.midX, y: drawn.visibleContentRect.minY + 4)
            let geometry = presentation.geometry
            let core = CGPoint(x: settled.visibleContentRect.minX + geometry.coreOriginX + geometry.coreWidth / 2,
                               y: drawn.visibleContentRect.maxY - 6)
            let away = CGPoint(x: drawn.visibleContentRect.midX, y: -40)
            XCTAssertTrue(drawn.containsVisibleSurface(grip))
            XCTAssertTrue(drawn.containsHoverRetention(grip), "The drawn grip strip must retain hover")

            for scenario in HoverExitScenario.allCases {
                try assertHoverExit(scenario, drawn: drawn, settled: settled, core: core, grip: grip, away: away)
            }
        }
    }

    @MainActor
    private func assertHoverExit(
        _ scenario: HoverExitScenario,
        drawn: VoiceBarPanelLayout,
        settled: VoiceBarPanelLayout,
        core: CGPoint,
        grip: CGPoint,
        away: CGPoint
    ) throws {
        // Each scenario owns its host so a delayed task from another scenario
        // cannot cancel or complete this scenario's exit.
        let host = PillHostingView(rootView: EmptyView())
        let window = PointerWindow(
            contentRect: CGRect(origin: CGPoint(x: -20000, y: -20000), size: drawn.panelSize),
            styleMask: .borderless, backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.close() }
        var sampledGrip = false
        host.hoverExpansionHitTestProvider = { point in
            if point == grip { sampledGrip = true }
            return settled.containsHoverExpansion(point)
        }
        host.hoverRetentionHitTestProvider = { drawn.containsHoverRetention($0) }
        var updates: [Bool] = []
        host.onHoverChanged = { updates.append($0) }
        host.updateHover(at: core)

        let exitDelay = VoiceBarHoverHysteresis.exitDelay
        let exitDeadline = Date().addingTimeInterval(exitDelay + 5)
        func waitPastExit() {
            RunLoop.main.run(until: Date().addingTimeInterval(exitDelay + 0.15))
        }
        func waitForExitEffect(_ observed: () -> Bool) {
            while !observed() && Date() < exitDeadline {
                RunLoop.main.run(until: min(exitDeadline, Date().addingTimeInterval(0.02)))
            }
        }

        switch scenario {
        case .insideTrackingExit:
            window.pointer = grip
            host.mouseExited(with: try XCTUnwrap(NSEvent.enterExitEvent(
                with: .mouseExited, location: grip, modifierFlags: [], timestamp: 0,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil
            )))
            // An outside sample would expose a timer incorrectly armed at the grip.
            window.pointer = away
            waitPastExit()
            XCTAssertEqual(updates, [true], "An inside tracking exit must not arm a close")
        case .deliveredReentry:
            host.updateHover(at: away)
            host.updateHover(at: grip)
            window.pointer = away
            waitPastExit()
            XCTAssertEqual(updates, [true], "A delivered re-entry must cancel the pending close")
        case .missedReentry:
            host.updateHover(at: away)
            window.pointer = grip
            waitPastExit()
            // A retained hover only proves re-entry once the scheduled sample ran.
            waitForExitEffect { sampledGrip }
            XCTAssertTrue(sampledGrip, "The exit deadline must sample the returned pointer")
            XCTAssertEqual(updates, [true], "A missed re-entry must be caught at the deadline")
        case .departure:
            window.pointer = away
            host.updateHover(at: away)
            waitForExitEffect { updates.contains(false) }
            XCTAssertEqual(updates, [true, false], "Leaving the panel still ends hover after the delay")
        }
    }

    func testEntryIsImmediateButExitUsesEtansTwoToThreeSecondGrace() {
        var hysteresis = VoiceBarHoverHysteresis()

        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: true, isInsideRetentionZone: true),
            [.hoverChanged(true)]
        )
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: false),
            [.scheduleExit(after: 2.5)]
        )
        XCTAssertGreaterThanOrEqual(VoiceBarHoverHysteresis.exitDelay, 2.0)
        XCTAssertLessThanOrEqual(VoiceBarHoverHysteresis.exitDelay, 3.0)
        XCTAssertEqual(hysteresis.exitDelayElapsed(), [.hoverChanged(false)])
    }

    func testCoreToWingIconAndBackNeverCollapses() {
        var hysteresis = VoiceBarHoverHysteresis()

        _ = hysteresis.update(isInsideExpansionZone: true, isInsideRetentionZone: true)
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: true, isInsideRetentionZone: true),
            []
        )
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: true),
            [],
            "a small overshoot past a wing icon stays inside the larger collapse-out zone"
        )
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: true, isInsideRetentionZone: true),
            []
        )
        XCTAssertTrue(hysteresis.isHovering)
    }

    func testReentryDuringExitGraceCancelsThePendingCollapse() {
        var hysteresis = VoiceBarHoverHysteresis()

        _ = hysteresis.update(isInsideExpansionZone: true, isInsideRetentionZone: true)
        _ = hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: false)
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: true),
            [.cancelExit]
        )
        XCTAssertEqual(hysteresis.exitDelayElapsed(), [])
        XCTAssertTrue(hysteresis.isHovering)
    }

    func testRetentionZoneAloneCannotSummonACollapsedSurface() {
        var hysteresis = VoiceBarHoverHysteresis()

        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: true),
            []
        )
        XCTAssertFalse(hysteresis.isHovering)
    }

    func testActiveToRetentionToOutsideSchedulesOneExit() {
        var hysteresis = VoiceBarHoverHysteresis()

        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: true, isInsideRetentionZone: true),
            [.hoverChanged(true)]
        )
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: true),
            []
        )
        XCTAssertEqual(
            hysteresis.update(isInsideExpansionZone: false, isInsideRetentionZone: false),
            [.scheduleExit(after: 2.5)]
        )
    }
}
