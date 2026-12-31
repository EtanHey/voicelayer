import AppKit
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// Stays in the serial defaults group. Exercise the same initializer as the app.
@MainActor final class AppDelegateHistoryTests: XCTestCase {
    func testStandardHistorySurvivesAnUpdate() throws {
        let defaults = UserDefaults.standard
        let texts = "VoiceBar.recentTranscriptions"
        let entries = "VoiceBar.recentTranscriptionEntries.v1"
        let oldTexts = defaults.object(forKey: texts)
        let oldEntries = defaults.object(forKey: entries)
        defer {
            defaults.set(oldTexts, forKey: texts)
            defaults.set(oldEntries, forKey: entries)
        }
        defaults.removeObject(forKey: entries)
        defaults.set(["legacy fixture"], forKey: texts)
        let app = AppDelegate()
        XCTAssertEqual(app.voiceState.recentTranscriptions, ["legacy fixture"])
        app.voiceState.handleEvent(["type": "transcription", "text": "new fixture", "recording_path": "fixture.wav"])
        XCTAssertEqual(defaults.stringArray(forKey: texts)?.first, "new fixture")
        let data = try XCTUnwrap(defaults.data(forKey: entries))
        XCTAssertEqual(try JSONDecoder().decode([RecentTranscriptionEntry].self, from: data).first?.recordingPath, "fixture.wav")
        defaults.removeObject(forKey: texts)
        XCTAssertEqual(AppDelegate().voiceState.recentTranscriptionEntries.first?.recordingPath, "fixture.wav")
    }
}

/// w99 through the real path: the event tap's callback on its own thread, the app's gestures and router, the recorder
/// and its socket. Only the microphone is a paced fake.
@MainActor final class PressCaptureTests: XCTestCase {
    private var sent: [[String: Any]] = []
    private var runner = HotkeyTapRunLoop()
    private var daemons: [RecorderReader] = [] // Connections that stay open for the whole test.

