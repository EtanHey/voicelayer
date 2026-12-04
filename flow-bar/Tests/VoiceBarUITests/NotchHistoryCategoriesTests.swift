import AppKit
import OffscreenTestSupport
import QuartzCore
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// Candidate-6 QA N19/N20: provide all three history categories and horizontal navigation.
///
/// The real BarView in the real panel, offscreen, with fixtures in all three categories. Two-finger swipes are real
/// phased scroll-wheel events sent through the app (nothing is posted to the system); what is on screen is read from
/// the accessibility tree, where only the category shown is exposed.
@MainActor
final class NotchHistoryCategoriesTests: XCTestCase {
    private var windows: [NSWindow] = []
    private var restoreAccessibility: (() -> Void)?

    override func setUp() {
        super.setUp()
        MainActor.assumeIsolated {
            // Offscreen SwiftUI builds its accessibility tree only for an AX client (NotchThresholdMotionTests' pattern).
            let app = NSApplication.shared
            let setter = NSSelectorFromString("setAccessibilityEnhancedUserInterface:")
            guard app.responds(to: setter) else { return }
            let was = app.value(forKey: "accessibilityEnhancedUserInterface") as? Bool ?? false
            typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
            let set = unsafeBitCast(app.method(for: setter), to: Setter.self)
            set(app, setter, true)
            restoreAccessibility = { set(app, setter, was) }
        }
    }

    override func tearDown() {
        MainActor.assumeIsolated {
            restoreAccessibility?()
            restoreAccessibility = nil
            for window in windows {
                window.isReleasedWhenClosed = false
                window.orderOut(nil)
                window.close()
            }
            windows.removeAll()
        }
        super.tearDown()
    }

    // MARK: Axis and settle rules (pure)

    func testASidewaysGestureIsPickedOnceAndAVerticalOneNeverMovesTheLists() {
        var axis = NotchHistoryCategoryPager()
        axis.begin()
        XCTAssertNil(axis.move(dx: -3, dy: 0), "inside the slop no axis is chosen")
        XCTAssertEqual(axis.move(dx: -60, dy: 4), -63, "the step that decides hands over the whole travel so far")
        XCTAssertEqual(axis.move(dx: -40, dy: 9), -40, "then every step as it comes, 1:1")
        XCTAssertTrue(axis.end(), "a sideways swipe is released")

        axis.begin()
        XCTAssertNil(axis.move(dx: 5, dy: -30), "a vertical gesture is the list's own scroll")
        XCTAssertNil(axis.move(dx: 300, dy: -5), "and stays vertical however far it then wanders sideways")
        XCTAssertFalse(axis.end(), "nothing to release")

        axis.begin()
        XCTAssertNil(axis.move(dx: -20, dy: 18), "a diagonal is not clearly sideways")
        XCTAssertFalse(axis.end())
    }

    /// The release rules are the pager's (docs/tab-swipe.md): position plus projected velocity, one tab per gesture, the
    /// ends stop. Scroll steps at 120 Hz over 416 pt pages, as `NotchTabGesture` feeds them.
    func testAShortSlowSwipeSpringsBackAFlickMovesOnAndTheEndsStop() {
        func swipe(from start: Int, steps: [CGFloat], pause: Double = 0) -> GlassTabPager {
            let pager = GlassTabPager(count: 3, selection: start)
            let gesture = NotchTabGesture()
            var time = 10.0
            gesture.begin(at: time)
            for dx in steps {
                time += 1.0 / 120
                _ = gesture.move(dx: dx, dy: 0, stride: 416, pager: pager, at: time)
            }
            gesture.release(pager: pager, at: time + pause)
            return pager
        }
        XCTAssertEqual(swipe(from: 0, steps: Array(repeating: -5, count: 30), pause: 0.2).selection, 0,
                       "150 pt (a third of a page), then a pause: back where it was")
        XCTAssertEqual(swipe(from: 0, steps: Array(repeating: -5, count: 50), pause: 0.2).selection, 1,
                       "past half a page, even slowly, it moves on")
        XCTAssertEqual(swipe(from: 0, steps: [-6, -12, -16, -20, -24]).selection, 1, "a short flick moves on")
        XCTAssertEqual(swipe(from: 0, steps: Array(repeating: -60, count: 20)).selection, 1,
                       "a hard, long flick moves one category only")
        XCTAssertEqual(swipe(from: 0, steps: Array(repeating: 20, count: 10)).selection, 0, "nothing before Dictations")
        XCTAssertEqual(swipe(from: 2, steps: Array(repeating: -20, count: 10)).selection, 2, "nothing after Narration")
        let edge = GlassTabPager(count: 3, selection: 0)
        let gesture = NotchTabGesture()
        gesture.begin(at: 0)
        _ = gesture.move(dx: 200, dy: 0, stride: 416, pager: edge, at: 0.01)
        XCTAssertLessThan(edge.progress, 0, "past the first category the lists still follow, resisted")
        XCTAssertGreaterThan(edge.progress, -200.0 / 416, "less than the fingers moved")
    }

    func testTheDefaultStoreNeverReadsTheRealArchiveInATestProcess() {
        XCTAssertFalse(NotchHistoryArchiveStore.readsRealArchive)
    }

    func testEveryCategoryHasAnEmptyStateWithoutDashes() {
        for scope in SettingsHistoryScope.allCases {
            let empty = NotchHistoryPresentation.emptyState(for: scope)
            XCTAssertFalse(empty.title.isEmpty)
            XCTAssertFalse(empty.detail.isEmpty)
            for text in [empty.title, empty.detail] {
                XCTAssertFalse(text.contains("—") || text.contains("--"), text)
            }
        }
    }

    // MARK: The real panel

    func testHistorySwipesBetweenDictationsAskAndSpeechAndReadsNothingWhileClosed() throws {
        let harness = makeHarness()
        XCTAssertEqual(harness.archive.readCount, 0, "a closed notch reads no archive")
        NotificationCenter.default.post(name: .voiceBarHistoryArchiveDidChange, object: nil)
        drain(0.5)
        XCTAssertEqual(harness.archive.readCount, 0, "an archive change with History closed reads nothing")
        XCTAssertEqual(harness.loads.count, 0)

        open(harness, .openHistory)
        wait { harness.archive.ask != nil }
        XCTAssertEqual(harness.archive.readCount, 1, "opening History loads Ask and Speech once")
        for scope in SettingsHistoryScope.allCases {
            XCTAssertTrue(identifiers(harness).contains(NotchHistoryPresentation.categoryIdentifier(scope)),
                          "the selector shows \(scope.title)")
        }
        XCTAssertEqual(shown(harness), [.recording])

        XCTAssertEqual(try swipe(harness, dx: -160, settlesOn: .ask), 8, "the list never sees a sideways swipe's eight moves")
        XCTAssertEqual(shown(harness), [.ask], "a swipe left shows Ask")
        XCTAssertTrue(labels(harness).contains { $0.contains("Asked “Synthetic question 1?”") },
                      "an Ask row carries its question")
        try swipe(harness, dx: -160, settlesOn: .speech)
        XCTAssertEqual(shown(harness), [.speech], "and again shows Speech")
        try swipe(harness, dx: -160)
        XCTAssertEqual(shown(harness), [.speech], "Speech is the last category")

        // Vertical scrolling inside a category is the list's own, even when it drifts sideways.
        XCTAssertEqual(try swipe(harness, dx: 12, dy: -240), 0, "the list's scroll view gets every event of a vertical scroll")
        XCTAssertEqual(shown(harness), [.speech], "a vertical scroll never switches category")
        XCTAssertEqual(try swipe(harness, dx: 60, dy: -55), 0, "a diagonal one too")
        XCTAssertEqual(shown(harness), [.speech])
        // A plain mouse wheel (no gesture phases) is never the monitor's either.
        XCTAssertEqual(try swipe(harness, dx: 0, dy: -240, phased: false), 0)
        XCTAssertEqual(shown(harness), [.speech])

        try swipe(harness, dx: 160, settlesOn: .ask)
        XCTAssertEqual(shown(harness), [.ask], "a swipe right goes back")
        try swipe(harness, dx: 160, settlesOn: .recording)
        XCTAssertEqual(shown(harness), [.recording])
        XCTAssertEqual(harness.archive.readCount, 1, "swiping reads nothing more")

        harness.surface.send(.dismiss(.toggle))
        wait { !harness.model.isHistoryPanelOpen }
        drain(1.0)
        let closedReads = harness.archive.readCount
        NotificationCenter.default.post(name: .voiceBarHistoryArchiveDidChange, object: nil)
        drain(0.5)
        XCTAssertEqual(harness.archive.readCount, closedReads, "once History closes, archive changes read nothing")
    }

