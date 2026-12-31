import Foundation
import XCTest
@testable import VoiceBarUI

@MainActor
final class NotchUpdateChildExitTests: XCTestCase {
    // The production launcher creates the user's log directory even with an injected runner.
    // Substitute only the launcher. Keep a real child alive until after update() returns.
    private final class Launcher: VoiceBarUpdateLaunching, @unchecked Sendable {
        let isAvailable = true
        let child = Process()
        let gate = Pipe()
        private(set) var attempts = 0
        let failAtLaunch: Bool

        init(failAtLaunch: Bool) {
            self.failAtLaunch = failAtLaunch
        }

        func launch() throws {
            attempts += 1
            // A retry is observable without ever starting a second process.
            guard !failAtLaunch, attempts == 1 else { throw CocoaError(.executableLoad) }
            child.executableURL = URL(fileURLWithPath: "/bin/bash")
            child.arguments = ["--noprofile", "--norc", "-c", "read -r -t 3 release; exit 1"]
            child.environment = [:]
            child.standardInput = gate
            child.standardOutput = FileHandle.nullDevice
            child.standardError = FileHandle.nullDevice
            try child.run()
        }
    }

    private func exerciseFailure(atLaunch: Bool) async throws {
        let launcher = Launcher(failAtLaunch: atLaunch)
        let controller = NotchUpdateController(
            installed: .init(version: "2.3.0", commit: nil), describe: nil,
            check: VoiceBarVersionCheck(fetch: { "cask \"voicebar\" do\n  version \"2.4.0\"\nend\n" }),
            launcher: launcher, isDictating: { false }
        )
        var checks = 0
        controller.onStatus = { _ in checks += 1 }
        await controller.checkForUpdates()
        XCTAssertTrue(controller.canUpdate)
        controller.update()
        XCTAssertEqual(launcher.attempts, 1)

        if !atLaunch {
            defer { if launcher.child.isRunning { launcher.child.terminate() } }
            guard launcher.child.isRunning else { return XCTFail("child must outlive launch") }
            XCTAssertEqual(controller.phase, .updating)
            XCTAssertFalse(controller.canUpdate)
            controller.update()
            XCTAssertEqual(launcher.attempts, 1, "do not overlap running updaters")
            try launcher.gate.fileHandleForWriting.close()
            for _ in 0..<100 {
                if !launcher.child.isRunning { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            guard !launcher.child.isRunning else { return XCTFail("fixture did not exit") }
            XCTAssertEqual(launcher.child.terminationStatus, 1)
            for _ in 0..<100 {
                if controller.phase != .updating { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
        }

        XCTAssertNotEqual(controller.phase, .updating)
        XCTAssertTrue(controller.canUpdate, "retry must be possible before another check")
        await controller.checkForUpdates()
        XCTAssertEqual(checks, 2, "the controller must accept a fresh check")
        XCTAssertEqual(controller.phase, .available(version: "2.4.0"))
        controller.update()
        XCTAssertEqual(launcher.attempts, 2, "a retry reaches the launcher")
    }

    func testPreflightFailureAfterLaunchReenablesCheckAndRetry() async throws {
        try await exerciseFailure(atLaunch: false)
    }

    func testSynchronousLaunchFailureReenablesCheckAndRetry() async throws {
        try await exerciseFailure(atLaunch: true)
    }
}
