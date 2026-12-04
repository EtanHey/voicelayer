import AppKit
import OffscreenTestSupport
import SwiftUI
import XCTest

@testable import VoiceBarUI

/// #1950 uses a window-less render for selected-label contrast. The compositor can omit a selected label in an
/// offscreen window even when the same control draws it window-less.
@MainActor final class TabStripReferenceRenderTests: XCTestCase {
    private struct Strip {
        let name: String
        let tabs: [GlassTab]
        let keyboard: Bool
    }

    private var strips: [Strip] {
        let history = SettingsHistoryScopeTabs.tabs
        return [
            Strip(name: "settings-drawer", tabs: NotchSettingsDrawer.glassTabs, keyboard: false),
            Strip(name: "history-drawer", tabs: history, keyboard: false),
            Strip(name: "settings-drawer-history", tabs: history, keyboard: false),
            Strip(name: "settings-window-history", tabs: history, keyboard: true),
        ]
    }

    private let canvas = CGSize(width: VoiceBarNotchContract.historyBodyWidth, height: 56)

    func testSelectedSegmentLabelContrastsInBothAppearances() throws {
        for strip in strips {
            let labels = strip.tabs.map(\.title)
            let twin = GlassTabSegmentedControl(labels: labels)
            twin.configure(labels: labels, selected: 0, accessibilityLabel: strip.name,
                           controlSize: .small, capsule: .automatic)
            let size = twin.intrinsicContentSize
            XCTAssertGreaterThan(size.width, 0)
            XCTAssertLessThan(size.width, canvas.width - 16)
            XCTAssertLessThanOrEqual(size.height, 24, strip.name)
            for dark in [false, true] {
                let host = host(strip, selection: 0, dark: dark)
                let image = try EtanQA0510Tests.fixedScaleBitmap(host, scale: 2)
                let first: (CGFloat, CGFloat) = strip.tabs.count == 5 ? (0.065, 0.10) : (0.08, 0.18)
                let box = CGRect(x: 8 + size.width * first.0, y: 8 + size.height * 0.30,
                                 width: size.width * first.1, height: size.height * 0.4)
                XCTAssertGreaterThanOrEqual(Self.inkPixels(in: image, box: box), 6,
                    "\(strip.name), dark=\(dark): no contrasting selected-label pixels")
            }
        }
    }

    func testIntrinsicWidthTracksLabelsWithoutLayingOutTheShownControl() {
        let bar = GlassTabSegmentedControl(labels: ["A", "B", "C"])
        bar.configure(labels: ["A", "B", "C"], selected: 0, accessibilityLabel: "Tabs",
                      controlSize: .small, capsule: .automatic)
        let short = bar.intrinsicContentSize.width
        bar.configure(labels: ["Overview", "All scheduled backups", "Jobs"], selected: 1,
                      accessibilityLabel: "Tabs", controlSize: .small, capsule: .automatic)
        let long = bar.intrinsicContentSize.width
        XCTAssertGreaterThan(short, 0)
        XCTAssertGreaterThan(long, short)
        XCTAssertEqual(bar.selectedSegment, 1)
        bar.layoutSubtreeIfNeeded()
        #if DEBUG
        XCTAssertEqual(bar.laidOutIntrinsicWidthForTesting, long, accuracy: 0.5)
        #endif
    }

