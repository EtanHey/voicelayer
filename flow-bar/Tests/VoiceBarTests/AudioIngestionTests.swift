@testable import VoiceBar
@testable import VoiceBarUI
import XCTest

final class AudioIngestionTests: XCTestCase {
    func testZeroRMSHangPrevention() async throws {
        let vad = SileroVAD(threshold: 0.5, minSpeechDuration: 0.1)
        let virtualMic = VirtualAudioEngine(mockFile: "zero_rms.wav")
        let pipeline = DictationPipeline(audioSource: virtualMic, vad: vad)

        do {
            try await pipeline.startListening(timeout: 2.0)
            XCTFail("Pipeline should have thrown silenceTimeout")
        } catch DictationError.silenceTimeout {
            XCTAssertTrue(true)
        }
    }

    func testListeningModeRejectsHighNoise() async throws {
        let virtualMic = VirtualAudioEngine(mockFile: "high_noise.wav")
        let gate = ListeningNoiseGate()

        let result = try await gate.waitForSpeechCandidate(from: virtualMic, timeout: 0.5)

        XCTAssertFalse(result.didTriggerRecording)
    }

    func testListeningModeAcceptsCleanSpeech() async throws {
        let virtualMic = VirtualAudioEngine(mockFile: "clean_speech.wav")
        let gate = ListeningNoiseGate()

        let result = try await gate.waitForSpeechCandidate(from: virtualMic, timeout: 0.5)

        XCTAssertTrue(result.didTriggerRecording)
        XCTAssertLessThanOrEqual(result.timeToFirstSpeech, 0.5)
    }

    func testFinalTranscriptionPreservesEveryWord() {
        var saved: [RecentTranscriptionEntry] = []
        let state = VoiceState(
            recentTranscriptionsLoader: { [] },
            recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { [] },
            recentTranscriptionEntriesSaver: { saved = $0 }
        )
        let words = "Use red, no, blue for the fi… final label"
        state.handleEvent(["type": "transcription", "text": words, "partial": false])

        XCTAssertEqual(state.transcript, words)
        XCTAssertEqual(saved.first?.text, words)
    }
}

private struct ListeningGateResult {
    let didTriggerRecording: Bool
    let timeToFirstSpeech: TimeInterval
}

private struct ListeningNoiseGate {
    // Backend speech-trigger sensitivity is intentionally stricter than the
    // pill waveform's visual animation threshold.
    private let floor: Float = 0.85

    func waitForSpeechCandidate(
        from audioSource: AudioStreamable,
        timeout: TimeInterval
    ) async throws -> ListeningGateResult {
        var elapsed: TimeInterval = 0

        for try await buffer in audioSource.audioStream() {
            try Task.checkCancellation()
            if buffer.normalizedAveragePower >= Double(floor) {
                return ListeningGateResult(
                    didTriggerRecording: true,
                    timeToFirstSpeech: elapsed
                )
            }

            elapsed += buffer.duration
            if elapsed >= timeout {
                break
            }
        }

        return ListeningGateResult(
            didTriggerRecording: false,
            timeToFirstSpeech: elapsed
        )
    }
}
