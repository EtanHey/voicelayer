import AppKit
@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

/// The text on a test's own pasteboard, for captures that do not need the reading helper.
func copiedText(on board: NSPasteboard) -> () -> String? {
    { Thread.isMainThread ? board.string(forType: .string)
        : DispatchQueue.main.sync { board.string(forType: .string) } }
}

/// Option+F5 reads aloud, and writes the old clipboard back over, only a change that is its own Copy; and nothing
/// it waits for may hold up the main thread, where F5 is handled. Every pasteboard here is private to the test.
final class CopyOwnershipTests: XCTestCase {
    private typealias App = SelectionFocusAX.AppIdentity
    private static let appA = App(pid: 4242, startTime: 1), appB = App(pid: 5353, startTime: 2)

    /// The apps in front, and what macOS reports when another one is activated.
    private final class Desk {
        var front: App? = CopyOwnershipTests.appA
        var bundle = "com.example.editor"
        var lookups = 0
        var onLookup: (Int) -> Void = { _ in }
        var report: ((pid_t?) -> Void)?
        var watches = 0

        func activate(_ app: App) { front = app; report?(app.pid) }

        var ax: SelectionFocusAX {
            var ax = SelectionFocusAX(secureInputEnabled: { false }, trusted: { true },
                queryFocus: { (.success, .init(role: "AXTextArea", subrole: nil)) },
                frontmostApp: { self.lookups += 1; self.onLookup(self.lookups); return self.front },
                isChromiumFamily: { _ in false }, setManualAccessibility: { _ in .failure }, sleep: { _ in },
                bundleIdentifier: { _ in self.bundle })
            CopyOwnershipTests.watch(&ax, desk: self)
            return ax
        }
    }

    private struct Report { var result = SelectionCaptureResult.captureFailed; var spoken: [String] = []; var message: String? }

    private func makeBoard() -> NSPasteboard {
        let board = NSPasteboard.withUniqueName()
        board.clearContents()
        board.setString("original", forType: .string)
        return board
    }

