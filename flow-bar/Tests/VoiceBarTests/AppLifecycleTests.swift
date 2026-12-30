import OffscreenTestSupport
import AppKit
import SwiftUI
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

final class AppLifecycleTests: XCTestCase {
    private final class PointerProbe: @unchecked Sendable {
        var isInside = true
    }

    /// A hand-driven polling clock for `RetainedReadbackDismissalCoordinator`.
    /// `sleep` parks until `tick()` releases it, so a test decides exactly how
    /// many delays have elapsed.
    @MainActor
    private final class ManualTicker {
        private var parked: [CheckedContinuation<Void, Never>] = []

        var pendingSleepCount: Int {
            parked.count
        }

        nonisolated var sleep: RetainedReadbackDismissalCoordinator.Sleep {
            { [self] _ in await park() }
        }

        private func park() async {
            await withCheckedContinuation { parked.append($0) }
        }

        /// Waits for the watchdog to reach its next sleep.
        func waitForPendingSleep(file: StaticString = #filePath, line: UInt = #line) async {
            await settle(until: { false })
            XCTAssertFalse(parked.isEmpty, "the watchdog never reached its sleep", file: file, line: line)
        }

        /// One elapsed delay: releases the parked sleep, then waits until the
        /// watchdog has parked again or `done` holds (e.g. it dismissed).
        func tick(
            until done: () -> Bool = { false },
            file: StaticString = #filePath,
            line: UInt = #line
        ) async {
            await waitForPendingSleep(file: file, line: line)
            let released = parked
            parked.removeAll()
            released.forEach { $0.resume() }
            await settle(until: done)
        }

        /// The deadline is liveness only: every caller waits on an outcome.
        private func settle(until done: () -> Bool) async {
            let deadline = Date().addingTimeInterval(5)
            while parked.isEmpty, !done(), Date() < deadline {
                try? await Task.sleep(for: .milliseconds(1))
            }
        }
    }

    @MainActor
    func testPanelMousePassthroughCapturesRenderedSurfaceButNotCanvasMargins() {
        let presentation = VoiceBarPresentation.notchPresentation(
            from: VoiceBarNotchOperationalInput(mode: .idle, isHovered: true)
        )
        let canvas = VoiceBarNotchMorphCanvasLayout.resolve(for: presentation)
        let layout = VoiceBarPanelLayout.make(
            presentation: presentation,
            interactionConfiguration: VoiceBarNotchInteractionConfiguration(
                leadingControlCount: 1,
                trailingControlCountFromCore: 2
            ),
            canvasGeometry: canvas.canvasGeometry
        )
        let panel = NSPanel(
            contentRect: CGRect(origin: .zero, size: layout.panelSize),
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )

        AppDelegate.applyPanelMouseEventPassthrough(
            panel,
            layout: layout,
            pointer: CGPoint(x: 1, y: 1),
            isIsolatedCapture: false
        )
        XCTAssertTrue(panel.ignoresMouseEvents)

        AppDelegate.applyPanelMouseEventPassthrough(
            panel,
            layout: layout,
            pointer: CGPoint(
                x: layout.visibleContentRect.minX + 24,
                y: layout.visibleContentRect.minY + 16
            ),
            isIsolatedCapture: false
        )
        XCTAssertFalse(panel.ignoresMouseEvents)

        AppDelegate.applyPanelMouseEventPassthrough(
            panel,
            layout: layout,
            pointer: CGPoint(
                x: layout.visibleContentRect.minX + presentation.geometry.coreMidX,
                y: layout.visibleContentRect.minY + 16
            ),
            isIsolatedCapture: false
        )
        XCTAssertFalse(panel.ignoresMouseEvents)

        AppDelegate.applyPanelMouseEventPassthrough(
            panel,
            layout: layout,
            pointer: CGPoint(x: 1, y: 1),
            isIsolatedCapture: true
        )
        XCTAssertFalse(panel.ignoresMouseEvents)
    }

    /// NOTCH2 R2 (Sol): a note no longer resizes the panel, so its expiry reaches the window's event gate only
    /// through the same-size refresh. A pointer that never moves over the band must stop claiming clicks.
    @MainActor
    func testStationaryPointerOverAnExpiredNoteBandStopsClaimingClicks() {
        func layout(note: String?) -> VoiceBarPanelLayout {
            let presentation = VoiceBarPresentation.notchPresentation(
                from: VoiceBarNotchOperationalInput(mode: .recording, transientNote: note)
            )
            return VoiceBarPanelLayout.make(
                presentation: presentation,
                interactionConfiguration: VoiceBarNotchInteractionConfiguration(leadingControlCount: 2),
                canvasGeometry: VoiceBarNotchMorphCanvasLayout.resolve(for: presentation).canvasGeometry
            )
        }
        let noted = layout(note: "Busy recording. Selection not read")
        let plain = layout(note: nil)
        XCTAssertEqual(noted.panelSize, plain.panelSize, "the note no longer resizes the panel")
        let geometry = noted.presentation.geometry
        let band = CGPoint(
            x: noted.visibleContentRect.minX + geometry.coreMidX,
            y: noted.visibleContentRect.minY + geometry.totalHeight - geometry.topHeight - 13
        )
        let panel = NSPanel(
            contentRect: CGRect(origin: .zero, size: noted.panelSize),
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )
        var gate = VoiceBarPanelHitGate(layout: noted)
        AppDelegate.applyPanelMouseEventPassthrough(panel, gate: gate, pointer: band, now: 0, isIsolatedCapture: false)
        XCTAssertFalse(panel.ignoresMouseEvents, "the visible note band is part of the notch")

        // The note expires; the pointer has not moved. The same-size refresh re-applies the gate.
        XCTAssertTrue(gate.update(to: plain, now: 2))
        AppDelegate.applyPanelMouseEventPassthrough(panel, gate: gate, pointer: band, now: 2, isIsolatedCapture: false)
        XCTAssertTrue(panel.ignoresMouseEvents, "the expired band must pass clicks to the app underneath")
        AppDelegate.applyPanelMouseEventPassthrough(
            panel, gate: gate, pointer: band, now: 2 + VoiceBarPanelHitGate.settleDuration, isIsolatedCapture: false
        )
        XCTAssertTrue(panel.ignoresMouseEvents, "and keeps passing them once settled")
    }

    func testSameSizeLayoutChangesRefreshTheEventGateWithoutForcingDisplay() throws {
        let source = try voiceBarAppSource()
        let commit = try XCTUnwrap(source.range(of: "private func commitNotchContentThenApplyPanelLayout()"))
        let commitEnd = try XCTUnwrap(source.range(of: "private func schedulePanelBackingScaleRecertification",
                                                   range: commit.upperBound ..< source.endIndex))
        let method = String(source[commit.lowerBound ..< commitEnd.lowerBound])
        let earlyReturn = try XCTUnwrap(method.range(of: "panel?.frame.size == layout.panelSize {"))
        let branch = String(method[earlyReturn.upperBound...].prefix { $0 != "}" })
        XCTAssertTrue(branch.contains("synchronizePanelMouseEventPassthrough()"), branch)
        XCTAssertFalse(branch.contains("displayIfNeeded"), "the same-size path must not force a display pass")
        XCTAssertFalse(branch.contains("applyPanelLayout"), "nor a resize")

        let gate = try XCTUnwrap(source.range(of: "private func currentPanelHitGate()"))
        let gateBody = String(source[gate.lowerBound...].prefix(1400))
        XCTAssertTrue(gateBody.contains("DispatchQueue.main.asyncAfter"), "a settled re-check for a stationary pointer")
        XCTAssertTrue(gateBody.contains("synchronizePanelMouseEventPassthrough()"))
        for provider in ["hosting.activeHitTestProvider", "hosting.renderedSurfaceHitTestProvider",
                         "pill.activeHitTestProvider", "pill.contextMenuHitTestProvider"] {
            let start = try XCTUnwrap(source.range(of: provider), provider)
            XCTAssertTrue(source[start.upperBound...].prefix(160).contains("currentPanelHitGate()"), provider)
        }
    }

    @MainActor
    func testPanelMousePassthroughKeepsAVisibleSurfaceEligibleAcrossControlChanges() {
        let presentation = VoiceBarPresentation.notchPresentation(
            from: VoiceBarNotchOperationalInput(mode: .idle, isHovered: true)
        )
        let controlLayout = VoiceBarPanelLayout.make(
            presentation: presentation,
            interactionConfiguration: VoiceBarNotchInteractionConfiguration(
                leadingControlCount: 1,
                trailingControlCountFromCore: 2
            )
        )
        let idleLayout = VoiceBarPanelLayout.make(
            presentation: presentation,
            interactionConfiguration: .none
        )
        let pointer = CGPoint(
            x: controlLayout.visibleContentRect.minX + 282,
            y: controlLayout.visibleContentRect.minY + 16
        )
        let panel = NSPanel(
            contentRect: CGRect(origin: .zero, size: controlLayout.panelSize),
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )

        AppDelegate.applyPanelMouseEventPassthrough(
            panel,
            layout: controlLayout,
            pointer: pointer,
            isIsolatedCapture: false
        )
        XCTAssertFalse(panel.ignoresMouseEvents)

        AppDelegate.applyPanelMouseEventPassthrough(
            panel,
            layout: idleLayout,
            pointer: pointer,
            isIsolatedCapture: false
        )
        XCTAssertFalse(panel.ignoresMouseEvents)
    }

