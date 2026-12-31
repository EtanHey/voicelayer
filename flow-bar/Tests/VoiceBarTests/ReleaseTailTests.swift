import Foundation
@testable import VoiceBar
import XCTest

/// w146, the rule alone, with the clock of the sound. What the recorder does with it is in `PressRecorderTests`.
final class ReleaseTailTests: XCTestCase {
    /// How long the recorder would keep the microphone open, and whether the sound at the release is taken for his.
    private func wait(_ sound: MadeUpSound, release: Int, rate: Int = 16000, channels: Int = 1, missing: Range<Int>? = nil) -> (ms: Int, his: Bool?) {
        var tail = ReleaseTail(), index = 0
        let start: UInt64 = 1_000_000_000, repeated = rate / 16000, step = rate / 100
        let pcm = sound.pcm, count = pcm.count * repeated
        func deliver(_ until: Int) {
            while index + step <= count, (index + step) * 1000 <= until * rate {
                let ms = index * 1000 / rate
                if missing?.contains(ms) != true {
                    tail.hear((index ..< index + step).flatMap { Array(repeating: pcm[$0 / repeated], count: channels) },
                              at: start + UInt64(ms) * 1_000_000, rate: rate, channels: channels)
                }
                index += step
            }
        }
        let at = start + UInt64(release) * 1_000_000
        var waited = 0
        deliver(release)
        while !tail.isOver(releasedAt: at, now: at + UInt64(waited) * 1_000_000) { waited += 10; deliver(release + waited) }
        return (waited, tail.spokeOn(releasedAt: at, now: at + UInt64(waited) * 1_000_000))
    }

    /// Room first, as after a key press, then a sentence with a pause in it.
    private func sentence(room: Float, voice: Float, hum: Float = -200) -> MadeUpSound {
        var sound = MadeUpSound(room: room)
        sound.hum = hum
        sound.add(200, nil); sound.speak(1500, voice); sound.add(300, nil); sound.speak(1000, voice)
        return sound
    }

    func testAlreadyQuietAtTheReleaseWaitsOnlyTheShortestTime() {
        for room in [Float(-70), -50, -45] {
            var sound = sentence(room: room, voice: room + 35)
            let release = sound.ms + 200
            sound.add(1000, nil)
            XCTAssertLessThanOrEqual(wait(sound, release: release).ms, 100, "room \(room)")
        }
    }

    func testAWordThatHasJustEndedStillGets200MsOfQuiet() {
        for since in [0, 60, 120] {
            var sound = sentence(room: -60, voice: -22)
            let release = sound.ms + since
            sound.add(1000, nil)
            XCTAssertEqual(Double(wait(sound, release: release).ms), Double(200 - since), accuracy: 40, "\(since) ms after the word")
        }
    }

    func testAWordThatEndsAfterTheReleaseIsWholeBeforeTheMicrophoneCloses() {
        for after in [50, 150, 200, 250, 300, 400] {
            for (room, voice) in [(Float(-60), Float(-22)), (-45, -20), (-90, -62)] {
                var sound = sentence(room: room, voice: voice)
                sound.speak(400 + after, voice)
                let release = sound.ms - after
                sound.add(1000, nil)
                let ms = wait(sound, release: release).ms
                XCTAssertGreaterThanOrEqual(ms, max(after, 200), "room \(room), the word ends \(after) ms later")
                XCTAssertLessThanOrEqual(ms, 600)
            }
        }
    }

    func testSpeechThatGoesOnEndsAtTheLimit() {
        for before in stride(from: 0, through: 240, by: 20) { // The gaps between his syllables fall everywhere.
            var sound = sentence(room: -60, voice: -22)
            let release = sound.ms + before
            sound.speak(3000, -22)
            let result = wait(sound, release: release)
            XCTAssertEqual(result.ms, 600, "\(before) ms into it")
            XCTAssertEqual(result.his, true)
        }
    }

    /// The room is as loud as his soft syllables, so the sound cannot decide: exactly the old wait.
    func testARoomThatIsNearlyAsLoudAsHisVoiceKeepsTheFullWait() {
        var sound = sentence(room: -34, voice: -20)
        let release = sound.ms + 300
        sound.add(1000, nil)
        let result = wait(sound, release: release)
        XCTAssertEqual(result.ms, 250)
        XCTAssertNil(result.his, "it never got quiet, so nothing may be cut as the key's click")
    }

    /// w175: a sound 90 ms before the release, one at it, and his voice again 50 ms after it. The wait runs out in his voice.
    func testAWaitThatRunsOutDoesNotSayHeWasQuiet() {
        var sound = MadeUpSound(room: -50)
        sound.add(200, nil); sound.add(1000, -18); sound.add(210, nil); sound.add(20, -28); sound.add(70, nil)
        let release = sound.ms
        sound.add(40, -28); sound.add(10, nil)
        sound.hum = -40
        sound.add(140, nil)
        sound.hum = -200
        sound.add(1000, nil)
        let result = wait(sound, release: release)
        XCTAssertEqual(result.ms, 250)
        XCTAssertNil(result.his)
    }

