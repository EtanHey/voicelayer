import AppKit
import SwiftUI
@testable import VoiceBarUI
import Vision
import XCTest

/// Before: copy this and the invariant test into the pinned main tree and compile with
/// `-Xswiftc -DCOHERENCE_CAPSULE_BASELINE`.
/// After: run on the candidate with the same output directory. History clicks stay in an offscreen test panel.
@MainActor
final class NotchCapsuleButtonShotsTests: XCTestCase {
    private static let appearances: [(NSAppearance.Name, String)] = [(.aqua, "light"), (.darkAqua, "dark")]
    private static let historyStates: [(name: String, clicks: [String], play: String, copy: String)] = [
        ("rest", [], "Play", "Copy"),
        ("playing", ["Play"], "Stop", "Copy"),
        ("copied", ["Copy"], "Play", "Copied"),
        ("playing-copied", ["Play", "Copy"], "Stop", "Copied"),
    ]

    #if !COHERENCE_CAPSULE_BASELINE
    func testDisabledCapsulesDimPlateAndInkInBothAppearances() throws {
        for (appearance, name) in Self.appearances {
            let enabled = try capsuleContrast(appearance: appearance, prominent: false, enabled: true)
            XCTAssertGreaterThan(enabled.plate, 0.03, "\(name) enabled plate must be visible")
            XCTAssertGreaterThan(enabled.ink, 0.2, "\(name) enabled ink must be visible")

            for prominent in [false, true] {
                let disabled = try capsuleContrast(appearance: appearance, prominent: prominent, enabled: false)
                let state = "\(name), prominent: \(prominent)"
                XCTAssertLessThanOrEqual(disabled.plate, enabled.plate, "\(state) disabled plate")
                XCTAssertLessThan(disabled.ink, enabled.ink, "\(state) disabled ink")
            }
        }
    }

    func testBackToReadingPlateHidesContentBeneathItInBothAppearances() throws {
        let size = CGSize(width: 190, height: 44)
        for (appearance, name) in Self.appearances {
            let notchAppearance: VoiceBarNotchAppearance = appearance == .darkAqua ? .dark : .light
            func capture(over backdrop: Color) throws -> NSBitmapImageRep {
                let view = TeleprompterReturnToReadingButton {}
                    .frame(width: size.width, height: size.height)
                    .background(backdrop)
                    .environment(\.voiceBarNotchAppearance, notchAppearance)
                let host = CapsuleOffscreenHost(view, size: size, appearance: appearance)
                defer { host.close() }
                let frame = try XCTUnwrap(host.tooltipFrame("Follow the voice again"))
                XCTAssertEqual(frame.midX, size.width / 2, accuracy: 0.5)
                XCTAssertEqual(frame.midY, size.height / 2, accuracy: 0.5)
                return try XCTUnwrap(host.image()?.representations.first as? NSBitmapImageRep)
            }
            let red = try capture(over: .red)
            let blue = try capture(over: .blue)
            let x = red.pixelsWide / 2
            let y = red.pixelsHigh / 2
            XCTAssertNotEqual(red.colorAt(x: 0, y: y), blue.colorAt(x: 0, y: y), "\(name) fixture backdrops")
            XCTAssertEqual(red.colorAt(x: x, y: y), blue.colorAt(x: x, y: y),
                           "\(name) capsule must hide the underlying content")
        }
    }

