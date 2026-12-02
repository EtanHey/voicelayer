// Read-only pasteboard watcher: logs every changeCount step with time. Never writes.
import AppKit
let board = NSPasteboard.general
var last = board.changeCount
let seconds = Double(CommandLine.arguments.dropFirst().first ?? "300") ?? 300
let end = Date().addingTimeInterval(seconds)
let fmt = ISO8601DateFormatter(); fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
print("\(fmt.string(from: Date())) start count=\(last)"); fflush(stdout)
while Date() < end {
    let c = board.changeCount
    if c != last {
        print("\(fmt.string(from: Date())) count=\(c) step=\(c - last)"); fflush(stdout)
        last = c
    }
    usleep(1000)
}
print("\(fmt.string(from: Date())) end count=\(last)")
