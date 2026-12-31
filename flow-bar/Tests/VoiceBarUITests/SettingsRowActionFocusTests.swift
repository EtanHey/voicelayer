import AppKit
import OffscreenTestSupport
import SwiftUI
@testable import VoiceBarUI
import Vision
import Observation
import XCTest

/// Drive the production views' AppKit key loop, without hover injection, pointer events or foreground activation.
/// Optional PNGs show the real focused paint; they do not establish installed-app or VoiceOver acceptance.
@MainActor
final class SettingsRowActionFocusTests: XCTestCase {
    private final class IgnoredKeyWindow: NSWindow {
        var ignoredKeys: [UInt16] = []
        var usedKeyViewFallback = false
        private var dispatchedKey: UInt16?
        override func sendEvent(_ event: NSEvent) {
            dispatchedKey = event.type == .keyDown ? event.keyCode : nil
            defer { dispatchedKey = nil }
            super.sendEvent(event)
        }
        override func noResponder(for eventSelector: Selector) {
            guard eventSelector == #selector(keyDown(with:)), let key = dispatchedKey else {
                super.noResponder(for: eventSelector); return
            }
            ignoredKeys.append(key)
        }
    }

    func testRecordingDoesNotAdmitAKeyboardMicrophoneChange() throws {
        var reorders: [[String]] = []
        try withHost(microphonePane(recording: true) { reorders.append($0) }, tab: .general,
                     expectedUnhandledKeys: [49], fallbackUnhandledKeys: [48, 49]) { host, window in
            try advanceFocus(window)
            try pressSpace(window)
            XCTAssertFalse(try lines(host).contains { $0.text.contains("make default") })
            XCTAssertTrue(reorders.isEmpty)
            // A locked pane may have no eligible control in the offscreen key loop.
            // Check the rendered recording lock as well as the callback so an empty loop cannot pass alone.
            XCTAssertTrue(hasRecordingLock(in: host), "Microphone priority must explain why recording locks it")
        }
    }

    private func hasRecordingLock(in view: NSView) -> Bool {
        if let tooltip = view as? PillControlTooltip.TooltipView,
           tooltip.toolTip == "Finish recording to change microphones" {
            return true
        }
        return view.subviews.contains { hasRecordingLock(in: $0) }
    }

    func testUnselectedDictionaryTermsDoNotAddHiddenTabStops() throws {
        try assertSelectedDictionaryActionIsReachable()
        try withHost(dictionaryPane(), tab: .dictionary, fallbackUnhandledKeys: [48]) { host, window in
            for _ in 0..<12 {
                try advanceFocus(window)
                if let frame = dictionaryActionFrame(window, in: host) {
                    XCTFail("Unselected dictionary row action entered the key loop at \(frame)")
                }
            }
        }
    }

    func testSpaceWithoutASelectedTermDoesNotRemoveDictionaryEntries() throws {
        try assertSelectedDictionaryActionIsReachable()
        var removed: [String] = []
        try withHost(dictionaryPane(onRemove: { removed.append($0) }), tab: .dictionary,
                     expectedUnhandledKeys: [49, 49, 49, 49], fallbackUnhandledKeys: [48, 49, 53]) { host, window in
            var handledSpaces = 0
            for _ in 0..<8 {
                try advanceFocus(window)
                let controlHadFocus = window.firstResponder is NSView
                let ignoredBeforeSpace = window.ignoredKeys.count
                try pressSpace(window)
                if controlHadFocus && window.ignoredKeys.count == ignoredBeforeSpace {
                    handledSpaces += 1
                }
                XCTAssertFalse(try lines(host).contains { $0.text.contains("delete term?") },
                               "Space on an unselected term must not request deletion")
                // Escape dismisses any native menu; no deletion has been confirmed.
                try window.sendEvent(key("\u{1b}", code: 53, window: window))
            }
            XCTAssertGreaterThan(handledSpaces, 0, "At least one of eight Spaces must be handled by a control")
            XCTAssertTrue(try lines(host).contains { $0.text.contains("kubernetes") })
            XCTAssertTrue(removed.isEmpty)
        }
    }

    private func assertSelectedDictionaryActionIsReachable() throws {
        try withHost(dictionaryPane(selected: true), tab: .dictionary, fallbackUnhandledKeys: [48]) { host, window in
            var visited: [CGRect] = []
            for _ in 0..<12 {
                try advanceFocus(window)
                if let focus = window.firstResponder as? NSView {
                    visited.append(focus.convert(focus.bounds, to: host))
                }
                guard dictionaryActionFrame(window, in: host) != nil else { continue }
                try pressSpace(window)
                XCTAssertTrue(try lines(host).contains { $0.text.contains("edit term") },
                              "Space on the selected row action must open the term editor")
                return
            }
            XCTFail("The key loop did not reach the selected dictionary row's Edit action: \(visited)")
        }
    }

    private func dictionaryActionFrame(_ window: NSWindow, in host: NSView) -> CGRect? {
        guard let frame = focusedFrame(window, in: host) else { return nil }
        return frame.minX > 280 && frame.width > 0 && frame.width < 50 && frame.height < 40 ? frame : nil
    }

    private final class DeletionClock {
        var now = Date(timeIntervalSinceReferenceDate: 0)
        let wake = AsyncStream<Void>.makeStream()
        let scheduled = XCTestExpectation(description: "Undo timer scheduled")

        func advanceToDeadline() {
            now.addTimeInterval(4)
            wake.continuation.finish()
        }
    }

    private func deletionPane(clock: DeletionClock, onRemove: @escaping (String) -> Void) -> SettingsView {
        let preview = STTVocabularyPreview(updatedAt: "2026-11-11T00:00:00Z", entries: [
            STTDictionaryEntry(canonical: "Kubernetes", variants: []),
            STTDictionaryEntry(canonical: "TypeScript", variants: [])])
        var pane = SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
            selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
            vocabularyPreview: { preview }, vocabularyRevision: { 0 }, onRemovePromptTerm: onRemove,
            initialTab: .dictionary, initialDictionaryPreview: preview, initialSelectedTermRowID: "personal:Kubernetes")
        pane.deletionNow = { clock.now }
        pane.deletionSleep = { delay in
            XCTAssertEqual(delay, 4)
            clock.scheduled.fulfill()
            for await _ in clock.wake.stream {}
        }
        return pane
    }

    func testDictionaryDeletionRequiresConfirmationAndCancelAndUndoKeepTheTerm() throws {
        var removed: [String] = []
        let pane = deletionPane(clock: DeletionClock()) { removed.append($0) }
        try withHost(pane, tab: .dictionary, expectedUnhandledKeys: [49], fallbackUnhandledKeys: [48, 49]) { host, window in
            try focusList(window, in: host)
            try pressSpace(window)
            XCTAssertFalse(try lines(host).contains { $0.text.contains("delete term?") })
            XCTAssertTrue(removed.isEmpty)
            try window.sendEvent(key("\u{7f}", code: 51, window: window))
            settle()
            XCTAssertTrue(try lines(host).contains { $0.text.contains("delete term?") })
            XCTAssertTrue(removed.isEmpty, "Asking does not remove the term")
            try save(host, as: "after-dictionary-delete-confirmation")
            XCTAssertTrue(NotchEscapeOwnership.shared.cancelNewest())
            settle()
            XCTAssertFalse(try lines(host).contains { $0.text.contains("delete term?") })
            XCTAssertTrue(try lines(host).contains { $0.text == "kubernetes" })
            try focusList(window, in: host)
            try window.sendEvent(key("\u{7f}", code: 51, window: window))
            settle()
            try activatePainted("Delete", in: host, window: window)
            XCTAssertTrue(try lines(host).contains { $0.text.contains("undo") })
            XCTAssertFalse(try lines(host).contains { $0.text == "kubernetes" })
            XCTAssertTrue(removed.isEmpty, "Confirmation starts the existing undo interval")
            try save(host, as: "after-dictionary-pending-undo")
            window.sendEvent(try key("z", code: 6, window: window, modifiers: .command))
            settle()
            XCTAssertTrue(try lines(host).contains { $0.text == "kubernetes" },
                          "Command-Z must restore the deleted term")
            XCTAssertTrue(removed.isEmpty, "Undo sends no removal")
            try save(host, as: "after-dictionary-undo")
            try focusList(window, in: host)
            try focus(window, in: host, target: "the selected term's Edit action", limit: 8) {
                $0.minX > 280 && $0.width > 0 && $0.width < 40 && $0.height < 40
            }
            try pressSpace(window)
            XCTAssertTrue(try lines(host).contains { $0.text.contains("edit term") },
                          "Space on the selected term's Edit action must open its editor")
            try save(host, as: "after-dictionary-editor")
            XCTAssertTrue(NotchEscapeOwnership.shared.cancelNewest())
            settle()
        }
    }

    func testDictionaryDeletionCommitsOnceAtTheUndoDeadline() throws {
        let clock = DeletionClock()
        var removed: [String] = []
        let committed = expectation(description: "Removal while the pane is still open")
        let pane = deletionPane(clock: clock) {
            removed.append($0)
            committed.fulfill()
        }
        try withHost(pane, tab: .dictionary, fallbackUnhandledKeys: [48]) { host, window in
            try focusList(window, in: host)
            try window.sendEvent(key("\u{7f}", code: 51, window: window))
            settle()
            try activatePainted("Delete", in: host, window: window)
            XCTAssertTrue(try lines(host).contains { $0.text.contains("undo") })
            XCTAssertTrue(removed.isEmpty)
            wait(for: [clock.scheduled], timeout: 5)
            clock.advanceToDeadline()
            wait(for: [committed], timeout: 5)
            settle()
            let visible = try lines(host)
            XCTAssertTrue(visible.contains { $0.text == "typescript" })
            XCTAssertFalse(visible.contains { $0.text.contains("undo") })
            XCTAssertFalse(visible.contains { $0.text == "kubernetes" })
            XCTAssertEqual(removed, ["Kubernetes"])
        }
        XCTAssertEqual(removed, ["Kubernetes"], "Leaving the pane must not commit twice")
    }

    func testClearingSearchRestoresEachGroupsPreviousDisclosureState() throws {
        let personal = STTDictionaryEntry(canonical: "Typewriter", variants: [])
        let bundled = STTDictionaryEntry(canonical: "TypeScript", variants: [])
        let preview = STTVocabularyPreview(updatedAt: nil, entries: [personal], displayEntries: [
            .init(source: "personal", entry: personal), .init(source: "bundled", entry: bundled)])
        for (your, included) in [(false, false), (false, true), (true, false), (true, true)] {
            let pane = SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
                selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
                vocabularyPreview: { preview }, vocabularyRevision: { 0 }, initialTab: .dictionary,
                initialDictionarySearch: "Type", initialDictionaryPreview: preview,
                initialIncludedTermsExpanded: included, initialYourTermsExpanded: your)
            try withHost(pane, tab: .dictionary, fallbackUnhandledKeys: [48]) { host, window in
                let editor = try focusSearch(window, in: host)
                if window.usedKeyViewFallback {
                    // An inactive fallback window doesn't dispatch Command-A to the Edit menu.
                    // Select the focused editor's text, then let the real Backspace clear the search.
                    editor.selectAll(nil)
                } else {
                    window.sendEvent(try key("a", code: 0, window: window, modifiers: .command))
                }
                window.sendEvent(try key("\u{7f}", code: 51, window: window))
                settle()
                let visible = try lines(host)
                XCTAssertFalse(visible.contains { $0.text.contains("of 1") }, "Search must really be cleared")
                XCTAssertEqual(visible.contains { $0.text == "typewriter" }, your)
                XCTAssertEqual(visible.contains { $0.text == "typescript" }, included)
            }
        }
    }

    @Observable final class ReloadState {
        var request: SettingsTabRequest?
        var revision: UInt64 = 0
        var preview = STTVocabularyPreview(updatedAt: nil, entries: [.init(canonical: "Kubernetes", variants: [])])
    }
    private struct ReloadPane: View {
        let state: ReloadState
        var body: some View {
            SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
                selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
                vocabularyPreview: { state.preview }, vocabularyRevision: { state.revision },
                initialTab: .dictionary, tabRequest: state.request, initialDictionaryPreview: state.preview,
                initialSelectedTermRowID: "personal:Kubernetes")
        }
    }

    func testWindowDeleteConfirmationTakesFocusAndEscapeCancels() throws {
        try withHost(ReloadPane(state: ReloadState()), tab: nil, fallbackUnhandledKeys: [48]) { host, window in
            try focusList(window, in: host)
            window.sendEvent(try key("\u{7f}", code: 51, window: window)); settle()
            XCTAssertTrue(try lines(host).contains { $0.text.contains("delete term?") })
            // SwiftUI focus can share the hosting responder. Test the focused action by
            // pressing Space immediately, without a Tab or pointer event.
            try pressSpace(window)
            XCTAssertFalse(try lines(host).contains { $0.text.contains("delete term?") },
                           "Cancel must take keyboard focus when the prompt appears")
            XCTAssertTrue(try lines(host).contains { $0.text == "kubernetes" })
            try focusList(window, in: host)
            window.sendEvent(try key("\u{7f}", code: 51, window: window)); settle()
            XCTAssertTrue(try lines(host).contains { $0.text.contains("delete term?") })
            window.sendEvent(try key("\u{1b}", code: 53, window: window)); settle()
            XCTAssertFalse(try lines(host).contains { $0.text.contains("delete term?") })
            XCTAssertTrue(try lines(host).contains { $0.text == "kubernetes" })
        }
    }

    func testConfirmationAllowsReloadAndDoesNotSurviveATabSwitch() throws {
        let state = ReloadState()
        try withHost(ReloadPane(state: state), tab: nil, fallbackUnhandledKeys: [48]) { host, window in
            try focusList(window, in: host)
            window.sendEvent(try key("\u{7f}", code: 51, window: window)); settle()
            XCTAssertTrue(try lines(host).contains { $0.text.contains("delete term?") })
            state.preview = STTVocabularyPreview(updatedAt: nil, entries: [
                .init(canonical: "Kubernetes", variants: []), .init(canonical: "Reloaded", variants: [])])
            state.revision += 1
            let deadline = Date().addingTimeInterval(2)
            var reloaded = false
            repeat {
                settle()
                reloaded = try lines(host).contains { $0.text == "reloaded" }
            } while !reloaded && Date() < deadline
            XCTAssertTrue(reloaded, "A confirmation must not defer a vocabulary reload")
            state.request = .init(tab: .general, id: 1); settle()
            state.request = .init(tab: .dictionary, id: 2); settle()
            XCTAssertFalse(try lines(host).contains { $0.text.contains("delete term?") })
        }
    }

    private func focusSearch(_ window: IgnoredKeyWindow, in host: NSView) throws -> NSTextView {
        try focus(window, in: host, target: "the search field") { frame in
            guard let editor = window.firstResponder as? NSTextView, editor.isFieldEditor else { return false }
            return frame.width > 180 && frame.height < 45 && frame.minY < 100
        }
        return try XCTUnwrap(window.firstResponder as? NSTextView)
    }

    private func focusList(_ window: IgnoredKeyWindow, in host: NSView) throws {
        try focus(window, in: host, target: "the Dictionary list") {
            $0.width > 300 && $0.height > 150
        }
    }

    private func focus(_ window: IgnoredKeyWindow, in host: NSView, target: String, limit: Int = 16,
                       matching matches: (CGRect) -> Bool) throws {
        var visited: [CGRect] = []
        for _ in 0..<limit {
            try advanceFocus(window)
            guard let frame = focusedFrame(window, in: host) else { continue }
            if matches(frame) { return }
            visited.append(frame)
        }
        _ = try XCTUnwrap(nil as CGRect?, "Tab did not reach \(target). Visited: \(visited)")
    }

    private func activatePainted(_ label: String, in host: NSView, window: IgnoredKeyWindow) throws {
        let words = try lines(host)
        let rect = try XCTUnwrap(words.first { $0.text == label.lowercased() },
                                 "Missing painted \(label): \(words.map(\.text))").box
        try focus(window, in: host, target: "painted \(label)") {
            $0.insetBy(dx: -2, dy: -2).contains(CGPoint(x: rect.midX, y: rect.midY))
        }
        try pressSpace(window)
    }

    private func microphonePane(recording: Bool = false, reorder: @escaping ([String]) -> Void) -> SettingsView {
        SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] }, selectedDeviceID: { nil },
            prioritySnapshot: { SettingsDrawerLaneSSnapshotTests.micSnapshot() }, onReorderPriority: reorder,
            modelsStatus: { .loading }, onRefreshModelsStatus: {}, vocabularyRevision: { 0 },
            isRecordingActive: { recording }, initialTab: .general)
    }

    private func dictionaryPane(selected: Bool = false, onRemove: @escaping (String) -> Void = { _ in }) -> SettingsView {
        let entry = STTDictionaryEntry(canonical: "Kubernetes", variants: [])
        let preview = STTVocabularyPreview(updatedAt: "2026-01-01T00:00:00Z", entries: [entry],
            displayEntries: [STTDictionaryDisplayEntry(source: "personal", entry: entry)])
        return SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] }, selectedDeviceID: { nil },
            modelsStatus: { .loading }, onRefreshModelsStatus: {}, vocabularyPreview: { preview }, vocabularyRevision: { 0 },
            onRemovePromptTerm: onRemove,
            initialTab: .dictionary, initialDictionaryPreview: preview,
            initialSelectedTermRowID: selected ? "personal:Kubernetes" : nil)
    }

    private func withHost<V: View>(_ view: V, tab: SettingsTab?, expectedUnhandledKeys: [UInt16] = [],
                                   fallbackUnhandledKeys: Set<UInt16> = [],
                                   body: (NSView, IgnoredKeyWindow) throws -> Void) throws {
        let content: AnyView
        if let pane = view as? SettingsView, let tab {
            content = AnyView(pane.notchDrawerPane(tab))
        } else {
            content = AnyView(view)
        }
        let host = NSHostingView(rootView: VStack(spacing: 0) {
            content.frame(width: tab == nil ? 780 : 420, height: tab == nil ? 900 : 500)
            Text("M1 synthetic focus · solid backdrop; glass unsupported")
                .font(.system(size: 10)).foregroundStyle(.secondary).frame(height: 22)
        }.background(Color(white: 0.16)).environment(\.colorScheme, .dark))
        host.appearance = NSAppearance(named: .darkAqua)
        let window = IgnoredKeyWindow(contentRect: NSRect(x: 0, y: 0, width: tab == nil ? 780 : 420, height: tab == nil ? 922 : 522),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        VLOrderTestWindow(window)
        settle()
        try body(host, window)
        print("IGNORED_KEYS \(name) codes=\(window.ignoredKeys) fallback=\(window.usedKeyViewFallback)")
        if window.usedKeyViewFallback {
            let unexpected = Set(window.ignoredKeys).subtracting(fallbackUnhandledKeys)
            XCTAssertTrue(unexpected.isEmpty, "Unexpected unhandled keys: \(unexpected.sorted())")
        } else {
            XCTAssertEqual(window.ignoredKeys, expectedUnhandledKeys, "Ignored-key coverage must remain explicit")
        }
        XCTAssertFalse(NSApp.isActive)
    }

    private func settle() { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }
    /// Traverse the real AppKit key-view loop without asking an inactive window
    /// to interpret Tab, which macOS 27 can route straight to noResponder.
    private func advanceFocus(_ window: IgnoredKeyWindow) throws {
        if !window.usedKeyViewFallback {
            let ignoredBeforeTab = window.ignoredKeys.count
            try window.sendEvent(key("\t", code: 48, window: window))
            settle()
            guard ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 27,
                  window.ignoredKeys.dropFirst(ignoredBeforeTab).contains(48) else { return }
            window.usedKeyViewFallback = true
        }
        window.recalculateKeyViewLoop()
        if let editor = window.firstResponder as? NSTextView, editor.isFieldEditor,
           let field = editor.delegate as? NSView {
            window.selectKeyView(following: field)
        } else {
            window.selectNextKeyView(nil)
        }
        settle()
    }

    private func pressSpace(_ window: NSWindow) throws {
        try window.sendEvent(key(" ", code: 49, window: window))
        settle()
    }
    private func key(_ text: String, code: UInt16, window: NSWindow,
                     modifiers: NSEvent.ModifierFlags = []) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: text,
            charactersIgnoringModifiers: text, isARepeat: false, keyCode: code))
    }
    private func focusedFrame(_ window: NSWindow, in host: NSView) -> CGRect? {
        guard let focus = window.firstResponder as? NSView else { return nil }
        return focus.convert(focus.bounds, to: host)
    }
    private func lines(_ host: NSView) throws -> [SettingsDrawerLaneSLayoutTests.Word] {
        let bitmap = try EtanQA0510Tests.fixedScaleBitmap(host)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: XCTUnwrap(bitmap.cgImage), options: [:]).perform([request])
        return (request.results ?? []).compactMap { observation in
            guard let text = observation.topCandidates(1).first?.string else { return nil }
            let b = observation.boundingBox
            return .init(text: text.lowercased(), box: CGRect(x: b.minX * host.bounds.width,
                y: (1 - b.maxY) * host.bounds.height, width: b.width * host.bounds.width, height: b.height * host.bounds.height))
        }
    }
    private func paintedDifference(_ a: NSBitmapImageRep, _ b: NSBitmapImageRep, in rect: CGRect) -> CGFloat {
        let scale = CGFloat(a.pixelsWide) / 420
        var largest: CGFloat = 0
        for y in Int(rect.minY * scale)..<Int(rect.maxY * scale) {
            for x in Int(rect.minX * scale)..<Int(rect.maxX * scale) {
                guard let c = a.colorAt(x: x, y: y), let d = b.colorAt(x: x, y: y) else { continue }
                largest = max(largest, abs(c.redComponent - d.redComponent), abs(c.greenComponent - d.greenComponent))
            }
        }
        return largest
    }
    private func save(_ host: NSView, as name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["VOICEBAR_S4_PNG_DIR"] else { return }
        let bitmap = try EtanQA0510Tests.fixedScaleBitmap(host)
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            .write(to: URL(fileURLWithPath: dir).appendingPathComponent(name + ".png"))
    }
}
