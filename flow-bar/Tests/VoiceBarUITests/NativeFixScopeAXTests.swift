import AppKit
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
    func testEachTabExposesRadioRoleAndSelectedValue() throws {
        var selection = SettingsHistoryScope.recording
        let binding = Binding(get: { selection }, set: { selection = $0 })
        let host = NSHostingView(rootView: SettingsHistoryScopeTabs(selection: binding))
        host.frame = CGRect(x: 0, y: 0, width: 274, height: 40)
        let window = NSWindow(contentRect: host.frame, styleMask: .borderless, backing: .buffered, defer: true)
        window.contentView = host
        defer { window.contentView = nil }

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
            let group = try XCTUnwrap(elements(control).first { $0.accessibilityRole() == .radioGroup })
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
            layout()
            XCTAssertEqual(selection, scope)
            let radios = try tabs(in: surface)
            let tab = try XCTUnwrap(radios.first { $0.accessibilityLabel() == scope.title })
            let value = tab.accessibilityValue()
            XCTAssertTrue(tab.isAccessibilitySelected() || (value as? NSNumber)?.intValue == 1,
                          "Selected radio AX state/value: \(scope.title)")
            dump.append(["tab": scope.title, "groupRole": NSAccessibility.Role.radioGroup.rawValue,
                         "role": tab.accessibilityRole()?.rawValue ?? "nil",
                         "selectedValue": String(describing: value), "label": tab.accessibilityLabel() ?? "nil"])
        }
        if let output = ProcessInfo.processInfo.environment["NATIVEFIX_OUTPUT"] {
            try JSONSerialization.data(withJSONObject: dump, options: [.prettyPrinted, .sortedKeys])
                .write(to: URL(fileURLWithPath: output).appendingPathComponent("stock-tab-ax.json"))
        }
    }
}
