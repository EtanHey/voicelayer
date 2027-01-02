import CoreAudio
import Foundation
@testable import VoiceBar
@testable import VoiceBarUI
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

    private func kept(_ recorder: PressRecorder) -> [KeptFile] { KeptFile.all(beside: recorder.socketPath) }

    /// Waits until the take has heard this much, instead of sleeping for as long.
    private func hear(_ milliseconds: Int, _ recorder: PressRecorder, _ takeID: String) -> Bool {
        wait { (recorder.capturedSamples(takeID: takeID) ?? 0) >= PacedMicrophone.rate * milliseconds / 1000 }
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
        XCTAssertTrue(wait { !microphone.isOpen }) // Main does nothing at all.
        XCTAssertFalse(recorder.hasUnclaimedPress)
        XCTAssertTrue(kept(recorder).isEmpty, "a press nobody made a dictation is not a recording")
    }

    func testATakeTheDaemonNeverFetchesIsClosedByTheLimitAndKept() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        var over: [PressRecordingEnd] = []
        let lock = NSLock()
        recorder.onEnded = { takeID, end in lock.withLock { if takeID == "a" { over.append(end) } } }
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertTrue(hear(100, recorder, "a"))
        recorder.stop(takeID: "a")
        XCTAssertTrue(wait { !kept(recorder).isEmpty }, "a dictation is never thrown away")
        XCTAssertFalse(microphone.isOpen)
        XCTAssertTrue(wait { lock.withLock { over } == [.kept] }, "the bar hears that nobody took it")
        XCTAssertNil(RecorderReader(source), "nobody gets it twice")
        let file = try XCTUnwrap(kept(recorder).first)
        XCTAssertTrue(file.name.hasSuffix("-captured-a.wav"), file.name)
        XCTAssertEqual([file.permissions, file.channels, file.rate], [0o600, 1, PacedMicrophone.rate])
        XCTAssertEqual(file.samples.first, 0)
        XCTAssertNil(PacedMicrophone.gap(in: file.samples))
        XCTAssertGreaterThan(file.samples.count, PacedMicrophone.rate / 10)
        XCTAssertEqual(logged.count, 1)
        XCTAssertTrue(logged.first?.contains("outcome=never-fetched") == true, "\(logged)")
    }

    /// The bar says "saved" only for a file it can point to, and nothing for one he cancelled.
    func testTheLimitSaysWhatBecameOfATake() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        for (keepsTail, hasSound, expected) in [(true, true, PressRecordingEnd.kept), (false, true, .cancelled), (true, false, .silent)] {
            let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
            var over: [PressRecordingEnd] = []
            let lock = NSLock()
            recorder.onEnded = { _, end in lock.withLock { over.append(end) } }
            XCTAssertNotNil(recorder.claim(press: nil, takeID: "a", keepEarlySound: hasSound))
            if hasSound { XCTAssertTrue(hear(100, recorder, "a")) }
            recorder.stop(takeID: "a", keepTail: keepsTail)
            XCTAssertTrue(wait { lock.withLock { over } == [expected] }, "\(expected): \(lock.withLock { over })")
            let suffix: String? = expected == .silent ? nil : expected == .cancelled ? "-cancelled-a.wav" : "-captured-a.wav"
            if let suffix { XCTAssertTrue(wait { kept(recorder).first?.name.hasSuffix(suffix) == true }, suffix) }
            else { XCTAssertTrue(kept(recorder).isEmpty) }
        }
    }

    /// The daemon is still busy with the last take while he speaks into this one.
    func testATakeHeWasStillSpeakingIntoOutlivesTheLimitThatCountsFromItsEnd() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.6
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        usleep(1_200_000)
        XCTAssertTrue(microphone.isOpen, "his key is down")
        XCTAssertTrue(kept(recorder).isEmpty)
        recorder.stop(takeID: "a")
        usleep(500_000) // Inside the limit, counted from the end.
        let reader = try XCTUnwrap(RecorderReader(source)).readFrames()
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 13 / 10)
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
    }

    func testAReleaseMainNeverHandlesStartsTheLimitToo() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let id = try press(recorder)
        _ = recorder.claim(press: id, takeID: "a", keepEarlySound: true)
        XCTAssertTrue(hear(500, recorder, "a"), "not while the key is down")
        recorder.released(id)
        XCTAssertTrue(wait { !microphone.isOpen })
        XCTAssertTrue(wait { !kept(recorder).isEmpty })
    }

    func testALostMicrophoneEndsAWaitingTakeAndSaysSo() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        var over: [PressRecordingEnd] = []
        let lock = NSLock()
        recorder.onEnded = { _, end in lock.withLock { over.append(end) } }
        _ = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertTrue(hear(100, recorder, "a"))
        microphone.lose("device-lost")
        XCTAssertTrue(wait { lock.withLock { over } == [.lost] })
    }

    /// The limit of a press and its decision: whichever is first, the other finds nothing left to do.
    func testAPressAtItsLimitIsEitherADictationOrGone() throws {
        for claimsFirst in [true, false] {
            var limits = PressRecorder.Limits()
            limits.ownerless = 0.4
            let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
            let id = try press(recorder)
            if claimsFirst { XCTAssertTrue(wait { microphone.isOpen }) } else { XCTAssertTrue(wait { microphone.isOpen } && wait { !microphone.isOpen }) }
            let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: id, takeID: "a", keepEarlySound: true)))
            reader.readFrames { $0.samples.count > PacedMicrophone.rate * 6 / 10 }
            XCTAssertEqual(microphone.opens, claimsFirst ? 1 : 2)
            XCTAssertEqual(reader.ready?["from"] as? String, claimsFirst ? "key" : "record")
            XCTAssertEqual(reader.samples.first, 0)
            XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
            XCTAssertTrue(microphone.isOpen)
        }
    }

    /// He pauses while the daemon is stalled; then the daemon goes away.
    func testPausedSpeechIsNotInTheFileVoiceBarKeeps() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        var reader: RecorderReader? = try XCTUnwrap(RecorderReader(source)) // It reads the header and then nothing.
        XCTAssertNotNil(reader)
        XCTAssertTrue(hear(1200, recorder, "a")) // More than the socket holds.
        let paused = try XCTUnwrap(recorder.pause(takeID: "a", true))
        XCTAssertTrue(hear(paused / 16 + 500, recorder, "a"))
        let resumed = try XCTUnwrap(recorder.pause(takeID: "a", false))
        XCTAssertTrue(hear(resumed / 16 + 300, recorder, "a"))
        reader = nil
        XCTAssertTrue(wait { !kept(recorder).isEmpty })
        let samples = try XCTUnwrap(kept(recorder).first?.samples)
        let cut = try XCTUnwrap(PacedMicrophone.gap(in: samples), "the pause is not cut out")
        XCTAssertEqual(samples[cut - 1], PacedMicrophone.value(paused + PacedMicrophone.rate / 5 - 1), "200 ms after his click")
        XCTAssertEqual(samples[cut], PacedMicrophone.value(resumed), "and on from Resume")
        XCTAssertNil(PacedMicrophone.gap(in: Array(samples[cut...])))
        XCTAssertGreaterThanOrEqual(samples.count - cut, PacedMicrophone.rate * 3 / 10)
    }

    func testAPauseThatNeverEndsAndOneTheDaemonRefuses() throws {
        for refused in [false, true] {
            let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
            _ = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
            XCTAssertTrue(hear(100, recorder, "a"))
            let paused = try XCTUnwrap(recorder.pause(takeID: "a", true))
            if refused { recorder.undoPause(takeID: "a") }
            XCTAssertTrue(hear(paused / 16 + 500, recorder, "a"))
            recorder.keep(takeID: "a", cancelled: false)
            XCTAssertTrue(wait { !kept(recorder).isEmpty })
            let count = try XCTUnwrap(kept(recorder).first?.samples.count)
            if refused { XCTAssertGreaterThanOrEqual(count, paused + PacedMicrophone.rate / 2) }
            else { XCTAssertEqual(count, paused + PacedMicrophone.rate / 5) }
        }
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
        // More than the socket itself can hold, so some of it is surely still here.
        let read = reader?.samples.count ?? 0
        XCTAssertTrue(wait { (recorder.capturedSamples(takeID: "a") ?? 0) > read + PacedMicrophone.rate })
        reader = nil // The daemon restarted.
        XCTAssertTrue(wait { !microphone.isOpen }, "nobody listens any more")
        XCTAssertTrue(wait { !kept(recorder).isEmpty }, "what the daemon did not get is kept")
        XCTAssertNil(PacedMicrophone.gap(in: kept(recorder).first?.samples ?? []))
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
        XCTAssertTrue(hear(250, recorder, "a"))
        recorder.stop(takeID: "a", keepTail: false)
        XCTAssertTrue(wait { !microphone.isOpen })
        let reader = try XCTUnwrap(RecorderReader(source)).readFrames()
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 2 / 10, "a cancelled recording is archived too")
    }

    func testAPressDuringTheTailOfTheLastTakeSharesTheMicrophoneAndHasItsOwnSound() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let first = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        XCTAssertTrue(hear(300, recorder, "a"))
        recorder.stop(takeID: "a")
        usleep(100_000)
        let second = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "b", keepEarlySound: true)))
        XCTAssertEqual(first.readFrames().reason, "stopped")
        XCTAssertEqual(microphone.opens, 1, "already open: the second press starts at once")
        XCTAssertTrue(hear(200, recorder, "b"))
        recorder.stop(takeID: "b")
        second.readFrames()
        XCTAssertNil(PacedMicrophone.gap(in: first.samples))
        XCTAssertNil(PacedMicrophone.gap(in: second.samples))
        XCTAssertEqual(second.samples.first, (first.samples.last ?? 0) + 1, "the second take begins where the first one ends")
        XCTAssertFalse(microphone.isOpen)
    }

    /// He stopped speaking, then let go: the microphone closes at once instead of after 250 ms.
    func testTheMicrophoneClosesSoonWhenHeWasAlreadyQuiet() throws {
        var sound = MadeUpSound(room: -60)
        sound.add(200, nil); sound.speak(1000, -20); sound.add(5000, nil)
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        microphone.room = sound.pcm
        var best = TimeInterval.infinity
        for take in ["a", "b", "c"] { // The best of three, so a busy Mac does not decide.
            let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: take, keepEarlySound: true)))
            XCTAssertTrue(hear(1500, recorder, take))
            let released = Date()
            recorder.stop(takeID: take)
            XCTAssertTrue(wait { !microphone.isOpen })
            best = min(best, Date().timeIntervalSince(released))
            reader.readFrames()
            XCTAssertEqual(reader.reason, "stopped")
            XCTAssertEqual(reader.samples, Array(sound.pcm.prefix(reader.samples.count)), "every sample, in order")
            XCTAssertGreaterThanOrEqual(reader.tailMs ?? 0, 80)
            XCTAssertEqual(reader.spokeOn, false)
        }
        XCTAssertLessThan(best, 0.18)
    }

    /// A daemon from before w146 looks for the key's click in the last 350 ms, whatever the wait was.
    func testADaemonThatDoesNotKnowTheShortWaitGetsTheOldOne() throws {
        for speaksOn in [false, true] {
            var sound = MadeUpSound(room: -60)
            sound.add(200, nil); sound.speak(speaksOn ? 6000 : 1000, -20); sound.add(5000, nil)
            let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
            microphone.room = sound.pcm
            var tails: [Int] = []
            for take in ["a", "b", "c"] { // The best of three, so a busy Mac does not decide.
                let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: take, keepEarlySound: true), readsTail: false))
                XCTAssertTrue(hear(1500, recorder, take))
                recorder.stop(takeID: take)
                XCTAssertTrue(wait { !microphone.isOpen })
                reader.readFrames()
                XCTAssertEqual(reader.samples, Array(sound.pcm.prefix(reader.samples.count)))
                tails.append(try XCTUnwrap(reader.tailMs))
            }
            // A busy Mac hands the last sound over late, which makes a tail look shorter. The short wait makes all three short.
            XCTAssertGreaterThanOrEqual(try XCTUnwrap(tails.max()), 230, "speaks on: \(speaksOn)")
            XCTAssertLessThan(try XCTUnwrap(tails.min()), 400, "speaks on: \(speaksOn)")
        }
    }

    /// He let go inside his last word, which goes on for another 300 ms.
    func testAWordThatEndsAfterTheReleaseIsInTheRecording() throws {
        var sound = MadeUpSound(room: -60)
        sound.add(200, nil); sound.speak(1500, -20)
        let end = sound.samples.count
        sound.add(3000, nil)
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        microphone.room = sound.pcm
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        XCTAssertTrue(hear(end / 16 - 300, recorder, "a"))
        recorder.stop(takeID: "a")
        reader.readFrames()
        XCTAssertGreaterThanOrEqual(reader.samples.count, end)
        XCTAssertEqual(reader.samples, Array(sound.pcm.prefix(reader.samples.count)))
        XCTAssertEqual(reader.spokeOn, true, "nothing after his release is a key's click")
    }

    /// He presses again while the first take still waits for his last word.
    func testASecondPressDuringALongWaitEndsItAndLosesNothing() throws {
        var sound = MadeUpSound(room: -60)
        sound.add(200, nil); sound.speak(6000, -20)
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        microphone.room = sound.pcm
        let first = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        XCTAssertTrue(hear(1500, recorder, "a"))
        recorder.stop(takeID: "a")
        usleep(100_000)
        let second = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "b", keepEarlySound: true)))
        XCTAssertEqual(first.readFrames().reason, "stopped")
        XCTAssertTrue(hear(300, recorder, "b"))
        recorder.stop(takeID: "b")
        second.readFrames()
        XCTAssertEqual(microphone.opens, 1)
        let both = first.samples + second.samples
        XCTAssertEqual(both, Array(sound.pcm.prefix(both.count)), "the second take begins where the first one ends")
        XCTAssertLessThan(first.tailMs ?? 999, 600)
    }

    /// Escape while the microphone still waits for his last word. Without it this take would wait 600 ms.
    func testACancelDuringTheWaitClosesTheMicrophone() throws {
        var sound = MadeUpSound(room: -60)
        sound.add(200, nil); sound.speak(6000, -20)
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        microphone.room = sound.pcm
        var tails: [Int] = []
        for take in ["a", "b", "c"] { // The best of three, so a busy Mac does not decide.
            let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: take, keepEarlySound: true)))
            XCTAssertTrue(hear(1500, recorder, take))
            recorder.stop(takeID: take)
            usleep(100_000)
            recorder.stop(takeID: take, keepTail: false)
            XCTAssertTrue(wait { !microphone.isOpen })
            reader.readFrames()
            XCTAssertEqual(reader.reason, "stopped")
            XCTAssertEqual(reader.samples, Array(sound.pcm.prefix(reader.samples.count)), "what he said is still there")
            tails.append(try XCTUnwrap(reader.tailMs))
        }
        XCTAssertLessThan(try XCTUnwrap(tails.min()), 400)
    }

    func testLateFetchAfterReleaseOrCancelNeverOpensADeferredTake() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        for keepTail in [true, false] {
            let id = String(keepTail)
            let source = try XCTUnwrap(recorder.claim(press: nil, takeID: id, keepEarlySound: false))
            recorder.stop(takeID: id, keepTail: keepTail)
            let before = Date()
            XCTAssertNil(RecorderReader(source))
            XCTAssertLessThan(Date().timeIntervalSince(before), 3, "must close before the reader times out")
            XCTAssertEqual(microphone.opens, 0)
        }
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

    func testPermissionLostBetweenClaimAndOpenReportsNothingOnce() throws {
        for early in [true, false] {
            let microphone = PacedMicrophone(), lock = NSLock()
            var checks = 0, ends: [PressRecordingEnd] = []
            let recorder = try makeRecorder(microphone, mayOpen: {
                lock.withLock { checks += 1; return checks == 1 }
            })
            recorder.onEnded = { id, end in
                XCTAssertEqual(id, "a")
                lock.withLock { ends.append(end) }
            }
            let source = try XCTUnwrap(recorder.claim(press: nil, takeID: "a", keepEarlySound: early))
            if !early { XCTAssertNil(RecorderReader(source)) }
            XCTAssertTrue(wait { lock.withLock { !ends.isEmpty } })
            recorder.shutdown() // Drain the queued claim as well as the failed open.
            XCTAssertEqual(lock.withLock { ends }, [.nothing])
            XCTAssertEqual(microphone.opens, 0)
        }
    }

    func testNoPermissionOrADisabledMicrophoneOpensNothing() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, mayOpen: { false })
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        usleep(200_000)
        XCTAssertEqual(microphone.opens, 0)
        XCTAssertNil(source, "nothing is offered: the daemon decides with its own check")
    }

    /// Only a recorder that cannot record leaves the take to the daemon's own.
    func testAMicrophoneThatDoesNotOpenIsNotOffered() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        microphone.refuses = true
        let id = try press(recorder)
        XCTAssertTrue(wait { !recorder.hasUnclaimedPress })
        XCTAssertNil(recorder.claim(press: id, takeID: "a", keepEarlySound: true))
        microphone.refuses = false
        XCTAssertNotNil(recorder.claim(press: try press(recorder), takeID: "b", keepEarlySound: true))
    }

    func testAReaderThatStopsReadingEndsTheTakeInsteadOfFillingMemory() throws {
        var limits = PressRecorder.Limits()
        limits.heldBytes = 16000
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        XCTAssertTrue(wait(5) { !microphone.isOpen })
        XCTAssertEqual(reader.readFrames().reason, "reader-stalled")
    }

    func testATapDuringTheTailGivesTheTailBack() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        XCTAssertTrue(hear(200, recorder, "a"))
        recorder.stop(takeID: "a")
        let heard = recorder.capturedSamples(takeID: "a") ?? 0
        let tap = try press(recorder)
        usleep(100_000)
        recorder.discard(tap)
        reader.readFrames()
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
        XCTAssertGreaterThan(reader.samples.count, heard + PacedMicrophone.rate * 2 / 10, "the whole tail")
        XCTAssertTrue(kept(recorder).isEmpty)
    }

    func testATakeNobodyWillAskForIsKeptWithItsReasonAndTheOneBeforeItIsUntouched() throws {
        for cancelled in [true, false] {
            let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
            let first = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
            XCTAssertTrue(hear(100, recorder, "a"))
            recorder.stop(takeID: "a")
            _ = recorder.claim(press: try press(recorder), takeID: "b", keepEarlySound: true)
            XCTAssertTrue(hear(200, recorder, "b"))
            var announced = 0
            let lock = NSLock()
            recorder.onKept = { lock.withLock { announced += 1 } }
            recorder.keep(takeID: "b", cancelled: cancelled)
            XCTAssertTrue(wait { lock.withLock { announced } == 1 })
            XCTAssertEqual(first.readFrames().reason, "stopped")
            let file = try XCTUnwrap(kept(recorder).first)
            XCTAssertTrue(file.name.hasSuffix(cancelled ? "-cancelled-b.wav" : "-captured-b.wav"), file.name)
            XCTAssertGreaterThanOrEqual(file.samples.count, PacedMicrophone.rate * 2 / 10)
            XCTAssertNil(PacedMicrophone.gap(in: first.samples + file.samples), "every sample is in one of the two, once")
            XCTAssertFalse(microphone.isOpen)
        }
    }

    /// The daemon asks at the very moment the limit finds the take ownerless.
    func testAFetchAtTheLimitGetsTheWholeTakeOrTheFileHasIt() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.3
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertTrue(hear(100, recorder, "a"))
        let asked = DispatchSemaphore(value: 0)
        var reader: RecorderReader?
        recorder.log = { _ in
            let answered = DispatchSemaphore(value: 0)
            Thread.detachNewThread { reader = RecorderReader(source); answered.signal(); asked.signal() }
            _ = answered.wait(timeout: .now() + 0.3)
        }
        recorder.stop(takeID: "a")
        XCTAssertEqual(asked.wait(timeout: .now() + 5), .success)
        if let reader {
            // The daemon has it, so it goes on until Stop and arrives whole.
            recorder.stop(takeID: "a")
            XCTAssertEqual(reader.readFrames().reason, "stopped", "the limit took a take the daemon had")
            XCTAssertEqual(reader.samples.first, 0)
            XCTAssertTrue(kept(recorder).isEmpty, "never in both")
        } else {
            XCTAssertTrue(wait { kept(recorder).first?.samples.first == 0 }, "his words are in neither place")
        }
    }

    func testAMicrophoneThatOpensSlowlyStillGivesItsTake() throws {
        let microphone = PacedMicrophone(openDelay: 2), recorder = try makeRecorder(microphone)
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        reader.readFrames { $0.samples.count > 1600 }
        XCTAssertEqual(reader.samples.first, 0)
        XCTAssertEqual(microphone.opens, 1)
    }

    func testTheConnectionOfALateDaemonEndsOnlyOnceTheMicrophoneIsClosed() throws {
        let microphone = PacedMicrophone(openDelay: 0.6), recorder = try makeRecorder(microphone)
        let source = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertTrue(wait { microphone.isOpen })
        recorder.keep(takeID: "a", cancelled: false)
        XCTAssertNil(RecorderReader(source))
        XCTAssertFalse(microphone.isOpen)
    }

    func testALateReportAboutAnEarlierOpeningDoesNotEndThisTake() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        let tap = try press(recorder)
        XCTAssertTrue(wait { microphone.isOpen })
        recorder.discard(tap)
        XCTAssertTrue(wait { !microphone.isOpen })
        let reader = try XCTUnwrap(RecorderReader(recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)))
        microphone.lossReports[0]("device-lost")
        reader.readFrames { $0.samples.count > 3200 }
        XCTAssertNil(reader.reason)
        XCTAssertTrue(microphone.isOpen)
    }

    func testADictationThatCannotBeWrittenIsTriedAgain() throws {
        var limits = PressRecorder.Limits()
        limits.keepRetry = 0.1
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone, limits: limits)
        let directory = KeptTake.directory(in: (recorder.socketPath as NSString).deletingLastPathComponent)
        XCTAssertTrue(FileManager.default.createFile(atPath: directory, contents: nil))
        _ = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertTrue(hear(100, recorder, "a"))
        recorder.keep(takeID: "a", cancelled: false)
        XCTAssertTrue(wait { !logged.isEmpty })
        try FileManager.default.removeItem(atPath: directory)
        XCTAssertTrue(wait { kept(recorder).first?.samples.first == 0 })
    }

    func testShutdownKeepsADictationNoDaemonHas() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        _ = recorder.claim(press: try press(recorder), takeID: "a", keepEarlySound: true)
        XCTAssertTrue(hear(100, recorder, "a"))
        recorder.shutdown()
        XCTAssertFalse(microphone.isOpen)
        XCTAssertGreaterThanOrEqual(kept(recorder).first?.samples.count ?? 0, PacedMicrophone.rate / 10)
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

    // MARK: What the device may give

    private func stream(channels: UInt32, flags: AudioFormatFlags = 0, bits: UInt32 = 32) -> AudioStreamBasicDescription {
        AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatLinearPCM,
                                    mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | flags, mBytesPerPacket: 4 * channels,
                                    mFramesPerPacket: 1, mBytesPerFrame: 4 * channels, mChannelsPerFrame: channels,
                                    mBitsPerChannel: bits, mReserved: 0)
    }

    /// Refused at the press, so nothing is offered and the daemon records with sox.
    func testAMicrophoneWithItsChannelsInSeparateBuffersIsRefused() throws {
        let apart = kAudioFormatFlagIsNonInterleaved
        XCTAssertThrowsError(try CoreAudioPressRecorderDevice.format(of: stream(channels: 2, flags: apart), transport: "usb"))
        XCTAssertEqual(try CoreAudioPressRecorderDevice.format(of: stream(channels: 1, flags: apart), transport: "usb").channels, 1)
        XCTAssertEqual(try CoreAudioPressRecorderDevice.format(of: stream(channels: 2), transport: "usb").channels, 2)
        XCTAssertThrowsError(try CoreAudioPressRecorderDevice.format(of: stream(channels: 1, bits: 64), transport: "usb"))
    }

    private func samples(buffers: [(channels: UInt32, sound: [Float32]?)], channels: Int) -> [Int16]? {
        let list = AudioBufferList.allocate(maximumBuffers: max(1, buffers.count))
        defer { free(list.unsafeMutablePointer) }
        list.count = buffers.count
        var stores: [UnsafeMutablePointer<Float32>] = []
        defer { stores.forEach { $0.deallocate() } }
        for (index, buffer) in buffers.enumerated() {
            var data: UnsafeMutablePointer<Float32>?
            if let sound = buffer.sound {
                data = .allocate(capacity: max(1, sound.count))
                for (at, value) in sound.enumerated() { data![at] = value }
                stores.append(data!)
            }
            list[index] = AudioBuffer(mNumberChannels: buffer.channels, mDataByteSize: UInt32((buffer.sound?.count ?? 0) * 4), mData: data)
        }
        return CoreAudioPressRecorderDevice.samples(in: list.unsafePointer, channels: channels)
    }

    func testACallbackGivesItsSoundOrNothingUsable() {
        XCTAssertEqual(samples(buffers: [(2, [0.5, -0.5, 1, 0])], channels: 2), [16384, -16384, 32767, 0])
        XCTAssertNil(samples(buffers: [], channels: 1), "no buffers at all")
        XCTAssertNil(samples(buffers: [(1, nil)], channels: 1), "a buffer without data")
        XCTAssertNil(samples(buffers: [(1, [])], channels: 1), "an empty buffer")
        XCTAssertNil(samples(buffers: [(1, [0.5]), (1, [0.5])], channels: 2), "the channels are apart")
    }

    func testAMicrophoneThatRunsWithoutUsableSoundIsReportedOnce() {
        let second: UInt64 = 1_000_000_000
        var waking = UsableSound()
        XCTAssertFalse(waking.isGone(usable: false, at: 5 * second))
        XCTAssertFalse(waking.isGone(usable: false, at: 8 * second), "a slow microphone may need this long before its first sound")
        XCTAssertTrue(waking.isGone(usable: false, at: 8 * second + 1))
        XCTAssertFalse(waking.isGone(usable: false, at: 9 * second), "said once")

        var watch = UsableSound()
        XCTAssertFalse(watch.isGone(usable: true, at: 4 * second))
        XCTAssertFalse(watch.isGone(usable: false, at: 5 * second))
        XCTAssertFalse(watch.isGone(usable: false, at: 5 * second + second / 2))
        XCTAssertFalse(watch.isGone(usable: true, at: 6 * second - 1))
        XCTAssertFalse(watch.isGone(usable: false, at: 7 * second), "a short gap is none")
        XCTAssertTrue(watch.isGone(usable: false, at: 8 * second + 1))
        XCTAssertFalse(watch.isGone(usable: false, at: 9 * second), "said once")
    }

    func testOnlyATakeNobodyAwaitsIsTakenFromTheDaemon() throws {
        let microphone = PacedMicrophone(), recorder = try makeRecorder(microphone)
        XCTAssertNotNil(recorder.claim(press: nil, takeID: "awaited", keepEarlySound: true))
        XCTAssertTrue(hear(200, recorder, "awaited"))
        XCTAssertEqual(recorder.keepUnfetched(except: ["awaited"]), [:])
        XCTAssertTrue(microphone.isOpen)
        recorder.stop(takeID: "awaited") // From here its own limit runs.
        XCTAssertEqual(recorder.keepUnfetched(except: []), [:])
        let fetched = try XCTUnwrap(RecorderReader(recorder.claim(press: nil, takeID: "fetched", keepEarlySound: true)))
        XCTAssertTrue(hear(200, recorder, "fetched"))
        XCTAssertEqual(recorder.keepUnfetched(except: []), [:], "it belongs to the daemon")
        recorder.stop(takeID: "fetched")
        XCTAssertEqual(fetched.readFrames().reason, "stopped")
        XCTAssertNotNil(recorder.claim(press: nil, takeID: "left", keepEarlySound: true))
        XCTAssertTrue(hear(200, recorder, "left"))
        XCTAssertEqual(recorder.keepUnfetched(except: ["awaited"]), ["left": true])
        XCTAssertTrue(wait { !microphone.isOpen && self.kept(recorder).contains { $0.name.hasSuffix("-captured-left.wav") } })
        // Over a speaker nothing had been recorded yet, and nothing opens any more.
        let opens = microphone.opens, source = recorder.claim(press: nil, takeID: "quiet", keepEarlySound: false)
        XCTAssertEqual(recorder.keepUnfetched(except: []), ["quiet": false])
        XCTAssertNil(RecorderReader(source))
        XCTAssertEqual(microphone.opens, opens)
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
