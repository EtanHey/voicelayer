import AppKit
import OffscreenTestSupport
import SwiftUI
import Vision

@testable import VoiceBarUI
import XCTest

/// Etan QA 1203 VB-3 / VB-4 / VB-12: the notch Dictionary pane's row rhythm, measured on an offscreen render.
/// Fixture terms only. Every measurement is in points on the 2x bitmap `SettingsDrawerLaneSSnapshotTests.render`
/// returns.
@MainActor final class DictionaryRowRhythmTests: XCTestCase {
    private static let fixture = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO"].map {
        STTDictionaryEntry(canonical: $0, variants: [])
    }

    private func pane(search: String = "", selected: String? = nil,
                      entries: [STTDictionaryEntry] = DictionaryRowRhythmTests.fixture) -> some View {
        let preview = STTVocabularyPreview(updatedAt: nil, entries: entries)
        return SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
            selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
            vocabularyPreview: { preview }, vocabularyRevision: { 0 }, initialTab: .dictionary,
            initialDictionarySearch: search, initialDictionaryPreview: preview,
            initialSelectedTermRowID: selected.map {
                STTDictionaryDisplayEntry(source: "personal", entry: STTDictionaryEntry(canonical: $0, variants: [])).rowID
            })
            .notchDrawerPane(.dictionary)
    }

    // MARK: Pixel helpers

    @MainActor private struct Pixels {
        let bitmap: NSBitmapImageRep
        var width: CGFloat { CGFloat(bitmap.pixelsWide) / 2 }
        var height: CGFloat { CGFloat(bitmap.pixelsHigh) / 2 }
        let background: CGFloat

        init(_ bitmap: NSBitmapImageRep) {
            self.bitmap = bitmap
            var counts: [Int: Int] = [:]
            let x = bitmap.pixelsWide - 2
            for y in 0..<bitmap.pixelsHigh {
                let v = Int(((bitmap.colorAt(x: x, y: y)?.redComponent ?? 0) * 255).rounded())
                counts[v, default: 0] += 1
            }
            background = CGFloat(counts.max { $0.value < $1.value }!.key) / 255
        }

        func value(_ px: Int, _ py: Int) -> CGFloat { bitmap.colorAt(x: px, y: py)?.redComponent ?? 0 }

        /// Pixel rows that are a flat fill different from the background across the quiet middle of the row
        /// (between the term text and the actions). Returns runs in points: hairlines are 1 pt, bands are taller.
        func flatRuns(from minX: CGFloat = 0.42, to maxX: CGFloat = 0.78) -> [ClosedRange<CGFloat>] {
            let xs = Array(stride(from: Int(width * minX * 2), to: Int(width * maxX * 2), by: 3))
            var rows: [Int] = []
            for py in 0..<bitmap.pixelsHigh {
                let values = xs.map { value($0, py) }
                guard let lo = values.min(), let hi = values.max(), hi - lo < 0.012,
                      abs((lo + hi) / 2 - background) > 0.02 else { continue }
                rows.append(py)
            }
            var runs: [ClosedRange<CGFloat>] = []
            var start: Int?
            var last = -10
            for py in rows {
                if py != last + 1 {
                    if let s = start { runs.append(CGFloat(s) / 2...CGFloat(last + 1) / 2) }
                    start = py
                }
                last = py
            }
            if let s = start { runs.append(CGFloat(s) / 2...CGFloat(last + 1) / 2) }
            return runs
        }

        func hairlines() -> [ClosedRange<CGFloat>] { flatRuns().filter { $0.upperBound - $0.lowerBound <= 1.01 } }
        func bands() -> [ClosedRange<CGFloat>] { flatRuns().filter { $0.upperBound - $0.lowerBound > 3 } }

        /// The horizontal extent of the fill on the given hairline.
        func span(of line: ClosedRange<CGFloat>) -> ClosedRange<CGFloat> {
            let py = Int(line.lowerBound * 2)
            let lineValue = value(bitmap.pixelsWide / 2, py)
            var lo = bitmap.pixelsWide / 2, hi = lo
            while lo > 0, abs(value(lo - 1, py) - lineValue) < 0.012 { lo -= 1 }
            while hi < bitmap.pixelsWide - 1, abs(value(hi + 1, py) - lineValue) < 0.012 { hi += 1 }
            return CGFloat(lo) / 2...CGFloat(hi + 1) / 2
        }

        /// Bright ink (text and glyphs) bounds inside a rect, in points.
        func ink(in rect: CGRect) -> CGRect? { NotchDesignPixels.inkBounds(bitmap, rect: rect) }
    }

    private func recognize(_ bitmap: NSBitmapImageRep) throws -> [(String, CGRect)] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: XCTUnwrap(bitmap.cgImage), options: [:]).perform([request])
        let w = CGFloat(bitmap.pixelsWide) / 2, h = CGFloat(bitmap.pixelsHigh) / 2
        return (request.results ?? []).compactMap { observation in
            guard let text = observation.topCandidates(1).first?.string else { return nil }
            let box = observation.boundingBox
            return (text, CGRect(x: box.minX * w, y: (1 - box.maxY) * h, width: box.width * w, height: box.height * h))
        }
    }

    private func textBox(_ words: [(String, CGRect)], _ needle: String) throws -> CGRect {
        try XCTUnwrap(words.first { $0.0.contains(needle) }?.1, "OCR found no \(needle) in \(words.map(\.0))")
    }

    // MARK: VB-3

    /// Filtered to one term: the query text, the "Your terms" heading text and the row text share one left edge.
    func testFilteredQueryHeadingAndRowTextShareOneLeftEdge() throws {
        let bitmap = try SettingsDrawerLaneSSnapshotTests.render(pane(search: "BRA"), height: 300, name: "rhythm-left-edge")
        let pixels = Pixels(bitmap)
        // OCR may read the search glyph or a chevron as a leading character, so each needle is located by its own
        // substring box, then its first ink column is measured inside that box.
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: XCTUnwrap(bitmap.cgImage), options: [:]).perform([request])
        var edges: [String: CGFloat] = [:]
        for needle in ["BRA", "Your terms", "BRAVO"] {
            let match = (request.results ?? []).compactMap { $0.topCandidates(1).first }.first { text in
                guard let range = text.string.range(of: needle) else { return false }
                return needle != "BRA" || !text.string[range.lowerBound...].hasPrefix("BRAVO")
            }
            let text = try XCTUnwrap(match, "OCR found no \(needle)")
            let box = try XCTUnwrap(text.boundingBox(for: text.string.range(of: needle)!)).boundingBox
            let rect = CGRect(x: box.minX * pixels.width - 2, y: (1 - box.maxY) * pixels.height,
                              width: 10, height: box.height * pixels.height)
            edges[needle] = try XCTUnwrap(pixels.ink(in: rect), "no ink for \(needle) in \(rect)").minX
        }
        print("RHYTHM left edges \(edges)")
        let values = Array(edges.values)
        XCTAssertLessThanOrEqual(values.max()! - values.min()!, 1.0,
                                 "query, heading and row text must start on one left edge: \(edges)")
    }

    /// The term's capitals and its actions sit on the centre of the row's slot between its two dividers.
    func testRowTextAndActionsCentreInTheirBand() throws {
        let bitmap = try SettingsDrawerLaneSSnapshotTests.render(pane(), height: 360, name: "rhythm-centre")
        let pixels = Pixels(bitmap)
        let words = try recognize(bitmap)
        let lines = pixels.hairlines()
        let bravo = try textBox(words, "BRAVO")
        let above = try XCTUnwrap(lines.last { $0.upperBound <= bravo.midY }, "no divider above BRAVO: \(lines)")
        let below = try XCTUnwrap(lines.first { $0.lowerBound >= bravo.midY }, "no divider below BRAVO: \(lines)")
        let slotMid = (above.upperBound + below.lowerBound) / 2
        let title = try XCTUnwrap(pixels.ink(in: CGRect(x: 0, y: above.upperBound + 1, width: 120,
                                                        height: below.lowerBound - above.upperBound - 2)))
        let actions = try XCTUnwrap(pixels.ink(in: CGRect(x: pixels.width - 26, y: above.upperBound + 1, width: 26,
                                                          height: below.lowerBound - above.upperBound - 2)))
        print("RHYTHM slot \(above)…\(below) mid=\(slotMid) title=\(title) actions=\(actions)")
        XCTAssertEqual(title.midY, slotMid, accuracy: 0.5, "title capitals centred in the row band")
        XCTAssertEqual(actions.midY, slotMid, accuracy: 0.5, "actions centred in the row band")
    }

    /// A row selected earlier, with the list not focused and no pointer over it, draws no band.
    func testNoHighlightBandWithoutFocusOrPointer() throws {
        let bitmap = try SettingsDrawerLaneSSnapshotTests.render(pane(selected: "BRAVO"), height: 360,
                                                                 name: "rhythm-stale-selection")
        let bands = Pixels(bitmap).bands().filter { $0.lowerBound > 50 }
        XCTAssertEqual(bands, [], "no highlight band may remain on a row the pointer and focus are not on")
    }

    /// M1 full run (macOS 27.2.1, round 2): with the selected row remembered, AppKit can hand the list or the
    /// selected row's action first-responder status on its own when the window orders front. Focus the system
    /// assigns is not the user working the list: no band may appear until the user clicks, arrows or deletes.
    /// Here the key-view loop is walked on the ordered (never key) window to assign that focus deterministically.
    func testSystemAssignedFocusDrawsNoBand() throws {
        let size = CGSize(width: SettingsDrawerLaneSSnapshotTests.drawerWidth, height: 360)
        let framed = pane(selected: "BRAVO").frame(width: size.width, height: size.height)
            .background(Color(white: 0.16)).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: framed)
        host.appearance = NSAppearance(named: .darkAqua)
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: .borderless,
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        VLOrderTestWindow(window)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.8))
        var responders: [String] = []
        for _ in 0..<6 {
            window.selectNextKeyView(nil)
            RunLoop.main.run(until: Date().addingTimeInterval(0.25))
            let responder = window.firstResponder
            responders.append(responder.map { String(describing: type(of: $0)) } ?? "nil")
            let bitmap = try EtanQA0510Tests.fixedScaleBitmap(host)
            let bands = Pixels(bitmap).bands().filter { $0.lowerBound > 50 }
            XCTAssertEqual(bands, [], "band drawn with system-assigned focus on \(responders.last!)")
        }
        print("RHYTHM key-view loop responders \(responders)")
    }

    // MARK: Keyboard paths (review round 1)
    //
    // SwiftUI keyboard focus cannot be driven offscreen: the offscreen policy never lets a test window become key,
    // and `makeFirstResponder` on a row's buttons does not update SwiftUI's FocusState (measured at 97fd3782d: the
    // band stayed while the unbound pencil held the responder). So the focus rule is a pure model the view drives
    // (`DictionaryListFocus`), tested here on the exact event sequences, and the two wiring points are pinned in
    // source like the pane's other pins (`DictionaryPaneTests`).

    /// Finding 1: list → pencil → ellipsis keeps the band; leaving for the search field removes it. The view
    /// reports focus moves on the next run-loop turn, so a hop between stops never passes through "no focus".
    func testFocusModelKeepsTheBandAcrossTheRowsActionStops() {
        var focus = DictionaryListFocus()
        focus.userWorkedList()
        focus.focusMoved(to: .list)
        XCTAssertTrue(focus.showsSelection, "list")
        focus.focusMoved(to: .action)
        XCTAssertTrue(focus.showsSelection, "pencil")
        focus.focusMoved(to: .action)
        XCTAssertTrue(focus.showsSelection, "ellipsis")
        focus.focusMoved(to: .elsewhere)
        XCTAssertFalse(focus.showsSelection, "search field")
        focus.focusMoved(to: .list)
        XCTAssertFalse(focus.showsSelection, "focus coming back on its own is not the user working the list")
    }

    /// Finding 2: arrow, Delete, Tab to the confirmation's Delete, Space. The confirmation takes focus (the user's
    /// hold on the list ends), then the delete hands focus back to the list as the user's own act.
    func testFocusModelReturnsTheBandAfterAConfirmedDelete() {
        var focus = DictionaryListFocus()
        focus.focusMoved(to: .list)
        focus.userWorkedList()                // arrow, then Delete
        focus.focusMoved(to: .elsewhere)      // the confirmation's Cancel, then its Delete
        XCTAssertFalse(focus.showsSelection)
        focus.returnedToListAfterDelete()     // Space on Delete: deleteTerm puts focus back on the list
        XCTAssertTrue(focus.showsSelection, "the successor row shows the band")
    }

    /// Bugbot on #1023: arrow, Delete, then Cancel (or Space on Cancel, or Escape). Backing out is the user's act too:
    /// the kept row gets focus and its band back, exactly as a confirmed delete returns them to the successor.
    func testFocusModelReturnsTheBandAfterACancelledDelete() {
        var focus = DictionaryListFocus()
        focus.focusMoved(to: .list)
        focus.userWorkedList()                // arrow, then Delete
        focus.focusMoved(to: .elsewhere)      // the confirmation's Cancel takes focus
        XCTAssertFalse(focus.showsSelection)
        focus.returnedToListAfterCancel()     // Cancel / Space / Escape: cancelTermRemoval gives the list back
        XCTAssertTrue(focus.showsSelection, "the kept row shows the band")
        XCTAssertEqual(focus.stop, .list)
    }

    /// Every way out of the delete confirmation goes through `cancelTermRemoval()`, which hands the list back as
    /// the user's. A bare `termRemoval = nil` inside the confirmation would leave the kept row unmarked.
    func testEveryDeleteCancelPathGivesTheListBack() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/VoiceBarUI/SettingsView.swift"), encoding: .utf8)
        let confirmation = try XCTUnwrap(source.components(separatedBy: "            if let removal = termRemoval {")
            .dropFirst().first?.components(separatedBy: ".accessibilityIdentifier(\"dictionary-delete-confirmation\")").first)
        XCTAssertFalse(confirmation.contains("termRemoval = nil"),
                       "no cancel path inside the confirmation may drop it without giving the list back")
        XCTAssertEqual(confirmation.components(separatedBy: "cancelTermRemoval()").count - 1, 4,
                       "Cancel, Space on Cancel, the notch Escape claim and onExitCommand")
        let cancel = try XCTUnwrap(source.components(separatedBy: "    private func cancelTermRemoval(").dropFirst().first?
            .components(separatedBy: "    private func ").first)
        XCTAssertTrue(cancel.contains("listFocus.returnedToListAfterCancel()"), "the return after a cancel is the user's")
        XCTAssertTrue(cancel.contains("focusedEditorField = .list"), "focus goes back to the list")
    }

    /// Review round 2, finding 2: the user arrowed to BRAVO, then another window came forward while Settings stayed
    /// visible. When the hosting window resigns key the band goes, and coming back to key on its own (no click,
    /// arrow or Delete) does not bring it back. The notifications are posted for the hosting window; it never
    /// becomes key (offscreen policy).
    func testBandGoesWhenTheWindowResignsKeyAndStaysGoneOnPassiveReturn() throws {
        let rowID = STTDictionaryDisplayEntry(source: "personal", entry: STTDictionaryEntry(canonical: "BRAVO", variants: [])).rowID
        let preview = STTVocabularyPreview(updatedAt: nil, entries: Self.fixture)
        let view = SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
            selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
            vocabularyPreview: { preview }, vocabularyRevision: { 0 }, initialTab: .dictionary,
            initialDictionaryPreview: preview, initialSelectedTermRowID: rowID,
            initialListFocus: DictionaryListFocus(stop: .list, userDriven: true))
            .notchDrawerPane(.dictionary)
        let size = CGSize(width: SettingsDrawerLaneSSnapshotTests.drawerWidth, height: 360)
        let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height)
            .background(Color(white: 0.16)).environment(\.colorScheme, .dark))
        host.appearance = NSAppearance(named: .darkAqua)
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: .borderless,
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        VLOrderTestWindow(window)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.8))
        func bands(_ bitmap: NSBitmapImageRep) -> [ClosedRange<CGFloat>] {
            Pixels(bitmap).bands().filter { $0.lowerBound > 50 && $0.upperBound < 290 }
        }
        let selected = bands(try EtanQA0510Tests.fixedScaleBitmap(host))
        // Another window resigning key (the notch drawer's panel is usually never key) leaves this band alone.
        let other = NSWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: true)
        other.isReleasedWhenClosed = false
        defer { other.close() }
        NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: other)
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        XCTAssertEqual(bands(try EtanQA0510Tests.fixedScaleBitmap(host)), selected,
                       "a resign for another window does not touch this list")
        NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        let resigned = try EtanQA0510Tests.fixedScaleBitmap(host)
        XCTAssertEqual(bands(resigned), [], "the band goes when the hosting window resigns key")
        // Selection hides the two dividers but preserves their space. Once visible,
        // they locate BRAVO in this window even if the whole list shifted by a point.
        let bravo = try textBox(recognize(resigned), "BRAVO")
        let lines = Pixels(resigned).hairlines()
        let top = try XCTUnwrap(lines.last { $0.upperBound <= bravo.midY }).upperBound
        let below = lines.filter { $0.lowerBound >= bravo.midY }
        let bottom = try XCTUnwrap(below.first).lowerBound
        let next = try XCTUnwrap(below.dropFirst().first).lowerBound
        XCTAssertEqual(next - bottom, 33, "BRAVO and CHARLIE keep the same row pitch")
        XCTAssertEqual(bottom - top, 32, "BRAVO occupies one full row")
        XCTAssertEqual(selected, [top...bottom], "the selection fills exactly BRAVO's slot")
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        XCTAssertEqual(bands(try EtanQA0510Tests.fixedScaleBitmap(host)), [],
                       "coming back to key on its own does not bring the band back")
    }

    /// The wiring the model depends on: both of a row's action stops report focus, and the delete's focus return
    /// is marked as the user's.
    func testRowActionsAndDeleteReturnAreWiredToTheFocusModel() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/VoiceBarUI/SettingsView.swift"), encoding: .utf8)
        let header = try XCTUnwrap(source.components(separatedBy: "    private func dictionaryEntryHeader(")
            .dropFirst().first?.components(separatedBy: "    private func confirmTermRemoval()").first)
        XCTAssertEqual(header.components(separatedBy: ".focused($focusedTermAction, equals:").count - 1, 2,
                       "the pencil and the ellipsis both report focus")
        let deleteTerm = try XCTUnwrap(source.components(separatedBy: "    private func deleteTerm(").dropFirst().first?
            .components(separatedBy: "    private func ").first)
        XCTAssertTrue(deleteTerm.contains("listFocus.returnedToListAfterDelete()"),
                      "the focus return after a delete is the user's")
    }

    /// The macOS table convention, as data: selection while the list has focus, a lighter hover, nothing else.
    func testHighlightFollowsFocusAndPointer() {
        typealias H = DictionaryRowHighlight
        XCTAssertEqual(H(selected: true, listFocused: true, hovered: false), .selection)
        XCTAssertEqual(H(selected: true, listFocused: true, hovered: true), .selection)
        XCTAssertEqual(H(selected: true, listFocused: false, hovered: false), .none)
        XCTAssertEqual(H(selected: false, listFocused: false, hovered: true), .hover)
        XCTAssertEqual(H(selected: true, listFocused: false, hovered: true), .hover)
        XCTAssertEqual(H(selected: false, listFocused: true, hovered: false), .none)
        // A divider touching a highlighted band is hidden, so the band never rests on a line.
        XCTAssertTrue(DictionaryRowHighlight.selection.hidesNeighbouringDividers)
        XCTAssertTrue(DictionaryRowHighlight.hover.hidesNeighbouringDividers)
        XCTAssertFalse(DictionaryRowHighlight.none.hidesNeighbouringDividers)
    }

    // MARK: VB-4

    /// Every divider spans the same x positions as the line under the search row: unfiltered, filtered, at the end.
    func testDividersSpanTheSearchRowLine() throws {
        let many = (1...30).map { STTDictionaryEntry(canonical: String(format: "TERM%02d", $0), variants: []) }
        let cases: [(String, AnyView, Bool)] = [
            ("unfiltered", AnyView(pane()), false),
            // Two matches (ALPHA, CHARLIE), so the filtered list has a row divider to measure.
            ("filtered", AnyView(pane(search: "HA")), false),
            ("end", AnyView(pane(entries: many)), true),
        ]
        for (name, view, end) in cases {
            let bitmap = try SettingsDrawerLaneSSnapshotTests.render(view, height: 300, name: "rhythm-dividers-\(name)",
                                                                     scrollToEnd: end)
            let pixels = Pixels(bitmap)
            let lines = pixels.hairlines()
            let toolbar = try XCTUnwrap(lines.first, "\(name): no line under the search row")
            // Without this the span loop below passes vacuously on a list that draws no dividers at all.
            XCTAssertGreaterThanOrEqual(lines.count - 1, 1, "\(name): at least one row divider is measured")
            let reference = pixels.span(of: toolbar)
            print("RHYTHM \(name) toolbar line \(toolbar) span \(reference); dividers \(lines.dropFirst().map { pixels.span(of: $0) })")
            for line in lines.dropFirst() {
                let span = pixels.span(of: line)
                XCTAssertEqual(span.lowerBound, reference.lowerBound, accuracy: 0.5, "\(name): divider at \(line) starts off")
                XCTAssertEqual(span.upperBound, reference.upperBound, accuracy: 0.5, "\(name): divider at \(line) ends off")
            }
        }
    }

    /// Scrolled to the end, the last row ends the list: no divider is drawn after it, and its band clears the
    /// pane's bottom fade (the grip lives below the pane).
    func testLastRowEndsTheListClearOfTheBottom() throws {
        let many = (1...30).map { STTDictionaryEntry(canonical: String(format: "TERM%02d", $0), variants: []) }
        let bitmap = try SettingsDrawerLaneSSnapshotTests.render(pane(entries: many), height: 300,
                                                                 name: "rhythm-end", scrollToEnd: true)
        let pixels = Pixels(bitmap)
        let words = try recognize(bitmap)
        let last = try textBox(words, "TERM30")
        let lines = pixels.hairlines()
        let after = lines.filter { $0.lowerBound > last.maxY }
        print("RHYTHM end last=\(last) pane=\(pixels.height) lines after=\(after)")
        XCTAssertEqual(after, [], "no divider after the last row")
        let ink = try XCTUnwrap(pixels.ink(in: CGRect(x: 0, y: last.minY - 6, width: 120, height: last.height + 12)))
        XCTAssertLessThanOrEqual(ink.maxY, pixels.height - DictionaryListMetrics.bottomFade - 4,
                                 "the last row is fully readable above the bottom fade")
    }

    // MARK: VB-12 item 7

    /// While searching, a section with no matches is not drawn, so a one-term result is not followed by an
    /// empty "Included terms (0 of N)" header and the void under it.
    func testSearchHidesSectionsWithNoMatches() throws {
        let bitmap = try SettingsDrawerLaneSSnapshotTests.render(pane(search: "BRA"), height: 300, name: "rhythm-filter")
        let words = try recognize(bitmap)
        XCTAssertNotNil(words.first { $0.0.contains("BRAVO") })
        XCTAssertNil(words.first { $0.0.contains("Included terms") }, "zero-match section header drawn while searching")
    }
}