    // This explicitly exercises the compositor-limited non-key fixture in addition to the reference's window-less one.
    func testRenderRowsForReview() throws {
        guard let path = ProcessInfo.processInfo.environment["VOICEBAR_TABS_COHERENCE_RENDER_DIR"] else {
            throw XCTSkip("Set VOICEBAR_TABS_COHERENCE_RENDER_DIR to write the native control renders")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        for strip in strips {
            for dark in [false, true] {
                let mode = dark ? "dark" : "light"
                for selection in strip.tabs.indices {
                    let windowless = host(strip, selection: selection, dark: dark)
                    try write(windowless, as: "\(strip.name)-\(mode)-selected-\(selection)", in: directory)
                    // AppKit caches the window-less paint. Mount a fresh control before its first layout.
                    let root = host(strip, selection: selection, dark: dark, layoutImmediately: false)
                    let window = NSPanel(contentRect: root.frame, styleMask: [.borderless, .nonactivatingPanel],
                                         backing: .buffered, defer: false)
                    window.isReleasedWhenClosed = false
                    window.appearance = root.appearance
                    window.contentView = root
                    defer { window.contentView = nil; window.close() }
                    VLOrderTestWindow(window)
                    XCTAssertFalse(window.isKeyWindow)
                    layout(root)
                    try write(root, as: "\(strip.name)-\(mode)-nonkey-selected-\(selection)", in: directory)
                    if selection == 0 && !strip.keyboard {
                        let control = try XCTUnwrap(HostedHistoryScopeBar.surface(in: root, label: strip.name))
                        let point = NSPoint(x: control.bounds.width / 8, y: control.bounds.midY)
                        let cell = try XCTUnwrap(control.cell)
                        if cell.startTracking(at: point, in: control) {
                            defer { cell.stopTracking(last: point, current: point, in: control, mouseIsUp: false) }
                            try write(root, as: "\(strip.name)-\(mode)-nonkey-press", in: directory)
                        }
                    }
                }
                for progress in strip.keyboard ? [] : [0.25, 0.50, 0.75] {
                    let root = host(strip, selection: 0, dark: dark, progress: progress)
                    try write(root, as: "\(strip.name)-\(mode)-swipe-\(Int(progress * 100))", in: directory)
                }
                try write(host(strip, selection: 1, dark: dark, reduceMotion: true),
                          as: "\(strip.name)-\(mode)-reduce-motion", in: directory)
            }
        }
    }

    /// Site context in a real nonactivating panel. The four hosts use production views and an injected fixture archive.
    func testRenderProductionPlacementsNonKey() throws {
        guard let path = ProcessInfo.processInfo.environment["VOICEBAR_TABS_COHERENCE_RENDER_DIR"] else {
            throw XCTSkip("Set VOICEBAR_TABS_COHERENCE_RENDER_DIR to write the placement renders")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        for dark in [false, true] {
            let appearance: VoiceBarNotchAppearance = dark ? .dark : .light
            let palette = VoiceBarNotchContrastPalette.resolve(for: appearance)
            let archive = NotchHistoryArchiveStore(loadAsk: { _ in [] }, loadSpeech: { _ in [] })
            let history = NotchHistoryCategoryPanel(
                dictations: NotchHistoryPanel(
                    entries: [RecentTranscriptionEntry(text: "A synthetic recording for the History fixture.")],
                    activeRetranscriptionPath: nil, palette: palette, onCopy: { _ in true },
                    onPaste: { _ in }, onRetranscribe: { _ in }
                ), archive: archive
            )
            let recordings = SettingsHistoryPage(groups: [], hasMore: false)
            let asks = SettingsAskHistoryPage(groups: [], hasMore: false)
            let settings = SettingsView(hotkeyEnabled: true, missingPermissions: [], availableDevices: { [] },
                                        selectedDeviceID: { nil }, modelsStatus: { .loading }, onRefreshModelsStatus: {},
                                        vocabularyRevision: { 0 }, historyPage: { _ in recordings },
                                        initialHistoryPage: recordings, askHistoryPage: { _ in asks },
                                        historySearchPage: { _, _ in recordings }, askHistorySearchPage: { _, _ in asks },
                                        searchPrewarm: {}, initialAskHistoryPage: asks, initialTab: .history)
            for (placement, view, label) in [
                ("settings-drawer", AnyView(NotchSettingsDrawer(selectedTab: .general, appearance: appearance,
                    context: NotchSettingsDrawerContext(updates: nil), onSelectTab: { _ in })), "Settings tabs"),
                ("history-drawer", AnyView(history), NotchHistoryPresentation.categorySelectorLabel),
                ("settings-drawer-history", AnyView(NotchSettingsDrawer(selectedTab: .history, appearance: appearance,
                    context: NotchSettingsDrawerContext(updates: nil), history: { AnyView(history) },
                    onSelectTab: { _ in })), NotchHistoryPresentation.categorySelectorLabel),
                ("settings-window-history", AnyView(settings), "History scope"),
            ] {
                let isSettingsWindow = placement == "settings-window-history"
                let size = isSettingsWindow ? CGSize(width: 780, height: 620) : CGSize(width: 404, height: 262)
                let root = view.frame(width: size.width, height: size.height, alignment: .top)
                    .background(Color(nsColor: .windowBackgroundColor))
                    .environment(\.colorScheme, dark ? .dark : .light)
                let host = NSHostingView(rootView: root)
                host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                host.frame = CGRect(origin: .zero, size: size)
                let panel = NSPanel(contentRect: host.frame, styleMask: [.borderless, .nonactivatingPanel],
                                    backing: .buffered, defer: false)
                panel.isReleasedWhenClosed = false
                panel.appearance = host.appearance
                panel.contentView = host
                defer { panel.contentView = nil; panel.close() }
                VLOrderTestWindow(panel)
                XCTAssertFalse(panel.isKeyWindow)
                layout(host)
                let control = try XCTUnwrap(HostedHistoryScopeBar.surface(in: host, label: label))
                let mode = dark ? "dark" : "light"
                try write(host, as: "\(placement)-\(mode)-placement-nonkey", in: directory)
                // NSSegmentedCell's synchronous tracking calls exercise press presentation without dispatching input.
                let point = NSPoint(x: control.bounds.width / 8, y: control.bounds.midY)
                if let cell = control.cell, cell.startTracking(at: point, in: control) {
                    defer { cell.stopTracking(last: point, current: point, in: control, mouseIsUp: false) }
                    try write(host, as: "\(placement)-\(mode)-placement-nonkey-press", in: directory)
                }
            }
        }
    }

    private func host(_ strip: Strip, selection: Int, dark: Bool, progress: Double? = nil,
                      reduceMotion: Bool = false, layoutImmediately: Bool = true) -> NSHostingView<AnyView> {
        let pager = GlassTabPager(count: strip.tabs.count, selection: selection)
        if let progress {
            pager.grab(at: 1)
            pager.drag(by: progress, at: 1.01)
        }
        let root = GlassTabBar(pager: pager, tabs: strip.tabs, accessibilityLabel: strip.name,
                               handlesKeyboard: strip.keyboard)
            .padding(8)
            .frame(width: canvas.width, height: canvas.height, alignment: .topLeading)
            .background(Color(nsColor: .windowBackgroundColor))
            .environment(\.colorScheme, dark ? .dark : .light)
            .environment(\.voiceBarReduceMotionOverride, reduceMotion)
        let view = NSHostingView(rootView: AnyView(root))
        view.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        view.frame = CGRect(origin: .zero, size: canvas)
        if layoutImmediately { layout(view) }
        return view
    }

    private func layout(_ view: NSView) {
        view.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.06))
        view.layoutSubtreeIfNeeded()
    }

    private func write(_ view: NSView, as name: String, in directory: URL) throws {
        let bitmap = try EtanQA0510Tests.fixedScaleBitmap(view, scale: 2)
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: directory.appendingPathComponent("\(name).png"))
    }

    private static func inkPixels(in bitmap: NSBitmapImageRep, box: CGRect) -> Int {
        let scale = CGFloat(bitmap.pixelsWide) / bitmap.size.width
        var luma: [CGFloat] = []
        for y in Int(box.minY * scale)..<Int(box.maxY * scale) {
            for x in Int(box.minX * scale)..<Int(box.maxX * scale) {
                guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) else { continue }
                luma.append(0.2126 * color.redComponent + 0.7152 * color.greenComponent + 0.0722 * color.blueComponent)
            }
        }
        guard !luma.isEmpty else { return 0 }
        let median = luma.sorted()[luma.count / 2]
        return luma.filter { abs($0 - median) > 0.2 }.count
    }
}
