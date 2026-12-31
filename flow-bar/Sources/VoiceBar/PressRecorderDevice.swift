import AVFoundation
import CoreAudio
import Foundation
import os
import VoiceBarUI

/// Linear interpolation across buffers, for the rare microphone that changes its rate mid-take. Speech goes to a
/// 16 kHz recognizer, so this is enough; it never drops or repeats time.
struct RateFollower {
    /// Input frames per output frame.
    let step: Double
    let channels: Int
    /// Where the next output frame lies, in input frames after `last`.
    private var position = 1.0
    private var last: [Int16]

    init(step: Double, channels: Int) {
        self.step = step
        self.channels = channels
        last = Array(repeating: 0, count: channels)
    }

    mutating func convert(_ input: [Int16]) -> [Int16] {
        let frames = input.count / channels
        guard frames > 0 else { return [] }
        func sample(_ frame: Int, _ channel: Int) -> Double {
            Double(frame == 0 ? last[channel] : input[(frame - 1) * channels + channel])
        }
        var output: [Int16] = []
        output.reserveCapacity(Int(Double(input.count) / step) + channels)
        while position <= Double(frames) {
            let frame = min(Int(position), frames - 1), part = position - Double(frame)
            for channel in 0 ..< channels {
                let from = sample(frame, channel)
                output.append(Int16((from + (sample(frame + 1, channel) - from) * part).rounded()))
            }
            position += step
        }
        position -= Double(frames)
        last = Array(input[(frames - 1) * channels ..< frames * channels])
        return output
    }
}

/// Notices a microphone that runs and gives nothing usable: such a take would end empty without a word.
/// Only callbacks count, so one that has not begun to run yet, such as a Bluetooth microphone still waking, is not judged.
struct UsableSound {
    /// How long callbacks may bring nothing: before the first sound, and once there has been some.
    static let limits = (waking: 3.0, running: 1.0)
    private var goneSince: UInt64?
    private var limit = Self.limits.waking
    private var reported = false

    /// True once, when nothing usable has come for the whole limit.
    mutating func isGone(usable: Bool, at hostNanos: UInt64) -> Bool {
        guard !usable else { goneSince = nil; limit = Self.limits.running; return false }
        guard let since = goneSince else { goneSince = hostNanos; return false }
        guard !reported, hostNanos > since, Double(hostNanos - since) / 1e9 > limit else { return false }
        reported = true
        return true
    }
}

/// The default input through a CoreAudio callback that is created ahead of time and started per take: about 40 ms to
/// the first sample on the built-in microphone (w94), against 180 ms for a new sox process.
/// A take stays on the device it opened, as with sox. Creating the callback does not open the microphone.
final class CoreAudioPressRecorderDevice: PressRecorderDevice {
    struct Failure: Error, CustomStringConvertible { let description: String }

    private struct Ready {
        var device: AudioDeviceID
        var proc: AudioDeviceIOProcID
        var format: PressRecorderFormat
        var sink: Sink
    }

    /// What the audio thread touches. Replaced as a whole with the callback it belongs to.
    private final class Sink: @unchecked Sendable {
        var onAudio: (([Int16], UInt64) -> Void)?
        var onLost: ((String) -> Void)?
        private var usable = UsableSound()
        /// Set when the device changes its rate during a take.
        private let resampler = OSAllocatedUnfairLock<RateFollower?>(initialState: nil)

        func follow(from rate: Int, to target: Int, channels: Int) {
            resampler.withLock { $0 = rate == target ? nil : RateFollower(step: Double(rate) / Double(target), channels: channels) }
        }

        /// Nil when the callback brought nothing usable.
        func deliver(_ samples: [Int16]?, _ hostNanos: UInt64) {
            if usable.isGone(usable: samples != nil, at: hostNanos) { onLost?("no-usable-sound") }
            guard let samples else { return }
            onAudio?(resampler.withLock { $0?.convert(samples) } ?? samples, hostNanos)
        }
    }

    private var ready: Ready?
    private var lossListener: (device: AudioDeviceID, block: AudioObjectPropertyListenerBlock)?
    private let lossQueue = DispatchQueue(label: "com.voicelayer.voicebar.press-recorder.loss")

    func prepare() {
        guard !RealMicrophoneMeterGuard.isTestProcess() else { return }
        _ = try? makeReady()
    }

    func start(onAudio: @escaping ([Int16], UInt64) -> Void,
               onLost: @escaping (String) -> Void) throws -> PressRecorderFormat {
        guard !RealMicrophoneMeterGuard.isTestProcess() else {
            throw Failure(description: "the real microphone refuses to open inside a test process")
        }
        let ready = try makeReady()
        ready.sink.onLost = onLost
        ready.sink.onAudio = onAudio
        watch(ready, onLost: onLost)
        let status = AudioDeviceStart(ready.device, ready.proc)
        guard status == noErr else {
            stop()
            throw Failure(description: "AudioDeviceStart \(status)")
        }
        return ready.format
    }

    func stop() {
        if let (device, block) = lossListener {
            for var address in Self.lossAddresses {
                AudioObjectRemovePropertyListenerBlock(device, &address, lossQueue, block)
            }
            lossListener = nil
        }
        // Destroyed, not only stopped: the next take gets a fresh callback for whatever the default input is then.
        dispose()
    }

