import Foundation
@testable import VoiceBar
import XCTest

/// w99, the recorder on its own: an open microphone always has an owner or a running limit, and every held sample
/// reaches the take. The key thread, main and the app are in `PressCaptureTests`.
final class PressRecorderTests: XCTestCase {
    private var logged: [String] = []

    private func makeRecorder(_ microphone: PacedMicrophone, limits: PressRecorder.Limits = .init(),
                              mayOpen: @escaping () -> Bool = { true }) throws -> PressRecorder {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(String(UUID().uuidString.prefix(8)))
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let recorder = PressRecorder(device: microphone, socketPath: PressRecorderServer.path(in: root.path), limits: limits, mayOpen: mayOpen)
        let lock = NSLock()
        recorder.log = { [weak self] line in lock.withLock { self?.logged.append(line) } }
        XCTAssertTrue(recorder.start())
        recorder.armed = true
        addTeardownBlock { recorder.shutdown(); try? FileManager.default.removeItem(at: root) }
        return recorder
    }

    private func wait(_ seconds: TimeInterval = 3, until condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition() { if Date() > deadline { return false }; usleep(2000) }
        return true
    }

    private func press(_ recorder: PressRecorder) throws -> PressRecorder.PressID { try XCTUnwrap(recorder.pressDown(at: PressRecorder.now())) }

