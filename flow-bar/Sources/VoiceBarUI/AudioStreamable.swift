import Foundation

public struct AudioStreamBuffer {
    public let samples: [Float]
    public let sampleRate: Double

    public init(samples: [Float], sampleRate: Double) {
        self.samples = samples
        self.sampleRate = sampleRate
    }

    public var duration: TimeInterval {
        guard sampleRate > 0 else { return 0 }
        return TimeInterval(samples.count) / sampleRate
    }

    public var rms: Float {
        guard !samples.isEmpty else { return 0 }
        let sum = samples.reduce(Float(0)) { partial, sample in
            partial + sample * sample
        }
        return sqrt(sum / Float(samples.count))
    }

    public var normalizedAveragePower: Double {
        guard rms > 0 else { return 0 }
        let averagePower = 20 * log10(rms)
        return AudioLevelMonitor.normalizeAveragePower(averagePower)
    }
}

public protocol AudioStreamable {
    func audioStream() -> AsyncThrowingStream<AudioStreamBuffer, Error>
}
