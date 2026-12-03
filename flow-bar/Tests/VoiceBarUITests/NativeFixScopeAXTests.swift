import AppKit
import QuartzCore
import SwiftUI
import XCTest

@testable import VoiceBarUI

/// Hosted Settings fixtures have one drawable History control.
@MainActor enum HostedHistoryScopeBar {
    static func surface(in view: NSView) -> GlassTabPointerSurface.Surface? {
        if let surface = view as? GlassTabPointerSurface.Surface { return surface }
        for child in view.subviews {
            if let surface = Self.surface(in: child) { return surface }
        }
        return nil
    }

    static func click(_ segment: Int, in surface: GlassTabPointerSurface.Surface) {
        let slot = GlassTabMetrics.reference.slotFrames(SettingsHistoryScopeTabs.tabs)[segment]
        let point = CGPoint(x: slot.midX, y: slot.midY)
        let time = CACurrentMediaTime()
        surface.down?(point, time)
        surface.up?(point, time)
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
        func tabs() throws -> [any NSAccessibilityProtocol] {
            let group = try XCTUnwrap(elements(host).first { $0.accessibilityRole() == .radioGroup })
            XCTAssertEqual(group.accessibilityLabel(), "History scope")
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
            let radios = try tabs()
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