    /// Every level is far below what usually counts as silence. While he speaks that must never look like quiet.
    func testAVeryQuietMicrophoneNeverShortensTheWaitWhileHeSpeaks() {
        for voice in [Float(-62), -70, -76] {
            for soft in [Float(0), 8, 14] {
                var sound = sentence(room: -95, voice: voice)
                sound.speak(1400, voice - soft)
                let release = sound.ms - 700
                XCTAssertGreaterThanOrEqual(wait(sound, release: release).ms, 250, "voice \(voice), the last words \(soft) dB softer")
            }
        }
    }

    /// He ends in a murmur, 25 dB under his full voice, but the room is far below that.
    func testAMurmuredEndingInAQuietRoomIsNotQuiet() {
        for room in [Float(-90), -80, -70] {
            for low in [false, true] { // Breath, or only the low part of a voice.
                var sound = sentence(room: room, voice: -20)
                if low { sound.hum = -45 }
                sound.add(800, low ? nil : -45)
                let release = sound.ms - 300
                sound.hum = -200
                sound.add(1000, nil)
                XCTAssertGreaterThanOrEqual(wait(sound, release: release).ms, 250, "room \(room), low \(low)")
            }
        }
    }

    /// He pauses, lets go, and a short word begins 60 ms later: today's 250 ms kept it whole, so this has to.
    func testAWordThatBeginsJustAfterTheReleaseIsHeard() {
        for after in [0, 20, 40, 60] {
            var sound = sentence(room: -60, voice: -22)
            sound.add(300, nil)
            let release = sound.ms - after
            sound.add(180, -22)
            sound.add(1000, nil)
            XCTAssertGreaterThanOrEqual(wait(sound, release: release).ms, min(250, after + 180), "it begins \(after) ms later")
        }
    }

    /// A soft "s" that is 8 dB below a low hum: the whole sound hardly gets louder, only its upper part does.
    func testASoftEndingUnderALowHumIsNotQuiet() {
        var sound = sentence(room: -75, voice: -15, hum: -45)
        sound.add(260, -53, bright: true)
        let release = sound.ms - 60
        sound.add(1000, nil)
        XCTAssertGreaterThanOrEqual(wait(sound, release: release).ms, 200)
    }

    func testTheKeysOwnClickDoesNotMakeItWait() {
        for offset in [-20, -10, 0, 10] {
            var sound = sentence(room: -60, voice: -22)
            sound.add(300, nil)
            let release = sound.ms - offset
            sound.click(-15)
            sound.add(1000, nil)
            let result = wait(sound, release: release)
            XCTAssertLessThanOrEqual(result.ms, 130, "a click at \(offset)")
            XCTAssertEqual(result.his, false)
        }
    }

    /// The last "t" or "k" of a word after a pause, close to the release: longer than a click, so it is his.
    func testAShortLastSoundAfterAPauseIsNotTakenForTheKey() {
        for length in [35, 45, 60] {
            for offset in [-60, -40, -20, 0, 20, 60] {
                var sound = sentence(room: -60, voice: -22)
                sound.add(300, nil)
                let release = sound.ms - offset
                sound.add(length, -30)
                sound.add(1000, nil)
                let result = wait(sound, release: release)
                XCTAssertGreaterThanOrEqual(result.ms, min(250, offset + length + 180), "200 ms of quiet after \(length) ms at \(offset)")
                XCTAssertEqual(result.his, true, "\(length) ms at \(offset)")
            }
        }
    }

    func testMissingSoundOrNoVoiceIsNoEvidenceOfQuiet() {
        var sound = sentence(room: -60, voice: -22)
        let release = sound.ms + 250
        sound.add(1000, nil)
        XCTAssertLessThanOrEqual(wait(sound, release: release).ms, 100)
        XCTAssertGreaterThanOrEqual(wait(sound, release: release, missing: release - 100 ..< release - 40).ms, 100, "a hole in the sound")
        XCTAssertEqual(wait(sound, release: release, missing: release ..< release + 900).ms, 250, "nothing comes any more")
        var empty = MadeUpSound(room: -60)
        empty.add(3000, nil)
        XCTAssertEqual(wait(empty, release: 2000).ms, 250, "nobody has spoken")
        var short = MadeUpSound(room: -60)
        short.speak(200, -22); short.add(1000, nil)
        XCTAssertEqual(wait(short, release: 400).ms, 250, "too little to know the room")
    }

    func testAMicrophoneThatStartsWithZerosAndEveryFormatGiveTheSameAnswer() {
        var sound = MadeUpSound(room: -200)
        sound.add(150, nil)
        sound.room = -60
        sound.add(200, nil); sound.speak(1500, -22); sound.add(1200, nil)
        for (rate, channels) in [(16000, 1), (48000, 1), (48000, 2), (96000, 4)] {
            XCTAssertLessThanOrEqual(wait(sound, release: 2100, rate: rate, channels: channels).ms, 100, "\(rate) Hz, \(channels)")
        }
    }
}