    private func capsuleContrast(appearance: NSAppearance.Name, prominent: Bool, enabled: Bool) throws
        -> (plate: CGFloat, ink: CGFloat)
    {
        let dark = appearance == .darkAqua
        let palette = VoiceBarNotchContrastPalette.resolve(for: dark ? .dark : .light)
        let view = NotchCapsuleButton(title: "Add", palette: palette, prominent: prominent,
                                      isEnabled: enabled, valueWidth: 56) {}
            .frame(width: 96, height: 40)
            .background(Color(white: dark ? 0.16 : 0.80))
        let host = CapsuleOffscreenHost(view, size: CGSize(width: 96, height: 40), appearance: appearance)
        defer { host.close() }
        let bitmap = try XCTUnwrap(host.image()?.representations.first as? NSBitmapImageRep)

        func brightness(x: Int, y: Int) throws -> CGFloat {
            let pixel = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB))
            return (pixel.redComponent + pixel.greenComponent + pixel.blueComponent) / 3
        }

        // Sample the backing surface and the flat plate beside the text at the horizontal midline.
        let backdrop = try brightness(x: 8, y: 40)
        let plate = try brightness(x: 50, y: 40)
        var inkContrast: CGFloat = 0
        for y in 24..<56 {
            for x in 66..<126 {
                inkContrast = max(inkContrast, abs(try brightness(x: x, y: y) - plate))
            }
        }
        return (abs(plate - backdrop), inkContrast)
    }
    #endif

    func testFullHistoryActionRowFitsProductionWidth() throws {
        let directory = ProcessInfo.processInfo.environment["VOICEBAR_CAPSULE_HISTORY_SHOTS_DIR"]
            .map { URL(fileURLWithPath: $0, isDirectory: true) }
        try checkHistoryActionRows(shotsDirectory: directory)
        if let directory { try writeHistorySheet(to: directory) }
    }

    private func writeHistorySheet(to directory: URL) throws {
        let width = NotchHistoryMorph.bodyWidth - 2 * NotchHistoryMorph.listHorizontalInset
        let images = try Self.historyStates.map { state in
            try Self.appearances.map { _, appearance in
                let file = "history-\(appearance)-\(state.name).png"
                return try XCTUnwrap(NSImage(contentsOf: directory.appendingPathComponent(file)), file)
            }
        }
        let sheet = VStack(spacing: 6) {
            HStack(spacing: 12) {
                Text("Light").frame(width: width)
                Text("Dark").frame(width: width)
            }
            .font(.headline)
            ForEach(images.indices, id: \.self) { index in
                Text(["Rest", "Stop", "Copied", "Stop and Copied"][index])
                HStack(spacing: 12) {
                    Image(nsImage: images[index][0]).resizable().frame(width: width, height: 98)
                    Image(nsImage: images[index][1]).resizable().frame(width: width, height: 98)
                }
            }
        }
        .foregroundStyle(.black)
        .padding(12)
        .background(Color(white: 0.90))
        try CapsuleOffscreenHost(sheet, size: CGSize(width: 2 * width + 36, height: 558), appearance: .aqua)
            .write(to: directory.appendingPathComponent("history-actions.png"))
    }

    private func checkHistoryActionRows(shotsDirectory: URL?) throws {
        let width = NotchHistoryMorph.bodyWidth - 2 * NotchHistoryMorph.listHorizontalInset
        let inset = NotchHistoryPresentation.rowLeadingPadding - 4
        for (appearance, name) in Self.appearances {
            var restingFrames: [CGRect]?
            for (state, clicks, play, copy) in Self.historyStates {
                let pane = CapsuleOffscreenHost.history(width: width, appearance: appearance)
                defer { pane.close() }
                for click in clicks { try pane.clickTooltip(click) }
                let tooltips = [play, copy, "Paste into the app you were using", "Re-transcribe", "Show in Finder"]
                let frames = try tooltips.map { try XCTUnwrap(pane.tooltipFrame($0), "\(name) / \(state): \($0)") }
                if let directory = shotsDirectory {
                    try pane.write(to: directory.appendingPathComponent("history-\(name)-\(state).png"))
                }
                let span = frames.dropFirst().reduce(frames[0]) { $0.union($1) }
                print("HISTORY_ROW \(name) \(state): width=\(width) span=\(span.minX)...\(span.maxX) (\(span.width) pt)")
                XCTAssertGreaterThanOrEqual(span.minX, inset - 0.5)
                XCTAssertLessThanOrEqual(span.maxX, width - inset + 0.5, "\(name) / \(state) clips the action row")
                for (left, right) in zip(frames, frames.dropFirst()) {
                    XCTAssertLessThanOrEqual(left.maxX, right.minX + 0.5, "\(name) / \(state) overlaps action buttons")
                }
                let ink = try pane.recognizedActionTitles()
                for title in [play, copy, "Paste", "Re-transcribe"] {
                    let expected = title.lowercased().filter(\.isLetter)
                    XCTAssertTrue(ink.contains(expected), "\(name) / \(state) hides \(title): \(ink)")
                }
                XCTAssertFalse(ink.contains("finder"), "\(name) / \(state) draws a Finder title")
                XCTAssertLessThan(frames[4].width, 40, "\(name) / \(state) Finder must fit a single glyph")
                if let restingFrames {
                    XCTAssertEqual(frames, restingFrames, "\(name) / \(state) moves the action capsules")
                } else {
                    restingFrames = frames
                }
            }
        }
    }

    private enum Site: String, CaseIterable {
        case drawer = "Settings drawer"
        case history = "History detail"
        case reader = "Back to reading"
        case speed = "Playback speed"

        var title: String {
            switch self {
            case .drawer: "Add term"
            case .history: "Re-transcribe"
            case .reader: "Back to reading"
            case .speed: "1.25×"
            }
        }

        var symbol: String? {
            switch self {
            case .drawer: "plus"
            case .history: "arrow.clockwise"
            case .reader: "arrow.down.to.line"
            case .speed: nil
            }
        }
    }

    private enum Sample: String, CaseIterable {
        case rest, pressed, disabled, prominent
        case reducedMotion = "pressed, Reduce Motion"
    }

    func testWriteCapsuleStateSheetWhenRequested() throws {
        guard let path = ProcessInfo.processInfo.environment["VOICEBAR_CAPSULE_SHOTS_DIR"], !path.isEmpty else {
            throw XCTSkip("Set VOICEBAR_CAPSULE_SHOTS_DIR to write the capsule comparisons")
        }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let size = CGSize(width: 640, height: 1080)
        let light = try appearancePanel(.aqua)
        let dark = try appearancePanel(.darkAqua)
        let panel = VStack(spacing: 10) {
            light
            dark
        }
        .frame(width: size.width, height: size.height, alignment: .top)
        .background(Color(white: 0.4))

        let before = directory.appendingPathComponent("capsules-main.png")
        #if COHERENCE_CAPSULE_BASELINE
        try CapsuleOffscreenHost(panel, size: size, appearance: .aqua).write(to: before)
        #else
        let baseline = try XCTUnwrap(NSImage(contentsOf: before), "Render the pinned main sheet first")
        let comparison = HStack(spacing: 0) {
            Image(nsImage: baseline).resizable().frame(width: size.width, height: size.height)
            panel
        }
        let target = directory.appendingPathComponent("capsules-before-after.png")
        if let historyPath = ProcessInfo.processInfo.environment["VOICEBAR_CAPSULE_HISTORY_BASELINE_DIR"] {
            let prior = URL(fileURLWithPath: historyPath, isDirectory: true)
            let current = directory.appendingPathComponent("history-candidate", isDirectory: true)
            try FileManager.default.createDirectory(at: current, withIntermediateDirectories: true)
            try checkHistoryActionRows(shotsDirectory: current)
            let history = try historyComparison(prior: prior, current: current, columnWidth: size.width)
            let sheet = VStack(spacing: 0) {
                comparison
                history
            }
            try CapsuleOffscreenHost(sheet, size: CGSize(width: size.width * 2, height: size.height + 1_025),
                                     appearance: .aqua).write(to: target)
        } else {
            try CapsuleOffscreenHost(comparison, size: CGSize(width: size.width * 2, height: size.height),
                                     appearance: .aqua).write(to: target)
        }
        #endif
    }

    private func historyComparison(prior: URL, current: URL, columnWidth: CGFloat) throws -> some View {
        let historyWidth = NotchHistoryMorph.bodyWidth - 2 * NotchHistoryMorph.listHorizontalInset
        let rows = try Self.appearances.flatMap { _, appearance in
            try Self.historyStates.map { state in
                let filename = "history-\(appearance)-\(state.name).png"
                let before = try XCTUnwrap(NSImage(contentsOf: prior.appendingPathComponent(filename)), filename)
                let after = try XCTUnwrap(NSImage(contentsOf: current.appendingPathComponent(filename)), filename)
                return ("\(appearance.capitalized) · \(state.name)", before, after)
            }
        }
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 0) {
                Text("History action row · round 1").frame(width: columnWidth)
                Text("History action row · round 2").frame(width: columnWidth)
            }
            .font(.headline)
            ForEach(rows.indices, id: \.self) { index in
                Text(rows[index].0).frame(maxWidth: .infinity)
                HStack(spacing: 0) {
                    Image(nsImage: rows[index].1).resizable()
                        .frame(width: historyWidth, height: 98).frame(width: columnWidth)
                    Image(nsImage: rows[index].2).resizable()
                        .frame(width: historyWidth, height: 98).frame(width: columnWidth)
                }
            }
        }
        .frame(height: 1_025, alignment: .top)
        .background(Color(white: 0.9))
        .foregroundStyle(.black)
    }

    private func appearancePanel(_ appearance: NSAppearance.Name) throws -> some View {
        let dark = appearance == .darkAqua
        let palette = VoiceBarNotchContrastPalette.resolve(for: dark ? .dark : .light)
        let wings = try VoiceState.playbackSpeeds.map { speed in
            let host = CapsuleOffscreenHost.readingWing(speed: speed, appearance: appearance)
            _ = try XCTUnwrap(host.tooltipFrame("Playback speed"), "Wing at \(speed) has no speed chip")
            return try XCTUnwrap(host.image(), "Could not render wing at \(speed)")
        }
        return VStack(alignment: .leading, spacing: 5) {
            #if COHERENCE_CAPSULE_BASELINE
            Text(dark ? "Main · Dark" : "Main · Light").font(.headline)
            #else
            Text(dark ? "Candidate · Dark" : "Candidate · Light").font(.headline)
            #endif
            HStack(spacing: 0) {
                Text("State").frame(width: 140, alignment: .leading)
                ForEach(Site.allCases, id: \.self) {
                    Text($0.rawValue).frame(width: 118)
                }
            }
            .font(.system(size: 10))
            ForEach(Sample.allCases, id: \.self) { sample in
                HStack(spacing: 0) {
                    Text(sample.rawValue).frame(width: 140, alignment: .leading)
                    ForEach(Site.allCases, id: \.self) { site in
                        self.cell(site, sample: sample, palette: palette)
                            .frame(width: 118, height: 30)
                    }
                }
            }
            Text("Reading wing at each speed").font(.headline)
            ForEach(wings.indices, id: \.self) { index in
                HStack(spacing: 8) {
                    Text(VoiceState.speedLabel(VoiceState.playbackSpeeds[index]))
                        .monospacedDigit()
                        .frame(width: 48, alignment: .leading)
                    Image(nsImage: wings[index])
                }
            }
        }
        .padding(10)
        .foregroundStyle(palette.primary.color)
        .background(dark ? Color(white: 0.16) : Color(white: 0.80))
        .environment(\.colorScheme, dark ? .dark : .light)
    }

    private func cell(_ site: Site, sample: Sample, palette: VoiceBarNotchContrastPalette) -> some View {
        let pressed = sample == .pressed || sample == .reducedMotion
        let reducedMotion = sample == .reducedMotion
        #if COHERENCE_CAPSULE_BASELINE
        // The three local renderers had no prominent state. Only the reader had an explicit press cue.
        let scale = site == .reader ? TeleprompterReturnPress.scale(isPressed: pressed, reduceMotion: reducedMotion) : 1
        let opacity = site == .reader
            ? TeleprompterReturnPress.opacity(isPressed: pressed, reduceMotion: reducedMotion) : 1
        return baselineCell(site, sample: sample, palette: palette).scaleEffect(scale).opacity(opacity)
        #else
        let button = site == .speed
            ? NotchCapsuleButton(value: site.title, width: VoiceBarPresentation.readingSpeedChipWidth,
                                 title: site.rawValue, palette: palette, size: .compact) {}
            : NotchCapsuleButton(title: site.title, palette: palette, systemImage: site.symbol) {}
        var state = button
        state.isEnabled = sample != .disabled
        state.prominent = sample == .prominent
        return state.label
            .scaleEffect(NotchCapsulePressStyle.scale(isPressed: pressed, reduceMotion: reducedMotion))
            .opacity(NotchCapsulePressStyle.opacity(isPressed: pressed, reduceMotion: reducedMotion))
        #endif
    }

    #if COHERENCE_CAPSULE_BASELINE
    @ViewBuilder
    private func baselineCell(_ site: Site, sample: Sample, palette: VoiceBarNotchContrastPalette) -> some View {
        // Source recipes from main's History action, return button and speed chip, with a fixed fixture label.
        switch site {
        case .drawer:
            NotchDrawerButton(title: site.title, palette: palette, prominent: sample == .prominent,
                              isEnabled: sample != .disabled, systemImage: site.symbol) {}
        case .history, .reader:
            let reader = site == .reader
            HStack(spacing: 4) {
                Image(systemName: site.symbol ?? "").font(.system(size: reader ? 9 : 10.5, weight: .semibold))
                Text(site.title).font(.system(size: reader ? 11 : 11.5, weight: .medium))
                    .lineLimit(1)
                    .fixedSize()
            }
            .foregroundStyle(palette.primary.color)
            .padding(.horizontal, reader ? 8 : 7)
            .frame(height: reader ? 20 : 24)
            .background(Capsule().fill(reader ? palette.subtleTrack.color : palette.primary.color.opacity(0.1)))
            .opacity(!reader && sample == .disabled ? 0.45 : 1)
        case .speed:
            Text(site.title)
                .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .frame(width: VoiceBarPresentation.readingSpeedChipWidth, height: 18)
                .background(Capsule().fill(palette.subtleTrack.color))
                .foregroundStyle(palette.secondary.color)
        }
    }
    #endif
}

