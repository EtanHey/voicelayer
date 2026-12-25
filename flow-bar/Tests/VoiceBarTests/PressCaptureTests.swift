import AppKit
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// w99 through the real path: the event tap's callback on its own thread, the app's gestures and router, the recorder
/// and its socket. Only the microphone is a paced fake.
@MainActor final class PressCaptureTests: XCTestCase {
    private var sent: [[String: Any]] = []
    private var runner = HotkeyTapRunLoop()

    private func makeApp(microphone: PacedMicrophone, connected: Bool = true, limits: PressRecorder.Limits = .init(),
                         mayOpen: @escaping () -> Bool = { true }) throws -> (AppDelegate, TapContext) {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(String(UUID().uuidString.prefix(8)))
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let app = AppDelegate()
        app.externalStartCommandGraceDeadline = nil
        app.hotkeyEnabled = true
        app.voiceState.isConnected = connected
        app.voiceState.readsPressRecorder = true
        app.voiceState.frontmostAppProvider = { nil }
        app.voiceState.sendCommand = { [weak self] in self?.sent.append($0) }
        app.configureHotkeyCallbacksForTesting()
        app.startPressRecorder(device: microphone, directory: root.path, limits: limits, mayOpen: mayOpen)
        XCTAssertNotNil(app.pressCapture.recorder)
        runner = HotkeyTapRunLoop()
        XCTAssertTrue(runner.start(install: { _ in }, cleanup: { _ in }))
        addTeardownBlock { [runner] in
            await MainActor.run { app.pressCapture.recorder?.shutdown(); runner.stop() }
            try? FileManager.default.removeItem(at: root)
        }
        return (app, app.makeHotkeyManager().makeTapContext())
    }

    private enum Edge { case down, up, escape, mouseDown, mouseUp }