    func testTheSettingsDrawerHistoryTabHasTheSameCategories() throws {
        let harness = makeHarness()
        open(harness, .openSettings(.history))
        wait { harness.archive.speech != nil }
        XCTAssertEqual(shown(harness), [.recording])
        try swipe(harness, dx: -160, settlesOn: .ask)
        XCTAssertEqual(shown(harness), [.ask], "the History tab swipes too")

        // The selector is a control too: a click on Speech goes straight there.
        let speech = try XCTUnwrap(frame(identified: NotchHistoryPresentation.categoryIdentifier(.speech), harness))
        let point = harness.panel.convertPoint(fromScreen: NSPoint(x: speech.midX, y: speech.midY))
        try send(.leftMouseDown, at: point, to: harness.panel)
        try send(.leftMouseUp, at: point, to: harness.panel)
        drain(0.5)
        XCTAssertEqual(shown(harness), [.speech])

        // Left and Right step a category while the notch panel is the key window.
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        func key(_ code: UInt16) throws -> NSEvent {
            try XCTUnwrap(NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: harness.panel.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "",
                isARepeat: false, keyCode: code
            ))
        }
        XCTAssertTrue(harness.panel.makeFirstResponder(monitor))
        XCTAssertFalse(monitor.routeKey(try key(123), isKeyWindow: false),
                       "the arrows are not the notch's while another window has the keys")
        XCTAssertEqual(shown(harness), [.speech])
        XCTAssertTrue(monitor.routeKey(try key(123), isKeyWindow: true))
        drain(0.5)
        XCTAssertEqual(shown(harness), [.ask], "Left goes back one category")
        XCTAssertTrue(monitor.routeKey(try key(124), isKeyWindow: true))
        drain(0.5)
        XCTAssertEqual(shown(harness), [.speech], "Right goes forward")
        XCTAssertFalse(monitor.routeKey(try key(125), isKeyWindow: true), "Down stays the list's")
    }

    func testAnEmptyCategoryShowsItsEmptyRow() throws {
        let harness = makeHarness(askCount: 0)
        open(harness, .openHistory)
        wait { harness.archive.ask != nil }
        try swipe(harness, dx: -160, settlesOn: .ask)
        XCTAssertTrue(identifiers(harness).contains(NotchHistoryPresentation.emptyRowIdentifier))
        XCTAssertTrue(labels(harness).contains { $0.contains(NotchHistoryPresentation.emptyState(for: .ask).title) })
    }

    /// L99: a row click opens that row's text and actions inside the notch, in its own category, and Back returns to
    /// the list. Before, it closed the drawer and opened the History window (`opens` recorded it).
    func testL99RowsOpenTheirDetailInsideTheNotch() throws {
        for surface in [NotchSurfaceEvent.openHistory, .openSettings(.history)] {
            for scope in [SettingsHistoryScope.recording, .ask, .speech] {
                let harness = makeHarness()
                open(harness, surface)
                wait { harness.archive.speech != nil }
                if scope != .recording { try swipe(harness, dx: -160, settlesOn: .ask) }
                if scope == .speech { try swipe(harness, dx: -160, settlesOn: .speech) }
                try click("history-row-2", harness)
                wait { identifiers(harness).contains(NotchHistoryDetailView.identifier) }
                let context = "\(surface) \(scope)"
                XCTAssertTrue(identifiers(harness).contains(NotchHistoryDetailView.identifier), context)
                let text = tree(harness).first { $0.id == NotchHistoryDetailView.textIdentifier }?.label
                XCTAssertEqual(text, "\(Self.marker[scope]!) 2.", "the opened row shows its own whole text: \(context)")
                XCTAssertEqual(harness.opens.values, [], "no History window: \(context)")
                XCTAssertTrue(harness.model.isHistoryPanelOpen, "the drawer stays open: \(context)")
                XCTAssertEqual(harness.archive.selectedScope, scope, context)
                let expected: [NotchHistoryDetail.Action] = switch scope {
                case .recording: [.play, .copy, .paste, .retranscribe, .reveal]
                case .ask: [.copy, .paste]
                case .speech: [.copy]
                }
                for action in NotchHistoryDetail.Action.allCases {
                    XCTAssertEqual(identifiers(harness).contains(NotchHistoryDetailView.actionIdentifier(action)),
                                   expected.contains(action), "\(action) on \(context)")
                }

                try click(NotchHistoryDetailView.backIdentifier, harness)
                wait { !identifiers(harness).contains(NotchHistoryDetailView.identifier) }
                XCTAssertFalse(identifiers(harness).contains(NotchHistoryDetailView.identifier), "Back: \(context)")
                XCTAssertTrue(identifiers(harness).contains("history-row-2"), "the list returns: \(context)")
            }
        }
    }

    /// L99: an opened row's buttons make the rows' own calls (Copy) and the Finder call, never a window.
    func testL99OpenedDictationActionsCallThrough() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        try click("history-row-1", harness)
        wait { identifiers(harness).contains(NotchHistoryDetailView.identifier) }
        try click(NotchHistoryDetailView.actionIdentifier(.copy), harness)
        drain(0.2)
        // The notch never takes focus from the app the user is in (Paste goes there).
        XCTAssertFalse(harness.panel.isKeyWindow, "the opened row must not make the notch key")
        XCTAssertFalse(NSApp.isActive, "the opened row must not activate VoiceBar")
        XCTAssertEqual(harness.copied.values, ["\(Self.marker[.recording]!) 1."])
        XCTAssertTrue(labels(harness).contains("Copied"), "the Copy button confirms in place")
        XCTAssertEqual(harness.opens.values, [])
    }

    func testRowOpenAndPasteMouseDownKeepHistoryPanelNonKey() throws {
        for surface in [NotchSurfaceEvent.openHistory, .openSettings(.history)] {
            for scope in [SettingsHistoryScope.recording, .ask] {
                let harness = makeHarness()
                open(harness, surface)
                wait { harness.archive.ask != nil }
                if scope == .ask { try swipe(harness, dx: -160, settlesOn: .ask) }
                func assertFocus(_ step: String) {
                    XCTAssertTrue(harness.panel.styleMask.contains(.nonactivatingPanel), step)
                    XCTAssertFalse(harness.panel.isKeyWindow, step)
                    XCTAssertFalse(NSApp.isActive, step)
                }

                try click("history-row-1", harness, afterMouseDown: {
                    assertFocus("Row-open mouse-down: \(surface), \(scope)")
                })
                XCTAssertTrue(identifiers(harness).contains(NotchHistoryDetailView.identifier))
                assertFocus("Row opened: \(surface), \(scope)")
                try click(NotchHistoryDetailView.actionIdentifier(.paste), harness, afterMouseDown: {
                    assertFocus("Paste mouse-down: \(surface), \(scope)")
                    XCTAssertEqual(harness.pasted.values, [])
                })
                XCTAssertEqual(harness.pasted.values, ["\(Self.marker[scope]!) 1."])
                assertFocus("Paste released: \(surface), \(scope)")
            }
        }
    }

    func testBackKeepsTheListAtTheOpenedRowsScrollOffset() throws {
        for surface in [NotchSurfaceEvent.openHistory, .openSettings(.history)] {
            let harness = makeHarness()
            open(harness, surface)
            let list = try XCTUnwrap(scrollView(harness, at: try XCTUnwrap(listPoint(harness))))
            let visibleHeight = list.contentView.bounds.height
            let targetOffset = NotchHistoryMorph.rowHeight * 10
            XCTAssertGreaterThan(targetOffset, visibleHeight)
            list.contentView.scroll(to: NSPoint(x: 0, y: targetOffset))
            list.reflectScrolledClipView(list.contentView)
            drain(0.4)
            let offset = list.contentView.bounds.minY
            XCTAssertGreaterThan(offset, visibleHeight)
            let row = try XCTUnwrap(frame(identified: "history-row-12", harness))
            let rowPoint = harness.panel.convertPoint(fromScreen: NSPoint(x: row.midX, y: row.midY))
            XCTAssertTrue(list.convert(list.bounds, to: nil).contains(rowPoint))
            try click("history-row-12", harness)
            XCTAssertTrue(labels(harness).contains("\(Self.marker[.recording]!) 12."))

            try click(NotchHistoryDetailView.backIdentifier, harness)
            XCTAssertFalse(identifiers(harness).contains(NotchHistoryDetailView.identifier))
            let restored = try XCTUnwrap(scrollView(harness, at: rowPoint))
            XCTAssertEqual(restored.contentView.bounds.minY, offset, accuracy: 1)
            let restoredRow = try XCTUnwrap(frame(identified: "history-row-12", harness))
            XCTAssertEqual(restoredRow.midY, row.midY, accuracy: 1)
        }
    }

    func testFailedPlayShowsTheInjectedPlayersError() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        var starts: [URL] = []
        let player = SettingsAudioPlayback(start: { starts.append($0); return false }, stop: {})
        let harness = makeHarness(firstRecording: url, playback: player)
        open(harness, .openHistory)
        try click("history-row-1", harness)
        try click(NotchHistoryDetailView.actionIdentifier(.play), harness)
        XCTAssertEqual(starts, [url])
        let message = try XCTUnwrap(player.failureMessage)
        XCTAssertTrue(tree(harness).contains { $0.label == message || $0.staticTextValue == message },
                      "The opened detail exposes the exact playback error")
    }

    func testBackStopsOnlyPlaybackStartedByTheOpenedDetail() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        var stops = 0
        let player = SettingsAudioPlayback(start: { _ in true }, stop: { stops += 1 })
        let harness = makeHarness(firstRecording: url, playback: player)
        open(harness, .openHistory)
        try click("history-row-1", harness)
        try click(NotchHistoryDetailView.actionIdentifier(.play), harness)
        XCTAssertEqual(player.playingURL, url)
        try click(NotchHistoryDetailView.backIdentifier, harness)
        XCTAssertEqual(stops, 1)
        XCTAssertNil(player.playingURL)

        player.toggle(url)
        try click("history-row-1", harness)
        try click(NotchHistoryDetailView.backIdentifier, harness)
        XCTAssertEqual(stops, 1, "Dismissing the notch detail leaves Settings playback running, even for the same URL")
        XCTAssertEqual(player.playingURL, url)
        player.stop()
    }

    /// L99: the opened row belongs to its category; switching category returns to the lists.
    func testL99CategoryChangeClosesTheOpenedRow() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        wait { harness.archive.speech != nil }
        try swipe(harness, dx: -160, settlesOn: .ask)
        try click("history-row-1", harness)
        wait { identifiers(harness).contains(NotchHistoryDetailView.identifier) }
        try click(NotchHistoryPresentation.categoryIdentifier(.speech), harness)
        wait { harness.archive.selectedScope == .speech }
        drain(0.3)
        XCTAssertFalse(identifiers(harness).contains(NotchHistoryDetailView.identifier))
        XCTAssertTrue(identifiers(harness).contains("history-row-1"))
    }

    /// L99 pictures for the PR: the drawer's list, then a dictation and an Ask opened in place, read back from the
    /// window server (native glass as composited). Synthetic rows only. Runs when VOICEBAR_W2_SHOTS=<directory>.
    func testWriteL99DetailShotsWhenRequested() throws {
        guard let directory = ProcessInfo.processInfo.environment["VOICEBAR_W2_SHOTS"] else {
            throw XCTSkip("Set VOICEBAR_W2_SHOTS to write the L99 detail shots")
        }
        let harness = makeHarness()
        VLOrderCompositorTestWindow(harness.panel)
        open(harness, .openHistory)
        wait { harness.archive.speech != nil }
        func shot(_ name: String) throws {
            drain(0.5)
            typealias Capture = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
            guard let lookup = UnsafeMutableRawPointer(bitPattern: -2),
                  let symbol = dlsym(lookup, "CGWindowListCreateImage") else { throw XCTSkip("no window capture") }
            let capture = unsafeBitCast(symbol, to: Capture.self)
            let options = CGWindowImageOption.boundsIgnoreFraming.union(.bestResolution)
            let image = try XCTUnwrap(capture(.null, CGWindowListOption.optionIncludingWindow.rawValue,
                                              UInt32(harness.panel.windowNumber), options.rawValue)?.takeRetainedValue())
            try NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?
                .write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(name).png"))
        }
        try shot("l99-1-list")
        try click("history-row-2", harness)
        wait { identifiers(harness).contains(NotchHistoryDetailView.identifier) }
        try shot("l99-2-dictation-opened")
        try click(NotchHistoryDetailView.backIdentifier, harness)
        try swipe(harness, dx: -160, settlesOn: .ask)
        try click("history-row-1", harness)
        wait { identifiers(harness).contains(NotchHistoryDetailView.identifier) }
        try shot("l99-3-ask-opened")
    }

    /// L102: the notch History shows the newest 20 of each category and never offers to load older ones.
    func testL102NotchHistoryIsTheNewestTwentyWithNoLoadOlder() throws {
        XCTAssertEqual(NotchHistoryMorph.maximumEntries, 20)
        XCTAssertEqual(NotchHistoryArchiveStore.limit, 20)
        let harness = makeHarness()
        open(harness, .openHistory)
        wait { harness.archive.speech != nil }
        XCTAssertEqual(Set(harness.loads.limits), [20], "Ask and Speech load the newest 20")
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/VoiceBarUI")
        for file in try FileManager.default.contentsOfDirectory(atPath: sources.path)
        where file.hasPrefix("NotchHistory") {
            let text = try String(contentsOf: sources.appendingPathComponent(file), encoding: .utf8)
            for phrase in ["Load older", "Load more", "loadOlder", "loadMore"] {
                XCTAssertFalse(text.contains(phrase), "\(file) offers \(phrase)")
            }
        }
        for label in labels(harness) {
            XCTAssertFalse(label.localizedCaseInsensitiveContains("load older"), label)
            XCTAssertFalse(label.localizedCaseInsensitiveContains("load more"), label)
        }
    }

    func testH2SwipeReleaseCannotCopyButCopyWorksAfterCooldown() throws {
        var copies = 0
        let dictations = NotchHistoryPanel(
            entries: [RecentTranscriptionEntry(text: "Synthetic copy target.")], activeRetranscriptionPath: nil,
            palette: .resolve(for: .dark), onCopy: { _ in copies += 1; return true },
            onPaste: { _ in XCTFail("unexpected paste") }, onRetranscribe: { _ in }, forcedHoverIndex: 0)
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
        let host = NSHostingView(rootView: NotchHistoryCategoryPanel(dictations: dictations, archive: archive)
            .transaction { $0.disablesAnimations = true; $0.animation = nil })
        host.frame = NSRect(x: 0, y: 0, width: 404, height: 276)
        let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        window.orderBack(nil)
        windows.append(window)
        drain(0.2)
        host.layoutSubtreeIfNeeded()
        let copy = try XCTUnwrap(elements(host).first { $0.label == "Copy" && $0.frame.width > 0 }?.frame)
        let point = window.convertPoint(fromScreen: NSPoint(x: copy.midX, y: copy.midY))
        let monitor = try XCTUnwrap(swipeMonitor(host))
        let listPoint = monitor.convert(NSPoint(x: monitor.bounds.midX, y: monitor.bounds.midY), to: nil)
        for (phase, dx) in [(Int64(1), 0)] + Array(repeating: (Int64(2), -3), count: 8) + [(Int64(4), 0)] {
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                           wheel1: 0, wheel2: Int32(dx), wheel3: 0))
            cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            _ = monitor.route(try XCTUnwrap(NSEvent(cgEvent: cg)), in: window, at: listPoint)
        }
        try send(.leftMouseDown, at: point, to: window)
        try send(.leftMouseUp, at: point, to: window)
        drain(0.02)
        XCTAssertEqual(copies, 0, "a click ending a swipe must not copy")
        drain(0.4)
        try send(.leftMouseDown, at: point, to: window)
        try send(.leftMouseUp, at: point, to: window)
        drain(0.02)
        XCTAssertEqual(copies, 1, "an intentional copy after the cooldown still works")
    }

    func testH2SyntheticFlickCommitsWhenReleaseDeliveryStalls() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        wait { harness.archive.ask != nil }
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        XCTAssertGreaterThan(NotchTabLayout.pageStride(width: monitor.bounds.width) / 2, 160,
                             "the flick needs velocity to pick Ask")
        XCTAssertEqual(try swipe(harness, dx: -160, settlesOn: .ask, releaseDeliveryDelay: 0.2), 8,
                       "the monitor receives all eight sideways moves")
    }

    func testH2CategorySurvivesCloseReopenAcrossBothSurfaces() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        wait { harness.archive.speech != nil }
        try swipe(harness, dx: -160, settlesOn: .ask)
        try swipe(harness, dx: -160, settlesOn: .speech)
        XCTAssertEqual(shown(harness), [.speech])
        harness.surface.send(.dismiss(.toggle))
        drain(1.0)
        XCTAssertTrue(harness.archive.ask == nil, "closed History must release transcript rows")
        XCTAssertTrue(harness.archive.speech == nil)
        let reads = harness.archive.readCount
        NotificationCenter.default.post(name: .voiceBarHistoryArchiveDidChange, object: nil)
        drain(0.3)
        XCTAssertEqual(harness.archive.readCount, reads, "closed History does not reload")
        open(harness, .openSettings(.history))
        wait { harness.archive.speech != nil }
        XCTAssertEqual(shown(harness), [.speech], "category memory survives changing the History surface")
        harness.surface.send(.openSettings(.general))
        drain(0.8)
        XCTAssertTrue(harness.archive.ask == nil)
        XCTAssertTrue(harness.archive.speech == nil)
        open(harness, .openSettings(.history))
        wait { harness.archive.speech != nil }
        XCTAssertEqual(shown(harness), [.speech])
        let nextSession = makeHarness()
        open(nextSession, .openHistory)
        XCTAssertEqual(shown(nextSession), [.recording], "a new session starts on Dictations")
    }

    func testH2ArchivesReleaseOnlyWhenTheLastSurfaceCloses() {
        let rows = [NotchHistoryArchiveStore.Row(entry: RecentTranscriptionEntry(text: "Synthetic archive row."), detail: nil)]
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in rows }, loadSpeech: { _ in rows })
        archive.surfaceOpened()
        archive.surfaceOpened()
        wait { archive.speech != nil }
        XCTAssertEqual(archive.readCount, 1)
        archive.surfaceClosed()
        XCTAssertNotNil(archive.ask, "another History surface is still open")
        archive.surfaceClosed()
        XCTAssertTrue(archive.ask == nil)
        XCTAssertTrue(archive.speech == nil)
        NotificationCenter.default.post(name: .voiceBarHistoryArchiveDidChange, object: nil)
        drain(0.3)
        XCTAssertEqual(archive.readCount, 1)
        archive.surfaceOpened()
        wait { archive.speech != nil }
        XCTAssertEqual(archive.readCount, 2, "reopening reloads instead of showing retained rows")
        archive.surfaceClosed()
    }

    private final class LoadLatch: @unchecked Sendable {
        private let lock = NSLock()
        private var pending: [CheckedContinuation<[NotchHistoryArchiveStore.Row], Never>] = []
        var count: Int { lock.withLock { pending.count } }
        func load() async -> [NotchHistoryArchiveStore.Row] {
            await withCheckedContinuation { continuation in lock.withLock { pending.append(continuation) } }
        }
        func release() {
            let continuations = lock.withLock { let all = pending; pending = []; return all }
            for continuation in continuations {
                continuation.resume(returning: [.init(entry: RecentTranscriptionEntry(text: "Synthetic late row."), detail: nil)])
            }
        }
    }

    func testH2CloseDuringLoadCannotRestoreClosedRows() {
        let latch = LoadLatch()
        let archive = NotchHistoryArchiveStore(loadAsk: { _ in await latch.load() }, loadSpeech: { _ in await latch.load() })
        archive.surfaceOpened()
        wait { latch.count == 2 }
        XCTAssertEqual(latch.count, 2)
        archive.surfaceClosed()
        latch.release()
        drain(0.1)
        XCTAssertTrue(archive.ask == nil)
        XCTAssertTrue(archive.speech == nil)
        archive.surfaceOpened()
        wait { latch.count == 2 }
        XCTAssertEqual(latch.count, 2)
        latch.release()
        wait { archive.speech != nil }
        XCTAssertNotNil(archive.ask)
        XCTAssertEqual(archive.readCount, 2)
        archive.surfaceClosed()
        XCTAssertTrue(archive.ask == nil)
        XCTAssertTrue(archive.speech == nil)
    }

    private final class OtherFocus: NSView {
        override var acceptsFirstResponder: Bool { true }
    }

    func testH2ArrowsRequireHistoryFocusNotMerelyTheKeyWindow() throws {
        let harness = makeHarness()
        open(harness, .openSettings(.history))
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        let right = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: 0, windowNumber: harness.panel.windowNumber, context: nil,
            characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 124))
        let other = OtherFocus(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
        harness.host.addSubview(other)
        XCTAssertTrue(harness.panel.makeFirstResponder(other))
        XCTAssertFalse(monitor.routeKey(right, isKeyWindow: true), "arrows belong to the focused Settings control")
        let field = NSTextView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
        harness.host.addSubview(field)
        XCTAssertTrue(harness.panel.makeFirstResponder(field))
        XCTAssertFalse(monitor.routeKey(right, isKeyWindow: true), "arrows belong to the focused text field")
        XCTAssertTrue(harness.panel.makeFirstResponder(monitor), "the list has its own safe AppKit focus target")
        XCTAssertFalse(monitor.routeKey(right, isKeyWindow: false))
        XCTAssertTrue(monitor.routeKey(right, isKeyWindow: true), "a focused History list owns Right")
        drain(0.3)
        XCTAssertEqual(shown(harness), [.ask])
        // The same focus target covers a selector click, and a click on the Settings tab bar releases it.
        let selector = try XCTUnwrap(frame(identified: NotchHistoryPresentation.categoryIdentifier(.ask), harness))
        let selectorPoint = harness.panel.convertPoint(fromScreen: NSPoint(x: selector.midX, y: selector.midY))
        let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: selectorPoint,
            modifierFlags: [], timestamp: 0, windowNumber: harness.panel.windowNumber,
            context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        XCTAssertTrue(harness.panel.makeFirstResponder(other))
        monitor.handlePointer(click)
        XCTAssertTrue(harness.panel.firstResponder === monitor, "the category selector owns the History focus target")
        let outside = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown,
            location: NSPoint(x: 1, y: harness.host.bounds.maxY - 1), modifierFlags: [], timestamp: 0,
            windowNumber: harness.panel.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 1))
        monitor.handlePointer(outside)
        XCTAssertFalse(monitor.routeKey(right, isKeyWindow: true), "outside controls release History focus")
        other.removeFromSuperview()
        field.removeFromSuperview()
    }

    func testH2AccessibilityUsesAskAndNarrationNounsOnBothSurfaces() throws {
        for surface in [NotchSurfaceEvent.openHistory, .openSettings(.history)] {
            let harness = makeHarness()
            open(harness, surface)
            wait { harness.archive.speech != nil }
            for scope in [SettingsHistoryScope.ask, .speech] {
                try swipe(harness, dx: -160, settlesOn: scope)
                let row = try XCTUnwrap(tree(harness).first { $0.id == "history-row-1" })
                XCTAssertTrue(row.hint.localizedCaseInsensitiveContains(scope.title), "hint identifies its category")
                XCTAssertFalse(row.hint.localizedCaseInsensitiveContains("recording"), "Ask and Narration must not claim to be recordings")
                XCTAssertTrue(row.label.hasPrefix(scope.title + ", "), "row label identifies its category")
            }
        }
    }

    func testH2LoadingStateDoesNotHaveBlankAccessibilityDetail() {
        XCTAssertTrue(NotchHistoryPresentation.emptyState(for: .ask, isLoaded: false).detail.isEmpty)
    }

    @discardableResult
    private func partialSwipe(_ harness: Harness, monitor: NotchHistorySwipeMonitor.Probe,
                              phase: Int64, dx: Int32 = 0) throws -> Bool {
        let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                       wheel1: 0, wheel2: dx, wheel3: 0))
        cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
        let point = monitor.convert(NSPoint(x: monitor.bounds.midX, y: monitor.bounds.midY), to: nil)
        return monitor.route(try XCTUnwrap(NSEvent(cgEvent: cg)), in: harness.panel, at: point)
    }

    func testCancelledHistorySwipePastThresholdReturnsToStartingCategory() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        try partialSwipe(harness, monitor: monitor, phase: 1)
        XCTAssertTrue(try partialSwipe(harness, monitor: monitor, phase: 2, dx: -260))
        drain(0.15)
        try partialSwipe(harness, monitor: monitor, phase: 8)
        drain(0.6)
        XCTAssertEqual(harness.archive.selectedScope, .recording)
        XCTAssertEqual(shown(harness), [.recording])
    }

    func testH2NewSwipeInterruptsGestureOrSettlementWithoutSticking() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: -120)
        // A new began cancels the unfinished gesture's translation.
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: 120)
        try partialSwipe(harness, monitor: monitor, phase: 4)
        XCTAssertEqual(harness.archive.selectedScope, .recording)
        // One step carries no velocity, so it commits on position alone: past half a page.
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: -260)
        try partialSwipe(harness, monitor: monitor, phase: 4)
        waitForCategory(.ask, in: harness)
        XCTAssertEqual(harness.archive.selectedScope, .ask)
        // Start back as soon as Ask has committed.
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: 260)
        try partialSwipe(harness, monitor: monitor, phase: 4)
        waitForCategory(.recording, in: harness)
        XCTAssertEqual(shown(harness), [.recording])
    }

    func testH2CloseDuringSwipeReopensWithoutStuckOffset() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: -160)
        harness.surface.send(.dismiss(.toggle))
        drain(0.8)
        open(harness, .openHistory)
        XCTAssertEqual(shown(harness), [.recording])
        try swipe(harness, dx: -160, settlesOn: .ask)
        XCTAssertEqual(shown(harness), [.ask], "reopened History must accept a fresh gesture")
    }

    func testH2TabSelectionCancelsTheOldSwipeTail() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: -100)
        let tab = try XCTUnwrap(frame(identified: NotchHistoryPresentation.categoryIdentifier(.speech), harness))
        let point = harness.panel.convertPoint(fromScreen: NSPoint(x: tab.midX, y: tab.midY))
        try send(.leftMouseDown, at: point, to: harness.panel)
        try send(.leftMouseUp, at: point, to: harness.panel)
        drain(0.02)
        XCTAssertEqual(harness.archive.selectedScope, .speech)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: 160)
        try partialSwipe(harness, monitor: monitor, phase: 4)
        drain(0.3)
        XCTAssertEqual(shown(harness), [.speech], "the interrupted swipe must not override the selected tab")
    }

    func testH2MonitorRemovalDiscardsPendingSwipeEvents() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        try partialSwipe(harness, monitor: monitor, phase: 1)
        try partialSwipe(harness, monitor: monitor, phase: 2, dx: -160)
        monitor.removeMonitor() // also called during dismantle / window movement
        XCTAssertFalse(try partialSwipe(harness, monitor: monitor, phase: 2, dx: -160))
        try partialSwipe(harness, monitor: monitor, phase: 4)
        XCTAssertEqual(harness.archive.selectedScope, .recording, "a removed monitor cannot finish its old gesture")
    }

    func testR901CategorySelectionInvalidatesTheRestOfAPointerDrag() {
        let pager = GlassTabPager(count: 3)
        let gesture = NotchTabGesture()
        gesture.drag(to: CGSize(width: -120, height: 0), stride: 400, pager: pager, at: 1)
        XCTAssertEqual(pager.phase, .tracking)
        pager.select(1, at: 1.01)
        gesture.interrupt(at: 1.01) // what the panel's `onPick` does
        let presented = pager.progress
        gesture.drag(to: CGSize(width: -180, height: 0), stride: 400, pager: pager, at: 1.02)
        XCTAssertEqual(pager.progress, presented, "do not restart at the old full translation")
        XCTAssertNotEqual(pager.phase, .tracking)
        gesture.release(pager: pager, at: 1.03)
        XCTAssertEqual(pager.selection, 1, "release cannot advance beyond the explicitly selected category")
        // The button came up (that release): the next drag starts fresh.
        gesture.drag(to: CGSize(width: -260, height: 0), stride: 400, pager: pager, at: 2)
        gesture.release(pager: pager, at: 2.5)
        XCTAssertEqual(pager.selection, 2, "the next physical drag still works")
    }

    func testR901TabIntoSelectorOwnsArrowKeysWithoutAPointerClick() throws {
        let harness = makeHarness()
        open(harness, .openHistory)
        func selectorHost(_ view: NSView) -> NSView? {
            if view.identifier?.rawValue == "history-selector-keyboard-host" { return view }
            return view.subviews.lazy.compactMap(selectorHost).first
        }
        let selector = try XCTUnwrap(selectorHost(harness.host), "the selector has its own keyboard focus subtree")
        let panel = harness.panel
        panel.recalculateKeyViewLoop()
        XCTAssertTrue(panel.makeFirstResponder(nil))

        var visited = Set<ObjectIdentifier>()
        var focusedSelector = false
        while true {
            panel.selectNextKeyView(nil)
            guard let responder = panel.firstResponder, visited.insert(ObjectIdentifier(responder)).inserted else { break }
            if let view = responder as? NSView, view === selector || view.isDescendant(of: selector) {
                focusedSelector = true
                break
            }
        }
        guard focusedSelector else {
            return XCTFail("Tab cycles through the panel without reaching the History category selector")
        }

        let monitor = try XCTUnwrap(swipeMonitor(harness.host))
        func arrow(_ code: UInt16) throws -> NSEvent {
            try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                windowNumber: panel.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "",
                isARepeat: false, keyCode: code))
        }
        let right = try arrow(124)
        XCTAssertTrue(monitor.routeKey(right, isKeyWindow: true), "the focused selector owns Right")
        drain(0.3)
        XCTAssertEqual(shown(harness), [.ask])
        XCTAssertTrue(monitor.routeKey(try arrow(123), isKeyWindow: true), "the focused selector owns Left")
        drain(0.3)
        XCTAssertEqual(shown(harness), [.recording])
        XCTAssertTrue(panel.makeFirstResponder(nil))
        XCTAssertFalse(monitor.routeKey(right, isKeyWindow: true), "unrelated keyboard focus keeps its arrows")
    }

    // MARK: Pictures (opt-in)

    /// Writes both History surfaces in each category, an empty category and one mid-swipe frame: the real History
    /// views at the notch's 420 pt, @2x. `VOICEBAR_H_SHOTS_DIR` is the folder, `VOICEBAR_H_SHOTS_PREFIX` the file
    /// prefix (before / after). The notch's glass material cannot render offscreen on the M1, so each picture
    /// says so and uses a solid backdrop.
    func testWriteHistoryCategoryShotsWhenRequested() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let path = environment["VOICEBAR_H_SHOTS_DIR"], !path.isEmpty else {
            throw XCTSkip("Set VOICEBAR_H_SHOTS_DIR to write the lane H History pictures")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let prefix = environment["VOICEBAR_H_SHOTS_PREFIX"] ?? "after"
        typealias Shot = (name: String, inSettings: Bool, scope: SettingsHistoryScope, swipe: CGFloat, asks: Int, light: Bool)
        var shots: [Shot] = []
        for (surface, inSettings) in [("history", false), ("settings-history", true)] {
            for scope in SettingsHistoryScope.allCases {
                shots.append(("\(surface)-\(scope.title.lowercased())", inSettings, scope, 0, 12, false))
            }
        }
        shots.append(("history-mid-swipe-dictations-to-ask", false, .recording, -110, 12, false))
        shots.append(("history-ask-empty", false, .ask, 0, 0, false))
        shots.append(("history-ask-light", false, .ask, 0, 12, true))
        for shot in shots {
            let fixture = makeFixture(askCount: shot.asks)
            let appearance: VoiceBarNotchAppearance = shot.light ? .light : .dark
            let palette = VoiceBarNotchContrastPalette.resolve(for: appearance)
            func list(height: CGFloat) -> AnyView {
                let dictations = NotchHistoryPanel(
                    entries: fixture.state.recentTranscriptionEntries, activeRetranscriptionPath: nil, palette: palette,
                    onCopy: { _ in true }, onPaste: { _ in }, onRetranscribe: { _ in }, listHeight: height, forcedHoverIndex: 0
                )
                return Self.historySurface(dictations, fixture.archive, shot.scope, shot.swipe)
            }
            let surface: AnyView
            let height: CGFloat
            if shot.inSettings {
                height = NotchSettingsDrawerPresentation.lowerSurfaceHeight
                surface = AnyView(VStack(spacing: 0) {
                    NotchSettingsDrawer(
                        selectedTab: .history, appearance: appearance, context: fixture.context,
                        history: {
                            AnyView(list(height: NotchSettingsDrawerPresentation.historyListHeight)
                                .padding(.top, NotchHistoryMorph.listTopInset))
                        },
                        onSelectTab: { _ in }
                    )
                    Color.clear.frame(height: NotchHistoryMorph.handleBandHeight)
                })
            } else {
                height = NotchHistoryMorph.lowerSurfaceHeight
                surface = AnyView(VStack(spacing: 0) {
                    list(height: NotchHistoryMorph.listHeight)
                        .padding(.horizontal, NotchHistoryMorph.listHorizontalInset)
                        .padding(.top, NotchHistoryMorph.listTopInset)
                    Color.clear.frame(height: NotchHistoryMorph.handleBandHeight)
                })
            }
            let size = CGSize(width: NotchHistoryMorph.bodyWidth, height: height + 30)
            let view = VStack(spacing: 0) {
                surface.frame(width: size.width, height: height, alignment: .top)
                Text("M1 offscreen render, synthetic rows. The notch glass cannot render here: solid backdrop.")
                    .font(.system(size: 9)).foregroundStyle(.gray).frame(height: 30)
            }
            .background(shot.light ? Color(white: 0.92) : Color(white: 0.1))
            let host = NSHostingView(rootView: view)
            host.appearance = NSAppearance(named: shot.light ? .aqua : .darkAqua)
            host.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
            window.orderBack(nil)
            host.layoutSubtreeIfNeeded()
            drain(1.0)
            host.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: Int(size.width * 2), pixelsHigh: Int(size.height * 2),
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
            ))
            bitmap.size = size
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                .write(to: directory.appendingPathComponent("\(prefix)-\(shot.name).png"), options: .atomic)
            window.contentView = nil
            window.orderOut(nil)
            window.close()
        }
    }

    /// The History list as the notch mounts it.
    private static func historySurface(
        _ dictations: NotchHistoryPanel, _ archive: NotchHistoryArchiveStore, _ scope: SettingsHistoryScope, _ swipe: CGFloat
    ) -> AnyView {
        AnyView(NotchHistoryCategoryPanel(dictations: dictations, archive: archive, initialScope: scope, initialSwipe: swipe))
    }

    // MARK: Harness

    private final class Router: BarCommandRouting {
        func handlePrimaryTap() {}
        func handleCancel() {}
        func handleStop() {}
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    private final class LoadLog: @unchecked Sendable {
        private let lock = NSLock()
        private var value = 0
        private var seenLimits: [Int] = []
        var count: Int { lock.withLock { value } }
        var limits: [Int] { lock.withLock { seenLimits } }
        func add(limit: Int = 0) { lock.withLock { value += 1; seenLimits.append(limit) } }
    }

    private final class OpenLog { var values: [String] = [] }

    private struct Harness {
        let model: VoiceBarNotchPresentationModel
        let surface: NotchSurfaceModel
        let host: PillHostingView<AnyView>
        let panel: FloatingPillPanel
        let archive: NotchHistoryArchiveStore
        let loads: LoadLog
        let opens: OpenLog
        let copied: OpenLog
        let pasted: OpenLog
    }

    private static let marker: [SettingsHistoryScope: String] = [
        .recording: "Synthetic dictation", .ask: "Synthetic answer", .speech: "Synthetic speech",
    ]

    private struct Fixture {
        let state: VoiceState
        let archive: NotchHistoryArchiveStore
        let loads: LoadLog
        let context: NotchSettingsDrawerContext
    }

    /// Twenty dictations, `askCount` Ask exchanges and twenty Speech rows, all synthetic.
    private func makeFixture(askCount: Int, firstRecording: URL? = nil) -> Fixture {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
            keepsExpandedInDevState: false
        )
        state.isConnected = true
        state.isCollapsed = false
        state.isHovering = true
        func rows(_ scope: SettingsHistoryScope, _ count: Int, detail: (Int) -> String?) -> [NotchHistoryArchiveStore.Row] {
            (0 ..< count).map { index in
                let injectedPath = index == 0 ? firstRecording?.path : nil
                return NotchHistoryArchiveStore.Row(
                    entry: RecentTranscriptionEntry(
                        text: "\(Self.marker[scope]!) \(index + 1).",
                        recordingPath: scope == .recording ? injectedPath ?? "/synthetic/\(index).wav" : nil,
                        createdAt: Date().addingTimeInterval(Double(-60 * (index + 1)))
                    ),
                    detail: detail(index),
                    destination: SettingsHistoryDestination(scope: scope, entryID: "synthetic-\(scope.rawValue)-\(index)")
                )
            }
        }
        state.recentTranscriptionEntries = rows(.recording, 20) { _ in nil }.map(\.entry)
        let asks = rows(.ask, askCount) { "Asked “Synthetic question \($0 + 1)?”" }
        let spoken = rows(.speech, 20) { _ in "0:13" }
        let loads = LoadLog()
        let archive = NotchHistoryArchiveStore(
            loadAsk: { loads.add(limit: $0); return asks }, loadSpeech: { loads.add(limit: $0); return spoken }
        )
        let context = NotchSettingsDrawerContext(updates: nil, pane: { tab, _ in AnyView(Text("\(tab.title) pane")) })
        return Fixture(state: state, archive: archive, loads: loads, context: context)
    }

    private func makeHarness(
        askCount: Int = 12, firstRecording: URL? = nil, playback: SettingsAudioPlayback? = nil
    ) -> Harness {
        let fixture = makeFixture(askCount: askCount, firstRecording: firstRecording)
        let (state, archive, loads, context) = (fixture.state, fixture.archive, fixture.loads, fixture.context)
        let opens = OpenLog()
        let copied = OpenLog()
        let pasted = OpenLog()
        if let playback { state.historyPlayback = playback }
        // Keep Paste and Copy inside the fixture.
        state.frontmostAppProvider = { nil }
        state.accessibilityTrustChecker = { _ in false }
        state.pasteHandler = { pasted.values.append($0); return true }
        state.pasteboardWriter = { copied.values.append($0) }
        state.pasteboardStringProvider = { copied.values.last }
        let model = VoiceBarNotchPresentationModel()
        let surface = NotchSurfaceModel()
        surface.log = { _ in }
        let host = PillHostingView(rootView: AnyView(BarView(
            state: state, commandRouter: Router(), onOpenSettings: {}, onOpenHistory: { opens.values.append("generic") },
            presentationModel: model, includesPanelOutsets: true, surface: surface, settingsDrawer: context
        ).historyCategories(archive: archive)))
        host.activeHitTestProvider = { _ in true }
        host.renderedSurfaceHitTestProvider = { _ in true }
        let panel = FloatingPillPanel(content: host)
        panel.isPillDragEnabled = false
        panel.setFrameOrigin(NSPoint(x: -100_000, y: -100_000))
        panel.orderBack(nil)
        windows.append(panel)
        model.setHovered(true)
        let harness = Harness(model: model, surface: surface, host: host, panel: panel, archive: archive, loads: loads,
                              opens: opens, copied: copied, pasted: pasted)
        resize(harness)
        drain(0.3)
        return harness
    }

    private func drain(_ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private func wait(_ condition: () -> Bool, seconds: TimeInterval = 3) {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline { drain() }
    }

    private func waitForCategory(_ scope: SettingsHistoryScope, in harness: Harness,
                                 file: StaticString = #filePath, line: UInt = #line) {
        wait({ harness.archive.selectedScope == scope }, seconds: 5)
        XCTAssertEqual(harness.archive.selectedScope, scope, "swipe commits \(scope.title)", file: file, line: line)
    }

    private func resize(_ harness: Harness) {
        let size = VoiceBarPanelLayout.make(
            presentation: harness.model.presentation,
            interactionConfiguration: VoiceBarNotchInteractionConfiguration(leadingControlCount: 2, trailingControlCountFromCore: 2),
            canvasGeometry: VoiceBarNotchMorphCanvasLayout.resolve(for: harness.model.presentation).canvasGeometry
        ).panelSize
        harness.panel.setContentSize(size)
        harness.host.frame = NSRect(origin: .zero, size: size)
        harness.host.layoutSubtreeIfNeeded()
    }

    private func open(_ harness: Harness, _ event: NotchSurfaceEvent) {
        harness.surface.send(event)
        wait { harness.model.isHistoryPanelOpen }
        resize(harness)
        drain(1.0)
        resize(harness)
    }

    private func send(_ type: NSEvent.EventType, at point: NSPoint, to panel: NSWindow) throws {
        panel.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(
            with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
            pressure: type == .leftMouseUp ? 0 : 1
        )))
    }

    private typealias AXElement = (id: String, label: String, frame: NSRect, hint: String, staticTextValue: String?)

    /// Every accessibility element under the host.
    private func elements(_ root: Any, depth: Int = 0) -> [AXElement] {
        guard depth < 40, let object = root as? NSObject,
              object.responds(to: NSSelectorFromString("accessibilityRole")) else { return [] }
        // KVC on a key an element does not implement raises; ask first.
        func read(_ key: String) -> Any? {
            object.responds(to: NSSelectorFromString(key)) ? object.value(forKey: key) : nil
        }
        // SwiftUI can put the contents of a Text in AXValue instead of AXLabel.
        let isStaticText = read("accessibilityRole") as? String == NSAccessibility.Role.staticText.rawValue
        var found: [AXElement] = [(
            id: read("accessibilityIdentifier") as? String ?? "",
            label: read("accessibilityLabel") as? String ?? "",
            frame: (read("accessibilityFrame") as? NSValue)?.rectValue ?? .zero,
            hint: read("accessibilityHelp") as? String ?? "",
            staticTextValue: isStaticText ? read("accessibilityValue") as? String : nil
        )]
        for child in read("accessibilityChildren") as? [Any] ?? [] {
            found += elements(child, depth: depth + 1)
        }
        return found
    }

    private func tree(_ harness: Harness) -> [AXElement] {
        harness.host.layoutSubtreeIfNeeded()
        return elements(harness.host)
    }

    private func identifiers(_ harness: Harness) -> Set<String> { Set(tree(harness).map(\.id)) }
    private func labels(_ harness: Harness) -> [String] { tree(harness).map(\.label) }

    private func frame(identified id: String, _ harness: Harness) -> NSRect? {
        tree(harness).first { $0.id == id && $0.frame.width > 0 }?.frame
    }

    /// Send a synthetic mouse-down and mouse-up to the offscreen panel.
    private func click(
        _ id: String, _ harness: Harness, file: StaticString = #filePath, line: UInt = #line,
        afterMouseDown: () -> Void = {}
    ) throws {
        let target = try XCTUnwrap(frame(identified: id, harness), "\(id) is on screen", file: file, line: line)
        let point = harness.panel.convertPoint(fromScreen: NSPoint(x: target.minX + min(30, target.width / 2),
                                                                   y: target.midY))
        try send(.leftMouseDown, at: point, to: harness.panel)
        afterMouseDown()
        try send(.leftMouseUp, at: point, to: harness.panel)
        drain(0.4)
    }

    /// The categories whose rows are exposed: exactly the one on screen.
    private func shown(_ harness: Harness) -> Set<SettingsHistoryScope> {
        let all = labels(harness)
        return Set(SettingsHistoryScope.allCases.filter { scope in all.contains { $0.contains(Self.marker[scope]!) } })
    }

    /// A window point inside the list on screen (the middle of its second row, or of the empty row).
    private func listPoint(_ harness: Harness) -> NSPoint? {
        let rows = tree(harness).filter { $0.frame.width > 0 && ($0.id.hasPrefix("history-row-") || $0.id == NotchHistoryPresentation.emptyRowIdentifier) }
        guard let row = rows.first(where: { $0.id == "history-row-2" }) ?? rows.first else { return nil }
        return harness.panel.convertPoint(fromScreen: NSPoint(x: row.frame.midX, y: row.frame.midY))
    }

    /// The list on screen as AppKit's scroll view (SwiftUI's vertical ScrollView), found under a row.
    private func scrollView(_ harness: Harness, at point: NSPoint) -> NSScrollView? {
        func find(_ root: NSView) -> NSScrollView? {
            if let scroll = root as? NSScrollView, scroll.convert(scroll.bounds, to: nil).contains(point) { return scroll }
            for subview in root.subviews {
                if let found = find(subview) { return found }
            }
            return nil
        }
        return find(harness.host)
    }

    private func swipeMonitor(_ root: NSView) -> NotchHistorySwipeMonitor.Probe? {
        if let probe = root as? NotchHistorySwipeMonitor.Probe, probe.window != nil { return probe }
        for subview in root.subviews {
            if let found = swipeMonitor(subview) { return found }
        }
        return nil
    }

    /// One two-finger trackpad gesture over the list: began, eight changes, ended. Real phased scroll-wheel events
    /// (nothing is posted to the system). A synthetic event has no window, so each goes to the category monitor's
    /// own routing with the panel named, and on to the list's scroll view exactly when the monitor lets it through,
    /// as AppKit would deliver it.
    /// Waits for the expected category when the caller will read the new page. Returns how many events the monitor kept.
    @discardableResult
    private func swipe(_ harness: Harness, dx: CGFloat, dy: CGFloat = 0, phased: Bool = true,
                       settlesOn expectedScope: SettingsHistoryScope? = nil,
                       releaseDeliveryDelay: TimeInterval = 0,
                       file: StaticString = #filePath, line: UInt = #line) throws -> Int {
        let point = try XCTUnwrap(listPoint(harness), "a list is on screen", file: file, line: line)
        let monitor = try XCTUnwrap(swipeMonitor(harness.host), "the category swipe monitor is installed", file: file, line: line)
        let list = scrollView(harness, at: point)
        let steps = 8
        var events = [(dx: CGFloat, dy: CGFloat, phase: Int64)]()
        if phased { events.append((0, 0, 1)) } // began
        events += Array(repeating: (dx / CGFloat(steps), dy / CGFloat(steps), phased ? 2 : 0), count: steps) // changed
        if phased { events.append((0, 0, 4)) } // ended
        // A physical gesture carries its own sample times. Keep the synthetic gesture's cadence independent of
        // run-loop stalls during delivery, with its last sample at the monotonic time the helper starts.
        let sampleInterval: UInt64 = 10_000_000 // 10 ms, in CGEvent timestamp units
        let lastTimestamp = UInt64(CACurrentMediaTime() * 1_000_000_000)
        let firstTimestamp = lastTimestamp - UInt64(events.count - 1) * sampleInterval
        var kept = 0
        for (index, step) in events.enumerated() {
            if step.phase == 4, releaseDeliveryDelay > 0 { drain(releaseDeliveryDelay) }
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: phased ? 2 : 1,
                                           wheel1: Int32(step.dy), wheel2: Int32(step.dx), wheel3: 0))
            cg.timestamp = firstTimestamp + UInt64(index) * sampleInterval
            if phased {
                cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: step.phase)
            }
            let event = try XCTUnwrap(NSEvent(cgEvent: cg))
            if monitor.route(event, in: harness.panel, at: point) { kept += 1 } else { list?.scrollWheel(with: event) }
            drain(0.01)
        }
        // A category can commit while row clicks are still suppressed by the swipe cooldown.
        drain(0.6)
        if let expectedScope {
            waitForCategory(expectedScope, in: harness, file: file, line: line)
        }
        return kept
    }
}