@MainActor
final class CapsuleOffscreenHost {
    private final class Router: BarCommandRouting {
        func handlePrimaryTap() {}
        func handleCancel() {}
        func handleStop() {}
        func handleReplay() {}
        func handleRetranscribeHistoryEntry(recordingPath _: String) {}
    }

    private let host: NSHostingView<AnyView>
    private let window: NSWindow

    init(_ view: some View, size: CGSize, appearance: NSAppearance.Name, sendsFixtureInput: Bool = false) {
        let content = AnyView(view.frame(width: size.width, height: size.height))
        let frame = NSRect(origin: .zero, size: size)
        if sendsFixtureInput {
            let pillHost = PillHostingView(rootView: content)
            pillHost.frame = frame
            let panel = FloatingPillPanel(content: pillHost)
            panel.isPillDragEnabled = false
            window = panel
            host = pillHost
        } else {
            host = NSHostingView(rootView: content)
            window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        }
        window.isReleasedWhenClosed = false
        host.appearance = NSAppearance(named: appearance)
        host.frame = frame
        window.appearance = host.appearance
        window.contentView = host
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        if sendsFixtureInput { window.orderBack(nil) }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.layoutSubtreeIfNeeded()
    }

    func close() {
        window.orderOut(nil)
        window.contentView = nil
        window.close()
    }

