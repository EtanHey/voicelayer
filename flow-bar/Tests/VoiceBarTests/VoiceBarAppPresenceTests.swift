import AppKit
import SwiftUI
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// 2.3 SPEC (d) / lane U1: Dock + ⌘Tab for the resident app, the status item kept only as the polish alert, and the
/// Dock click. No real status item, Dock or activation-policy change: decisions and fakes only.
@MainActor
final class VoiceBarAppPresenceTests: XCTestCase {
    private final class FakePopover: MenuBarPopoverPresenting {
        var isShown = false
        var window: NSWindow?
        var onClose: ((MenuBarPopoverCloseCause) -> Void)?
        var onShow: () -> Void = {}

        func show(relativeTo _: NSButton) {
            onShow()
            isShown = true
        }

        func close() {
            guard isShown else { return }
            isShown = false
            onClose?(.other)
        }
    }

    func testResidentAppIsRegularAndAnIsolatedInstanceStaysAnAccessory() {
        XCTAssertEqual(VoiceBarAppPresence.activationPolicy(enforcesSingletonInstance: true), .regular)
        XCTAssertEqual(VoiceBarAppPresence.activationPolicy(enforcesSingletonInstance: false), .accessory)
        XCTAssertTrue(VoiceBarAppPresence.statusItemIsAlertOnly(.regular))
        XCTAssertFalse(VoiceBarAppPresence.statusItemIsAlertOnly(.accessory))
    }

    func testDockClickPlan() {
        XCTAssertEqual(VoiceBarAppPresence.dockReopenPlan(policy: .regular, isSnoozed: true),
                       .init(unsnooze: true, settingsTab: .general))
        XCTAssertEqual(VoiceBarAppPresence.dockReopenPlan(policy: .regular, isSnoozed: false),
                       .init(unsnooze: false, settingsTab: .general))
        XCTAssertEqual(VoiceBarAppPresence.dockReopenPlan(policy: .accessory, isSnoozed: true), .none)
    }

    /// The popover acknowledges the alert as it opens; the item must stay until that popover closes.
    func testAlertOnlyItemOutlivesTheAlertWhileItsPopoverIsOpen() {
        let popover = FakePopover()
        let button = NSButton()
        let item = MenuBarStatusItemController(button: button, presenter: popover, isMouseEvent: { false })
        var applied: [Bool] = []
        item.onVisibilityChange = { applied.append($0) }
        item.alertOnly = true
        XCTAssertFalse(item.isItemVisible, "no alert, no menu-bar item")
        item.setAlert(true)
        XCTAssertTrue(item.isItemVisible)
        popover.onShow = {
            item.setAlert(false)
            XCTAssertTrue(item.isItemVisible, "acknowledgement during show keeps the anchor")
        }
        _ = button.accessibilityPerformPress()
        item.setAlert(false)
        XCTAssertTrue(item.isItemVisible, "the open popover keeps its anchor")
        popover.close()
        XCTAssertFalse(item.isItemVisible)
        XCTAssertEqual(applied.last, false)
    }

    func testAccessoryInstanceKeepsTheStatusItem() {
        let item = MenuBarStatusItemController(button: NSButton(), presenter: FakePopover())
        XCTAssertTrue(item.isItemVisible)
        item.setAlert(false)
        XCTAssertTrue(item.isItemVisible)
    }

    func testDockClickOnTheRegularAppOpensSettingsAtGeneral() throws {
        let app = AppDelegate()
        app.appliedActivationPolicy = .regular
        defer { app.settingsWindowForTesting?.close() }
        let allowDefault = (app as NSApplicationDelegate).applicationShouldHandleReopen?(
            NSApplication.shared, hasVisibleWindows: false
        ) ?? true
        XCTAssertFalse(allowDefault, "AppKit's default reopen would surface the SwiftUI placeholder")
        XCTAssertEqual(app.settingsTabRequestForTesting?.tab, .general)
        let window = try XCTUnwrap(app.settingsWindowForTesting)
        XCTAssertTrue(window.isVisible)
        app.configurePillContextMenuForTesting()
        let settings = try XCTUnwrap(window.contentViewController as? NSHostingController<SettingsView>)
        settings.rootView.onVersionStatusChange(.available("2.3.1"))
        // 2.4 Lane A: the menu carries the same build-line status as the notch Settings drawer.
        XCTAssertEqual(app.pillContextMenuControllerForTesting.updateStatusProvider(), "update available: 2.3.1")
    }

