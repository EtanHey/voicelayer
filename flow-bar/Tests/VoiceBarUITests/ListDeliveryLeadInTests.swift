import XCTest
@testable import VoiceBarUI

@MainActor
final class ListDeliveryLeadInTests: XCTestCase {
    private struct Delivery {
        var requests: [ListDeliveryMachine.Kind] = []
        var posts: [String] = []
        var outcomes: [ListDeliveryMachine.Outcome] = []
        var field = ""
        var insertedMarkers = 0
        var clearedMarkers = 0

        mutating func insertBreak(continuesLists: Bool) {
            var continuation = ""
            defer { field += "\n" + continuation }
            guard continuesLists, let line = field.split(separator: "\n", omittingEmptySubsequences: false).last,
                  let space = line.firstIndex(of: " ") else { return }
            let marker = line[...space]
            let next: String
            if marker == "- " || marker == "* " || marker == "+ " {
                next = String(marker)
            } else if marker.hasSuffix(". ") || marker.hasSuffix(") "),
                      let number = Int(marker.dropLast(2)), number < Int.max {
                next = "\(number + 1)\(marker.suffix(2))"
            } else {
                return
            }
            if line == marker {
                field.removeLast(marker.count)
                clearedMarkers += 1
            } else {
                continuation = next
                insertedMarkers += 1
            }
        }
    }

    private func deliver(_ text: String, continuesLists: Bool, sameAtCheck: Bool = true,
                         targetIsFront: Bool = true) -> Delivery {
        var result = Delivery()
        var now: TimeInterval = 0
        var events: [(due: TimeInterval, run: () -> Void)] = []
        let machine = ListDeliveryMachine(now: { now }, schedule: { delay, action in
            events.append((now + delay, action))
        })
        let environment = ListDeliveryMachine.Environment(
            worker: { request, reply in
                result.requests.append(request.kind)
                // Even instant reads of an unexpected "2. " stay unknown until the deadline.
                if request.kind == .read {
                    reply(.init(request: request, same: true, value: result.field, completed: now))
                    return
                }
                events.append((now, {
                    let same = request.kind != .check || sameAtCheck
                    reply(.init(request: request, same: same, value: result.field, completed: now))
                }))
            },
            guardTarget: { targetIsFront },
            post: { batch in
                result.posts.append(batch)
                // The composer handles Shift+Return even in the middle of one posted batch.
                for event in SynthesizedTyping.keystrokes(for: batch) {
                    switch event {
                    case let .text(piece):
                        result.field += piece
                    case .newline:
                        result.insertBreak(continuesLists: continuesLists)
                    }
                }
                return .posted
            }
        )
        machine.deliver(text, env: environment) { result.outcomes.append($0) }
        // Advance virtual time through readback retries and the deadline without sleeping.
        for _ in 0..<64 {
            guard let index = events.indices.min(by: { events[$0].due < events[$1].due }) else { break }
            let event = events.remove(at: index)
            now = event.due
            event.run()
        }
        XCTAssertTrue(events.isEmpty, "delivery exceeded the event budget")
        return result
    }

    private func assertDelivery(_ text: String, continuesLists: Bool) {
        let result = deliver(text, continuesLists: continuesLists)
        XCTAssertEqual(result.outcomes, [.posted])
        XCTAssertEqual(result.insertedMarkers, continuesLists ? 1 : 0)
        XCTAssertEqual(result.field, text, "the editor and the sender must supply one marker between them")
        XCTAssertTrue(result.requests.contains(.read))
    }

    func testSkippedNumberPostsAllWordsEvenWhenEditorAddsItsOwnMarker() {
        for prefix in ["Plan\n", ""] {
            let text = prefix + "1. Pack supplies\n3. Call home."
            for continues in [true, false] {
                let result = deliver(text, continuesLists: continues)
                XCTAssertEqual(result.outcomes, [.posted])
                XCTAssertEqual(result.posts, [text])
                XCTAssertEqual(result.requests, [.capture, .check])
                XCTAssertEqual(result.insertedMarkers, continues ? 1 : 0)
                XCTAssertEqual(result.field, continues ? prefix + "1. Pack supplies\n2. 3. Call home." : text)
            }
        }
    }