    func testASlowDaemonGetsEverySampleSinceThePressAndTheMicrophoneIsClosedBeforeTheEnd() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        microphone.marker = PressRecorder.now() + 100_000_000
        let id = try press(recorder)
        usleep(200_000)
        let source = recorder.claim(press: id, takeID: "a", keepEarlySound: true)
        usleep(800_000) // The daemon is busy.
        let reader = try XCTUnwrap(RecorderReader(source))
        XCTAssertGreaterThan(reader.header["held_bytes"] as? Int ?? 0, PacedMicrophone.rate * 2 * 8 / 10)
        recorder.stop(takeID: "a")
        reader.readFrames()
        XCTAssertFalse(microphone.isOpen, "the end is announced only once the microphone is closed")
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertEqual(reader.samples.first, 0, "from the first sample the device gave")
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
        XCTAssertTrue(reader.samples.contains(PacedMicrophone.markerValue), "a sound 100 ms after the press")
        XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 115 / 100, "1 s and the 250 ms tail")
        XCTAssertLessThan(try XCTUnwrap(reader.firstSampleMs), 150)
        XCTAssertEqual(reader.ready?["from"] as? String, "key")
    }

    func testAPressNobodyClaimsIsClosedByItsLimitWhileMainIsStalled() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        _ = try press(recorder)
        XCTAssertTrue(wait { microphone.isOpen })
        Thread.sleep(forTimeInterval: 0.6) // Main does nothing at all.
        XCTAssertFalse(microphone.isOpen)
        XCTAssertFalse(recorder.hasUnclaimedPress)
    }

    func testATakeTheDaemonNeverFetchesIsClosedByTheLimitAndLogged() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        Thread.sleep(forTimeInterval: 0.6)
        XCTAssertFalse(microphone.isOpen)
        XCTAssertNil(RecorderReader(source), "its sound is gone too")
        XCTAssertEqual(logged.count, 1)
        XCTAssertTrue(logged.first?.contains("outcome=never-fetched") == true, "\(logged)")
    }

    func testAFetchedTakeOutlivesTheLimitAndClosesWhenTheDaemonIsGone() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        var reader: RecorderReader? = try XCTUnwrap(RecorderReader(source))
        reader?.readFrames { $0.samples.count > PacedMicrophone.rate * 8 / 10 }
        XCTAssertTrue(microphone.isOpen, "a dictation has no time limit here")
        XCTAssertNil(PacedMicrophone.gap(in: reader?.samples ?? []))
        reader = nil // The daemon restarted.
        XCTAssertTrue(wait { !microphone.isOpen }, "nobody owns this sound any more")
    }

    func testALostDeviceEndsTheTakeWithWhatItHeard() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        reader.readFrames { $0.samples.count > 3000 }
        microphone.lose("device-lost")
        reader.readFrames()
        XCTAssertEqual(reader.reason, "device-lost")
        XCTAssertFalse(microphone.isOpen)
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
    }

    func testOnlyTheTokenOfAClaimedTakeOpensItAndOnlyOnce() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertNil(RecorderReader(source, token: UUID().uuidString))
        let reader = try XCTUnwrap(RecorderReader(source))
        XCTAssertNil(RecorderReader(source), "a second reader gets nothing")
        reader.readFrames { $0.samples.count > 1000 }
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples), "and takes nothing from the first")
    }

    func testCancelClosesAtOnceAndTheDaemonStillGetsTheSound() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        usleep(300_000)
        recorder.stop(takeID: "a", keepTail: false)
        XCTAssertTrue(wait(0.2) { !microphone.isOpen })
        let reader = try XCTUnwrap(RecorderReader(source)).readFrames()
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 2 / 10, "a cancelled recording is archived too")
    }

    func testAPressDuringTheTailOfTheLastTakeSharesTheMicrophoneAndHasItsOwnSound() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let first = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        usleep(300_000)
        recorder.stop(takeID: "a")
        usleep(100_000)
        let second = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "b", keepEarlySound: true)))
        XCTAssertEqual(first.readFrames().reason, "stopped")
        XCTAssertEqual(microphone.opens, 1, "already open: the second press starts at once")
        usleep(200_000)
        recorder.stop(takeID: "b")
        second.readFrames()
        XCTAssertNil(PacedMicrophone.gap(in: first.samples))
        XCTAssertNil(PacedMicrophone.gap(in: second.samples))
        XCTAssertGreaterThan(second.samples.first ?? 0, PacedMicrophone.value(PacedMicrophone.rate * 3 / 10), "none of the first take's words")
        XCTAssertFalse(microphone.isOpen)
    }

    func testNothingOpensOverASpeakerBeforeTheDaemonHasMadeItQuiet() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let source = recorder.claim(press: nil, takeID: "a", keepEarlySound: false)
        usleep(200_000)
        XCTAssertEqual(microphone.opens, 0)
        let reader = try XCTUnwrap(RecorderReader(source)) // The daemon connects once the reply is parked.
        reader.readFrames { $0.samples.count > 1000 }
        XCTAssertEqual(microphone.opens, 1)
        XCTAssertEqual(reader.ready?["from"] as? String, "record")
    }

    func testNoPermissionOrADisabledMicrophoneOpensNothing() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, mayOpen: { false })
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        usleep(200_000)
        XCTAssertEqual(microphone.opens, 0)
        XCTAssertNil(RecorderReader(source), "the daemon then decides with its own check")
    }

    func testAReaderThatStopsReadingEndsTheTakeInsteadOfFillingMemory() throws {
        var limits = PressRecorder.Limits()
        limits.heldBytes = 16000
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        XCTAssertTrue(wait(5) { !microphone.isOpen })
        XCTAssertEqual(reader.readFrames().reason, "reader-stalled")
    }

    func testShutdownClosesTheMicrophoneAndRemovesTheSocket() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        _ = try press(recorder)
        XCTAssertTrue(wait { microphone.isOpen })
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: recorder.socketPath)[.posixPermissions] as? Int, 0o600)
        recorder.shutdown()
        XCTAssertFalse(microphone.isOpen)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recorder.socketPath))
        XCTAssertNil(recorder.pressDown(at: PressRecorder.now()))
    }

    func testOnlySocketsOfDeadVoiceBarsAreSwept() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let kept = ["rec-\(getpid()).sock", "rec-1.sock", "rec-x.sock", "other.sock"], dead = "rec-\(Int32.max).sock"
        for name in kept + [dead] { try Data().write(to: root.appendingPathComponent(name)) }
        PressRecorderServer.sweepStale(in: root.path)
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: root.path)), Set(kept))
    }

    func testAMicrophoneThatChangesItsRateKeepsTimeAndPitch() {
        var follower = RateFollower(step: 24000.0 / 48000.0, channels: 1)
        let input = (0 ..< 24000).map { Int16(10000 * sin(Double($0) * 2 * .pi * 440 / 24000)) }
        var output: [Int16] = []
        for start in stride(from: 0, to: input.count, by: 500) { output += follower.convert(Array(input[start ..< start + 500])) }
        XCTAssertEqual(output.count, 48000, accuracy: 2)
        let crossings = zip(output, output.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
        XCTAssertEqual(crossings, 440, accuracy: 2)
        XCTAssertEqual(CoreAudioPressRecorderDevice.int16(1.5), Int16.max)
        XCTAssertEqual(CoreAudioPressRecorderDevice.int16(-0.5), -16384, accuracy: 1)
    }

    /// The real daemon client against the real recorder: one wire format, checked from both sides.
    func testTheDaemonsOwnClientReadsTheWholeTake() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let source = try XCTUnwrap(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true))
        XCTAssertTrue(wait { (recorder.capturedSamples(takeID: "a") ?? 0) > 0 })
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let json = String(decoding: try JSONSerialization.data(withJSONObject: source), as: UTF8.self)
        let process = Process(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["bun", "-e", """
        import {openVoiceBarRecorder, parseRecorderSource} from './src/voicebar-recorder';
        let ready = null;
        const r = await openVoiceBarRecorder(parseRecorderSource(\(json)), (s) => { ready = s; });
        setTimeout(() => r.stop(), 500);
        const bytes = new Uint8Array(await new Response(r.stdout).arrayBuffer());
        await r.exited;
        const s = new Int16Array(bytes.buffer);
        let gap = -1;
        for (let i = 0; i < s.length; i++) if (s[i] !== i % 16000) { gap = i; break; }
        console.log(JSON.stringify({n: s.length, gap, reason: r.endReason(), rate: r.sampleRate, from: ready?.from, held: r.heldBytes > 0}));
        """]
        process.currentDirectoryURL = repo
        process.standardOutput = output
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let result = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any], String(decoding: data, as: UTF8.self))
        XCTAssertEqual(result["gap"] as? Int, -1)
        XCTAssertEqual(result["reason"] as? String, "stopped")
        XCTAssertEqual(result["rate"] as? Int, PacedMicrophone.rate)
        XCTAssertEqual(result["from"] as? String, "key")
        XCTAssertEqual(result["held"] as? Bool, true)
        XCTAssertGreaterThan(result["n"] as? Int ?? 0, PacedMicrophone.rate * 7 / 10)
    }
}