    /// One Option+F5 press through the wiring the app uses. `onSnapshot` runs on main while the old clipboard is saved.
    private func press(_ desk: Desk, _ board: NSPasteboard, state: VoiceState = VoiceState(), selection: String? = nil,
                       onSnapshot: @escaping () -> Void = {}, copy: @escaping () -> Void,
                       read: (() throws -> String?)? = nil, seconds: TimeInterval = 4) -> Report {
        let snapshot = SelectionPasteboardSnapshot.readOnMain(name: board.name.rawValue)
        let capture = SpeakSelectionCapture(focusAX: desk.ax, snapshotReader: {
            DispatchQueue.main.sync(execute: onSnapshot)
            return snapshot
        }, readAXSelection: { selection }, pasteboard: board, postCopy: { copy(); return true },
           readCopiedString: read ?? copiedText(on: board), schedule: {
               DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + $0, execute: $1)
           })
        var report = Report()
        state.sendCommand = { if let text = $0["text"] as? String { report.spoken.append(text) } }
        let finished = expectation(description: "capture finished")
        wire(state, to: capture)
        let handler = state.selectionTextCaptureHandler
        state.selectionTextCaptureHandler = { complete in
            handler { report.result = $0; complete($0); finished.fulfill() }
        }
        state.speakSelection()
        wait(for: [finished], timeout: seconds)
        report.message = state.confirmationText
        return report
    }

    private func write(_ text: String, on board: NSPasteboard) {
        board.clearContents()
        board.setString(text, forType: .string)
    }

    // MARK: whose copy is it

    func testACopyMadeInAnotherAppIsLeftAloneAlsoAfterComingBack() {
        for duringRead in [false, true] {
            for burst in [false, true] {
                let name = "during the read: \(duringRead), burst: \(burst)"
                let desk = Desk(), board = makeBoard()
                defer { board.releaseGlobally() }
                if burst { desk.bundle = "com.t3tools.t3code" } // Copy is meant for this app, so a burst can be its own.
                let visitB = { desk.activate(Self.appB); desk.activate(Self.appA) }
                let report = press(desk, board, copy: {
                    if burst { board.clearContents() }
                    if !duringRead { visitB() }
                    self.write("copied in app B", on: board)
                }, read: {
                    let text = copiedText(on: board)()
                    if duringRead { Thread.isMainThread ? visitB() : DispatchQueue.main.sync(execute: visitB) }
                    return text
                })
                XCTAssertEqual(report.spoken, [], name)
                XCTAssertEqual(report.result.outcome, .clipboardChanged, name)
                XCTAssertEqual(board.string(forType: .string), "copied in app B", name)
                XCTAssertEqual(report.message, "Clipboard\nReselect", name)
                XCTAssertNil(desk.report, "\(name): the watch ends with the read")
            }
        }
    }

    /// The selection as the app showed it, and as its Copy gives it.
    private static let selected = "Fresh bread needs flour, water and time.", copied = "Fresh **bread** needs flour, water and time."

    private func makeFileBoard() -> NSPasteboard {
        let board = NSPasteboard.withUniqueName()
        board.clearContents()
        let file = NSPasteboardItem()
        file.setString("file:///photo.png", forType: .fileURL)
        XCTAssertTrue(board.writeObjects([file]))
        return board
    }

    private func contents(_ board: NSPasteboard) -> [[String: Data]] {
        (board.pasteboardItems ?? []).map { item in
            Dictionary(uniqueKeysWithValues: item.types.map { ($0.rawValue, item.data(forType: $0) ?? Data()) })
        }
    }

    private func onMain(_ work: () -> Void) {
        if Thread.isMainThread { work() } else { DispatchQueue.main.sync(execute: work) }
    }

    /// An app whose text could be read before the Copy: the copied text itself shows whose it is.
    func testSwitchingAwayAfterAGoodCopyStillReadsItAndPutsTheOldFileBack() {
        for duringRead in [false, true] {
            for comesBack in [false, true] {
                let name = "during the read: \(duringRead), comes back: \(comesBack)"
                let desk = Desk(), board = makeFileBoard()
                defer { board.releaseGlobally() }
                desk.bundle = "com.t3tools.t3code"
                let old = contents(board)
                let leave = { desk.activate(Self.appB); if comesBack { desk.activate(Self.appA) } }
                let report = press(desk, board, selection: Self.selected, copy: {
                    self.write(Self.copied, on: board)
                    if !duringRead { leave() }
                }, read: {
                    let text = copiedText(on: board)()
                    if duringRead { self.onMain(leave) }
                    return text
                })
                XCTAssertEqual(report.spoken, [Self.copied], name)
                XCTAssertEqual(contents(board), old, name)
                XCTAssertEqual(report.result.diagnosticDetails["owner_evidence"], "ax_match", name)
            }
        }
    }

    func testAfterASwitchAnyOtherChangeIsStillLeftAlone() {
        for scenario in ["own copy instead of ours", "own copy after ours", "own copy during the read", "text never came"] {
            let desk = Desk(), board = makeFileBoard()
            defer { board.releaseGlobally() }
            desk.bundle = "com.t3tools.t3code"
            let copyInB = { desk.activate(Self.appB); self.write("Something else from app B", on: board) }
            let report = press(desk, board, selection: Self.selected, copy: {
                if scenario != "own copy instead of ours" { self.write(Self.copied, on: board) }
                if scenario == "text never came" { desk.activate(Self.appB) }
                else if scenario != "own copy during the read" { copyInB() }
            }, read: {
                let text = copiedText(on: board)()
                if scenario == "own copy during the read" { self.onMain(copyInB) }
                return scenario == "text never came" ? nil : text
            })
            XCTAssertEqual(report.spoken, [], scenario)
            XCTAssertEqual(report.result.outcome, .clipboardChanged, scenario)
            XCTAssertEqual(board.string(forType: .string),
                           scenario == "text never came" ? Self.copied : "Something else from app B", scenario)
        }
    }

    func testF5AfterASwitchPutsTheOldFileBackAndReadsNothing() {
        let desk = Desk(), board = makeFileBoard(), state = VoiceState()
        defer { board.releaseGlobally() }
        desk.bundle = "com.t3tools.t3code"
        let old = contents(board)
        let report = press(desk, board, state: state, selection: Self.selected, copy: {
            self.write(Self.copied, on: board)
            desk.activate(Self.appB)
            state.hotkeyPhase = .holding
        })
        XCTAssertEqual(report.spoken, [])
        XCTAssertNil(report.result.text)
        XCTAssertEqual(contents(board), old)
    }

    /// macOS repeats the pinned app's own activation, for example when one of its windows is clicked.
    func testTheSameAppComingForwardAgainStillReadsAndRestores() {
        for burst in [false, true] {
            let desk = Desk(), board = makeBoard()
            defer { board.releaseGlobally() }
            if burst { desk.bundle = "com.t3tools.t3code" }
            let report = press(desk, board, copy: {
                if burst { board.clearContents() }
                desk.activate(Self.appA)
                self.write("the selection", on: board)
            })
            XCTAssertEqual(report.spoken, ["the selection"])
            XCTAssertEqual(board.string(forType: .string), "original")
            XCTAssertEqual(desk.watches, 1)
            XCTAssertNil(desk.report, "the watch ends with the read")
        }
    }

    func testAnActivationMacOSCannotNameCountsAsAnotherApp() {
        let desk = Desk(), board = makeBoard()
        defer { board.releaseGlobally() }
        let report = press(desk, board, copy: { desk.report?(nil); self.write("whose is this", on: board) })
        XCTAssertEqual(report.spoken, [])
        XCTAssertEqual(board.string(forType: .string), "whose is this")
    }

    func testNoCopyWithoutAnAppToHoldOnTo() {
        for laterLookupsAnswer in [false, true] {
            let desk = Desk(), board = makeBoard()
            defer { board.releaseGlobally() }
            desk.front = nil
            if laterLookupsAnswer { desk.onLookup = { if $0 == 2 { desk.front = Self.appB } } }
            let count = board.changeCount
            var copies = 0
            let report = press(desk, board, copy: { copies += 1; self.write("copied in app B", on: board) })
            XCTAssertEqual(copies, 0, "later lookups answer: \(laterLookupsAnswer)")
            XCTAssertEqual(report.spoken, [])
            XCTAssertEqual(report.result.outcome, .captureFailed)
            XCTAssertEqual(board.changeCount, count)
        }
    }

    // seam: new
    func testTheLiveWatchReportsActivationsUntilItIsStopped() throws {
        let app = NSRunningApplication.current // Posted inside this process only; no app is really activated.
        var seen: [pid_t?] = []
        let stop = try XCTUnwrap(SelectionFocusAX.live.watchActivations)({ seen.append($0) })
        func post(_ info: [AnyHashable: Any]?) {
            NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.didActivateApplicationNotification,
                                                       object: NSWorkspace.shared, userInfo: info)
        }
        post([NSWorkspace.applicationUserInfoKey: app])
        post(nil)
        XCTAssertEqual(seen, [app.processIdentifier, nil])
        stop()
        post(nil)
        XCTAssertEqual(seen.count, 2)
    }
    // seam: end

    // MARK: nothing waits on main

    /// Another process promises text and never delivers it. macOS keeps the reader waiting for seconds.
    func testAnAppThatNeverDeliversItsTextDoesNotHoldUpMain() throws {
        let desk = Desk(), board = makeBoard()
        defer { board.releaseGlobally() }
        let name = board.name.rawValue, input = Pipe(), output = Pipe()
        let app = Process()
        app.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        app.arguments = ["-l", "JavaScript", "-e", Self.promisesTextAndSleeps, name]
        app.standardInput = input
        app.standardOutput = output
        app.standardError = FileHandle.nullDevice
        try app.run()
        defer { app.terminate(); app.waitUntilExit() }
        XCTAssertEqual(output.fileHandleForReading.availableData, Data("ready\n".utf8))

        var last = ProcessInfo.processInfo.systemUptime, longestStall = 0.0
        let copied = board.changeCount + 1
        let pulse = Timer(timeInterval: 0.01, repeats: true) { _ in
            let now = ProcessInfo.processInfo.systemUptime
            longestStall = max(longestStall, now - last)
            last = now
        }
        var began = 0.0
        let report = press(desk, board, copy: {
            input.fileHandleForWriting.write(Data("go\n".utf8))
            let limit = Date().addingTimeInterval(3)
            while board.changeCount < copied, Date() < limit { usleep(2000) }
            XCTAssertEqual(board.changeCount, copied, "the promise is on the clipboard")
            began = ProcessInfo.processInfo.systemUptime
            last = began
            RunLoop.main.add(pulse, forMode: .common)
        }, read: { try readText(on: board) }, seconds: 10)
        longestStall = max(longestStall, ProcessInfo.processInfo.systemUptime - last)
        let took = ProcessInfo.processInfo.systemUptime - began
        pulse.invalidate()
        print("w112 late text: main waited at most \(Int(longestStall * 1000)) ms, the read ended after \(Int(took * 1000)) ms")
        XCTAssertLessThan(longestStall, 0.5, "F5 and the notch run on main")
        XCTAssertLessThan(took, 7, "the read gives up: at most 5 s to start the helper and 1 s to read")
        XCTAssertEqual(report.result.outcome, .copyTimedOut)
        XCTAssertEqual(report.spoken, [])
        XCTAssertEqual(board.string(forType: .string), "original", "the change was ours, so the old clipboard is back")
    }

    private static let promisesTextAndSleeps = """
    ObjC.import('AppKit');
    function run(argv) {
      ObjC.registerSubclass({ name: 'LateOwner', methods: { 'pasteboard:provideDataForType:': {
        types: ['void', ['id', 'id']], implementation: function (board, type) {} } } });
      $.NSFileHandle.fileHandleWithStandardOutput.writeData($('ready\\n').dataUsingEncoding(4));
      $.NSFileHandle.fileHandleWithStandardInput.availableData;
      const owner = $.LateOwner.alloc.init;
      $.NSPasteboard.pasteboardWithName(argv[0]).declareTypesOwner($(['public.utf8-plain-text']), owner);
      $.NSThread.sleepForTimeInterval(8);
    }
    """

    func testTheHelperReadsTheTextAsItIsAndNothingElse() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let texts: [String?] = ["  שלום 👩🏽‍💻 e\u{301}\r\n\tend…\n", "", nil]
        for text in texts {
            board.clearContents()
            let item = NSPasteboardItem()
            if let text { item.setString(text, forType: .string) }
            // A form that cannot be read fails a snapshot, which must save everything. It must not cost the text.
            item.setData(Data([0, 255]), forType: .rtf)
            board.writeObjects([item])
            let expected = board.string(forType: .string)
            if let text { XCTAssertEqual(expected.map { Array($0.utf8) }, Array(text.utf8)) }
            let done = expectation(description: "helper")
            DispatchQueue.global(qos: .utility).async {
                let began = ProcessInfo.processInfo.systemUptime
                let read = Result { try readText(on: board) }
                print("w112 helper text read took \(Int((ProcessInfo.processInfo.systemUptime - began) * 1000)) ms")
                if case let .success(value) = read {
                    XCTAssertEqual(value.map { Array($0.utf8) }, expected.map { Array($0.utf8) })
                } else { XCTFail("no answer") }
                done.fulfill()
            }
            wait(for: [done], timeout: 7)
        }
    }

    // MARK: a dictation comes first

    func testF5WhileTheOldClipboardIsSavedStopsTheCopy() {
        let desk = Desk(), board = makeBoard(), state = VoiceState()
        defer { board.releaseGlobally() }
        let count = board.changeCount
        var copies = 0
        let report = press(desk, board, state: state, onSnapshot: { state.hotkeyPhase = .holding },
                           copy: { copies += 1; self.write("the selection", on: board) })
        XCTAssertEqual(copies, 0, "no Cmd+C into the app being dictated to")
        XCTAssertEqual(board.changeCount, count)
        XCTAssertEqual(report.spoken, [])
        XCTAssertEqual(report.message, nil)
    }

    func testF5AfterTheCopyPutsTheOldClipboardBackAndReadsNothing() {
        for duringRead in [false, true] {
            let desk = Desk(), board = makeBoard(), state = VoiceState()
            defer { board.releaseGlobally() }
            let report = press(desk, board, state: state, copy: {
                self.write("the selection", on: board)
                if !duringRead { state.hotkeyPhase = .holding }
            }, read: {
                let text = copiedText(on: board)()
                if duringRead {
                    let pressF5 = { state.hotkeyPhase = .holding }
                    Thread.isMainThread ? pressF5() : DispatchQueue.main.sync(execute: pressF5)
                }
                return text
            })
            XCTAssertEqual(report.spoken, [])
            XCTAssertNil(report.result.text)
            XCTAssertEqual(board.string(forType: .string), "original")
        }
    }

    // seam: new
    func testTheReadIsWantedInEveryStateThatLetsItStart() {
        for mode in [VoiceMode.idle, .speaking, .error] {
            let state = VoiceState()
            state.sendCommand = { _ in }
            state.mode = mode
            var wanted: Bool?
            state.selectionTextCaptureHandler = { _ in wanted = state.selectionCaptureIsWanted() }
            state.speakSelection()
            XCTAssertEqual(wanted, true, "\(mode)")
            state.hotkeyPhase = .holding
            XCTAssertFalse(state.selectionCaptureIsWanted(), "\(mode)")
        }
    }

    // seam: end

    // MARK: the marked places need the new code; to run this file on older code, replace or drop them

    // seam: watch
    private static func watch(_ ax: inout SelectionFocusAX, desk: Desk) {
        ax.watchActivations = { report in
            desk.watches += 1
            desk.report = report
            return { desk.report = nil }
        }
    }
    // seam: end
}

// seam: wire
private func wire(_ state: VoiceState, to capture: SpeakSelectionCapture) {
    SpeakSelectionCapture.install(on: state, make: { capture })
}
// seam: read
private func readText(on board: NSPasteboard) throws -> String? {
    try SelectionPasteboardSnapshot.readTextInHelper(name: board.name.rawValue,
        executable: Bundle(for: CopyOwnershipTests.self).bundleURL.deletingLastPathComponent()
            .appendingPathComponent("VoiceBar"))
}
// seam: end