    private func isolatedApp() throws -> AppDelegate {
        let board = NSPasteboard.withUniqueName()
        addTeardownBlock { await MainActor.run { board.releaseGlobally() } }
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] }, recentTranscriptionEntriesSaver: { _ in },
            pasteboard: board
        )
        let app = AppDelegate(voiceState: state)
        let suite = "PressCaptureTests." + UUID().uuidString
        app.hotkeyBindingsStore = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return app
    }

    func testHistoryIsLocalToOneCaptureFixture() throws {
        let first = try isolatedApp()
        first.voiceState.handleEvent(["type": "transcription", "text": "capture fixture"])
        XCTAssertEqual(first.voiceState.recentTranscriptions, ["capture fixture"])
        XCTAssertTrue(try isolatedApp().voiceState.recentTranscriptionEntries.isEmpty)
    }

    private func makeApp(microphone: PacedMicrophone, connected: Bool = true, limits: PressRecorder.Limits = .init(),
                         mayOpen: @escaping () -> Bool = { true }) throws -> (AppDelegate, TapContext) {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(String(UUID().uuidString.prefix(8)))
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let app = try isolatedApp()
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
                waitExactly(wait)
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
        // Unanswered or never fetched, the first one would be kept and announced ten seconds after its end.
        app.voiceState.handleEvent(["type": "ack", "command": "record", "outcome": "accept",
                                    "id": try XCTUnwrap(records.first?["id"])])
        daemons.append(try XCTUnwrap(RecorderReader(records.first?["recorder"])))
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

    /// He let go of the first one before the daemon answered, and the daemon refuses it. No snapshot tells the bar that
    /// nothing is left to finish. The next one is asked for once and is his as usual, whichever came first.
    func testARefusedStartDoesNotHoldUpTheNextDictation() throws {
        let again = GestureStateMachine.stopReleaseDebounceMs + 20
        for handsFree in [false, true] {
            for pressedBefore in [false, true] {
                let label = "\(handsFree ? "hands-free" : "held"), pressed \(pressedBefore ? "before" : "after") the refusal"
                sent = []
                let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
                play([(0, .down), (400, .up)], context)
                runMain { !self.stops.isEmpty }
                let first = try XCTUnwrap(records.first), firstID = try XCTUnwrap(first["take_id"] as? String)
                let next: [(at: Int, Edge)] = handsFree
                    ? [(again, .down), (again + 70, .up), (again + 180, .down), (again + 240, .up)] : [(again, .down)]
                let refuse = { app.voiceState.handleEvent(["type": "ack", "command": "record", "outcome": "reject",
                                                           "reason": "busy", "id": first["id"] ?? ""]) }
                if pressedBefore {
                    play(next, context)
                    runMain { app.voiceState.queuedRecordingTakeID != nil }
                    runMain(0.5)
                    XCTAssertEqual(records.count, 1, label)
                    refuse()
                    XCTAssertEqual(app.voiceState.mode, .recording, "\(label): the bar shows the one he speaks")
                    XCTAssertNil(app.voiceState.errorMessage, label)
                } else {
                    refuse()
                    XCTAssertEqual(app.voiceState.errorMessage, "busy", label)
                    play(next, context)
                    runMain(2) { self.records.count == 2 }
                    runMain(0.5)
                }
                XCTAssertFalse(app.voiceState.isRecordingDrainPending, "\(label): nothing is left to finish")
                XCTAssertEqual(records.count, 2, "\(label): asked for once")
                guard records.count == 2, let secondID = records[1]["take_id"] as? String else { continue }
                XCTAssertNotEqual(secondID, firstID, label)
                try answerRecord(app, "accept")
                let reader = try XCTUnwrap(RecorderReader(records[1]["recorder"]), label)
                app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "ptt", "bar_owned": true, "take_id": secondID,
                                            "mic_take_id": secondID, "recording_jobs": [["take_id": secondID, "kind": "live", "phase": "capturing"]]])
                runMain(0.4)
                XCTAssertTrue(microphone.isOpen, label)
                play(handsFree ? [(0, .down), (70, .up)] : [(0, .up)], context)
                runMain(2) { self.stops.contains { $0["take_id"] as? String == secondID } }
                XCTAssertEqual(stops.compactMap { $0["take_id"] as? String }, [firstID, secondID], "\(label): each ends once")
                XCTAssertEqual(reader.readFrames().reason, "stopped", "\(label): the daemon gets all of it")
                XCTAssertGreaterThan(reader.samples.count, PacedMicrophone.rate / 2, label)
                XCTAssertNil(PacedMicrophone.gap(in: reader.samples), label)
                runMain(2) { !microphone.isOpen }
                XCTAssertFalse(microphone.isOpen, label)
                showJobs(app, "idle", microphone: nil)
                let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
                runMain(2) { !KeptFile.all(beside: path).isEmpty }
                XCTAssertEqual(KeptFile.all(beside: path).map { $0.name.hasSuffix("-captured-\(firstID).wav") }, [true], "\(label): only the first is a file")
                if pressedBefore {
                    runMain(1) { app.voiceState.errorMessage != nil }
                    XCTAssertEqual(app.voiceState.errorMessage, Self.kept, "\(label): told once the bar is free")
                }
            }
        }
    }

    // MARK: A take no daemon will fetch, whatever took it away

    /// He is hands-free, so no key-up will ever close this microphone.
    private func startHandsFree(_ microphone: PacedMicrophone, mouse: Bool = false) throws -> (AppDelegate, TapContext, String) {
        sent = []
        let (app, context) = try makeApp(microphone: microphone)
        play(mouse ? [(0, .mouseDown), (70, .mouseUp)] : [(0, .down), (70, .up), (180, .down), (240, .up)], context)
        runMain { !self.records.isEmpty }
        let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 6400 }
        return (app, context, takeID)
    }

    private func answerRecord(_ app: AppDelegate, _ outcome: String, _ reason: String? = nil) throws {
        var ack: [String: Any] = ["type": "ack", "command": "record", "outcome": outcome, "id": try XCTUnwrap(records.last?["id"])]
        ack["reason"] = reason
        app.voiceState.handleEvent(ack)
    }

    private func showJobs(_ app: AppDelegate, _ state: String, microphone takeID: String?) {
        app.voiceState.handleEvent(["type": "state", "state": state, "source": "recording", "mic_take_id": takeID ?? NSNull(),
                                    "recording_jobs": takeID.map { [["take_id": $0, "kind": "live", "phase": "capturing"]] } ?? []])
    }

    private func assertClosedAndKept(_ app: AppDelegate, _ microphone: PacedMicrophone, _ takeID: String, _ label: String,
                                     sharesTheTail: Bool = false) throws {
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain(3) { !microphone.isOpen && !KeptFile.all(beside: path).isEmpty }
        XCTAssertFalse(microphone.isOpen, "\(label): the microphone")
        let files = KeptFile.all(beside: path)
        XCTAssertEqual(files.count, 1, label)
        XCTAssertTrue(files.first?.name.hasSuffix("-captured-\(takeID).wav") ?? false, "\(label): \(files.first?.name ?? "no file")")
        XCTAssertGreaterThan(files.first?.samples.count ?? 0, 6400, label)
        // One that began in the last take's tail shares its open microphone, so it does not begin at the first sample.
        if !sharesTheTail { XCTAssertEqual(files.first?.samples.first, 0, label) }
        XCTAssertNil(PacedMicrophone.gap(in: files.first?.samples ?? []), label)
    }

    private static let kept = "Not transcribed. Audio saved. Re-transcribe it from History."

    func testAnAskThatOpensItsMicrophoneFirstEndsHisHandsFreeTakeAndTheAskGoesOn() throws {
        for mouse in [false, true] {
            let label = mouse ? "side button" : "double tap"
            let microphone = PacedMicrophone(), (app, _, takeID) = try startHandsFree(microphone, mouse: mouse)
            let before = sent.count
            app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "silence_mode": "thoughtful", "bar_owned": false])
            try answerRecord(app, "noop", "already recording")
            try assertClosedAndKept(app, microphone, takeID, label)
            XCTAssertTrue(app.voiceState.isAskCapture, "\(label): the bar still shows the Ask")
            XCTAssertNil(app.voiceState.activeCaptureTakeID, label)
            XCTAssertEqual(sent.dropFirst(before).map { $0["cmd"] as? String }.filter { $0 != "archive_kept_takes" && $0 != "set_recording_hold" }, [], "\(label): the Ask is left alone")
            app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
            runMain(2) { app.voiceState.errorMessage != nil }
            XCTAssertEqual(app.voiceState.errorMessage, Self.kept, "\(label): he is told once the Ask is over")
        }
    }

    /// He holds the key, so his release comes while the Ask records. It must not end the Ask.
    func testTheReleaseOfAHoldTheAskReplacedDoesNotEndTheAsk() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (1200, .up)], context)
        runMain { !self.records.isEmpty }
        let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 6400 }
        app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
        try assertClosedAndKept(app, microphone, takeID, "hold")
        runMain(1.2)
        XCTAssertTrue(stops.isEmpty)
        XCTAssertTrue(app.voiceState.isAskCapture)
    }

    func testATakeTheDaemonAcceptedAndThenEndedWithoutFetchingIt() throws {
        let microphone = PacedMicrophone(), (app, _, takeID) = try startHandsFree(microphone)
        try answerRecord(app, "accept")
        showJobs(app, "idle", microphone: nil) // An earlier take's last word, before the daemon has begun this one.
        runMain(0.3)
        XCTAssertTrue(microphone.isOpen, "the daemon has only just accepted it")
        showJobs(app, "recording", microphone: takeID)
        runMain(0.3)
        XCTAssertTrue(microphone.isOpen, "the daemon is about to fetch it")
        showJobs(app, "idle", microphone: nil)
        try assertClosedAndKept(app, microphone, takeID, "ended without a fetch")
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
    }

    func testATakeTheDaemonAcceptedAndNeverCameFor() throws {
        let microphone = PacedMicrophone(), (app, _, takeID) = try startHandsFree(microphone)
        app.voiceState.recordStartHeldSoundTimeout = .milliseconds(800)
        try answerRecord(app, "accept")
        runMain(0.4)
        XCTAssertTrue(microphone.isOpen)
        try assertClosedAndKept(app, microphone, takeID, "accepted, never fetched")
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
    }

    /// He lets go before the limit, so his own release starts it. Whoever had the voice line, he hears that it is saved.
    func testAHoldHeHasEndedAndNobodyFetchedIsToldToo() throws {
        for (label, answered, ask) in [("the daemon accepted and an Ask took the line", true, true),
                                       ("the daemon accepted and never came", true, false), ("no answer at all", false, false)] {
            sent = []
            var limits = PressRecorder.Limits()
            limits.ownerless = 0.5
            let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
            play([(0, .down), (900, .up)], context)
            runMain { !self.records.isEmpty }
            if answered { try answerRecord(app, "accept") }
            runMain { !self.stops.isEmpty }
            if ask { app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false]) }
            try assertClosedAndKept(app, microphone, try XCTUnwrap(records.first?["take_id"] as? String), label)
            if ask {
                runMain(0.3)
                XCTAssertTrue(app.voiceState.isAskCapture, "\(label): the bar still shows the Ask")
                app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
            }
            runMain(1) { app.voiceState.errorMessage != nil }
            XCTAssertEqual(app.voiceState.errorMessage, Self.kept, label)
            play([(200, .down), (900, .up)], context)
            runMain(2) { self.records.count == 2 }
            XCTAssertEqual(records.count, 2, "\(label): the next press is an ordinary one")
        }
    }

    func testAnEndedWaitingTakeTheAskReplacedDoesNotRefuseEveryLaterPress() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 2
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        let first = try XCTUnwrap(RecorderReader(records.first?["recorder"]))
        try answerRecord(app, "accept")
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (700, .up)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil && app.voiceState.mode == .transcribing }
        XCTAssertEqual(first.readFrames().reason, "stopped")
        showJobs(app, "idle", microphone: nil) // The first one is done, so the second is asked for.
        XCTAssertEqual(records.count, 2)
        app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
        try answerRecord(app, "noop", "already recording")
        runMain(3) { !app.voiceState.hasWaitingTake }
        XCTAssertFalse(microphone.isOpen)
        XCTAssertFalse(app.voiceState.hasWaitingTake, "nothing waits any more")
        app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
        app.voiceState.dismissError()
        play([(200, .down), (900, .up)], context)
        runMain(2) { self.records.count == 3 }
        XCTAssertEqual(records.count, 3, "the next press is an ordinary one")
    }

    /// The second take has just been asked for when the daemon goes away. The next daemon knows nothing of it.
    func testATakeTheLostDaemonWasAskedForDoesNotRefuseTheNextPress() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (700, .up)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil && app.voiceState.mode == .transcribing }
        showJobs(app, "idle", microphone: nil)
        XCTAssertEqual(records.count, 2)
        app.voiceState.setConnectionStatus(false)
        runMain(0.2)
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        app.voiceState.setConnectionStatus(true)
        play([(200, .down), (900, .up)], context)
        runMain(2) { self.records.count == 3 }
        XCTAssertEqual(records.count, 3)
        XCTAssertFalse(app.voiceState.hasWaitingTake)
    }

    /// With VoiceBar's own recorder the sound of such a take is kept, fetched or not, and the bar lets go of it at the moment
    /// the daemon is gone or another one says hello, not when the file is there.
    func testATakeItsDaemonNeverConfirmedKeepsItsSoundAndLetsGoOfTheBarAtOnce() throws {
        for takeover in [false, true] {
            for fetched in [false, true] {
                for ended in [false, true] {
                    let label = "\(takeover ? "another daemon" : "daemon gone"), \(fetched ? "fetched" : "not fetched"), \(ended ? "ended" : "held")"
                    sent = []
                    var limits = PressRecorder.Limits()
                    limits.ownerless = 2
                    let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
                    play([(0, .down), (300, .up)], context)
                    runMain { !self.stops.isEmpty }
                    let second = GestureStateMachine.stopReleaseDebounceMs + 20
                    play(ended ? [(second, .down), (second + 500, .up)] : [(second, .down)], context)
                    runMain { app.voiceState.queuedRecordingTakeID != nil && (!ended || app.voiceState.mode == .transcribing) }
                    showJobs(app, "idle", microphone: nil)
                    XCTAssertEqual(records.count, 2, label)
                    guard records.count == 2, let takeID = records[1]["take_id"] as? String else { continue }
                    runMain(0.3)
                    var reader = try fetched ? XCTUnwrap(RecorderReader(records[1]["recorder"]), label) : nil
                    if fetched { runMain(0.2) }
                    XCTAssertTrue(app.voiceState.hasWaitingTake, label)
                    reader = nil // The daemon that read it is gone, and its connection with it.
                    XCTAssertNil(reader)
                    if !takeover { app.voiceState.setConnectionStatus(false) }
                    app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
                    XCTAssertFalse(app.voiceState.hasWaitingTake, "\(label): at that moment")
                    app.voiceState.setConnectionStatus(true)
                    showJobs(app, "idle", microphone: nil)
                    if !ended { play([(0, .up)], context) }
                    let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
                    runMain(4) { KeptFile.all(beside: path).contains { $0.name.contains(takeID) } }
                    XCTAssertGreaterThan(KeptFile.all(beside: path).first { $0.name.contains(takeID) }?.samples.count ?? 0, 3200, "\(label): what he said is a file")
                    runMain(2) { !microphone.isOpen }
                    XCTAssertFalse(microphone.isOpen, label)
                    play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
                    runMain(2) { self.records.count == 3 }
                    runMain(0.3)
                    XCTAssertEqual(records.count, 3, "\(label): the next press is sent once")
                    XCTAssertEqual(records.filter { $0["take_id"] as? String == takeID }.count, 1, "\(label): never a second time")
                    play([(0, .up)], context)
                    runMain(0.2)
                }
            }
        }
    }

    /// The place is free at once, however long the microphone takes to close: it is still closing when the next daemon is there and he presses again.
    func testAPressWhileTheLostDaemonsMicrophoneIsStillClosing() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        microphone.closeDelay = 1.5
        play([(0, .down), (300, .up), (300 + GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        showJobs(app, "idle", microphone: nil)
        XCTAssertEqual(records.count, 2)
        runMain(0.3)
        XCTAssertTrue(microphone.isOpen)
        app.voiceState.setConnectionStatus(false)
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        app.voiceState.setConnectionStatus(true)
        runMain(0.1)
        XCTAssertFalse(app.voiceState.hasWaitingTake)
        play([(0, .up), (200, .down), (900, .up)], context)
        runMain(1) { self.records.count == 3 }
        XCTAssertEqual(records.count, 3, "his press is heard")
    }

    /// He cancelled it himself. The sound is kept like every cancelled one, and the bar only goes back to idle.
    func testAHoldHeCancelledAndNobodyFetchedIsKeptWithoutANotice() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 0.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        play([(0, .down)], context)
        runMain { !self.records.isEmpty }
        let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 6400 }
        app.voiceState.cancel()
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain(3) { !KeptFile.all(beside: path).isEmpty }
        XCTAssertEqual(KeptFile.all(beside: path).first?.name.hasSuffix("-cancelled-\(takeID).wav"), true)
        runMain(0.5)
        XCTAssertNil(app.voiceState.errorMessage)
        XCTAssertEqual(app.voiceState.mode, .idle)
    }

    /// w144 round 2, case 1: the ✕ or Escape is meant for the Ask on screen, not for the hold he ended before it.
    func testCancellingTheAskDoesNotSilenceTheHoldItReplaced() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 1.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        showJobs(app, "idle", microphone: nil) // The daemon sends its takes, as the shipped one does.
        play([(0, .down), (900, .up)], context)
        runMain { !self.records.isEmpty }
        try answerRecord(app, "accept")
        app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
        runMain { !self.stops.isEmpty }
        play([(0, .escape)], context)
        runMain(0.3)
        let cancel = try XCTUnwrap(sent.last { $0["cmd"] as? String == "cancel" })
        XCTAssertNil(cancel["take_id"], "it is meant for the Ask")
        try assertClosedAndKept(app, microphone, try XCTUnwrap(records.first?["take_id"] as? String), "Escape on the Ask")
        app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
    }

    /// The same for a second dictation the daemon has only just been asked for.
    func testCancellingTheAskLeavesTheTakeThatIsOpeningAlone() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 1.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        let first = try XCTUnwrap(RecorderReader(records.first?["recorder"]))
        try answerRecord(app, "accept")
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (900, .up)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil && app.voiceState.mode == .transcribing }
        XCTAssertEqual(first.readFrames().reason, "stopped")
        showJobs(app, "idle", microphone: nil) // The first one is done, so the second is asked for.
        XCTAssertEqual(records.count, 2)
        try answerRecord(app, "accept")
        app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
        XCTAssertTrue(app.voiceState.hasWaitingTake)
        play([(0, .escape)], context)
        runMain(0.3)
        let cancel = try XCTUnwrap(sent.last { $0["cmd"] as? String == "cancel" })
        XCTAssertNil(cancel["take_id"], "it is meant for the Ask")
        try assertClosedAndKept(app, microphone, try XCTUnwrap(records.last?["take_id"] as? String), "Escape on the Ask",
                                sharesTheTail: true)
        app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
        app.voiceState.dismissError()
        play([(200, .down), (900, .up)], context)
        runMain(2) { self.records.count == 3 }
        XCTAssertEqual(records.count, 3, "the next press is an ordinary one")
    }

    /// Every place he can stop from, with the hold ended and with one that is still opening.
    func testStoppingTheAskBesideAnUnfetchedHoldEndsTheAsk() throws {
        let ways: [(String, (AppDelegate, TapContext) -> Void)] = [
            ("the Stop button", { app, _ in app.commandRouter.handleStop() }),
            ("voicebar://stop-recording", { app, _ in app.commandRouter.handle(url: URL(string: "voicebar://stop-recording")!) }),
            ("voicebar://toggle", { app, _ in app.commandRouter.handle(url: URL(string: "voicebar://toggle")!) }),
            ("quit", { app, _ in app.voiceState.stop() }),
            ("a new hold of F5", { [unowned self] _, context in play([(0, .down), (400, .up)], context) }),
        ]
        for (way, act) in ways {
            for opening in [false, true] {
                let label = "\(way), \(opening ? "opening" : "accepted")"
                sent = []
                var limits = PressRecorder.Limits()
                // Allow the 200 ms overlap and the 400 ms F5 gesture before the unfetched take expires.
                limits.ownerless = 1
                let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
                showJobs(app, "idle", microphone: nil)
                if opening {
                    play([(0, .down), (300, .up)], context)
                    runMain { !self.stops.isEmpty }
                    let first = try XCTUnwrap(RecorderReader(records.first?["recorder"]))
                    try answerRecord(app, "accept")
                    play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (900, .up)], context)
                    runMain { app.voiceState.queuedRecordingTakeID != nil && app.voiceState.mode == .transcribing }
                    XCTAssertEqual(first.readFrames().reason, "stopped", label)
                    showJobs(app, "idle", microphone: nil)
                } else {
                    play([(0, .down), (700, .up)], context)
                    runMain { !self.stops.isEmpty }
                }
                try answerRecord(app, "accept")
                app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
                XCTAssertEqual(app.voiceState.hasWaitingTake, opening, label)
                runMain(0.2)
                let before = stops.count
                act(app, context)
                runMain(1) { self.stops.count > before }
                XCTAssertEqual(stops.count, before + 1, label)
                XCTAssertEqual(records.count, opening ? 2 : 1, "\(label): nothing new is recorded")
                XCTAssertNil(stops.last?["take_id"], "\(label): it is meant for the Ask")
                XCTAssertEqual(stops.last?["scope"] as? String, "capture", label)
                XCTAssertEqual(app.voiceState.mode, .transcribing, "\(label): his answer")
                try assertClosedAndKept(app, microphone, try XCTUnwrap(records.last?["take_id"] as? String), label, sharesTheTail: opening)
                app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
                runMain(1) { app.voiceState.errorMessage != nil }
                XCTAssertEqual(app.voiceState.errorMessage, Self.kept, label)
            }
        }
    }

    /// The daemon has accepted the hold, so its microphone is still open when he lets go with the Ask on screen.
    func testLettingGoOfAnUnfetchedHoldDoesNotEndTheAsk() throws {
        for lost in [false, true] {
            let label = lost ? "the microphone went away first" : "still recording"
            sent = []
            var limits = PressRecorder.Limits()
            limits.ownerless = 1.5
            let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
            showJobs(app, "idle", microphone: nil)
            play([(0, .down), (1400, .up)], context)
            runMain { !self.records.isEmpty }
            let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
            try answerRecord(app, "accept")
            runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 6400 }
            app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
            if lost { microphone.lose("unplugged") }
            runMain(1.5) // He lets go in here.
            XCTAssertFalse(stops.contains { $0["take_id"] as? String != takeID }, "\(label): no stop is meant for the Ask")
            XCTAssertTrue(lost || stops.count == 1, label)
            XCTAssertTrue(app.voiceState.isAskCapture, "\(label): the bar still shows the Ask")
            try assertClosedAndKept(app, microphone, takeID, label)
        }
    }

    /// He lets go with the Ask on screen, then stops the Ask with the button: first his own take ends, then the Ask, each once.
    func testStoppingTheAskAfterLettingGoOfTheHoldEndsEachOnce() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 1.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        showJobs(app, "idle", microphone: nil)
        play([(0, .down), (1200, .up)], context)
        runMain { !self.records.isEmpty }
        let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
        try answerRecord(app, "accept")
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 6400 }
        app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
        XCTAssertTrue(stops.isEmpty)
        runMain(2) { !self.stops.isEmpty }
        XCTAssertEqual(stops.map { $0["take_id"] as? String }, [takeID], "letting go ends his own take")
        XCTAssertTrue(app.voiceState.isAskCapture, "the bar still shows the Ask")
        app.commandRouter.handleStop()
        XCTAssertEqual(stops.map { $0["take_id"] as? String }, [takeID, nil], "the button ends the Ask")
        XCTAssertEqual(app.voiceState.mode, .transcribing)
        try assertClosedAndKept(app, microphone, takeID, "after both")
        app.voiceState.handleEvent(["type": "state", "state": "idle", "source": "recording"])
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
        XCTAssertEqual(stops.count, 2, "neither ends twice")
        XCTAssertFalse(sent.contains { $0["cmd"] as? String == "cancel" })
    }

    func testStoppingAnAskWithNoHoldBesideItIsAsBefore() throws {
        for key in [false, true] {
            sent = []
            let (app, context) = try makeApp(microphone: PacedMicrophone())
            showJobs(app, "idle", microphone: nil)
            app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "vad", "bar_owned": false])
            if key { play([(0, .down), (400, .up)], context) } else { app.commandRouter.handleStop() }
            runMain(1) { !self.stops.isEmpty }
            XCTAssertEqual(stops.count, 1)
            XCTAssertNil(stops.first?["take_id"])
            XCTAssertEqual(stops.first?["scope"] as? String, "capture")
            XCTAssertEqual(app.voiceState.mode, .transcribing)
        }
    }

    /// w144 round 2, case 2: the first take's limit runs out while the second is held and the daemon has yet to open it.
    func testTheNoticeForAnOldTakeDoesNotSwallowTheReleaseOfTheNextOne() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 1.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        play([(0, .down), (500, .up), (1500, .down), (2600, .up)], context)
        runMain { !self.records.isEmpty }
        try answerRecord(app, "accept")
        runMain { !self.stops.isEmpty }
        showJobs(app, "idle", microphone: nil) // The daemon gave the first one up before it fetched it.
        runMain { self.records.count == 2 }
        runMain(2) // The limit of the first one, then the release of the second one.
        XCTAssertEqual(stops.count, 2, "his release ends the second one")
        XCTAssertEqual(stops.last?["take_id"] as? String, records.last?["take_id"] as? String)
        XCTAssertFalse(microphone.isOpen)
    }

    /// The message about the first take waits until nothing of his is going on any more, over a third press too.
    func testTheNoticeForAnOldTakeIsShownAfterTheNextOnes() throws {
        var limits = PressRecorder.Limits()
        limits.ownerless = 1.5
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone, limits: limits)
        play([(0, .down), (500, .up), (1500, .down), (2600, .up)], context)
        runMain { !self.records.isEmpty }
        try answerRecord(app, "accept")
        runMain { !self.stops.isEmpty }
        showJobs(app, "idle", microphone: nil) // The daemon gave the first one up before it fetched it.
        runMain { self.records.count == 2 }
        for take in [1, 2] {
            let label = "press \(take + 1)", takeID = try XCTUnwrap(records.last?["take_id"] as? String)
            let reader = try XCTUnwrap(RecorderReader(records.last?["recorder"]))
            try answerRecord(app, "accept")
            showJobs(app, "recording", microphone: takeID)
            runMain(3) { self.stops.count == take + 1 }
            XCTAssertEqual(stops.last?["take_id"] as? String, takeID, label)
            XCTAssertEqual(reader.readFrames().reason, "stopped", label)
            XCTAssertNil(app.voiceState.errorMessage, label)
            app.voiceState.handleEvent(["type": "state", "state": "transcribing", "source": "recording", "mic_take_id": NSNull(),
                                        "recording_jobs": [["take_id": takeID, "kind": "live", "phase": "processing"]]])
            runMain(0.2)
            XCTAssertNil(app.voiceState.errorMessage, "\(label): still being transcribed")
            if take == 1 {
                play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down), (900, .up)], context)
                runMain(3) { self.records.count == 3 }
                XCTAssertEqual(records.count, 3)
            }
        }
        showJobs(app, "idle", microphone: nil)
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
    }

    func testANewDaemonSaysHelloBeforeTheOneThatWasAskedIsGone() throws {
        let microphone = PacedMicrophone(), (app, context, takeID) = try startHandsFree(microphone)
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        try assertClosedAndKept(app, microphone, takeID, "new daemon")
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, Self.kept)
        // The next press is an ordinary one: nothing of the lost take is left behind.
        play([(0, .down)], context)
        runMain { self.records.count == 2 }
        XCTAssertEqual(records.count, 2)
        XCTAssertNotNil(records.last?["recorder"])
    }

    func testAWaitingTakeIsNotCutByAnythingThatHappensToTheOneBeforeIt() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        let first = try XCTUnwrap(records.first?["take_id"] as? String)
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        let second = try XCTUnwrap(app.voiceState.queuedRecordingTakeID)
        try answerRecord(app, "accept")
        showJobs(app, "recording", microphone: first)
        runMain(0.2)
        app.voiceState.handleEvent(["type": "state", "state": "recording", "source": "recording", "mic_take_id": first,
                                    "recording_jobs": [["take_id": first, "kind": "live", "phase": "draining"]]])
        runMain(0.4)
        XCTAssertTrue(microphone.isOpen)
        XCTAssertEqual(app.voiceState.queuedRecordingTakeID, second)
        showJobs(app, "idle", microphone: nil) // Now it is asked for, and still his.
        runMain(0.4)
        XCTAssertEqual(records.last?["take_id"] as? String, second)
        XCTAssertTrue(microphone.isOpen)
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        XCTAssertFalse(KeptFile.all(beside: path).contains { $0.name.contains(second) })
        XCTAssertGreaterThan(app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0, PacedMicrophone.rate * 8 / 10)
    }

    // MARK: He lets go while nobody shows the bar his take

    /// The two connections fail apart from each other. The daemon goes on reading his sound after the bar has lost it, or
    /// after another daemon has taken over, so the bar no longer shows this take when he lets go.
    func testLettingGoEndsATakeTheDaemonStillReadsAfterTheConnectionWasLost() throws {
        for takeover in [false, true] {
            for waited in [false, true] {
                let label = "\(takeover ? "another daemon" : "connection lost"), \(waited ? "had waited" : "the first one")"
                sent = []
                let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
                if waited {
                    play([(0, .down), (300, .up)], context)
                    runMain { !self.stops.isEmpty }
                    play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
                    runMain { app.voiceState.queuedRecordingTakeID != nil }
                    showJobs(app, "idle", microphone: nil) // The first one is done, so this one is asked for.
                } else { play([(0, .down)], context) }
                runMain { self.records.count == (waited ? 2 : 1) }
                let takeID = try XCTUnwrap(records.last?["take_id"] as? String, label)
                let reader = DrainingReader(try XCTUnwrap(RecorderReader(records.last?["recorder"]), label))
                runMain { reader.received > 3200 }
                if takeover { app.voiceState.prepareForCommandOwner(readsPressRecorder: true) } else { app.voiceState.setConnectionStatus(false) }
                let lostAt = reader.received
                runMain { reader.received > lostAt + 3200 }
                XCTAssertTrue(microphone.isOpen, "\(label): he still holds the key")

                let said = try XCTUnwrap(app.pressCapture.recorder?.capturedSamples(takeID: takeID), label)
                play([(0, .up)], context)
                runMain(3) { reader.isDone && !microphone.isOpen }
                XCTAssertEqual(reader.reason, "stopped", "\(label): the daemon reads the end")
                XCTAssertFalse(microphone.isOpen, "\(label): the microphone")
                XCTAssertGreaterThanOrEqual(reader.samples.count, said, "\(label): all he said")
                XCTAssertLessThan(reader.samples.count, said + PacedMicrophone.rate * 3 / 2, "\(label): and nothing after the tail")
                XCTAssertNil(PacedMicrophone.gap(in: reader.samples), label)
                XCTAssertNil(app.voiceState.activeCaptureTakeID, label)
                XCTAssertNotEqual(app.voiceState.mode, .recording, label)

                // The same daemon comes back and says that it still has this take. It never heard of the release.
                if !takeover { app.voiceState.prepareForCommandOwner(readsPressRecorder: true) }
                app.voiceState.setConnectionStatus(true)
                let before = sent.count
                showJobs(app, "recording", microphone: takeID)
                showJobs(app, "recording", microphone: takeID)
                XCTAssertEqual(sent.dropFirst(before).filter { $0["cmd"] as? String == "stop" }.compactMap { $0["take_id"] as? String },
                               [takeID], "\(label): told once")
                XCTAssertNotEqual(app.voiceState.mode, .recording, "\(label): it does not look like a recording again")
                XCTAssertFalse(microphone.isOpen, label)
                showJobs(app, "idle", microphone: nil)

                // The next press is an ordinary one.
                let count = records.count
                play([(200, .down), (900, .up)], context)
                runMain(3) { self.records.count == count + 1 && self.stops.last?["take_id"] as? String == self.records.last?["take_id"] as? String }
                XCTAssertEqual(records.count, count + 1, label)
                XCTAssertEqual(stops.last?["take_id"] as? String, records.last?["take_id"] as? String, label)
                runMain(2) { !microphone.isOpen }
                XCTAssertFalse(microphone.isOpen, label)
            }
        }
    }

    /// He presses again before the daemon that came back has said which take it still has. Then it says so: the old one is
    /// ended there, and letting go of the new one still ends that one. TLC found this order (formal/lost-connection).
    func testAPressBeforeTheDaemonSaysWhatItStillHasIsEndedByItsOwnRelease() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down)], context)
        runMain { self.records.count == 1 }
        let first = try XCTUnwrap(records.last?["take_id"] as? String)
        let reader = DrainingReader(try XCTUnwrap(RecorderReader(records.last?["recorder"])))
        runMain { reader.received > 3200 }
        app.voiceState.setConnectionStatus(false)
        play([(0, .up)], context)
        runMain(3) { reader.isDone && !microphone.isOpen }
        XCTAssertFalse(microphone.isOpen)

        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        app.voiceState.setConnectionStatus(true)
        play([(200, .down)], context)
        runMain { self.records.count == 2 }
        let second = try XCTUnwrap(records.last?["take_id"] as? String)
        XCTAssertNotEqual(first, second)
        let next = DrainingReader(try XCTUnwrap(RecorderReader(records.last?["recorder"])))
        runMain { next.received > 3200 }
        let before = sent.count
        func stopped() -> [String] { sent.dropFirst(before).filter { $0["cmd"] as? String == "stop" }.compactMap { $0["take_id"] as? String } }
        showJobs(app, "recording", microphone: first)
        XCTAssertEqual(stopped(), [first])
        XCTAssertTrue(microphone.isOpen, "he holds the key for the second one")
        play([(0, .up)], context)
        runMain(3) { next.isDone && !microphone.isOpen }
        XCTAssertEqual(next.reason, "stopped")
        XCTAssertFalse(microphone.isOpen)
        XCTAssertEqual(stopped().filter { $0 == second }, [second])
    }

    /// Hands-free, the press that unlocks it is how he lets go.
    func testThePressThatUnlocksEndsATakeTheDaemonStillReadsAfterTheConnectionWasLost() throws {
        for mouse in [false, true] {
            let label = mouse ? "side button" : "double tap"
            let microphone = PacedMicrophone(), (app, context, takeID) = try startHandsFree(microphone, mouse: mouse)
            let reader = DrainingReader(try XCTUnwrap(RecorderReader(records.last?["recorder"]), label))
            runMain { reader.received > 3200 }
            app.voiceState.setConnectionStatus(false)
            runMain(0.2)
            XCTAssertTrue(microphone.isOpen, label)
            play(mouse ? [(0, .mouseDown), (70, .mouseUp)] : [(0, .down), (70, .up)], context)
            runMain(3) { reader.isDone && !microphone.isOpen }
            XCTAssertEqual(reader.reason, "stopped", label)
            XCTAssertFalse(microphone.isOpen, label)
            XCTAssertFalse(app.commandRouter.hasWaitingPress, "\(label): that press was the end of this one, not a new one")
            app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
            app.voiceState.setConnectionStatus(true)
            let before = sent.count
            showJobs(app, "recording", microphone: takeID)
            XCTAssertEqual(sent.dropFirst(before).filter { $0["cmd"] as? String == "stop" }.compactMap { $0["take_id"] as? String }, [takeID], label)
        }
    }

    /// He still holds the key when the daemon is back, so the bar shows his take again and his release ends it once.
    func testATakeHeStillHoldsWhenTheDaemonComesBackIsEndedByHisRelease() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down)], context)
        runMain { !self.records.isEmpty }
        let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
        let reader = DrainingReader(try XCTUnwrap(RecorderReader(records.first?["recorder"])))
        runMain { reader.received > 3200 }
        app.voiceState.setConnectionStatus(false)
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        app.voiceState.setConnectionStatus(true)
        showJobs(app, "recording", microphone: takeID)
        XCTAssertEqual(app.voiceState.mode, .recording)
        XCTAssertTrue(stops.isEmpty, "he has not let go")
        let backAt = reader.received
        runMain { reader.received > backAt + 3200 }
        play([(0, .up)], context)
        runMain(3) { reader.isDone && !microphone.isOpen }
        XCTAssertEqual(reader.reason, "stopped")
        showJobs(app, "recording", microphone: takeID)
        XCTAssertEqual(stops.compactMap { $0["take_id"] as? String }, [takeID])
        XCTAssertFalse(microphone.isOpen)
    }

    /// Another daemon takes over while a second take waits behind the first. He lets go before that daemon has said a word.
    func testLettingGoOfAWaitingTakeJustAfterAnotherDaemonTookOver() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        let first = try XCTUnwrap(records.first?["take_id"] as? String)
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        let second = try XCTUnwrap(app.voiceState.queuedRecordingTakeID)
        showJobs(app, "recording", microphone: first)
        XCTAssertEqual(app.voiceState.queuedRecordingTakeID, second)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0) > 3200 }
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        play([(0, .up)], context)
        runMain(3) { !microphone.isOpen }
        XCTAssertFalse(microphone.isOpen, "his key is up")
        showJobs(app, "idle", microphone: nil)
        XCTAssertEqual(records.last?["take_id"] as? String, second)
        XCTAssertNotEqual(app.voiceState.mode, .recording)
        let reader = try XCTUnwrap(RecorderReader(records.last?["recorder"])).readFrames()
        XCTAssertEqual(reader.reason, "stopped", "what he said still gets to the new daemon")
        XCTAssertGreaterThan(reader.samples.count, 3200)
        app.voiceState.handleEvent(["type": "state", "state": "recording", "mode": "ptt", "bar_owned": true, "take_id": second,
                                    "mic_take_id": second, "recording_jobs": [["take_id": second, "kind": "live", "phase": "capturing"]]])
        XCTAssertEqual(stops.compactMap { $0["take_id"] as? String }, [first, second])
    }

    /// One microphone, every sample numbered: what the daemon got of the one he held through a lost connection and what is
    /// kept of the next one are the whole sequence, from the first sample to the end of what he said.
    func testNoSampleIsLostFromTheFetchToTheNextPress() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down)], context)
        runMain { !self.records.isEmpty }
        let reader = DrainingReader(try XCTUnwrap(RecorderReader(records.first?["recorder"])))
        runMain { reader.received > 3200 }
        app.voiceState.setConnectionStatus(false)
        let lostAt = reader.received
        runMain { reader.received > lostAt + 3200 }
        app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
        app.voiceState.setConnectionStatus(true)
        runMain(0.1)
        // Let go, and press again while the tail of the first one still has the microphone open.
        play([(0, .up), (GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { self.records.count == 2 }
        let second = try XCTUnwrap(records.last?["take_id"] as? String)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0) > 6400 }
        play([(0, .up)], context)
        runMain { self.stops.contains { $0["take_id"] as? String == second } }
        let releasedAt = microphone.delivered
        runMain { !microphone.isOpen }
        app.voiceState.setConnectionStatus(false) // Nobody came for the second one.
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain { reader.isDone && !KeptFile.all(beside: path).isEmpty }
        let kept = try XCTUnwrap(KeptFile.all(beside: path).first { $0.name.contains(second) })
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertEqual(microphone.opens, 1, "one sequence")
        let whole = reader.samples + kept.samples
        XCTAssertEqual(whole.first, 0, "the first sample")
        XCTAssertNil(PacedMicrophone.gap(in: whole), "none lost, none twice")
        XCTAssertGreaterThanOrEqual(whole.count, releasedAt, "the last sample before he let go")
        XCTAssertEqual(whole.last, PacedMicrophone.value(whole.count - 1))
    }

    // MARK: Two daemons on the command socket

    /// The app with its real command socket and a daemon on it.
    private func makeServedApp(_ microphone: PacedMicrophone) throws -> (AppDelegate, TapContext, SocketServer, CommandClient, String) {
        let (app, context) = try makeApp(microphone: microphone, connected: false)
        let path = try ((XCTUnwrap(app.pressCapture.recorder?.socketPath) as NSString).deletingLastPathComponent as NSString).appendingPathComponent("v.sock")
        let server = SocketServer(state: app.voiceState, socketPath: path)
        app.voiceState.sendCommand = { [weak server] in server?.sendCommandToOwner(command: $0) }
        server.start()
        addTeardownBlock { await MainActor.run { app.voiceState.sendCommand = nil; server.stop() } }
        // The file is there from bind on, but only listen lets a client in.
        var client: CommandClient?
        runMain { client = client ?? CommandClient(path: path, pid: 111); return client != nil }
        let daemon = try XCTUnwrap(client)
        runMain { app.voiceState.isConnected && app.voiceState.readsPressRecorder }
        XCTAssertTrue(app.voiceState.isConnected)
        runMain(0.05)
        return (app, context, server, daemon, path)
    }

    /// The daemon that was replaced keeps its connection and sends what it still had to say about the last take. The one he
    /// speaks into belongs to the new daemon: his release ends it, once. The text of the last one still arrives.
    func testWhatAReplacedDaemonStillSaysCannotTakeHisReleaseAway() throws {
        for late in ["capturing", "empty", "opened", "failed"] {
            for opened in [false, true] {
                let label = "\(late), \(opened ? "microphone confirmed" : "just asked for")"
                let microphone = PacedMicrophone(), (app, context, server, old, path) = try makeServedApp(microphone)
                play([(0, .down), (400, .up)], context)
                runMain { !old.commands("stop").isEmpty }
                let before = try XCTUnwrap(old.commands("record").first, label), beforeID = try XCTUnwrap(before["take_id"] as? String)
                old.accept(before)
                let beforeReader = DrainingReader(try XCTUnwrap(RecorderReader(before["recorder"]), label))
                runMain { beforeReader.isDone && !microphone.isOpen }

                let new = try XCTUnwrap(CommandClient(path: path, pid: 222))
                runMain { server.registeredClientRolesForTesting().count == 2 && !app.voiceState.isRecordingDrainPending }
                new.sendJobs([])
                runMain(0.2)
                play([(0, .down)], context)
                runMain { !new.commands("record").isEmpty }
                let record = try XCTUnwrap(new.commands("record").first, label), takeID = try XCTUnwrap(record["take_id"] as? String)
                XCTAssertEqual(old.commands("record").count, 1, label)
                let reader = DrainingReader(try XCTUnwrap(RecorderReader(record["recorder"]), label))
                runMain { reader.received > 1600 }
                if opened {
                    new.sendJobs([(takeID, "capturing")])
                    new.accept(record)
                    new.sendOpened(takeID)
                    runMain { app.voiceState.microphoneTakeID == takeID && app.voiceState.pendingIntent == nil }
                }

                switch late {
                case "capturing": old.sendJobs([(beforeID, "capturing")])
                case "empty": old.sendJobs([])
                case "opened": old.sendOpened(beforeID)
                default: old.send(["type": "error", "message": "Recording failed: synthetic.", "recoverable": true, "take_id": beforeID, "job_kind": "live"])
                }
                old.sendText("Synthetic text of the earlier one", of: beforeID) // Read after it, on the same connection.
                runMain { app.voiceState.recentTranscriptionEntries.first?.text == "Synthetic text of the earlier one" }
                XCTAssertEqual(app.voiceState.recentTranscriptionEntries.first?.text, "Synthetic text of the earlier one", "\(label): his words arrive")
                XCTAssertEqual(app.voiceState.activeCaptureTakeID, takeID, label)
                XCTAssertEqual(app.voiceState.mode, .recording, label)

                play([(0, .up)], context)
                runMain(3) { reader.isDone && !microphone.isOpen && !new.commands("stop").isEmpty }
                XCTAssertEqual(reader.reason, "stopped", label)
                XCTAssertFalse(microphone.isOpen, "\(label): the microphone")
                runMain(0.1)
                XCTAssertEqual(new.commands("stop").compactMap { $0["take_id"] as? String }, [takeID], "\(label): one stop")
                XCTAssertEqual(old.commands("stop").compactMap { $0["take_id"] as? String }, [beforeID], label)
                old.hangUp()
                new.hangUp()
            }
        }
    }

    func testReleasedOpeningSoxTakeStopsOnOldSocket() throws {
        let microphone = PacedMicrophone(), (app, _, server, old, path) = try makeServedApp(microphone)
        defer { old.hangUp() }
        let state = app.voiceState
        state.pressRecording = nil // SoX owns the sound.
        let router = VoiceBarCommandRouter(voiceState: state)
        state.record(pressToTalk: true)
        state.stop()
        router.handleHotkeyHoldStart()
        runMain { !old.commands("record").isEmpty }
        let a = try XCTUnwrap(old.commands("record").first)
        old.send(["type": "ack", "command": "record", "outcome": "reject", "reason": "busy", "id": a["id"] ?? ""])
        runMain { old.commands("record").count == 2 }
        XCTAssertEqual(old.commands("record").count, 2)
        let record = try XCTUnwrap(old.commands("record").last)
        XCTAssertNil(record["recorder"])
        let b = try XCTUnwrap(record["take_id"] as? String)
        router.handleHotkeyHoldEnd(holdDuration: 1)
        func stopsForB() -> [[String: Any]] { old.commands("stop").filter { $0["take_id"] as? String == b } }
        XCTAssertTrue(stopsForB().isEmpty)
        let new = try XCTUnwrap(CommandClient(path: path, pid: 222))
        defer { new.hangUp() }
        runMain { server.registeredClientRolesForTesting().count == 2 && !state.hasWaitingTake }
        new.sendJobs([])
        runMain(0.1)
        state.record(pressToTalk: true)
        runMain { !new.commands("record").isEmpty }
        let c = try XCTUnwrap(new.commands("record").first?["take_id"] as? String)
        new.sendOpened(c)
        runMain { state.microphoneTakeID == c }
        old.sendJobs([(b, "capturing")])
        old.accept(record)
        old.sendOpened(b)
        old.sendOpened(b)
        runMain { !stopsForB().isEmpty }
        let stop = try XCTUnwrap(stopsForB().first)
        XCTAssertEqual(stop["scope"] as? String, "capture")
        XCTAssertEqual(stop["physical_press"] as? Bool, true)
        old.sendJobs([(b, "draining")])
        old.sendJobs([])
        runMain(0.1)
        XCTAssertEqual(stopsForB().count, 1)
        XCTAssertTrue(new.commands("stop").isEmpty)
        XCTAssertEqual(state.microphoneTakeID, c)
        XCTAssertEqual(state.mode, .recording)
        XCTAssertEqual(microphone.opens, 0)
    }

    /// The replaced daemon still records the take he holds. His release reaches that daemon, not the new one.
    func testHisReleaseReachesTheReplacedDaemonThatStillRecordsHim() throws {
        let microphone = PacedMicrophone(), (app, context, server, old, path) = try makeServedApp(microphone)
        play([(0, .down)], context)
        runMain { !old.commands("record").isEmpty }
        let record = try XCTUnwrap(old.commands("record").first), takeID = try XCTUnwrap(record["take_id"] as? String)
        old.sendJobs([(takeID, "capturing")])
        old.accept(record)
        old.sendOpened(takeID)
        let reader = DrainingReader(try XCTUnwrap(RecorderReader(record["recorder"])))
        runMain { app.voiceState.microphoneTakeID == takeID && reader.received > 1600 }
        let new = try XCTUnwrap(CommandClient(path: path, pid: 222))
        runMain { server.registeredClientRolesForTesting().count == 2 && app.voiceState.microphoneTakeID == nil }
        new.sendJobs([])
        runMain(0.1)
        XCTAssertTrue(microphone.isOpen)
        play([(0, .up)], context)
        runMain(3) { reader.isDone && !microphone.isOpen && !old.commands("stop").isEmpty }
        XCTAssertEqual(reader.reason, "stopped")
        XCTAssertFalse(microphone.isOpen)
        XCTAssertEqual(old.commands("stop").compactMap { $0["take_id"] as? String }, [takeID])
        XCTAssertEqual(old.commands("stop").first?["physical_press"] as? Bool, true)
        XCTAssertTrue(new.commands("stop").isEmpty)
        old.hangUp()
        new.hangUp()
    }

    /// An Ask that the replaced daemon had on screen is shown to its end: the bar must not stay on it.
    func testAnAskOfTheReplacedDaemonStillEndsOnScreen() throws {
        let microphone = PacedMicrophone(), (app, _, server, old, path) = try makeServedApp(microphone)
        old.sendJobs([])
        old.send(["type": "state", "state": "recording", "mode": "vad", "silence_mode": "thoughtful", "bar_owned": false])
        runMain { app.voiceState.isAskCapture }
        let new = try XCTUnwrap(CommandClient(path: path, pid: 222))
        runMain { server.registeredClientRolesForTesting().count == 2 }
        runMain(0.1)
        XCTAssertTrue(app.voiceState.isAskCapture)
        old.send(["type": "state", "state": "idle", "source": "recording"])
        runMain { app.voiceState.mode == .idle }
        XCTAssertEqual(app.voiceState.mode, .idle)
        old.hangUp()
        new.hangUp()
    }

    // MARK: He is told

    /// The connection goes away while nobody has fetched his take. It is kept, and he hears so once the bar is back.
    func testHeIsToldAboutATakeKeptBecauseTheConnectionWasLost() throws {
        for cancelled in [false, true] {
            let label = cancelled ? "cancelled" : "held"
            sent = []
            let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
            play([(0, .down)], context)
            runMain { !self.records.isEmpty }
            let takeID = try XCTUnwrap(records.first?["take_id"] as? String)
            runMain { (app.pressCapture.recorder?.capturedSamples(takeID: takeID) ?? 0) > 3200 }
            if cancelled { app.voiceState.cancel() }
            app.voiceState.setConnectionStatus(false)
            let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
            runMain { !KeptFile.all(beside: path).isEmpty }
            play([(0, .up)], context)
            runMain(0.2)
            XCTAssertNil(app.voiceState.errorMessage, "\(label): not while the bar says that it is disconnected")
            app.voiceState.prepareForCommandOwner(readsPressRecorder: true)
            app.voiceState.setConnectionStatus(true)
            showJobs(app, "idle", microphone: nil)
            runMain(1) { app.voiceState.errorMessage != nil }
            XCTAssertEqual(app.voiceState.errorMessage, cancelled ? nil : Self.kept, label)
        }
    }

    /// `VOICELAYER_RECORDER=sox`: the bar has no recorder of its own, and he is told all the same.
    func testWithSoxHeIsToldAboutAStartNoDaemonConfirmed() throws {
        setenv("VOICELAYER_RECORDER", "sox", 1)
        defer { unsetenv("VOICELAYER_RECORDER") }
        _ = NSApplication.shared
        let app = try isolatedApp(), microphone = PacedMicrophone()
        app.voiceState.isConnected = true
        app.voiceState.frontmostAppProvider = { nil }
        app.voiceState.sendCommand = { [weak self] in self?.sent.append($0) }
        app.startPressRecorder(device: microphone, directory: FileManager.default.temporaryDirectory.path)
        XCTAssertNil(app.pressCapture.recorder)
        app.voiceState.record(pressToTalk: true)
        app.voiceState.stop()
        app.voiceState.record(pressToTalk: true)
        try answerRecord(app, "reject", "busy")
        XCTAssertEqual(records.count, 2)
        app.voiceState.setConnectionStatus(false)
        app.voiceState.prepareForCommandOwner()
        app.voiceState.setConnectionStatus(true)
        showJobs(app, "idle", microphone: nil)
        runMain(1) { app.voiceState.errorMessage != nil }
        XCTAssertEqual(app.voiceState.errorMessage, "VoiceLayer hasn’t confirmed whether recording started.")
        XCTAssertEqual(microphone.opens, 0)
    }

    /// An older daemon would open a second microphone, so a take that waits is never handed to it.
    func testAWaitingTakeIsKeptWhenTheNextDaemonCannotReadIt() throws {
        let microphone = PacedMicrophone(), (app, context) = try makeApp(microphone: microphone)
        play([(0, .down), (300, .up)], context)
        runMain { !self.stops.isEmpty }
        play([(GestureStateMachine.stopReleaseDebounceMs + 20, .down)], context)
        runMain { app.voiceState.queuedRecordingTakeID != nil }
        let second = try XCTUnwrap(app.voiceState.queuedRecordingTakeID)
        runMain { (app.pressCapture.recorder?.capturedSamples(takeID: second) ?? 0) > 6400 }
        app.voiceState.prepareForCommandOwner()
        let path = try XCTUnwrap(app.pressCapture.recorder?.socketPath)
        runMain(3) { KeptFile.all(beside: path).contains { $0.name.contains(second) } }
        XCTAssertFalse(microphone.isOpen)
        XCTAssertTrue(KeptFile.all(beside: path).contains { $0.name.contains(second) })
        XCTAssertNil(app.voiceState.queuedRecordingTakeID)
    }

    /// On a first install nothing has created the folder yet.
    func testAFirstInstallHasNoStateFolderYet() throws {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(String(UUID().uuidString.prefix(8)))
        let directory = root.appendingPathComponent("state/vl")
        let app = try isolatedApp()
        app.startPressRecorder(device: PacedMicrophone(), directory: directory.path)
        addTeardownBlock { await MainActor.run { app.pressCapture.recorder?.shutdown() }; try? FileManager.default.removeItem(at: root) }
        XCTAssertNotNil(app.pressCapture.recorder, "the recorder works at once, not after the next start")
        let mode = try FileManager.default.attributesOfItem(atPath: directory.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o700)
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
