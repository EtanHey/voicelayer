import AppKit
import XCTest

/// Let a freshly hosted view publish the same geometry across two run-loop turns.
/// Sample only layout, never the pixels, target position or result being tested.
@MainActor
func waitForHostedLayout<Geometry: Equatable>(
    _ host: NSView, _ name: String, timeout: Duration = .seconds(1),
    file: StaticString = #filePath, line: UInt = #line,
    geometry: () -> Geometry?
) {
    let deadline = ContinuousClock.now.advanced(by: timeout)
    var previous: Geometry?
    repeat {
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        host.layoutSubtreeIfNeeded()
        host.displayIfNeeded()
        let current = geometry()
        if let current, current == previous { return }
        previous = current
    } while ContinuousClock.now < deadline
    XCTFail("\(name) layout did not settle", file: file, line: line)
}