    private func dispose() {
        guard let ready else { return }
        AudioDeviceStop(ready.device, ready.proc)
        AudioDeviceDestroyIOProcID(ready.device, ready.proc)
        self.ready = nil
    }

    private func makeReady() throws -> Ready {
        guard let device: AudioDeviceID = Self.read(AudioObjectID(kAudioObjectSystemObject),
                                                    kAudioHardwarePropertyDefaultInputDevice, 0),
            device != kAudioObjectUnknown else { throw Failure(description: "no default input") }
        let format = try Self.format(of: device)
        if let ready, ready.device == device, ready.format == format { return ready }
        dispose()
        let sink = Sink()
        let channels = format.channels
        var proc: AudioDeviceIOProcID?
        let status = AudioDeviceCreateIOProcIDWithBlock(&proc, device, nil) { _, input, time, _, _ in
            guard sink.onAudio != nil else { return }
            sink.deliver(Self.samples(in: input, channels: channels), AudioConvertHostTimeToNanos(time.pointee.mHostTime))
        }
        guard status == noErr, let proc else { throw Failure(description: "AudioDeviceCreateIOProcID \(status)") }
        let made = Ready(device: device, proc: proc, format: format, sink: sink)
        ready = made
        return made
    }

    /// The first stream only; its channels are interleaved Float32, CoreAudio's own mixing format. Nil when there is no
    /// such sound in this callback.
    static func samples(in input: UnsafePointer<AudioBufferList>, channels: Int) -> [Int16]? {
        guard input.pointee.mNumberBuffers > 0 else { return nil }
        let buffer = input.pointee.mBuffers, count = Int(buffer.mDataByteSize) / MemoryLayout<Float32>.size
        guard let data = buffer.mData, count > 0, Int(buffer.mNumberChannels) == channels else { return nil }
        let floats = data.assumingMemoryBound(to: Float32.self)
        return [Int16](unsafeUninitializedCapacity: count) { target, used in
            for index in 0 ..< count { target[index] = int16(floats[index]) }
            used = count
        }
    }

    static func int16(_ value: Float32) -> Int16 {
        value.isFinite ? Int16(max(-32768, min(32767, (value * 32768).rounded()))) : 0
    }

    /// A device that disappears ends the take the way a dying sox did: the daemon keeps what it has. A new rate does
    /// not end it: the sound keeps the rate the take began with.
    private func watch(_ ready: Ready, onLost: @escaping (String) -> Void) {
        let device = ready.device, format = ready.format, sink = ready.sink
        let block: AudioObjectPropertyListenerBlock = { _, _ in
            let alive: UInt32? = Self.read(device, kAudioDevicePropertyDeviceIsAlive, 0)
            if alive != 1 { return onLost("device-lost") }
            guard let now = try? Self.format(of: device), now.channels == format.channels else { return onLost("format-changed") }
            sink.follow(from: now.sampleRate, to: format.sampleRate, channels: format.channels)
        }
        lossListener = (device, block)
        for var address in Self.lossAddresses { AudioObjectAddPropertyListenerBlock(device, &address, lossQueue, block) }
    }

    private static let lossAddresses = [kAudioDevicePropertyDeviceIsAlive, kAudioDevicePropertyNominalSampleRate].map {
        AudioObjectPropertyAddress(mSelector: $0, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    }

    private static func format(of device: AudioDeviceID) throws -> PressRecorderFormat {
        guard let stream: AudioStreamBasicDescription = read(device, kAudioDevicePropertyStreamFormat,
                                                             AudioStreamBasicDescription(), scope: kAudioObjectPropertyScopeInput)
        else { throw Failure(description: "no input format") }
        return try format(of: stream, transport: transport(of: device))
    }

    /// Several channels in one buffer each are refused, so the daemon records with sox.
    static func format(of stream: AudioStreamBasicDescription, transport: String) throws -> PressRecorderFormat {
        guard stream.mFormatID == kAudioFormatLinearPCM, stream.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              stream.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0 || stream.mChannelsPerFrame == 1,
              stream.mBitsPerChannel == 32, stream.mSampleRate > 0, stream.mChannelsPerFrame > 0
        else { throw Failure(description: "unsupported input format") }
        return PressRecorderFormat(sampleRate: Int(stream.mSampleRate), channels: Int(stream.mChannelsPerFrame), transport: transport)
    }

    private static func transport(of device: AudioDeviceID) -> String {
        switch read(device, kAudioDevicePropertyTransportType, UInt32(0)) ?? 0 {
        case kAudioDeviceTransportTypeBuiltIn: "built-in"
        case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: "bluetooth"
        case kAudioDeviceTransportTypeUSB: "usb"
        case kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeAggregate: "virtual"
        case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless: "continuity"
        default: "other"
        }
    }

    private static func read<Value>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: Value,
                                    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> Value? {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
        var value = initial
        var size = UInt32(MemoryLayout<Value>.size)
        let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0) }
        return status == noErr ? value : nil
    }
}