    func testDockMenuExistsOnlyWithADockIcon() throws {
        let app = AppDelegate()
        XCTAssertNil((app as NSApplicationDelegate).applicationDockMenu?(NSApplication.shared))
        app.appliedActivationPolicy = .regular
        app.pillContextMenuControllerForTesting.versionProvider = { "2.4.7" }
        let menu = (app as NSApplicationDelegate).applicationDockMenu?(NSApplication.shared)
        let pillItems = app.pillContextMenuControllerForTesting.makeMenu().items.dropLast()
        XCTAssertEqual(menu?.items.map(\.title), pillItems.map(\.title))
        XCTAssertEqual(menu?.items.map(\.keyEquivalent), pillItems.map(\.keyEquivalent))
        XCTAssertNil(menu?.item(withTitle: "Quit VoiceBar"))
        let version = try XCTUnwrap(menu?.item(withTitle: "VoiceBar 2.4.7"))
        XCTAssertFalse(version.isEnabled)
        XCTAssertNil(version.view)
    }

    func testAppMenuCarriesVersionHideNotchAndHide() throws {
        let delegate = AppDelegate()
        let menu = VoiceBarMainMenu.make(appDelegate: delegate)
        let app = try XCTUnwrap(menu.items.first?.submenu)
        let version = try XCTUnwrap(app.item(withTitle: VoiceBarMainMenu.versionTitle()))
        XCTAssertFalse(version.isEnabled)
        XCTAssertNotNil(version.view, "static version uses a readable label rather than disabled command ink")
        XCTAssertEqual(app.item(withTitle: "Hide notch for 1 hour")?.action,
                       #selector(AppDelegate.hideNotchForOneHour(_:)))
        let hide = try XCTUnwrap(app.item(withTitle: "Hide VoiceBar"))
        XCTAssertEqual(hide.keyEquivalent, "h")
        XCTAssertEqual(hide.action, #selector(NSApplication.hide(_:)))
        XCTAssertEqual(app.item(withTitle: "Quit VoiceBar")?.keyEquivalent, "q")
        XCTAssertNotNil(menu.items.first { $0.submenu?.title == "Edit" }, "the Edit menu stays for text fields")
        let help = try XCTUnwrap(menu.item(withTitle: "Help")?.submenu?.item(withTitle: "VoiceBar Help"))
        XCTAssertEqual(help.action, #selector(AppDelegate.showVoiceBarHelp(_:)))
        XCTAssertTrue(help.target === delegate)

    }

    func testConfiguredVersionProviderAndUpdateMessages() {
        let app = AppDelegate()
        app.configurePillContextMenuForTesting()
        XCTAssertEqual(app.pillContextMenuControllerForTesting.updateStatusProvider(), "up to date")
        XCTAssertEqual(VoiceBarVersionStatus.available("2.3.1").menuMessage, "update to 2.3.1")
        XCTAssertEqual(VoiceBarVersionStatus.couldNotCheck.menuMessage, "check failed")
    }

    func testDockClickRestoresSnoozedNotch() {
        for timed in [false, true] {
            let app = AppDelegate()
            app.appliedActivationPolicy = .regular
            app.voiceState.sendCommand = { _ in }
            if timed { app.hideNotchForOneHour(nil) } else { app.voiceState.snooze() }
            XCTAssertTrue(app.voiceState.isHidden)
            _ = app.applicationShouldHandleReopen(NSApplication.shared, hasVisibleWindows: true)
            defer { app.unsnoozeNow(); app.settingsWindowForTesting?.close() }
            XCTAssertFalse(app.isSnoozed)
            XCTAssertFalse(app.voiceState.isHidden)
            XCTAssertEqual(app.settingsTabRequestForTesting?.tab, .general)
        }
    }

    /// ⌘H on a regular app hides every window that can hide; the notch hides only through the snooze.
    func testHideVoiceBarLeavesTheNotchPanel() {
        let panel = FloatingPillPanel(content: NSView(frame: NSRect(x: 0, y: 0, width: 10, height: 10)))
        XCTAssertFalse(panel.canHide)
    }
}