    func testLaterSkipBatchesFromThatListWithoutDuplicatingEarlierMarkers() {
        let first = "1. Sort\n2. File\n\n"
        for intro in ["", "Next\n"] {
            let skipped = "1. Load\n3. Ship"
            let result = deliver(first + intro + skipped, continuesLists: true)
            XCTAssertEqual(result.outcomes, [.posted])
            XCTAssertEqual(result.posts, ["1. Sort\n", "File\n\n" + intro, skipped])
            XCTAssertEqual(result.requests, [.capture, .check, .read, .read, .check, .read, .check])
            XCTAssertEqual(result.field, first + intro + "1. Load\n2. 3. Ship")
        }
    }

    func testRepeatReversalAndLateSkipAreDetectedBeforeAnyPost() {
        for text in ["1. Pack\n1. Call", "Plan\n12) Pack\n11) Call", "8. Pack\n9. Drive\n11. Call"] {
            let result = deliver(text, continuesLists: false)
            XCTAssertEqual(result.outcomes, [.posted])
            XCTAssertEqual(result.posts, [text])
            XCTAssertEqual(result.requests, [.capture, .check])
            XCTAssertEqual(result.field, text)
        }
    }

    func testSkippedNumberRefusesChangedTargetBeforeFirstPost() {
        for (same, front) in [(false, true), (true, false)] {
            let result = deliver("Plan\n1. Pack supplies\n3. Call home.", continuesLists: true,
                                 sameAtCheck: same, targetIsFront: front)
            XCTAssertEqual(result.requests, [.capture, .check])
            XCTAssertEqual(result.outcomes, [.refused])
            XCTAssertEqual(result.posts, [])
            XCTAssertEqual(result.field, "")
        }
    }

    func testMarkerStyleChangesUseOneCheckedPostInBothEditors() {
        for (first, second, automatic) in [("1. ", "2) ", "2. "), ("3) ", "4. ", "4) "),
                                           ("1. ", "- ", "2. "), ("+ ", "1. ", "+ "), ("- ", "* ", "- ")] {
            let prefix = "Tasks\n" + first + "Sort\n"
            let item = second + "File"
            for continues in [true, false] {
                let result = deliver(prefix + item, continuesLists: continues)
                XCTAssertEqual(result.outcomes, [.posted])
                XCTAssertEqual(result.requests, [.capture, .check])
                XCTAssertEqual(result.posts, [prefix + item])
                XCTAssertEqual(result.field, prefix + (continues ? automatic : "") + item)
            }
        }
    }

    func testConsecutiveNumbersAndBulletsStillProbeForContinuation() {
        for (first, second) in [("9) Pack\n", "10) Call"), ("- Pack\n", "- Call")] {
            let result = deliver(first + second, continuesLists: false)
            XCTAssertEqual(result.outcomes, [.posted])
            XCTAssertEqual(result.posts, [first, second])
            XCTAssertEqual(result.requests, [.capture, .check, .read, .check])
            XCTAssertEqual(result.field, first + second)
        }
    }

    func testBlankLineResetsNumberingAndKeepsBothListsExact() {
        let text = "First\n1. Pack\n2. Call\n\nThen\n1. Drive\n2. Park"
        for continues in [true, false] {
            let result = deliver(text, continuesLists: continues)
            XCTAssertEqual(result.outcomes, [.posted])
            XCTAssertEqual(result.field, text)
            XCTAssertTrue(result.requests.contains(.read))
            XCTAssertEqual(result.insertedMarkers, continues ? 3 : 0)
            XCTAssertEqual(result.clearedMarkers, continues ? 1 : 0)
            if continues {
                XCTAssertEqual(result.posts, ["First\n", "1. Pack\n", "Call\n\nThen\n", "1. Drive\n", "Park"])
            }
        }
    }