    func testInteractionConfigurationTracksMountedOperationalControls() {
        let state = VoiceState()

        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .idle),
            .none
        )

        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .hoverLauncher),
            // 2.3 U2: the mic and its chevron.
            VoiceBarNotchInteractionConfiguration(
                leadingControlCount: 2,
                trailingControlCountFromCore: 2
            )
        )

        // Recording reserves three left slots; each wing uses its own content and insets.
        let recordingCoreInset = VoiceBarPresentation.recordingLeadingCoreInset(
            wingWidth: VoiceBarPresentation.recordingWingWidth(
                showsThirdControl: true, showsEarlierTakeProcessing: false, visibleCoreOcclusionInset: 0),
            showsEarlierTakeProcessing: false)
        XCTAssertEqual(recordingCoreInset, 2.5)
        state.mode = .recording
        state.recordingMode = "ptt"
        // Recording pause: Stop · Pause · ✕, so Stop stays inside the hit region on a PTT take.
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .recording),
            VoiceBarNotchInteractionConfiguration(leadingControlCount: 3, leadingCoreInset: recordingCoreInset)
        )
        state.recordingMode = nil
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .recording),
            VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, leadingCoreInset: recordingCoreInset, leadingControlSlotIndices: [0, 2])
        )
        state.recordingMode = "vad"
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .recording),
            VoiceBarNotchInteractionConfiguration(leadingControlCount: 3, leadingCoreInset: recordingCoreInset)
        )

        state.mode = .transcribing
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .compactStatus),
            // The approved microphone reorder moves its live hit slot outside the spinner; the meter has no controls.
            VoiceBarNotchInteractionConfiguration(
                leadingControlCount: 1, trailingControlCountFromCore: 2, leadingCoreInset: VoiceBarPresentation.transcribingMicrophoneCoreInset)
        )
        // 0510 R3: a drawer open while recording keeps the recording wing's controls live, over a live drawer body.
        state.mode = .recording
        state.recordingMode = nil
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .history, bandState: .recording),
            VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, lowerSurfaceIsInteractive: true,
                                                  leadingCoreInset: recordingCoreInset, leadingControlSlotIndices: [0, 2])
        )
        state.recordingMode = "ptt"
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .history, bandState: .recording),
            VoiceBarNotchInteractionConfiguration(leadingControlCount: 3, lowerSurfaceIsInteractive: true,
                                                  leadingCoreInset: recordingCoreInset)
        )
        state.mode = .transcribing

        state.mode = .speaking
        state.statusText = "Speaking read"
        state.canReplay = true
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .teleprompter),
            // T1/T6 (Etan QA 2026-11-09): speed, Back, Pause, Forward on the left. T4/T7: Replay + Hide centred in
            // the lower row with the live Stop beside them; the right wing is time + meter only.
            VoiceBarNotchInteractionConfiguration(
                leadingControlCount: VoiceBarPresentation.readingTransportSlotCount,
                lowerControlCount: 2,
                lowerSurfaceIsInteractive: true,
                leadingOutermostControlWidth: VoiceBarPresentation.readingSpeedChipWidth,
                lowerTerminalControl: true,
                lowerControlBottomInset: VoiceBarPresentation.teleprompterLowerControlBottomInset
            )
        )

        // Collapsed: Stop in the reading wing's outer region; the hidden read's eye joins it.
        state.dismissTeleprompter()
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .compactStatus),
            VoiceBarNotchInteractionConfiguration(
                leadingControlCount: VoiceBarPresentation.readingTransportSlotCount,
                trailingControlCountFromOuter: 2,
                trailingOuterInset: VoiceBarPresentation.readingStopOuterInset(visibleCoreOcclusionInset: 0),
                leadingOutermostControlWidth: VoiceBarPresentation.readingSpeedChipWidth
            )
        )
    }

    /// T1 (Etan QA 2026-11-09): the transport never reshuffles with the queue; Forward is disabled, not removed.
    func testReadQueueKeepsTheWholeTransportWhateverIsQueued() {
        let state = VoiceState()
        let transport = VoiceBarPresentation.readingTransportSlotCount
        state.handleEvent(["type": "state", "state": "speaking", "text": "Queued read", "request_id": "r-A"])
        state.handleEvent(["type": "read_queue", "count": 2, "current_request_id": "r-A"])
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .teleprompter).leadingControlCount, transport)
        XCTAssertTrue(VoiceBarPresentation.readingForwardControl(for: state).isEnabled)
        state.handleEvent(["type": "read_queue", "count": 0, "current_request_id": "r-A"])
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .teleprompter).leadingControlCount, transport)
        XCTAssertFalse(VoiceBarPresentation.readingForwardControl(for: state).isEnabled, "nothing queued: Forward disabled")
        state.dismissTeleprompter()
        state.handleEvent(["type": "read_queue", "count": 1, "current_request_id": "r-A"])
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .compactStatus).leadingControlCount, transport)
        state.handleEvent(["type": "read_queue", "count": 0, "current_request_id": NSNull()])
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .compactStatus).leadingControlCount, transport)
    }

    /// X1-34 (C6 L3): paused hidden keeps the eye one pitch inside the terminal X, so two controls from the outer edge.
    func testPausedSpeechKeepsPlayAndStopReachable() {
        let state = VoiceState()
        state.handleEvent(["type": "state", "state": "speaking", "text": "Paused read", "playback_id": "p", "generation": 1])
        state.dismissTeleprompter()
        state.handleEvent([
            "type": "playback_state", "state": "paused", "playback_id": "p", "generation": 2,
            "offset_ms": 1200, "chunk_offset_ms": 1200,
        ])
        XCTAssertEqual(
            AppDelegate.notchInteractionConfiguration(for: state, visualState: .compactStatus),
            VoiceBarNotchInteractionConfiguration(
                leadingControlCount: VoiceBarPresentation.readingTransportSlotCount,
                trailingControlCountFromOuter: 2,
                trailingOuterInset: VoiceBarPresentation.readingStopOuterInset(visibleCoreOcclusionInset: 0),
                leadingOutermostControlWidth: VoiceBarPresentation.readingSpeedChipWidth
            )
        )
    }

    @MainActor
    func testPanelContextMenuUsesRenderedSurfaceWhileDragUsesExactControls() {
        let layout = VoiceBarPanelLayout.make(
            presentation: VoiceBarPresentation.notchPresentation(
                from: VoiceBarNotchOperationalInput(mode: .idle, isHovered: true)
            ),
            interactionConfiguration: VoiceBarNotchInteractionConfiguration(
                leadingControlCount: 1,
                trailingControlCountFromCore: 2
            )
        )
        let panel = FloatingPillPanel(content: NSView(frame: CGRect(origin: .zero, size: layout.panelSize)))
        panel.activeHitTestProvider = { layout.containsInteractiveContent($0) }
        panel.contextMenuHitTestProvider = { layout.containsVisibleSurface($0) }
        // The mic's centre, 23.5 pt left of the core it is anchored to.
        let mic = CGPoint(
            x: layout.visibleContentRect.minX + layout.presentation.geometry.coreOriginX - 23.5,
            y: layout.visibleContentRect.minY + 16
        )
        let glass = CGPoint(
            x: layout.visibleContentRect.minX + layout.presentation.geometry.coreMidX,
            y: layout.visibleContentRect.minY + 16
        )

        XCTAssertTrue(panel.startsDrag(at: mic))
        XCTAssertTrue(panel.shouldHandleContextMenu(at: mic))
        XCTAssertFalse(panel.startsDrag(at: glass))
        XCTAssertTrue(layout.containsVisibleSurface(glass))
        XCTAssertTrue(panel.shouldHandleContextMenu(at: glass))
        XCTAssertTrue(panel.styleMask.contains(.nonactivatingPanel))
        XCTAssertFalse(panel.canBecomeMain)
    }

    @MainActor
    func testEveryNotchStateAdmitsRenderedPixelsButRejectsTransparentMargins() {
        for visualState in VoiceBarNotchVisualState.allCases {
            let presentation = VoiceBarNotchPresentation.resolve(
                hasTeleprompter: visualState == .teleprompter,
                isRecording: visualState == .recording,
                hasCompactStatus: visualState == .compactStatus,
                isHovered: visualState == .hoverLauncher,
                isKeyboardFocused: false
            )
            let layout = VoiceBarPanelLayout.make(presentation: presentation)
            let panel = FloatingPillPanel(
                content: NSView(frame: CGRect(origin: .zero, size: layout.panelSize))
            )
            panel.activeHitTestProvider = { layout.containsInteractiveContent($0) }
            panel.contextMenuHitTestProvider = { layout.containsVisibleSurface($0) }
            let renderedCore = CGPoint(
                x: layout.visibleContentRect.minX + presentation.geometry.coreMidX,
                y: layout.visibleContentRect.minY + presentation.geometry.lowerSurfaceHeight
                    + (presentation.geometry.topHeight / 2)
            )
            let transparentMargin = CGPoint(x: 1, y: 1)

            XCTAssertTrue(layout.containsVisibleSurface(renderedCore), "state=\(visualState)")
            XCTAssertTrue(panel.shouldHandleContextMenu(at: renderedCore), "state=\(visualState)")
            XCTAssertFalse(layout.containsVisibleSurface(transparentMargin), "state=\(visualState)")
            XCTAssertFalse(panel.shouldHandleContextMenu(at: transparentMargin), "state=\(visualState)")
        }
    }

    func testGlobalPointerProcessingRepositionsBeforeEvaluatingLocalHitState() throws {
        let source = try voiceBarAppSource()
        let handlerStart = try XCTUnwrap(source.range(of: "private func handleMouseMoved()"))
        let handlerEnd = try XCTUnwrap(
            source.range(
                of: "private func synchronizePanelMouseEventPassthrough",
                range: handlerStart.upperBound ..< source.endIndex
            )
        )
        let handler = source[handlerStart.lowerBound ..< handlerEnd.lowerBound]
        let reposition = try XCTUnwrap(handler.range(of: "positionPanel(panel, on:"))
        let localPoint = try XCTUnwrap(handler.range(of: "panel.convertPoint(fromScreen:"))
        let pointerUpdate = try XCTUnwrap(handler.range(of: "panelPointerMovementHandler(localPoint)"))

        XCTAssertLessThan(reposition.lowerBound, localPoint.lowerBound)
        XCTAssertLessThan(localPoint.lowerBound, pointerUpdate.lowerBound)
    }

    func testProductSurfaceControlsCannotReachApplicationTermination() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let uiSourceDirectory = repoRoot.appendingPathComponent("flow-bar/Sources/VoiceBarUI")
        // AIDEV-NOTE: The menu-bar popover is also a legitimate home for the Quit control, and so is the
        // right-click menu (approved spec §3); both hand off to the app's
        // authorized `requestTermination(.menuBar)` and never terminate themselves.
        let quitHomes = ["VoiceBarMenu.swift", "MenuBarPopoverView.swift", "PillContextMenuController.swift"]
        let uiSources = try FileManager.default.contentsOfDirectory(
            at: uiSourceDirectory,
            includingPropertiesForKeys: nil
        ).filter {
            $0.pathExtension == "swift" && !quitHomes.contains($0.lastPathComponent)
        }
        let contextMenuSource = try String(
            contentsOf: uiSourceDirectory.appendingPathComponent("PillContextMenuController.swift"),
            encoding: .utf8
        )
        XCTAssertFalse(contextMenuSource.contains("terminate"), "the right-click Quit calls back into the app")
        let surfaceSources = uiSources + [
            repoRoot.appendingPathComponent("flow-bar/Sources/VoiceBar/VoiceBarCommandRouter.swift"),
        ]

        for sourceURL in surfaceSources {
            let source = try String(contentsOf: sourceURL, encoding: .utf8)
            XCTAssertFalse(
                source.contains("NSApplication.shared.terminate") ||
                    source.contains("NSApp.terminate") ||
                    source.contains("Quit VoiceBar"),
                "product-surface controls must dismiss/cancel/stop without quitting: \(sourceURL.lastPathComponent)"
            )
        }

        let menuBarSource = try String(
            contentsOf: repoRoot.appendingPathComponent("flow-bar/Sources/VoiceBarUI/VoiceBarMenu.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(menuBarSource.contains("Quit VoiceBar"), "the menu-bar quit remains the user exit path")
    }

    func testIsolatedQARejectsExternalQuitUntilVoiceBarAuthorizesItsOwnExit() {
        var policy = VoiceBarTerminationPolicy()

        XCTAssertEqual(
            policy.reply(enforcesSingleton: false),
            .terminateCancel,
            "a canonical launch must not evict an isolated proof process via Quit AppleEvent"
        )

        policy.authorize(.menuBar)
        XCTAssertEqual(policy.reply(enforcesSingleton: false), .terminateNow)
        XCTAssertEqual(
            policy.reply(enforcesSingleton: false),
            .terminateCancel,
            "application-owned authorization is single-use"
        )

        policy.authorize(.internalFailure)
        XCTAssertEqual(policy.reply(enforcesSingleton: false), .terminateNow)
    }

    func testControlledQuitTerminationIsWiredOnlyAfterDrainReplyAttempt() throws {
        let source = try voiceBarAppSource()
        let authorizeStart = try XCTUnwrap(source.range(of: "server.onUpdateGateDrain ="))
        let continuationStart = try XCTUnwrap(source.range(of: "server.onUpdateGateDrainReplySent =", range: authorizeStart.upperBound..<source.endIndex))
        let serverStart = try XCTUnwrap(source.range(of: "server.start()", range: continuationStart.upperBound..<source.endIndex))
        let authorization = source[authorizeStart.upperBound..<continuationStart.lowerBound]
        let continuation = source[continuationStart.upperBound..<serverStart.lowerBound]
        XCTAssertTrue(authorization.contains("terminationPolicy.authorize(.controlledUpdate)"))
        XCTAssertFalse(authorization.contains("requestTermination("), "Never terminate before the socket reply attempt")
        XCTAssertFalse(authorization.contains(".terminate("))
        XCTAssertTrue(continuation.contains("request[\"action\"] as? String == \"quit\""))
        XCTAssertTrue(continuation.contains("requestTermination(.controlledUpdate, lease: request[\"lease\"] as? [String: Any])"))
    }

    func testUserQuitDefersForSaveAndIgnoresClosedGate() {
        var policy = VoiceBarTerminationPolicy()
        for singleton in [true, false] {
            policy.authorize(.menuBar)
            XCTAssertEqual(policy.reply(enforcesSingleton: singleton, voiceBusy: true), .terminateLater)
            policy.authorize(.menuBar)
            XCTAssertEqual(policy.reply(enforcesSingleton: singleton, gatePermitsQuit: false), .terminateNow)
        }
    }

    @MainActor func testQuitSaveDeferralIsBoundedAndEndsWhenSaveEnds() async {
        var ticks = 0
        var instant = ContinuousClock().now
        await VoiceBarQuitDeferral.waitWhileSaving({ true }, now: { instant }, sleep: { duration in
            ticks += 1; instant = instant.advanced(by: duration)
        })
        XCTAssertEqual(ticks, 60, "Quit proceeds after six seconds even if save evidence never settles")
        ticks = 0
        await VoiceBarQuitDeferral.waitWhileSaving({ ticks < 3 }, now: { instant }, sleep: { duration in
            ticks += 1; instant = instant.advanced(by: duration)
        })
        XCTAssertEqual(ticks, 3, "Quit proceeds as soon as save work settles")
        let state = VoiceState()
        state.mode = .speaking
        XCTAssertFalse(state.isSavingDictationForQuit, "Playback never strands user Quit")
        state.mode = .recording
        XCTAssertTrue(state.isSavingDictationForQuit)
    }

    func testCanonicalResidentStillAcceptsExternalSingletonTermination() {
        var policy = VoiceBarTerminationPolicy()

        XCTAssertEqual(policy.reply(enforcesSingleton: true), .terminateNow)
    }

    func testAppTerminationUsesPreparedMicShutdownAndIsolatedDeregistration() throws {
        let source = try voiceBarAppSource()
        let start = try XCTUnwrap(source.range(of: "private func performTerminationCleanup() {"))
        let body = source[start.upperBound...]
        let end = try XCTUnwrap(body.range(of: "\n    }"))
        let cleanup = body[..<end.lowerBound]
        XCTAssertTrue(cleanup.contains("VoiceBarInstanceIsolationRegistry.unregister(pid: isolatedInstanceMarkerPID)"))
        XCTAssertTrue(source.contains("audioLevelMonitor.shutdown()"))
        XCTAssertFalse(source.contains("application.forceTerminate()"), "a refused quit must preserve the incumbent capture")
        XCTAssertTrue(source.contains("signal(SIGTERM, SIG_IGN)"))
        XCTAssertTrue(source.contains("requestTermination(.internalFailure)"))
    }

    func testParallelQARegistersItsExactPIDBeforeShowingAnOffscreenSurface() throws {
        let source = try voiceBarAppSource()
        let guardStart = try XCTUnwrap(source.range(of: "private func enforceCanonicalSingleInstance()"))
        let electionStart = try XCTUnwrap(
            source.range(
                of: "private func performCanonicalSingleInstanceElection",
                range: guardStart.upperBound ..< source.endIndex
            )
        )
        let guardSource = source[guardStart.lowerBound ..< electionStart.lowerBound]

        let parallel = try XCTUnwrap(guardSource.range(of: "guard defaultsEnforceSingleton else {"))
        let branch = guardSource[parallel.upperBound...]
        let end = try XCTUnwrap(branch.range(of: "\n        }"))
        let success = try XCTUnwrap(branch[..<end.lowerBound].range(of: "return true"))
        XCTAssertTrue(branch[..<success.lowerBound].contains("try registerCurrentIsolatedInstance()"))
        XCTAssertTrue(source.contains("VoiceBarInstanceIsolationRegistry.register("))
        XCTAssertTrue(source.contains("isolatedInstanceMarkerPID = myPID"))
    }

    // MARK: - Context menu snooze toggle

    func testContextMenuShowsHideWhenNotSnoozed() {
        let controller = PillContextMenuController()
        controller.isSnoozedProvider = { false }

        let menu = controller.makeMenu()
        let titles = (0 ..< menu.numberOfItems).compactMap { menu.item(at: $0)?.title }

        XCTAssertTrue(titles.contains("Hide for 1 hour"))
        XCTAssertFalse(titles.contains("Show VoiceBar"))
    }

    func testContextMenuShowsUnsnoozeWhenSnoozed() {
        let controller = PillContextMenuController()
        controller.isSnoozedProvider = { true }

        let menu = controller.makeMenu()
        let titles = (0 ..< menu.numberOfItems).compactMap { menu.item(at: $0)?.title }

        XCTAssertTrue(titles.contains("Show VoiceBar"))
        XCTAssertFalse(titles.contains("Hide for 1 hour"))
    }

    // MARK: - VoiceState snooze/unsnooze

    func testSnoozeSetsModeToDisconnected() {
        let state = VoiceState()
        state.mode = .idle

        state.snooze()

        XCTAssertEqual(state.mode, .disconnected)
    }

    func testUnsnoozeRestoresIdleMode() {
        let state = VoiceState()
        state.setConnectionStatus(true)
        state.snooze()
        XCTAssertEqual(state.mode, .disconnected)

        state.unsnooze()

        XCTAssertEqual(state.mode, .idle)
    }

    func testUnsnoozeDoesNothingIfNotSnoozed() {
        let state = VoiceState()
        state.mode = .recording

        state.unsnooze()

        XCTAssertEqual(state.mode, .recording, "unsnooze should only act on .disconnected")
    }

    // MARK: - LaunchAgent plist validation

    func testLaunchAgentPlistExistsInRepo() {
        // Verify the fixed plist template is shipped in the repo
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // VoiceBarTests/
            .deletingLastPathComponent() // Tests/
            .deletingLastPathComponent() // flow-bar/
            .deletingLastPathComponent() // voicelayer root
        let plistPath = repoRoot
            .appendingPathComponent("launchd")
            .appendingPathComponent("com.voicelayer.voicebar.plist")
            .path

        XCTAssertTrue(
            FileManager.default.fileExists(atPath: plistPath),
            "LaunchAgent plist should exist at launchd/com.voicelayer.voicebar.plist"
        )
    }

    func testLaunchAgentPlistUsesSuccessfulExitKeepAlive() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let plistURL = repoRoot
            .appendingPathComponent("launchd")
            .appendingPathComponent("com.voicelayer.voicebar.plist")

        let data = try Data(contentsOf: plistURL)
        let plist = try PropertyListSerialization.propertyList(from: data, format: nil)
        guard let dict = plist as? [String: Any] else {
            XCTFail("Plist is not a dictionary")
            return
        }

        // KeepAlive should be a dict with SuccessfulExit, NOT a plain bool
        guard let keepAlive = dict["KeepAlive"] as? [String: Any] else {
            XCTFail("KeepAlive should be a dictionary, not a boolean — plain true causes respawn on Quit")
            return
        }

        let successfulExit = keepAlive["SuccessfulExit"] as? Bool
        XCTAssertEqual(successfulExit, false, "SuccessfulExit:false means only restart on crash, not clean quit")
    }

    /// The stderr file this plist names is VoiceBar's own log, and it held a
    /// keystroke log of everything typed while the app ran (fixed 2026-09-06).
    /// /tmp is world-readable and the path is predictable, so it is the wrong
    /// place for it regardless of what ends up in the file.
    func testLaunchAgentPlistKeepsLogsOutOfTmp() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let plistURL = repoRoot
            .appendingPathComponent("launchd")
            .appendingPathComponent("com.voicelayer.voicebar.plist")

        let data = try Data(contentsOf: plistURL)
        let plist = try PropertyListSerialization.propertyList(from: data, format: nil)
        let dict = try XCTUnwrap(plist as? [String: Any], "Plist is not a dictionary")

        for key in ["StandardOutPath", "StandardErrorPath"] {
            let path = try XCTUnwrap(dict[key] as? String, "\(key) should be a string")
            XCTAssertFalse(
                path.hasPrefix("/tmp"),
                "\(key) must not live in world-readable /tmp — got \(path)"
            )
            XCTAssertTrue(
                path.contains("__VOICEBAR_LOG_DIR__"),
                "\(key) should carry the install-time placeholder, because launchd does not "
                    + "expand $HOME inside a plist string — got \(path)"
            )
        }
    }

    func testF5HidutilLaunchAgentRunsMergeHelper() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let plistURL = repoRoot
            .appendingPathComponent("launchd")
            .appendingPathComponent("com.voicelayer.f5-to-f18-hidutil.plist")

        let data = try Data(contentsOf: plistURL)
        let plist = try PropertyListSerialization.propertyList(from: data, format: nil)
        let dict = try XCTUnwrap(plist as? [String: Any])
        let args = try XCTUnwrap(dict["ProgramArguments"] as? [String])

        XCTAssertEqual(dict["Label"] as? String, "com.voicelayer.f5-to-f18-hidutil")
        XCTAssertEqual(args.prefix(2), ["/bin/sh", "-c"])

        let command = try XCTUnwrap(args.last)
        XCTAssertTrue(
            command.contains("apply-voicebar-f5-hidutil.sh"),
            "LaunchAgent should run the helper that preserves non-VoiceBar hidutil mappings"
        )
    }

    func testF5HidutilHelperMapsBothF5AndDictationToF18() throws {
        // Architecture: VoiceBar owns BOTH source keys. The physical F5
        // (0x70000003E) AND the Apple Dictation consumer key (0xC000000CF) are
        // remapped to F18 (0x70000006D). F5 -> F18 is REQUIRED so a bare F5
        // press reaches VoiceBar (listening for F18) instead of falling through
        // to macOS Dictation after a reboot.
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let helperURL = repoRoot
            .appendingPathComponent("scripts")
            .appendingPathComponent("apply-voicebar-f5-hidutil.sh")

        let helper = try String(contentsOf: helperURL)
        XCTAssertTrue(
            helper.contains("30064771134"),
            "F5 source must be remapped to F18"
        )
        XCTAssertTrue(
            helper.contains("51539607759"),
            "Apple Dictation source must be remapped to F18"
        )
        XCTAssertTrue(
            helper.contains("30064771181"),
            "F18 destination must be present"
        )
        // Both the F5 and Dictation entries are appended after the preserved
        // user mappings — two pushes total (osascript path shown; node path
        // mirrors it).
        let pushCount = helper.components(separatedBy: "preserved.push").count - 1
        XCTAssertGreaterThanOrEqual(
            pushCount,
            2,
            "helper must push BOTH F5 -> F18 and Dictation -> F18 entries"
        )
    }

    func testHidutilMappingParserDetectsDictationToF18Relay() throws {
        let mapping: [String: Any] = [
            "UserKeyMapping": [
                [
                    "HIDKeyboardModifierMappingSrc": 51_539_607_759,
                    "HIDKeyboardModifierMappingDst": 30_064_771_181,
                ],
            ],
        ]
        let data = try PropertyListSerialization.data(
            fromPropertyList: mapping,
            format: .xml,
            options: 0
        )

        XCTAssertTrue(
            AppDelegate.hidutilMappingContains(
                data,
                source: 51_539_607_759,
                destination: 30_064_771_181
            )
        )
        XCTAssertFalse(
            AppDelegate.hidutilMappingContains(
                data,
                source: 30_064_771_134,
                destination: 30_064_771_181
            )
        )
    }

    func testHidutilRelayMappingStatusDetectsBothF5AndDictationRelay() throws {
        // Both F5 -> F18 and Dictation -> F18 present: the fully-configured
        // relay. F5 -> F18 is the required (not stale) entry.
        let mapping: [String: Any] = [
            "UserKeyMapping": [
                [
                    "HIDKeyboardModifierMappingSrc": 51_539_607_759,
                    "HIDKeyboardModifierMappingDst": 30_064_771_181,
                ],
                [
                    "HIDKeyboardModifierMappingSrc": 30_064_771_134,
                    "HIDKeyboardModifierMappingDst": 30_064_771_181,
                ],
            ],
        ]
        let data = try PropertyListSerialization.data(
            fromPropertyList: mapping,
            format: .xml,
            options: 0
        )

        let status = AppDelegate.hidutilRelayMappingStatus(data)

        XCTAssertTrue(status.dictationMappingActive)
        XCTAssertTrue(status.f5MappingActive)
    }

    func testHidutilRelayMappingStatusFlagsMissingF5Relay() throws {
        // Dictation -> F18 present but F5 -> F18 missing: the post-reboot broken
        // state the fix guards against. f5MappingActive must be false so the
        // relay is reported as needing attention.
        let mapping: [String: Any] = [
            "UserKeyMapping": [
                [
                    "HIDKeyboardModifierMappingSrc": 51_539_607_759,
                    "HIDKeyboardModifierMappingDst": 30_064_771_181,
                ],
            ],
        ]
        let data = try PropertyListSerialization.data(
            fromPropertyList: mapping,
            format: .xml,
            options: 0
        )

        let status = AppDelegate.hidutilRelayMappingStatus(data)

        XCTAssertTrue(status.dictationMappingActive)
        XCTAssertFalse(status.f5MappingActive)
    }

    func testBundleMetadataUsesSingleVoiceBarAppName() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let plistURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("bundle")
            .appendingPathComponent("Info.plist")

        let data = try Data(contentsOf: plistURL)
        let plist = try PropertyListSerialization.propertyList(from: data, format: nil)
        let dict = try XCTUnwrap(plist as? [String: Any])

        XCTAssertEqual(dict["CFBundleName"] as? String, "VoiceBar")
        XCTAssertEqual(dict["CFBundleDisplayName"] as? String, "VoiceBar")
        XCTAssertEqual(
            dict["NSMicrophoneUsageDescription"] as? String,
            "VoiceBar needs microphone access for voice recording"
        )
    }

    func testHotkeyEventFromSameSourceIsAllowedWhenNoOverlapExists() {
        let now = 10.0

        XCTAssertFalse(
            shouldIgnoreHotkeyEvent(
                source: .legacySocket,
                gestureState: .idle,
                activeHotkeySource: nil,
                lastHotkeyActivityAt: nil,
                lastHotkeyActivitySource: nil,
                now: now
            )
        )
        XCTAssertFalse(
            shouldIgnoreHotkeyEvent(
                source: .native,
                gestureState: .idle,
                activeHotkeySource: nil,
                lastHotkeyActivityAt: nil,
                lastHotkeyActivitySource: nil,
                now: now
            )
        )
    }

    func testHotkeyEventFromOtherSourceIsIgnoredWhileGestureIsActive() {
        let now = 10.0

        XCTAssertTrue(
            shouldIgnoreHotkeyEvent(
                source: .legacySocket,
                gestureState: .pressing,
                activeHotkeySource: .native,
                lastHotkeyActivityAt: nil,
                lastHotkeyActivitySource: nil,
                now: now
            )
        )
        XCTAssertTrue(
            shouldIgnoreHotkeyEvent(
                source: .native,
                gestureState: .holding,
                activeHotkeySource: .legacySocket,
                lastHotkeyActivityAt: nil,
                lastHotkeyActivitySource: nil,
                now: now
            )
        )
    }

    func testHotkeyEventFromOwningSourceIsAllowedWhileGestureIsActive() {
        let now = 10.0

        XCTAssertFalse(
            shouldIgnoreHotkeyEvent(
                source: .legacySocket,
                gestureState: .waitingForDoubleTap,
                activeHotkeySource: .legacySocket,
                lastHotkeyActivityAt: nil,
                lastHotkeyActivitySource: nil,
                now: now
            )
        )
        XCTAssertFalse(
            shouldIgnoreHotkeyEvent(
                source: .native,
                gestureState: .holding,
                activeHotkeySource: .native,
                lastHotkeyActivityAt: nil,
                lastHotkeyActivitySource: nil,
                now: now
            )
        )
    }

    func testHotkeyEventFromOtherSourceIsIgnoredShortlyAfterRecentAcceptedActivity() {
        let now = 10.0

        XCTAssertTrue(
            shouldIgnoreHotkeyEvent(
                source: .legacySocket,
                gestureState: .idle,
                activeHotkeySource: nil,
                lastHotkeyActivityAt: 9.5,
                lastHotkeyActivitySource: .native,
                now: now
            )
        )
        XCTAssertTrue(
            shouldIgnoreHotkeyEvent(
                source: .native,
                gestureState: .idle,
                activeHotkeySource: nil,
                lastHotkeyActivityAt: 9.5,
                lastHotkeyActivitySource: .legacySocket,
                now: now
            )
        )
    }

    func testHotkeyEventFromSameRecentSourceIsNotIgnored() {
        XCTAssertFalse(
            shouldIgnoreHotkeyEvent(
                source: .native,
                gestureState: .idle,
                activeHotkeySource: .native,
                lastHotkeyActivityAt: 10.0,
                lastHotkeyActivitySource: .native,
                now: 10.2
            )
        )
        XCTAssertFalse(
            shouldIgnoreHotkeyEvent(
                source: .legacySocket,
                gestureState: .idle,
                activeHotkeySource: nil,
                lastHotkeyActivityAt: 10.0,
                lastHotkeyActivitySource: .legacySocket,
                now: 10.2
            )
        )
    }

    func testSimulatePastePostsRealCommandKeyEventsAroundV() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let sourceURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBar")
            .appendingPathComponent("VoiceBarApp.swift")

        let source = try String(contentsOf: sourceURL)
        XCTAssertTrue(source.contains("let commandKey: CGKeyCode = 0x37"))
        XCTAssertTrue(source.contains("CGEventFlags.maskCommand.rawValue | 0x000008"))
        XCTAssertTrue(source.contains("commandDown.post(tap: .cghidEventTap)"))
        XCTAssertTrue(source.contains("commandUp.post(tap: .cghidEventTap)"))

        let commandDownRange = try XCTUnwrap(source.range(of: "commandDown.post(tap: .cghidEventTap)"))
        let vDownRange = try XCTUnwrap(source.range(of: "vDown.post(tap: .cghidEventTap)"))
        let vUpRange = try XCTUnwrap(source.range(of: "vUp.post(tap: .cghidEventTap)"))
        let commandUpRange = try XCTUnwrap(source.range(of: "commandUp.post(tap: .cghidEventTap)"))
        XCTAssertLessThan(commandDownRange.lowerBound, vDownRange.lowerBound)
        XCTAssertLessThan(vDownRange.lowerBound, vUpRange.lowerBound)
        XCTAssertLessThan(vUpRange.lowerBound, commandUpRange.lowerBound)
    }

    func testSettingsWindowWiresHistoryAndVisibilityActions() throws {
        let source = try voiceBarAppSource()

        XCTAssertTrue(source
            .contains("historyPage: { limit in await SettingsArchiveIndex.shared.dictationPage(limit: limit) }"))
        XCTAssertFalse(source.contains("historyGroups: { SettingsHistoryArchive.load() }"))
        XCTAssertTrue(source.contains("voiceState.copyTranscript(text)"))
        XCTAssertTrue(source.contains("voiceState.repasteTranscript(text, source: \"settings_history\")"))
        XCTAssertTrue(source.contains("voiceState.retranscribeHistoryEntry(recordingPath: recordingPath)"))
        XCTAssertTrue(source.contains("onRevealHistoryFile: { audioPath in"))
        XCTAssertTrue(source.contains("NSWorkspace.shared.activateFileViewerSelecting"))
        XCTAssertTrue(source.contains("isVoiceBarHidden: { [weak self] in"))
        XCTAssertTrue(source.contains("onHideVoiceBar: { [weak self] in"))
        XCTAssertTrue(source.contains("snoozeForOneHour()"))
        XCTAssertTrue(source.contains("onShowVoiceBar: { [weak self] in"))
        XCTAssertTrue(source.contains("unsnoozeNow()"))
    }

    func testSettingsWindowWiresLiveModelsStatusAndReconnectRefresh() throws {
        let source = try voiceBarAppSource()

        XCTAssertTrue(source.contains("modelsStatus: { [weak self] in self?.voiceState.modelsSettingsState"))
        XCTAssertTrue(source.contains("self?.voiceState.refreshModelsSettingsStatus()"))
        XCTAssertTrue(source.contains("voiceState.onConnectionChange = { [weak self] connected in"))
    }

    @MainActor
    func testSettingsWindowSizingMatchesCandidateRootAndRepairsSmallHost() {
        XCTAssertEqual(SettingsWindowSizing.minimumContentSize, NSSize(width: 780, height: 620))
        XCTAssertEqual(
            SettingsWindowSizing.correctedContentSize(for: NSSize(width: 520, height: 620)),
            NSSize(width: 780, height: 620)
        )

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 520, height: 540),
            styleMask: [.titled, .resizable],
            backing: .buffered,
            defer: false
        )
        SettingsWindowSizing.apply(to: window)

        XCTAssertEqual(window.contentMinSize, NSSize(width: 780, height: 620))
        XCTAssertEqual(window.contentLayoutRect.size, NSSize(width: 780, height: 620))
    }

    @MainActor
    func testSettingsWindowSizingPreservesLargerUserSize() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 920, height: 700),
            styleMask: [.titled, .resizable],
            backing: .buffered,
            defer: false
        )
        SettingsWindowSizing.apply(to: window)

        XCTAssertEqual(window.contentMinSize, NSSize(width: 780, height: 620))
        XCTAssertEqual(window.contentLayoutRect.size, NSSize(width: 920, height: 700))
    }

    @MainActor
    func testSettingsWindowFrameAutosaveRestoresLargerContentSizeOffscreen() {
        let name = "VoiceBar.SettingsWindow.Test.\(UUID().uuidString)"
        defer { UserDefaults.standard.removeObject(forKey: "NSWindow Frame \(name)") }
        let first = NSWindow(
            contentRect: NSRect(x: 100, y: 100, width: 940, height: 760),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false
        )
        first.saveFrame(usingName: name)

        let restored = NSWindow(
            contentRect: SettingsWindowSizing.initialContentRect,
            styleMask: [.titled, .resizable], backing: .buffered, defer: false
        )
        XCTAssertTrue(restored.setFrameUsingName(name))
        SettingsWindowSizing.apply(to: restored)
        XCTAssertGreaterThanOrEqual(restored.contentLayoutRect.width, 940)
        XCTAssertGreaterThanOrEqual(restored.contentLayoutRect.height, 760)
    }

    /// UXP-4: on macOS 27 a window-style MenuBarExtra ignores an accessibility press (VoiceOver's VO-Space), so the
    /// status item is an NSStatusItem (`MenuBarStatusItemController`). Its "VoiceBar" name (R4 UI pass #20) is pinned
    /// in MenuBarStatusItemControllerTests.
    func testTheStatusItemIsNotAMenuBarExtra() throws {
        let source = try voiceBarAppSource()
        XCTAssertFalse(source.contains("MenuBarExtra {"))
        XCTAssertFalse(source.contains(".menuBarExtraStyle("))
        XCTAssertTrue(
            source.contains("MenuBarStatusItemController(button: button, presenter: presenter)"),
            "the status item is created at launch"
        )
    }

    /// 2.3 U2: the microphone list hangs 6 pt under the 32 pt top row and ends 4 pt past the left wing's
    /// notch-side edge (the 3-wings mock's placement).
    func testTheMicrophoneListOpensWhereTheMockPutsIt() {
        let presentation = VoiceBarNotchPresentation.resolve(
            hasTeleprompter: false, isRecording: false, hasCompactStatus: false,
            isHovered: true, isKeyboardFocused: false
        )
        let layout = VoiceBarPanelLayout.make(presentation: presentation)
        let microphone = AppDelegate.notchMenuOrigin(kind: .microphone, menuWidth: 236, layout: layout)
        XCTAssertEqual(microphone.x + 236, layout.leadingWingWindowRect.maxX + 4, accuracy: 0.001)
        XCTAssertEqual(layout.panelSize.height - microphone.y, 38, accuracy: 0.001)
    }

    /// 2.3 U2: the badged gear opens Settings › General › Permissions when the F5 listener lacks permissions.
    @MainActor
    func testTheBadgedGearOpensPermissions() {
        let app = AppDelegate()
        app.voiceState.setSetupMissingPermissions([.accessibility])
        app.openSetupAttentionSettings()
        defer { app.settingsWindowForTesting?.close() }
        XCTAssertEqual(app.settingsTabRequestForTesting?.tab, .general)
        XCTAssertEqual(app.settingsTabRequestForTesting?.focus, .permissions)
    }

    /// R4 UI pass #12: "Open Settings…" left the menu-bar popover open over Settings.
    @MainActor
    func testOpenSettingsFromTheMenuBarClosesThePopoverAndKeysSettings() throws {
        let app = AppDelegate()
        let popover = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 200, height: 100),
                               styleMask: [.borderless], backing: .buffered, defer: false)
        popover.isReleasedWhenClosed = false
        VLOrderTestWindow(popover)
        XCTAssertTrue(popover.isVisible)

        app.openSettingsFromMenuBar(popover: popover)
        defer { app.settingsWindowForTesting?.close() }

        XCTAssertFalse(popover.isVisible, "the popover must close when Settings opens")
        let settings = try XCTUnwrap(app.settingsWindowForTesting)
        XCTAssertTrue(settings.isVisible)
        XCTAssertTrue(settings.canBecomeKey)
        XCTAssertTrue(settings.collectionBehavior.contains(.moveToActiveSpace))
    }

    /// Counts `orderOut` calls, so the identity guard is observed directly (#157 review, mutation M2: the
    /// old visibility check passed without the guard because Settings is re-fronted right after).
    @MainActor
    private final class OrderOutCountingWindow: NSWindow {
        private(set) var orderOutCount = 0
        override func orderOut(_ sender: Any?) {
            orderOutCount += 1
            super.orderOut(sender)
        }
    }

    @MainActor
    func testMenuBarDismissalOrdersOutOnlyAWindowThatIsNotSettings() {
        func window() -> OrderOutCountingWindow {
            OrderOutCountingWindow(contentRect: NSRect(x: -20000, y: -20000, width: 10, height: 10),
                                   styleMask: [.borderless], backing: .buffered, defer: true)
        }
        let settings = window()
        let popover = window()

        AppDelegate.dismissMenuBarPopover(settings, keeping: settings)
        XCTAssertEqual(settings.orderOutCount, 0, "the Settings window itself is never ordered out")

        AppDelegate.dismissMenuBarPopover(popover, keeping: settings)
        XCTAssertEqual(popover.orderOutCount, 1, "any other window (the popover) is")

        AppDelegate.dismissMenuBarPopover(nil, keeping: settings)
        XCTAssertEqual(settings.orderOutCount + popover.orderOutCount, 1)
    }

    /// #157 review, mutation M4: reverting "Open Settings…" to plain `openSettingsWindow()` (the reported
    /// bug) failed no test. This pins the menu-bar popover's Settings button to the dismissing path.
    func testMenuBarPopoverOpenSettingsGoesThroughTheDismissingPath() throws {
        let source = try voiceBarAppSource()
        let popover = try XCTUnwrap(source.range(of: "MenuBarPopoverView("))
        let end = try XCTUnwrap(source.range(of: "onQuit:", range: popover.upperBound ..< source.endIndex))
        let arguments = source[popover.upperBound ..< end.lowerBound]
        XCTAssertTrue(
            arguments
                .contains(
                    "onSettings: { appDelegate.openSettingsFromMenuBar(popover: AppDelegate.menuBarPopoverWindow()) }"
                ),
            "Open Settings… must close the popover it was clicked in"
        )
    }

    func testSettingsWindowAppliesSizingContractOnInitialOpenAndReopen() throws {
        let source = try voiceBarAppSource()
        let openStart = try XCTUnwrap(source.range(of: "func openSettingsWindow("))
        let nextFunction = try XCTUnwrap(
            source.range(
                of: "static func historyFileRevealSelection",
                range: openStart.upperBound ..< source.endIndex
            )
        )
        let openSettingsWindow = source[openStart.lowerBound ..< nextFunction.lowerBound]
        let existingWindowBranch = try XCTUnwrap(
            openSettingsWindow.range(of: "if let settingsWindow")
        )
        let hostingController = try XCTUnwrap(
            openSettingsWindow.range(of: "let hosting = NSHostingController")
        )
        let existingWindowPath = openSettingsWindow[
            existingWindowBranch.lowerBound ..< hostingController.lowerBound
        ]

        XCTAssertTrue(existingWindowPath.contains("SettingsWindowSizing.apply(to: settingsWindow)"))
        XCTAssertTrue(openSettingsWindow.contains("contentRect: SettingsWindowSizing.initialContentRect"))
        XCTAssertTrue(openSettingsWindow.contains("SettingsWindowSizing.apply(to: window)"))
        XCTAssertTrue(openSettingsWindow.contains("setFrameAutosaveName(SettingsWindowSizing.autosaveName)"))
    }

    func testVoiceModeChangesRefreshOpenSettingsActionEnablement() throws {
        let source = try voiceBarAppSource()
        let modeChangeStart = try XCTUnwrap(source.range(of: "private func handleVoiceModeChange"))
        let nextFunction = try XCTUnwrap(
            source.range(
                of: "private func synchronizeRetainedReadbackLifecycle",
                range: modeChangeStart.upperBound ..< source.endIndex
            )
        )
        let modeChangeHandler = source[modeChangeStart.lowerBound ..< nextFunction.lowerBound]

        XCTAssertTrue(modeChangeHandler.contains("refreshSettingsWindowAnchorState()"))
    }

    @MainActor
    func testHistoryFinderSelectionPreservesExactAudioURLWithSpaces() {
        let audioURL = URL(fileURLWithPath: "/tmp/VoiceLayer Ask/retained response/audio.wav")

        XCTAssertEqual(AppDelegate.historyFileRevealSelection(for: audioURL), [audioURL])
    }

    // AIDEV-NOTE: these drive the watchdog's polling clock by hand. They used
    // wall-clock sleeps against 20-100 ms delays and failed under load: 7/10
    // runs at background QoS, and on the first macOS CI run. Each `tick()` is
    // exactly one elapsed `delay`.
    @MainActor
    func testReadbackWatchdogDismissesOutsideTheVisibleNotchSurface() async {
        let ticker = ManualTicker()
        var dismissCount = 0
        let coordinator = RetainedReadbackDismissalCoordinator(
            delay: .milliseconds(20),
            sleep: ticker.sleep
        )

        coordinator.synchronize(
            isReadback: true,
            isPointerInsideVisibleSurface: { false }
        ) {
            dismissCount += 1
        }
        await ticker.tick(until: { dismissCount == 1 })

        XCTAssertEqual(dismissCount, 1)
    }

    @MainActor
    func testRepeatedUnattendedReadbackSynchronizationDoesNotRestartGraceWindow() async {
        let ticker = ManualTicker()
        var dismissCount = 0
        let coordinator = RetainedReadbackDismissalCoordinator(
            delay: .milliseconds(100),
            sleep: ticker.sleep
        )
        let synchronize = {
            coordinator.synchronize(
                isReadback: true,
                isPointerInsideVisibleSurface: { false }
            ) {
                dismissCount += 1
            }
        }

        synchronize()
        await ticker.waitForPendingSleep()
        synchronize()
        XCTAssertEqual(ticker.pendingSleepCount, 1, "a repeated broadcast must not start a second window")
        await ticker.tick(until: { dismissCount == 1 })

        XCTAssertEqual(
            dismissCount,
            1,
            "Repeated W2 idle/readback broadcasts must not postpone unattended auto-dismiss"
        )
    }

    @MainActor
    func testReadbackWatchdogPersistsInsideThenDismissesAfterPointerLeaves() async {
        let ticker = ManualTicker()
        let pointer = PointerProbe()
        var dismissCount = 0
        let coordinator = RetainedReadbackDismissalCoordinator(
            delay: .milliseconds(20),
            sleep: ticker.sleep
        )

        coordinator.synchronize(
            isReadback: true,
            isPointerInsideVisibleSurface: { pointer.isInside }
        ) {
            dismissCount += 1
        }
        await ticker.tick()
        await ticker.tick()
        XCTAssertEqual(dismissCount, 0)

        pointer.isInside = false
        await ticker.tick()
        XCTAssertEqual(dismissCount, 0, "the first tick after exit is the fresh grace window")
        await ticker.tick(until: { dismissCount == 1 })
        XCTAssertEqual(dismissCount, 1)
    }

    @MainActor
    func testReadbackWatchdogStartsAFreshGraceWindowAfterObservingPointerExit() async {
        let ticker = ManualTicker()
        let pointer = PointerProbe()
        var dismissCount = 0
        let coordinator = RetainedReadbackDismissalCoordinator(
            delay: .milliseconds(80),
            sleep: ticker.sleep
        )

        coordinator.synchronize(
            isReadback: true,
            isPointerInsideVisibleSurface: { pointer.isInside }
        ) {
            dismissCount += 1
        }
        await ticker.waitForPendingSleep()
        pointer.isInside = false

        await ticker.tick()
        XCTAssertEqual(
            dismissCount,
            0,
            "A read-back that was hovered must not inherit the current polling deadline after exit"
        )

        await ticker.tick(until: { dismissCount == 1 })
        XCTAssertEqual(dismissCount, 1)
    }

    // Player idle dismiss (Etan, 18 Dec 2026): a finished read the pointer rests on still closes after
    // `idleDismissAfter` with no interaction. `ManualIdleClock` is the idle clock; the ticker is the poll.
    @MainActor
    private final class ManualIdleClock {
        private(set) var instant = ContinuousClock.now
        func advance(_ duration: Duration) { instant += duration }
        var now: RetainedReadbackDismissalCoordinator.Now { { [unowned self] in instant } }
    }

    @MainActor
    private func makeIdleCoordinator(
        ticker: ManualTicker, clock: ManualIdleClock
    ) -> RetainedReadbackDismissalCoordinator {
        RetainedReadbackDismissalCoordinator(delay: .milliseconds(800), sleep: ticker.sleep, now: clock.now)
    }

    @MainActor
    private func finishedReadState() -> VoiceState {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in }
        )
        state.isConnected = true
        state.sendCommand = { _ in }
        state.handleEvent(["type": "state", "state": "speaking", "text": "Finished proof read"])
        state.handleEvent(["type": "state", "state": "idle", "source": "playback"])
        XCTAssertTrue(state.isTeleprompterReadback)
        return state
    }

    func testFinishedReadIdleLimitIsTwoMinutes() {
        XCTAssertEqual(VoiceBarRetainedReadbackPolicy.idleDismissAfter, .seconds(120))
    }

    @MainActor
    func testFinishedReadUnderARestingPointerClosesAfterTheIdleLimit() async {
        let ticker = ManualTicker()
        let clock = ManualIdleClock()
        let state = finishedReadState()
        let coordinator = makeIdleCoordinator(ticker: ticker, clock: clock)

        coordinator.synchronize(isReadback: state.isTeleprompterReadback, isPointerInsideVisibleSurface: { true }) {
            state.dismissRetainedTeleprompter()
        }
        clock.advance(.seconds(119))
        await ticker.tick()
        XCTAssertTrue(state.isTeleprompterReadback, "one second short of the limit it stays")

        clock.advance(.seconds(1))
        await ticker.tick(until: { !state.isTeleprompterReadback })
        XCTAssertFalse(state.isTeleprompterReadback, "a resting pointer is not interaction")
        XCTAssertNil(state.teleprompterText)
    }

    @MainActor
    func testInteractionWithAFinishedReadRestartsTheIdleLimit() async {
        let ticker = ManualTicker()
        let clock = ManualIdleClock()
        var dismissCount = 0
        let coordinator = makeIdleCoordinator(ticker: ticker, clock: clock)

        coordinator.synchronize(isReadback: true, isPointerInsideVisibleSurface: { true }) { dismissCount += 1 }
        clock.advance(.seconds(100))
        await ticker.tick()
        coordinator.noteInteraction() // hover movement, a seek or word click, a scroll or a key press
        clock.advance(.seconds(100))
        await ticker.tick()
        XCTAssertEqual(dismissCount, 0, "200 s after it finished, but 100 s after the last interaction")

        clock.advance(.seconds(20))
        await ticker.tick(until: { dismissCount == 1 })
        XCTAssertEqual(dismissCount, 1)
    }

    @MainActor
    func testANewReadOrAskCancelsTheFinishedReadTimer() async {
        let ticker = ManualTicker()
        let clock = ManualIdleClock()
        var dismissCount = 0
        let coordinator = makeIdleCoordinator(ticker: ticker, clock: clock)

        coordinator.synchronize(isReadback: true, isPointerInsideVisibleSurface: { true }) { dismissCount += 1 }
        await ticker.waitForPendingSleep()
        // A new read (speaking) or an Ask (recording) ends the readback: the app synchronizes with false.
        coordinator.synchronize(isReadback: false, isPointerInsideVisibleSurface: { true }) { dismissCount += 1 }
        clock.advance(.seconds(600))

        // The next finished read starts its own full window, not the old one's remainder. One tick releases
        // the cancelled timer's last poll too: it must not dismiss the new read.
        coordinator.synchronize(isReadback: true, isPointerInsideVisibleSurface: { true }) { dismissCount += 1 }
        clock.advance(.seconds(119))
        await ticker.tick()
        XCTAssertEqual(dismissCount, 0, "600 s idle on the cancelled timer does not carry over")
        XCTAssertEqual(ticker.pendingSleepCount, 1, "only the new read's timer polls again")

        clock.advance(.seconds(1))
        await ticker.tick(until: { dismissCount == 1 })
        XCTAssertEqual(dismissCount, 1)
    }

    @MainActor
    func testAPausedReadIsNotFinishedAndNeverAutoCloses() async {
        let ticker = ManualTicker()
        let clock = ManualIdleClock()
        var dismissCount = 0
        let coordinator = makeIdleCoordinator(ticker: ticker, clock: clock)
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in }
        )
        state.isConnected = true
        state.sendCommand = { _ in }
        state.handleEvent([
            "type": "state", "state": "speaking", "text": "Paused read", "playback_id": "playback-9", "generation": 1,
        ])
        state.handleEvent([
            "type": "playback_state", "state": "paused", "playback_id": "playback-9", "generation": 2,
            "offset_ms": 1500, "chunk_offset_ms": 1500,
        ])
        XCTAssertTrue(state.isPlaybackPaused)
        XCTAssertFalse(state.isTeleprompterReadback, "a paused read is not finished")

        coordinator.synchronize(isReadback: state.isTeleprompterReadback, isPointerInsideVisibleSurface: { false }) {
            dismissCount += 1
        }
        clock.advance(.seconds(3600))
        XCTAssertEqual(ticker.pendingSleepCount, 0, "no timer runs for a paused read")
        XCTAssertEqual(dismissCount, 0)
        XCTAssertTrue(state.isPlaybackPaused)
    }

    /// Codex r1 #1: the context menu path returns before the post-dispatch observer. A right-click at 119 s
    /// must still restart the window, and it must count before the (blocking) menu tracks.
    @MainActor
    func testRightClickOnAFinishedReadRestartsTheIdleLimitBeforeTheMenuTracks() async throws {
        let ticker = ManualTicker()
        let clock = ManualIdleClock()
        var dismissCount = 0
        let coordinator = makeIdleCoordinator(ticker: ticker, clock: clock)
        let panel = FloatingPillPanel(content: NSView(frame: NSRect(x: 0, y: 0, width: 200, height: 40)))
        let menu = NSMenu(title: "stub")
        var interactions = 0
        var interactionsWhenPresented: [Int] = []
        panel.contextMenuProvider = { menu }
        panel.contextMenuHitTestProvider = { _ in true }
        panel.contextMenuPresenter = { presented, _, _ in
            XCTAssertTrue(presented === menu)
            interactionsWhenPresented.append(interactions)
        }
        panel.onUserInteraction = {
            interactions += 1
            coordinator.noteInteraction()
        }

        coordinator.synchronize(isReadback: true, isPointerInsideVisibleSurface: { true }) { dismissCount += 1 }
        clock.advance(.seconds(119))
        await ticker.tick()
        let rightClick = try XCTUnwrap(NSEvent.mouseEvent(
            with: .rightMouseDown, location: NSPoint(x: 10, y: 10), modifierFlags: [], timestamp: 0,
            windowNumber: panel.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1
        ))
        panel.sendEvent(rightClick)
        XCTAssertEqual(interactionsWhenPresented, [1], "counted once, before the menu tracks")

        clock.advance(.seconds(2))
        await ticker.tick()
        XCTAssertEqual(dismissCount, 0, "121 s after it finished, 2 s after the right-click")
        clock.advance(.seconds(118))
        await ticker.tick(until: { dismissCount == 1 })
        XCTAssertEqual(dismissCount, 1)
    }

    /// Codex r1 #2: the idle limit closes the read while the pointer is still on the core. The host must
    /// forget that hover, so the next movement there reopens the launcher; the read stays closed.
    @MainActor
    func testIdleDismissUnderARestingPointerLetsTheNextCoreMovementReopenTheLauncher() async {
        let ticker = ManualTicker()
        let clock = ManualIdleClock()
        let state = finishedReadState()
        state.idleCollapseDelay = 3600
        let host = PillHostingView(rootView: EmptyView())
        host.hoverExpansionHitTestProvider = { _ in true }
        host.onHoverChanged = { state.setHoveringFromDebouncedPointer($0) }
        let core = NSPoint(x: 10, y: 10)
        host.updateHover(at: core)
        XCTAssertTrue(state.isHovering)
        let coordinator = makeIdleCoordinator(ticker: ticker, clock: clock)

        coordinator.synchronize(
            isReadback: state.isTeleprompterReadback,
            isPointerInsideVisibleSurface: { true },
            beforeIdleDismiss: { host.resetHover() }
        ) {
            state.setHovering(false)
            state.dismissRetainedTeleprompter()
        }
        clock.advance(.seconds(120))
        await ticker.tick(until: { !state.isTeleprompterReadback })
        XCTAssertFalse(state.isTeleprompterReadback)

        state.isCollapsed = true // the idle collapse after the read closed
        host.updateHover(at: core)
        XCTAssertTrue(state.isHovering, "the next in-core movement is hover again")
        XCTAssertFalse(state.isCollapsed, "the launcher reopens")
        XCTAssertNil(state.teleprompterText, "the closed read is not restored")
    }

    func testAppForgetsHostHoverOnlyWhenTheIdleLimitClosesTheRead() throws {
        let source = try voiceBarAppSource()
        let start = try XCTUnwrap(source.range(of: "private func synchronizeRetainedReadbackLifecycle()"))
        let body = source[start.upperBound...].prefix(700)
        XCTAssertTrue(body.contains("beforeIdleDismiss: { [weak self] in"))
        XCTAssertTrue(body.contains("self?.panelHoverReset?()"))
        XCTAssertTrue(source.contains("hosting?.resetHover()"))
    }

    func testPanelInteractionEventsFeedTheFinishedReadIdleClock() throws {
        for type: NSEvent.EventType in [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown] {
            XCTAssertTrue(FloatingPillPanel.isUserInteraction(type), "\(type.rawValue)")
        }
        for type: NSEvent.EventType in [.mouseMoved, .leftMouseUp, .keyUp, .flagsChanged] {
            XCTAssertFalse(FloatingPillPanel.isUserInteraction(type), "\(type.rawValue)")
        }
        let source = try voiceBarAppSource()
        XCTAssertTrue(source.contains("pill.onUserInteraction = {"))
        XCTAssertTrue(source.contains("self?.noteRetainedReadbackHover(at: point)"))
        let hover = try XCTUnwrap(source.range(of: "private func noteRetainedReadbackHover(at localPoint: NSPoint)"))
        let body = source[hover.upperBound...].prefix(400)
        XCTAssertTrue(body.contains("currentPanelLayout().containsVisibleSurface(localPoint)"),
                      "only movement over the player counts as hover")
    }

    func testReadbackPointerCheckRejectsScreenPointOutsidePanelBeforeConversion() {
        var didConvert = false

        let isInside = RetainedReadbackPointerPolicy.isInsideVisibleSurface(
            screenPoint: CGPoint(x: 900, y: 700),
            panelFrame: CGRect(x: 100, y: 100, width: 500, height: 200),
            convertFromScreen: { point in
                didConvert = true
                return point
            },
            containsLocalPoint: { _ in true }
        )

        XCTAssertFalse(isInside)
        XCTAssertFalse(didConvert)
    }

    func testReadbackPointerCheckConvertsAndChecksPointInsidePanelFrame() {
        let isInside = RetainedReadbackPointerPolicy.isInsideVisibleSurface(
            screenPoint: CGPoint(x: 320, y: 180),
            panelFrame: CGRect(x: 100, y: 100, width: 500, height: 200),
            convertFromScreen: { _ in CGPoint(x: 220, y: 80) },
            containsLocalPoint: { $0 == CGPoint(x: 220, y: 80) }
        )

        XCTAssertTrue(isInside)
    }

    func testVoiceModeChangesSynchronizeRetainedReadbackLifecycle() throws {
        let source = try voiceBarAppSource()

        XCTAssertTrue(source.contains("private func synchronizeRetainedReadbackLifecycle()"))
        XCTAssertTrue(source.contains("retainedReadbackDismissalCoordinator.synchronize("))
        XCTAssertTrue(source.contains("isPointerInsideVisibleNotchSurface"))
        XCTAssertTrue(source.contains("voiceState.dismissRetainedTeleprompter()"))

        let modeHandler = try XCTUnwrap(source.range(of: "private func handleVoiceModeChange"))
        let synchronizeCall = try XCTUnwrap(
            source.range(
                of: "synchronizeRetainedReadbackLifecycle()",
                range: modeHandler.lowerBound ..< source.endIndex
            )
        )
        let switchRange = try XCTUnwrap(
            source.range(
                of: "switch mode",
                range: modeHandler.lowerBound ..< source.endIndex
            )
        )
        XCTAssertLessThan(synchronizeCall.lowerBound, switchRange.lowerBound)
    }

    func testInitialVisibleIdleStartsItsCollapseCountdownAfterPanelInstallation() throws {
        let source = try voiceBarAppSource()
        let panelInstalled = try XCTUnwrap(source.range(of: "panel = pill"))
        let countdown = try XCTUnwrap(
            source.range(
                of: "voiceState.beginIdleCollapseCountdown()",
                range: panelInstalled.upperBound ..< source.endIndex
            )
        )

        XCTAssertGreaterThan(countdown.lowerBound, panelInstalled.lowerBound)
    }

    func testProductHoverUsesSeparateExpansionAndRetentionGeometry() throws {
        let appSource = try voiceBarAppSource()
        let barSource = try voiceBarUISource(named: "BarView.swift")
        let panelSource = try voiceBarUISource(named: "FloatingPanel.swift")

        XCTAssertTrue(appSource.contains("hosting.hoverExpansionHitTestProvider"))
        XCTAssertTrue(appSource.contains("containsHoverExpansion(point)"))
        XCTAssertTrue(appSource.contains("hosting.hoverRetentionHitTestProvider"))
        XCTAssertTrue(appSource.contains("containsHoverRetention(point)"))
        // NOTCH2: the click providers go through the animation-aware hit gate.
        XCTAssertTrue(appSource.contains("containsInteractiveContent(point, now: Self.hitGateClock())"))
        XCTAssertTrue(appSource.contains("containsVisibleSurface(point, now: Self.hitGateClock())"))
        XCTAssertFalse(appSource.contains("containsActiveContent("))
        XCTAssertTrue(appSource.contains("hosting.onHoverChanged"))
        XCTAssertTrue(appSource.contains("voiceState.setHoveringFromDebouncedPointer(hovering)"))
        XCTAssertTrue(barSource.contains("guard !includesPanelOutsets else { return }"))
        XCTAssertTrue(panelSource.contains("VoiceBarHoverHysteresis"))
        XCTAssertTrue(panelSource.contains("acceptsMouseMovedEvents = true"))
        XCTAssertTrue(panelSource.contains(".nonactivatingPanel"))
        XCTAssertFalse(
            panelSource.split(separator: "\n").contains { line in
                let code = line.trimmingCharacters(in: .whitespaces)
                return !code.hasPrefix("//") && code.contains("makeKey(")
            }
        )
    }

    func testIsolatedContextMenuProbeChecksEveryAppKitDeliveryGate() throws {
        let source = try voiceBarAppSource()
        let methodStart = try XCTUnwrap(
            source.range(of: "private func runIsolatedContextMenuProbe")
        )
        let methodEnd = try XCTUnwrap(
            source.range(
                of: "private func snoozeForOneHour()",
                range: methodStart.upperBound ..< source.endIndex
            )
        )
        let method = source[methodStart.lowerBound ..< methodEnd.lowerBound]

        XCTAssertTrue(method.contains("applyPanelMouseEventPassthrough("))
        XCTAssertTrue(method.contains("panel.ignoresMouseEvents"))
        XCTAssertTrue(method.contains("contentView.hitTest(renderedCore)"))
        XCTAssertTrue(method.contains("contentView.hitTest(transparentMargin)"))
        XCTAssertTrue(method.contains("panel.shouldHandleContextMenu(at: renderedCore)"))
        XCTAssertTrue(method.contains("window_event_gate=passed"))
    }

    func testIsolatedVerticalHitProbeUsesRealMouseMovementAndTopEdgeClicks() throws {
        let source = try voiceBarAppSource()
        let methodStart = try XCTUnwrap(
            source.range(of: "private func runIsolatedVerticalHitProbe")
        )
        let methodEnd = try XCTUnwrap(
            source.range(
                of: "private func snoozeForOneHour()",
                range: methodStart.upperBound ..< source.endIndex
            )
        )
        let method = source[methodStart.lowerBound ..< methodEnd.lowerBound]

        XCTAssertTrue(method.contains("hosting.mouseMoved(with:"))
        XCTAssertTrue(method.contains("synchronizePanelMouseEventPassthrough("))
        XCTAssertTrue(method.contains("isIsolatedCapture: false"))
        XCTAssertTrue(method.contains("panel.ignoresMouseEvents"))
        XCTAssertTrue(method.contains("panel.sendEvent(downEvent)"))
        XCTAssertTrue(method.contains("panel.sendEvent(upEvent)"))
        XCTAssertTrue(method.contains("surface_vertical_boundary=passed"))
        XCTAssertTrue(method.contains("recording_control_top_clicks=3"))
    }

    func testFlatDisplayUsesCenteredVirtualNotchInsteadOfSavedPillPlacement() throws {
        let source = try voiceBarAppSource()

        XCTAssertTrue(source.contains("visibleFrame: screen.visibleFrame"))
        XCTAssertTrue(source.contains("virtualNotchIdleCoreHeight:"))
        XCTAssertFalse(source.contains("screenGeometry?.kind == .flatDisplayFallback"))

        let applyStart = try XCTUnwrap(source.range(of: "private func applyPanelLayout(animated:"))
        let applyEnd = try XCTUnwrap(
            source.range(
                of: "private func commitNotchContentThenApplyPanelLayout",
                range: applyStart.upperBound ..< source.endIndex
            )
        )
        let applyMethod = source[applyStart.lowerBound ..< applyEnd.lowerBound]
        XCTAssertEqual(applyMethod.components(separatedBy: "windowFrame(anchoredTo:").count - 1, 1)
        XCTAssertFalse(applyMethod.contains("PillResizePlan.makeAnchored"))

        let positionStart = try XCTUnwrap(source.range(of: "private func positionPanel("))
        let positionEnd = try XCTUnwrap(
            source.range(
                of: "private static func screenContainingMouse",
                range: positionStart.upperBound ..< source.endIndex
            )
        )
        let positionMethod = source[positionStart.lowerBound ..< positionEnd.lowerBound]
        XCTAssertEqual(positionMethod.components(separatedBy: "windowFrame(anchoredTo:").count - 1, 1)
        XCTAssertFalse(positionMethod.contains("panel.positionOnScreen"))
    }

    func testScreenParameterChangesReResolveTargetScreenBeforeLayout() throws {
        let source = try voiceBarAppSource()
        let observerStart = try XCTUnwrap(
            source.range(of: "forName: NSApplication.didChangeScreenParametersNotification")
        )
        let observerEnd = try XCTUnwrap(
            source.range(of: "func applicationWillTerminate", range: observerStart.upperBound ..< source.endIndex)
        )
        let observer = source[observerStart.lowerBound ..< observerEnd.lowerBound]
        let reapplyStart = try XCTUnwrap(source.range(of: "private func reapplyAnchoredPanelPosition()"))
        let reapplyEnd = try XCTUnwrap(
            source.range(of: "// MARK: - Drag persistence", range: reapplyStart.upperBound ..< source.endIndex)
        )
        let reapply = source[reapplyStart.lowerBound ..< reapplyEnd.lowerBound]

        XCTAssertTrue(observer.contains("reapplyAnchoredPanelPosition()"))
        XCTAssertTrue(reapply.contains("positionPanel(panel, on:"))
    }

    func testPhysicalAndVirtualNotchesAreBothFixedAnchors() throws {
        let source = try voiceBarAppSource()
        let methodStart = try XCTUnwrap(source.range(of: "private func configurePanelDragging("))
        let methodEnd = try XCTUnwrap(
            source.range(of: "private func logDiagnostic", range: methodStart.upperBound ..< source.endIndex)
        )
        let method = source[methodStart.lowerBound ..< methodEnd.lowerBound]

        XCTAssertTrue(method.contains("panel.configureNotchDragging(screenKind: screenGeometry.kind"))
        XCTAssertTrue(method.contains("allowsFreeDrag: anchorMode.allowsFreeDrag, mode: voiceState.mode"))
    }

    func testPointerAwareCoordinatorIsTheOnlyRetainedReadbackDismissalOwner() throws {
        let appSource = try voiceBarAppSource()
        let barSource = try voiceBarUISource(named: "BarView.swift")
        let modelSource = try voiceBarUISource(named: "VoiceBarNotchPresentationModel.swift")
        let coordinatorSource = try voiceBarSource(named: "RetainedReadbackDismissalCoordinator.swift")

        XCTAssertTrue(appSource.contains("retainedReadbackDismissalCoordinator.synchronize("))
        XCTAssertTrue(appSource.contains("voiceState.dismissRetainedTeleprompter()"))
        XCTAssertFalse(barSource.contains("presentationModel?.updateRetainedReadback"))
        XCTAssertFalse(modelSource.contains("updateRetainedReadback("))
        XCTAssertTrue(coordinatorSource.contains("deinit"))
        XCTAssertTrue(coordinatorSource.contains("dismissalTask?.cancel()"))
    }

    func testReadbackWatchdogClearsStaleHoverBeforeDismissing() throws {
        let source = try voiceBarAppSource()
        let synchronizeStart = try XCTUnwrap(
            source.range(of: "private func synchronizeRetainedReadbackLifecycle()")
        )
        let synchronizeEnd = try XCTUnwrap(
            source.range(
                of: "private var isPointerInsideVisibleNotchSurface",
                range: synchronizeStart.upperBound ..< source.endIndex
            )
        )
        let bodyRange = synchronizeStart.lowerBound ..< synchronizeEnd.lowerBound
        let clearHover = try XCTUnwrap(
            source.range(of: "voiceState.setHovering(false)", range: bodyRange)
        )
        let dismiss = try XCTUnwrap(
            source.range(of: "voiceState.dismissRetainedTeleprompter()", range: bodyRange)
        )

        XCTAssertLessThan(clearHover.lowerBound, dismiss.lowerBound)
    }

    func testEveryPanelLayoutInvalidatesThenRecertifiesBackingScale() throws {
        let source = try voiceBarAppSource()
        let layoutStart = try XCTUnwrap(
            source.range(of: "private func applyPanelLayout(animated: Bool)")
        )
        let firstRenderStart = try XCTUnwrap(
            source.range(
                of: "private func completePanelFirstRender",
                range: layoutStart.upperBound ..< source.endIndex
            )
        )
        let layoutBody = source[layoutStart.lowerBound ..< firstRenderStart.lowerBound]

        XCTAssertTrue(
            layoutBody.contains("schedulePanelBackingScaleRecertification(reason: \"layout_changed\")"),
            "every mode/layout render must replace the initial scale receipt"
        )

        let scheduleStart = try XCTUnwrap(
            source.range(of: "private func schedulePanelBackingScaleRecertification")
        )
        let scheduler = source[scheduleStart.lowerBound...]
        let invalidation = try XCTUnwrap(
            scheduler.range(of: "writeFirstRenderScaleReceipt(ready: false")
        )
        let nextLayoutTurn = try XCTUnwrap(
            scheduler.range(of: "DispatchQueue.main.async", range: invalidation.upperBound ..< scheduler.endIndex)
        )
        let recertification = try XCTUnwrap(
            scheduler.range(
                of: "completePanelBackingScaleRecertification(",
                range: nextLayoutTurn.upperBound ..< scheduler.endIndex
            )
        )

        XCTAssertLessThan(invalidation.lowerBound, nextLayoutTurn.lowerBound)
        XCTAssertLessThan(nextLayoutTurn.lowerBound, recertification.lowerBound)
    }

    func testScreenAndBackingScaleChangesInvalidateThenRecertifyReceipt() throws {
        let source = try voiceBarAppSource()
        let backingStart = try XCTUnwrap(
            source.range(of: "func windowDidChangeBackingProperties")
        )
        let screenStart = try XCTUnwrap(
            source.range(
                of: "func windowDidChangeScreen",
                range: backingStart.upperBound ..< source.endIndex
            )
        )
        let nextFunction = try XCTUnwrap(
            source.range(
                of: "private func currentPanelLayout",
                range: screenStart.upperBound ..< source.endIndex
            )
        )
        let backingBody = source[backingStart.lowerBound ..< screenStart.lowerBound]
        let screenBody = source[screenStart.lowerBound ..< nextFunction.lowerBound]

        XCTAssertTrue(
            backingBody.contains(
                "schedulePanelBackingScaleRecertification(reason: \"backing_properties_changed\")"
            ),
            "backing-scale changes must invalidate the prior display receipt before recertifying"
        )
        XCTAssertTrue(
            screenBody.contains(
                "schedulePanelBackingScaleRecertification(reason: \"screen_changed\")"
            ),
            "screen changes must invalidate the prior display receipt before recertifying"
        )
    }

    func testPlaybackEdgeAndVisibilityGuardsAreWiredIntoTheApp() throws {
        let source = try voiceBarAppSource()
        for call in ["NotchPanelVisibility.selfHeal(panel", "NotchPanelVisibility.finishHandoffCollapse(",
                     "NotchPanelVisibility.diagnosticFields(panel)"] {
            XCTAssertTrue(source.contains(call), "Missing production call: \(call)")
        }
        XCTAssertTrue(source.contains(".stagesContentBeforeGlass(from: previousVoiceMode, to: mode)"))
        XCTAssertTrue(source.contains("await Task.yield()"))
        XCTAssertTrue(source.contains("contentView?.displayIfNeeded()"))
        XCTAssertTrue(source.contains("VoiceBarNotchPlaybackEdgeCommitPolicy.glassRemovalDelay"))
        XCTAssertTrue(source.contains("playbackEdgeLayoutTask?.cancel()"))
    }

    /// #161 review: `onOpenHistory` defaulted to a no-op, so a caller could silently drop "Open History…".
    func testNotchOpenHistoryIsRequiredAndOpensSettingsOnHistory() throws {
        let barView = try String(
            contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().appendingPathComponent("Sources/VoiceBarUI/BarView.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(barView.contains("onOpenHistory: @escaping () -> Void,"))
        XCTAssertFalse(barView.contains("onOpenHistory: @escaping () -> Void = {}"))
        XCTAssertTrue(try voiceBarAppSource().contains(
            "onOpenHistory: { [weak self] in self?.openSettingsWindow(tab: .history) }"
        ))
    }

    private func voiceBarAppSource() throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let sourceURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBar")
            .appendingPathComponent("VoiceBarApp.swift")
        return try String(contentsOf: sourceURL)
    }

    private func voiceBarSource(named name: String) throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try String(
            contentsOf: repoRoot
                .appendingPathComponent("flow-bar")
                .appendingPathComponent("Sources")
                .appendingPathComponent("VoiceBar")
                .appendingPathComponent(name),
            encoding: .utf8
        )
    }

    private func voiceBarUISource(named name: String) throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try String(
            contentsOf: repoRoot
                .appendingPathComponent("flow-bar")
                .appendingPathComponent("Sources")
                .appendingPathComponent("VoiceBarUI")
                .appendingPathComponent(name),
            encoding: .utf8
        )
    }
}
