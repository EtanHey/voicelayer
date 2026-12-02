#!/usr/bin/env swift
// Read-only AX diagnostics. Any AX query can enable Chromium accessibility (T3AX1).
// Raw window titles and text require --raw-private and are private operator output.
import AppKit
import ApplicationServices

var args = Array(CommandLine.arguments.dropFirst())
let rawPrivate = args.contains("--raw-private")
let all = args.contains("--all")
args.removeAll { $0 == "--raw-private" || $0 == "--all" }
guard args.count <= 1, args.first?.hasPrefix("--") != true, rawPrivate || !all else {
    fputs("Usage: t3-ax-find.swift [--raw-private [--all]] [NEEDLE]\n", stderr)
    exit(2)
}
let needle = args.first ?? ""
let running = NSRunningApplication.runningApplications(withBundleIdentifier: "com.t3tools.t3code")
guard running.count == 1, let app = running.first, !app.isTerminated else {
    fputs("Expected exactly one running T3 Code process\n", stderr)
    exit(1)
}
let root = AXUIElementCreateApplication(app.processIdentifier)
func value(_ node: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, name as CFString, &result) == .success else { return nil }
    return result
}
var pending = value(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
print("windows=\(pending.count)")
if rawPrivate {
    for window in pending { print("window: \(value(window, kAXTitleAttribute) as? String ?? "?")") }
}
var visited = 0, matches = 0
while let node = pending.popLast(), visited < 50_000 {
    visited += 1
    if (value(node, kAXRoleAttribute) as? String) == kAXStaticTextRole,
       let text = value(node, kAXValueAttribute) as? String {
        let lower = text.lowercased()
        if all || (lower.contains("dictation") && lower.contains("lead"))
            || lower.contains("working") || (!needle.isEmpty && text.contains(needle)) {
            matches += 1
            if rawPrivate { print("text: \(text.prefix(120))") }
        }
    }
    pending.append(contentsOf: value(node, kAXChildrenAttribute) as? [AXUIElement] ?? [])
}
print("traversed=\(visited) matches=\(matches)")
