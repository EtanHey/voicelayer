import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// Before: copy this and the invariant test into the pinned main tree and compile with
/// `-Xswiftc -DCOHERENCE_CAPSULE_BASELINE`.
/// After: run on the candidate with the same output directory. No input events are sent.
@MainActor
final class NotchCapsuleButtonShotsTests: XCTestCase {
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
        try CapsuleOffscreenHost(comparison, size: CGSize(width: size.width * 2, height: size.height),
                                 appearance: .aqua)
            .write(to: directory.appendingPathComponent("capsules-before-after.png"))
        #endif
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
                                 title: site.rawValue, palette: palette) {}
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

    init(_ view: some View, size: CGSize, appearance: NSAppearance.Name) {
        host = NSHostingView(rootView: AnyView(view.frame(width: size.width, height: size.height)))
        let frame = NSRect(origin: .zero, size: size)
        window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        host.appearance = NSAppearance(named: appearance)
        host.frame = frame
        window.appearance = host.appearance
        window.contentView = host
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.layoutSubtreeIfNeeded()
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
