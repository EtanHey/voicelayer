import AppKit
import SwiftUI
@testable import VoiceBarUI
import XCTest

@MainActor
final class DictationShortcutAlignmentTests: XCTestCase {
    func testSettingsWindowAlignsDictationShortcut() throws {
        try assertAligned(SettingsDrawerLaneSSnapshotTests.pane(.general, advanced: false),
                          width: 860, surface: "window")
    }

    func testNotchDrawerAlignsDictationShortcut() throws {
        try assertAligned(SettingsDrawerLaneSSnapshotTests.drawer(.general, updates: nil),
                          width: 420, surface: "drawer")
    }

    func testSettingsWindowAlignsDictationKeyPicker() throws {
        let bindings = HotkeyBindingsModel(bindings: .defaults, apply: { _, done in done(nil) })
        try assertAligned(SettingsDrawerLaneSSnapshotTests.pane(.general, advanced: false, bindings: bindings),
                          width: 860, surface: "window-picker")
    }

    func testNotchDrawerAlignsDictationKeyPicker() throws {
        let rebound = VoiceBarHotkeyBindings(key: .f6, forward: .dictation, back: .returnKey)
        let bindings = HotkeyBindingsModel(bindings: rebound, apply: { _, done in done(nil) })
        try assertAligned(SettingsDrawerLaneSSnapshotTests.drawer(.general, updates: nil, bindings: bindings),
                          width: 420, surface: "drawer-picker")
    }

    private func assertAligned(_ view: some View, width: CGFloat, surface: String) throws {
        var titleFrame: CGRect?
        var controls: [String: CGRect] = [:]
        let instrumented = view
            .onPreferenceChange(SettingsTextAuditKey.self) { entries in
                titleFrame = entries.first { $0.text == SettingsGeneralCopy.dictationKeyTitle }?.frame
            }
            .onPreferenceChange(SettingsControlFrameKey.self) { controls = $0 }

        let screenshot = ProcessInfo.processInfo.environment["S5_OUTPUT"] == nil ? nil : surface
        _ = try SettingsPolishS5Tests.render(instrumented, width: width, height: 960, name: screenshot)
        let label = try XCTUnwrap(titleFrame)
        let keyControl = try XCTUnwrap(controls["dictation-key-cap"])
        let button = try XCTUnwrap(controls["dictation-key-check"])
        print("\(surface) vertical centres (pt): label=\(label.midY), key=\(keyControl.midY), button=\(button.midY)")
        XCTAssertGreaterThan(keyControl.minX, label.maxX)
        XCTAssertGreaterThan(button.minX, keyControl.maxX)
        let centres = [label.midY, keyControl.midY, button.midY]
        XCTAssertLessThanOrEqual(try XCTUnwrap(centres.max()) - XCTUnwrap(centres.min()), 0.5, surface)
    }
}
