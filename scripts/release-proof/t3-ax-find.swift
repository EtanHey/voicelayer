#!/usr/bin/env swift
// Read-only: list T3 window titles and the AXStaticText values the proof driver looks for. Posts no input and
// presses nothing. It does not set AXManualAccessibility, but any AX query can still lead Chromium to turn its
// accessibility tree on for that T3 process (the runbook's T3AX1 note).
// Default: values containing both "dictation" and "lead" (the driver's sidebar row), "working", or NEEDLE.
// --all prints every AXStaticText value (first 60 characters).
// Usage: swift scripts/release-proof/t3-ax-find.swift [--all] [NEEDLE]
import AppKit
import ApplicationServices
var args = Array(CommandLine.arguments.dropFirst())
let all = args.contains("--all")
args.removeAll { $0 == "--all" }
let needle = args.first ?? ""
guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.t3tools.t3code").first else { print("T3 not running"); exit(1) }
let root = AXUIElementCreateApplication(app.processIdentifier)
func value(_ node: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, name as CFString, &result) == .success else { return nil }; return result
}
var pending = (value(root, kAXWindowsAttribute) as? [AXUIElement] ?? []), count = 0
for window in pending { print("window: \(value(window, kAXTitleAttribute) as? String ?? "?")") }
while let node = pending.popLast(), count < 50_000 {
    count += 1
    if (value(node, kAXRoleAttribute) as? String) == kAXStaticTextRole, let text = value(node, kAXValueAttribute) as? String {
        let lower = text.lowercased()
        if all {
            print("text: \(text.prefix(60))")
        } else if (lower.contains("dictation") && lower.contains("lead")) || lower.contains("working") || (!needle.isEmpty && text.contains(needle)) {
            print("text: \(text.prefix(120))")
        }
    }
    pending.append(contentsOf: value(node, kAXChildrenAttribute) as? [AXUIElement] ?? [])
}
print("traversed \(count)")