    /// Plays edges on the tap's thread, `at` milliseconds from now, whatever main is doing.
    private func play(_ edges: [(at: Int, Edge)], _ context: TapContext) {
        let start = DispatchTime.now()
        runner.perform {
            for (at, edge) in edges {
                let wait = Double(at) / 1000 - Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1e9
                if wait > 0 { Thread.sleep(forTimeInterval: wait) }
                let event: CGEvent, type: CGEventType
                switch edge {
                case .down, .up:
                    type = edge == .down ? .keyDown : .keyUp
                    event = CGEvent(keyboardEventSource: nil, virtualKey: 96, keyDown: edge == .down)!
                    event.flags = []
                case .escape:
                    type = .keyDown
                    event = CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true)!
                case .mouseDown, .mouseUp:
                    type = edge == .mouseDown ? .otherMouseDown : .otherMouseUp
                    event = CGEvent(source: nil)!
                    event.type = type
                    event.setIntegerValueField(.mouseEventButtonNumber, value: 4)
                }
                let pointer = Unmanaged.passUnretained(context).toOpaque()
                _ = hotkeyCallback(OpaquePointer(pointer), type: type, event: event, userInfo: pointer)
            }
        }
    }

    private func runMain(_ seconds: TimeInterval = 5, until condition: () -> Bool = { false }) {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
    }

    private var records: [[String: Any]] { sent.filter { $0["cmd"] as? String == "record" } }
    private var stops: [[String: Any]] { sent.filter { $0["cmd"] as? String == "stop" } }

    func testMainAndTheDaemonStallAndHisFirstWordIsStillThere() throws {
        let microphone = PacedMicrophone(), (_, context) = try makeApp(microphone: microphone)
        microphone.marker = PressRecorder.now() + 20_000_000 + 100_000_000
        play([(20, .down), (1500, .up)], context)
        Thread.sleep(forTimeInterval: 0.8) // Main is stalled; the M4's log has stalls up to 0.9 s at a record start.
        XCTAssertTrue(sent.isEmpty)
        XCTAssertTrue(microphone.isOpen)
        runMain { !self.records.isEmpty }
        let record = try XCTUnwrap(records.first)
        XCTAssertEqual(record["press_to_talk"] as? Bool, true)
        Thread.sleep(forTimeInterval: 0.6) // Then the daemon is.
        let reader = try XCTUnwrap(RecorderReader(record["recorder"]))
        runMain { !self.stops.isEmpty }
        XCTAssertEqual(stops.first?["take_id"] as? String, record["take_id"] as? String)
        reader.readFrames()
        XCTAssertEqual(reader.reason, "stopped")
        let first = try XCTUnwrap(reader.firstSampleMs)
        print("w99 press_to_first_sample mainStalledMs=800 daemonStalledMs=600 firstSampleMs=\(first)")
        XCTAssertLessThan(first, 150)
        XCTAssertTrue(reader.samples.contains(PacedMicrophone.markerValue), "a sound 100 ms after the key went down")
        XCTAssertEqual(reader.samples.first, 0)
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
        XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 15 / 10)
        XCTAssertFalse(microphone.isOpen)
    }

    func testAWholePressWhileMainIsStalledIsADictation() throws {
        let microphone = PacedMicrophone(), (_, context) = try makeApp(microphone: microphone)
        play([(20, .down), (520, .up)], context)
        Thread.sleep(forTimeInterval: 0.9)
        runMain { !self.stops.isEmpty }
        XCTAssertEqual(records.count, 1)
        XCTAssertEqual(stops.count, 1)
        XCTAssertEqual(stops.first?["take_id"] as? String, records.first?["take_id"] as? String)
        let reader = try XCTUnwrap(RecorderReader(records.first?["recorder"])).readFrames()
        XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 4 / 10, "what he said while the key was down")
        XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
    }

    func testATapClosesTheMicrophoneEvenWhileMainIsStalled() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(20, .down), (90, .up)], context)
        Thread.sleep(forTimeInterval: 0.4)
        XCTAssertEqual(microphone.opens, 1)
        XCTAssertFalse(microphone.isOpen)
        XCTAssertEqual(app.pressCapture.recorder?.hasUnclaimedPress, false)
        runMain(0.6)
        XCTAssertTrue(records.isEmpty)
        XCTAssertFalse(microphone.isOpen)
    }

    func testTheSecondTapOfADoubleTapKeepsItsSound() throws {
        let microphone = PacedMicrophone(), (_, context) = try makeApp(microphone: microphone)
        play([(20, .down), (90, .up), (200, .down), (260, .up)], context)
        Thread.sleep(forTimeInterval: 0.7)
        runMain { !self.records.isEmpty }
        let reader = try XCTUnwrap(RecorderReader(records.first?["recorder"]))
        reader.readFrames { $0.samples.count > PacedMicrophone.rate / 2 }
        XCTAssertEqual(reader.samples.first, 0)
        XCTAssertEqual(reader.ready?["from"] as? String, "key")
        XCTAssertLessThan(try XCTUnwrap(reader.firstSampleMs), 150)
        XCTAssertTrue(microphone.isOpen, "locked")
        XCTAssertTrue(stops.isEmpty)
    }

    func testAMouseClickKeepsTheSoundFromItsPress() throws {
        let microphone = PacedMicrophone(), (_, context) = try makeApp(microphone: microphone)
        play([(20, .mouseDown), (90, .mouseUp)], context)
        Thread.sleep(forTimeInterval: 0.5)
        runMain { !self.records.isEmpty }
        let reader = try XCTUnwrap(RecorderReader(records.first?["recorder"])).readFrames { $0.samples.count > 8000 }
        XCTAssertEqual(reader.ready?["from"] as? String, "key")
        XCTAssertLessThan(try XCTUnwrap(reader.firstSampleMs), 150)
        XCTAssertEqual(reader.samples.first, 0)
    }

    func testASideButtonHeldWhileMainIsStalledIsAHoldAndNotHandsFree() throws {
        let microphone = PacedMicrophone(), (_, context) = try makeApp(microphone: microphone)
        play([(20, .mouseDown), (520, .mouseUp)], context)
        Thread.sleep(forTimeInterval: 0.9)
        runMain { !self.stops.isEmpty }
        XCTAssertEqual(records.count, 1)
        XCTAssertEqual(stops.map { $0["take_id"] as? String }, records.map { $0["take_id"] as? String })
    }

    func testASecondButtonNeitherReplacesNorEndsThePressThatBegan() throws {
        for (began, other, otherUp, ended) in [(Edge.down, Edge.mouseDown, Edge.mouseUp, Edge.up), (.mouseDown, .down, .up, .mouseUp)] {
            sent = []
            let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
            play([(0, began), (120, other), (300, otherUp), (900, ended)], context)
            runMain { !self.stops.isEmpty }
            let reader = try XCTUnwrap(RecorderReader(records.first?["recorder"])).readFrames()
            XCTAssertEqual(reader.samples.first, 0, "from the first press")
            XCTAssertNil(PacedMicrophone.gap(in: reader.samples))
            // 900 ms and the 250 ms tail, less the 40 ms this microphone takes to open.
            XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate * 105 / 100, "\(began)")
            runMain(0.1)
            XCTAssertEqual([records.count, stops.count], [1, 1])
            XCTAssertEqual(app.pressCapture.recorder?.hasUnclaimedPress, false)
        }
    }

    /// The first take's daemon work goes on and on. He holds the key again and speaks for longer than the limit.
    func testASecondTakeRecordsForAsLongAsHisKeyIsDownAndTheBarSaysWhenItIsOver() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        let first = try XCTUnwrap(RecorderReader(records.first?["recorder"]))
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        let second = try XCTUnwrap(app.voiceState.queuedRecordingTakeID)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0) > PacedMicrophone.rate * 12 / 10 }
        XCTAssertEqual(app.voiceState.mode, .recording)
        XCTAssertTrue(microphone.isOpen, "the bar says recording")
        play([(0, .up)], context)
        runMain { app.voiceState.mode != .recording }
        XCTAssertEqual(app.voiceState.mode, .transcribing, "his key is up")
        XCTAssertEqual(app.voiceState.queuedRecordingTakeID, second, "and it still waits for the daemon")

        // A third press now: refused where he can see it, and nothing records.
        let opens = microphone.opens
        play([(200, .down), (600, .up)], context)
        runMain { app.voiceState.mode == .error }
        XCTAssertEqual(app.voiceState.errorMessage, "Not recording. Your last recording is still being saved. Try again in a moment.")
        XCTAssertEqual([microphone.opens, records.count], [opens, 1])

        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain { app.voiceState.queuedRecordingTakeID == nil }
        XCTAssertNil(app.voiceState.queuedRecordingTakeID)
        XCTAssertEqual(app.voiceState.errorMessage, "Not transcribed. Audio saved. Re-transcribe it from History.")
        runMain { !KeptFile.all(beside: path).isEmpty }
        let file = try XCTUnwrap(KeptFile.all(beside: path).first)
        XCTAssertGreaterThan(file.samples.count, PacedMicrophone.rate * 14 / 10)
        XCTAssertNil(PacedMicrophone.gap(in: file.samples))
        XCTAssertEqual([microphone.opens, records.count], [opens, 1])
        XCTAssertEqual(first.readFrames().reason, "stopped")
    }

    func testAWaitingTakeWhoseMicrophoneNeverOpenedSaysSo() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (700, .up)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        app.voiceState.pressRecordingEnded(takeID: try XCTUnwrap(app.voiceState.queuedRecordingTakeID), .nothing)
        XCTAssertEqual(app.voiceState.mode, .error)
        XCTAssertEqual(app.voiceState.errorMessage, "The microphone did not open. Nothing was recorded. Try again.")
    }

    /// The first take is still with the daemon; a second one, already ended, waits here and gets `end`.
    private func endWaitingTake(_ end: PressRecordingEnd) throws -> AppDelegate {
        sent = []
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        // Unanswered, the first one would report "VoiceLayer is starting" ten seconds after its end.
        app.voiceState.handleEvent(["type": "ack", "command": "record", "outcome": "accept",
                                    "id": try XCTUnwrap(records.first?["id"])])
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (700, .up)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil && app.voiceState.mode == .transcribing }
        app.voiceState.pressRecordingEnded(takeID: try XCTUnwrap(app.voiceState.queuedRecordingTakeID), end)
        XCTAssertEqual(app.voiceState.mode, .error)
        XCTAssertTrue(app.voiceState.isRecordingDrainPending)
        return app
    }

    func testADictationWithoutTextIsAnnouncedForTenSecondsAndTheOtherNoticesForFour() throws {
        for (end, seconds) in [(PressRecordingEnd.nothing, 4.0), (.kept, 10)] {
            let app = try endWaitingTake(end), began = Date()
            runMain(seconds + 3) { app.voiceState.mode != .error }
            XCTAssertEqual(Date().timeIntervalSince(began), seconds, accuracy: 0.8, "\(end), now: \(app.voiceState.errorMessage ?? "-")")
            XCTAssertEqual(app.voiceState.mode, .transcribing, "the first one is still at work")
        }
    }

    func testClosingANoticeGoesBackToTheSpinnerWhileAnEarlierTakeIsAtWork() throws {
        for end in [PressRecordingEnd.nothing, .kept] {
            let app = try endWaitingTake(end)
            app.voiceState.dismissError()
            XCTAssertEqual(app.voiceState.mode, .transcribing, "\(end)")
            XCTAssertNil(app.voiceState.errorMessage)
        }
        // With nothing left at work it closes to idle, as before.
        let app = try endWaitingTake(.kept)
        app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording", "mic_take_id": NSNull(),
                                    "recording_jobs": [[String: Any]]()])
        XCTAssertEqual(app.voiceState.mode, .error, "the notice stays")
        app.voiceState.dismissError()
        XCTAssertEqual(app.voiceState.mode, .idle)
    }

    /// VoiceBar could not open the microphone, so the daemon recorded that take. Its tail still runs at the next press.
    func testAPressDuringTheTailOfTheDaemonsOwnRecorderOpensNoSecondOne() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        microphone.refuses = true
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        XCTAssertEqual(records.count, 1)
        XCTAssertNil(records.first?["recorder"], "the daemon opens its own")
        microphone.refuses = false
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (700, .up)], context)
        runMain(0.9)
        XCTAssertTrue(app.voiceState.hasWaitingTake)
        XCTAssertEqual(microphone.opens, 0)
    }

    func testAWaitingTakeIsKeptWhenTheDaemonGoesAway() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        let second = try XCTUnwrap(app.voiceState.queuedRecordingTakeID)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0) > 3200 }
        app.voiceState.setConnectionStatus(false)
        XCTAssertNil(app.voiceState.queuedRecordingTakeID)
        XCTAssertNotEqual(app.voiceState.mode, .recording)
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain { KeptFile.all(beside: path).contains { $0.name.hasSuffix("-captured-\(second).wav") } }
        XCTAssertGreaterThan(KeptFile.all(beside: path).first { $0.name.contains(second) }?.samples.count ?? 0, 3200)
        XCTAssertFalse(microphone.isOpen)
    }

    /// Stop, press again before the daemon has let the first take go, speak, Escape.
    func testACancelledSecondTakeThatNeverReachedTheDaemonIsKept() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        let first = try XCTUnwrap(RecorderReader(records.first?["recorder"]))
        XCTAssertTrue(app.voiceState.isRecordingDrainPending)
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context) // Sooner is a bouncing key, not a press.
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        let second = try XCTUnwrap(app.voiceState.queuedRecordingTakeID)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0) > 3200 }
        let before = sent.count
        app.voiceState.cancel()
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain { !KeptFile.all(beside: path).isEmpty && self.sent.count > before }
        let file = try XCTUnwrap(KeptFile.all(beside: path).first)
        XCTAssertTrue(file.name.hasSuffix("-cancelled-\(second).wav"), file.name)
        XCTAssertGreaterThan(file.samples.count, 3200)
        XCTAssertEqual(sent.dropFirst(before).map { $0["cmd"] as? String }, ["archive_kept_takes"], "nothing reaches the first take")
        XCTAssertEqual(first.readFrames().reason, "stopped")
        XCTAssertNil(PacedMicrophone.gap(in: first.samples))
    }

    func testARecordTheDaemonRefusesIsKept() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down)], context)
        runMain { !self.records.isEmpty }
        let record = try XCTUnwrap(records.first), takeID = try XCTUnwrap(record["take_id"] as? String)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 3200 }
        app.voiceState.handleEvent(["type": "ack", "command": "record", "outcome": "reject", "reason": "Recording already in progress",
                                    "id": try XCTUnwrap(record["id"])])
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain { !KeptFile.all(beside: path).isEmpty }
        let file = try XCTUnwrap(KeptFile.all(beside: path).first)
        XCTAssertTrue(file.name.hasSuffix("-captured-\(takeID).wav"), file.name)
        XCTAssertEqual(file.samples.first, 0)
        XCTAssertFalse(microphone.isOpen)
    }

    func testAnOlderDaemonRecordsWithSoxAndNothingOpensHere() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        app.voiceState.prepareForCommandOwner() // Its hello says nothing about VoiceBar's recorder.
        app.voiceState.setConnectionStatus(true)
        runMain(0.05)
        play([(0, .down), (400, .up)], context)
        runMain { !self.stops.isEmpty }
        XCTAssertEqual(records.count, 1)
        XCTAssertNil(records.first?["recorder"])
        XCTAssertEqual(microphone.opens, 0)
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        XCTAssertTrue(app.voiceState.readsPressRecorder)
        app.voiceState.setConnectionStatus(false)
        XCTAssertFalse(app.voiceState.readsPressRecorder)
    }

    func testAPressWhoseListenerWasReplacedBeforeMainHeardOfItIsWiped() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down)], context)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertTrue(microphone.isOpen)
        context.invalidate()
        runMain { !microphone.isOpen }
        XCTAssertFalse(microphone.isOpen)
        XCTAssertEqual(app.pressCapture.recorder?.hasUnclaimedPress, false)
    }

    func testEscapeDuringAnUndecidedPressClosesTheMicrophone() throws {
        for mainIsStalled in [true, false] {
            sent = []
            let microphone = PacedMicrophone(), (_, context) = try makeApp(microphone: microphone)
            play([(20, .down), (100, .escape), (400, .up)], context)
            mainIsStalled ? Thread.sleep(forTimeInterval: 0.3) : runMain(0.3)
            XCTAssertEqual(microphone.opens, 1)
            XCTAssertFalse(microphone.isOpen)
            runMain(0.6)
            XCTAssertEqual(microphone.opens, 1, "not again at the threshold or the release")
            XCTAssertTrue(records.isEmpty)
            play([(0, .down), (400, .up)], context) // The next press is a normal one.
            runMain { !self.stops.isEmpty }
            XCTAssertEqual(records.count, 1)
            XCTAssertEqual(stops.count, 1)
        }
    }

    func testSleepClosesAnUndecidedPress() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down)], context)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertTrue(microphone.isOpen)
        app.handleWillSleepForTesting()
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertFalse(microphone.isOpen)
    }

    func testNothingOpensWhenAPressIsNotADictation() throws {
        for (name, change) in [
            ("hidden", { (app: AppDelegate) in app.voiceState.snooze(until: Date().addingTimeInterval(60)) }),
            ("not connected", { $0.voiceState.isConnected = false }),
            ("speaking", { $0.voiceState.mode = .speaking }),
            ("recording", { $0.voiceState.mode = .recording }),
        ] {
            let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
            change(app)
            runMain(0.05)
            play([(0, .down), (60, .up)], context)
            runMain(0.2)
            XCTAssertEqual(microphone.opens, 0, name)
        }
    }

    func testAPressTheGestureIgnoresDoesNotHoldTheMicrophone() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        app.handleHotkeyKeyDown(from: .legacySocket) // The same press, already seen through the other source.
        play([(0, .down)], context)
        runMain(0.1)
        XCTAssertFalse(microphone.isOpen)
        app.handleHotkeyKeyUp(from: .legacySocket)
    }

    func testEventTimesAreReadAsNanosecondsOrTicks() throws {
        let event = try XCTUnwrap(CGEvent(source: nil)), now: UInt64 = 900_000_000_000_000
        event.timestamp = now - 3_000_000
        XCTAssertEqual(PressCapture.nanos(of: event, now: now), now - 3_000_000)
        var timebase = mach_timebase_info_data_t()
        mach_timebase_info(&timebase)
        event.timestamp = (now - 3_000_000) / UInt64(timebase.numer) * UInt64(timebase.denom)
        XCTAssertLessThan(now - PressCapture.nanos(of: event, now: now), 3_001_000)
        event.timestamp = 5
        XCTAssertEqual(PressCapture.nanos(of: event, now: now), now)
    }
}
