import AppKit
import OffscreenTestSupport
import SwiftUI
import XCTest

@testable import VoiceBarUI

/// Finds the actual mounted native tab strip. The measuring twin has no superview.
@MainActor enum HostedHistoryScopeBar {
    static func surface(in root: NSView, label: String = "History scope") -> GlassTabSegmentedControl? {
        if let bar = root as? GlassTabSegmentedControl, bar.accessibilityLabel() == label { return bar }
        for child in root.subviews {
            if let bar = surface(in: child, label: label) { return bar }
        }
        return nil
    }

    static func click(_ segment: Int, in surface: GlassTabSegmentedControl) {
        surface.selectedSegment = segment
        surface.sendAction(surface.action, to: surface.target)
    }

    static func point(_ segment: Int, in surface: GlassTabSegmentedControl) throws -> NSPoint {
        let frames = surface.segmentFrames()
        let frame = try XCTUnwrap(frames.indices.contains(segment) ? frames[segment] : nil)
        return surface.convert(NSPoint(x: frame.midX, y: frame.midY), to: nil)
    }
}

@MainActor final class NativeFixScopeAXTests: XCTestCase {
    /// Model an unobscured Settings window without displaying the test window on screen.
    private final class UnobscuredWindow: NSWindow {
        override var occlusionState: NSWindow.OcclusionState { .visible }
    }

    func testScopeClickCommitsWithin50Milliseconds() throws {
        var selection = SettingsHistoryScope.recording
        var committedAt: TimeInterval?
        let binding = Binding(get: { selection }, set: {
            selection = $0
            committedAt = ProcessInfo.processInfo.systemUptime
        })
        let host = NSHostingView(rootView: SettingsHistoryScopeTabs(selection: binding))
        let window = UnobscuredWindow(contentRect: NSRect(x: 0, y: 0, width: 274, height: 40),
                                      styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        VLOrderTestWindow(window)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertTrue(window.isVisible)
        let surface = try XCTUnwrap(HostedHistoryScopeBar.surface(in: host))

        let clickedAt = ProcessInfo.processInfo.systemUptime
        HostedHistoryScopeBar.click(1, in: surface)
        XCTAssertEqual(selection, .ask, "The native click must commit in the same turn")
        let deadline = clickedAt + 1
        while committedAt == nil, ProcessInfo.processInfo.systemUptime < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        let elapsed = try XCTUnwrap(committedAt) - clickedAt
        print("Settings History scope click-to-commit: \(elapsed * 1000) ms")
        XCTAssertLessThan(elapsed, 0.05)
    }

    func testEachTabExposesRadioRoleAndSelectedValue() throws {
        var selection = SettingsHistoryScope.recording
        let binding = Binding(get: { selection }, set: { selection = $0 })
        let host = NSHostingView(rootView: SettingsHistoryScopeTabs(selection: binding))
        host.frame = CGRect(x: 0, y: 0, width: 274, height: 40)
        let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        VLOrderTestWindow(window)

        func layout() {
            host.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
            host.layoutSubtreeIfNeeded()
        }
        func elements(_ root: Any, depth: Int = 0) -> [any NSAccessibilityProtocol] {
            guard depth < 20, let element = root as? any NSAccessibilityProtocol else { return [] }
            return [element] + (element.accessibilityChildren() ?? []).flatMap { elements($0, depth: depth + 1) }
        }
        func tabs(in control: GlassTabSegmentedControl) throws -> [any NSAccessibilityProtocol] {
            let tree = elements(control)
            let roles = tree.compactMap { $0.accessibilityRole()?.rawValue }
            // AppKit exposes its tabs-role capsule as a tab group on macOS 27 and a radio group on older systems.
            let group = try XCTUnwrap(tree.first {
                $0.accessibilityRole() == .tabGroup || $0.accessibilityRole() == .radioGroup
            }, "native roles: \(roles)")
            XCTAssertEqual(control.accessibilityLabel(), "History scope")
            let radios = elements(group).filter { $0.accessibilityRole() == .radioButton }
            XCTAssertEqual(radios.compactMap { $0.accessibilityLabel() }, SettingsHistoryScope.allCases.map(\.title))
            return radios
        }

        layout()
        let surface = try XCTUnwrap(HostedHistoryScopeBar.surface(in: host))
        var dump: [[String: Any]] = []
        for (index, scope) in SettingsHistoryScope.allCases.enumerated() {
            HostedHistoryScopeBar.click(index, in: surface)
            XCTAssertEqual(selection, scope)
            host.layoutSubtreeIfNeeded()
            let radios = try tabs(in: surface)
            let tab = try XCTUnwrap(radios.first { $0.accessibilityLabel() == scope.title })
            let value = tab.accessibilityValue()
            XCTAssertTrue(tab.isAccessibilitySelected() || (value as? NSNumber)?.intValue == 1,
                          "Selected radio AX state/value: \(scope.title)")
            dump.append(["tab": scope.title,
                         "groupRole": elements(surface).compactMap { $0.accessibilityRole()?.rawValue }
                             .first { $0 == NSAccessibility.Role.tabGroup.rawValue || $0 == NSAccessibility.Role.radioGroup.rawValue } ?? "nil",
                         "role": tab.accessibilityRole()?.rawValue ?? "nil",
                         "selectedValue": String(describing: value), "label": tab.accessibilityLabel() ?? "nil"])
        }
        if let output = ProcessInfo.processInfo.environment["NATIVEFIX_OUTPUT"] {
            try JSONSerialization.data(withJSONObject: dump, options: [.prettyPrinted, .sortedKeys])
                .write(to: URL(fileURLWithPath: output).appendingPathComponent("stock-tab-ax.json"))
        }
    }
}