    func testOnlyAnEmptyLineClearsTheAutomaticMarkerBeforeRestarting() {
        let empty = deliver("1. Sort\n\n1. File", continuesLists: true)
        XCTAssertEqual(empty.outcomes, [.posted])
        XCTAssertEqual(empty.posts, ["1. Sort\n\n", "1. File"])
        XCTAssertEqual(empty.field, "1. Sort\n\n1. File")
        XCTAssertEqual(empty.clearedMarkers, 1)

        for gap in [" ", "\t"] {
            let text = "1. Sort\n" + gap + "\n1. File"
            let result = deliver(text, continuesLists: true)
            XCTAssertEqual(result.outcomes, [.posted])
            XCTAssertEqual(result.posts, [text])
            XCTAssertEqual(result.requests, [.capture, .check])
            XCTAssertEqual(result.clearedMarkers, 0)
            XCTAssertEqual(result.field, "1. Sort\n2.  \n3. 1. File")
        }
    }

    func testNoteDirectlyAfterItemRequiresOneGuardedBatchBeforeAnotherListLine() {
        let examples = [
            ("1. Pack\nnote\n2. Call", "1. Pack\n2. note\n3. 2. Call"),
            ("Plan\n- Pack\nnote\n- Call", "Plan\n- Pack\n- note\n- - Call"),
            ("9) Pack\nnote\n\nThen\n10) Call", "9) Pack\n10) note\n\nThen\n10) Call"),
        ]
        for (text, continuedField) in examples {
            for continues in [true, false] {
                let result = deliver(text, continuesLists: continues)
                XCTAssertEqual(result.outcomes, [.posted])
                XCTAssertEqual(result.requests, [.capture, .check])
                XCTAssertEqual(result.posts, [text])
                XCTAssertEqual(result.field, continues ? continuedField : text)
            }
            for (same, front) in [(false, true), (true, false)] {
                let result = deliver(text, continuesLists: true, sameAtCheck: same, targetIsFront: front)
                XCTAssertEqual(result.requests, [.capture, .check])
                XCTAssertEqual(result.outcomes, [.refused])
                XCTAssertEqual(result.posts, [])
                XCTAssertEqual(result.field, "")
            }
        }
    }

    func testMultilineIntroductionAndFinalNoteKeepEarlierProbes() {
        let text = "Plan\nToday\n1. Pack\n2. Call\nnote"
        let result = deliver(text, continuesLists: true)
        XCTAssertEqual(result.outcomes, [.posted])
        XCTAssertEqual(result.posts, ["Plan\nToday\n", "1. Pack\n", "Call\nnote"])
        XCTAssertEqual(result.field, "Plan\nToday\n1. Pack\n2. Call\n3. note")
        XCTAssertTrue(result.requests.contains(.read))
    }

    func testTabReadbackMatchesTypedSpacesWithoutChangingTheSubmittedText() {
        let intro = "Tasks\ttoday\n"
        let first = "1. Sort\tfiles\n"
        let second = "2. File"
        for continues in [false, true] {
            let result = deliver(intro + first + second, continuesLists: continues)
            XCTAssertEqual(result.outcomes, [.posted])
            XCTAssertEqual(result.posts, [intro, first, continues ? "File" : second])
            XCTAssertEqual(result.field, "Tasks today\n1. Sort files\n2. File")
        }
    }

    func testPlainLeadInDoesNotHideContinuationAfterFirstItem() {
        assertDelivery("Plan\n1. Alpha\n2. Beta", continuesLists: true)
    }

    func testPlainEditorKeepsBothTypedMarkersAfterLeadIn() {
        assertDelivery("Plan\n1. Alpha\n2. Beta", continuesLists: false)
    }

    func testContinuingEditorWithoutLeadInGetsOneSecondMarker() {
        assertDelivery("1. Alpha\n2. Beta", continuesLists: true)
    }
}