    static func readingWing(speed: Double, appearance: NSAppearance.Name) -> CapsuleOffscreenHost {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
            keepsExpandedInDevState: false
        )
        state.isConnected = true
        state.hotkeyEnabled = true
        state.isCollapsed = false
        state.handleEvent(["type": "state", "state": "speaking", "text": "Synthetic reading wing.",
                           "request_id": "fixture", "playback_id": "fixture", "generation": 1])
        state.handleEvent(["type": "playback_session", "speed": speed])
        state.dismissTeleprompter()
        let bar = BarView(state: state, commandRouter: Router(), onOpenSettings: {}, onOpenHistory: {})
        let backdrop = Color(white: appearance == .darkAqua ? 0.16 : 0.80)
        return CapsuleOffscreenHost(bar.environment(\.visualRenderTime, 1.25).background(backdrop),
                                    size: CGSize(width: 442, height: 40), appearance: appearance)
    }

    static func history(width: CGFloat, appearance: NSAppearance.Name) -> CapsuleOffscreenHost {
        let dark = appearance == .darkAqua
        let detail = NotchHistoryDetail.dictation(RecentTranscriptionEntry(
            text: "Synthetic History detail with all five actions.",
            recordingPath: #filePath, createdAt: Date(timeIntervalSinceReferenceDate: 1)
        ))
        // The source file stands in for an existing path. Playback is injected and never reads it.
        var actions = NotchHistoryDetailActions.inert
        actions.copy = { _ in true }
        actions.playback = SettingsAudioPlayback(start: { _ in true }, stop: {})
        let view = NotchHistoryDetailView(detail: detail, palette: .resolve(for: dark ? .dark : .light),
                                          actions: actions, onBack: {})
        return CapsuleOffscreenHost(view.background(Color(white: dark ? 0.16 : 0.80))
            .environment(\.colorScheme, dark ? .dark : .light), size: CGSize(width: width, height: 98),
            appearance: appearance, sendsFixtureInput: true)
    }

    func clickTooltip(_ title: String) throws {
        let frame = try XCTUnwrap(tooltipFrame(title))
        let point = host.convert(NSPoint(x: frame.midX, y: frame.midY), to: nil)
        for eventType in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(
                with: eventType, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                pressure: eventType == .leftMouseUp ? 0 : 1
            )))
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.layoutSubtreeIfNeeded()
    }

    func tooltipFrame(_ text: String) -> CGRect? {
        func find(in view: NSView) -> NSView? {
            if view.toolTip == text { return view }
            return view.subviews.lazy.compactMap { find(in: $0) }.first
        }
        guard let view = find(in: host) else { return nil }
        return view.convert(view.bounds, to: host)
    }

    func image() -> NSImage? {
        guard let bitmap = bitmap() else { return nil }
        let image = NSImage(size: host.bounds.size)
        image.addRepresentation(bitmap)
        return image
    }

    func recognizedActionTitles() throws -> String {
        let image = try XCTUnwrap(bitmap()?.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.recognitionLanguages = ["en-US"]
        request.regionOfInterest = CGRect(x: 0, y: 0, width: 1, height: 0.34)
        try VNImageRequestHandler(cgImage: image).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            .joined().lowercased()
            .replacingOccurrences(of: "\u{0441}", with: "c") // Vision can read the C in Copy as Cyrillic.
            .filter(\.isLetter)
    }

    func write(to url: URL) throws {
        let data = try XCTUnwrap(bitmap()?.representation(using: .png, properties: [:]))
        try data.write(to: url, options: .atomic)
    }

    private func bitmap() -> NSBitmapImageRep? {
        let size = host.bounds.size
        guard let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(size.width * 2), pixelsHigh: Int(size.height * 2),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { return nil }
        bitmap.size = size
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return bitmap
    }
}
