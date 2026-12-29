import AudioToolbox
import AVFoundation

private struct Clip: Decodable {
    let id: Int
    let path: String
}

private struct AudioError: Error {
    let operation: String
    let status: OSStatus
}

private func check(_ status: OSStatus, _ operation: String) throws {
    if status != noErr { throw AudioError(operation: operation, status: status) }
}

/// The engine's connection stays stable even when adjacent engines/seek slices use different PCM formats.
private func decode(_ path: String, as format: AVAudioFormat) throws -> AVAudioPCMBuffer {
    var input: ExtAudioFileRef?
    try check(ExtAudioFileOpenURL(URL(fileURLWithPath: path) as CFURL, &input), "open")
    let file = input!
    defer { ExtAudioFileDispose(file) }

    var source = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout.size(ofValue: source))
    try check(ExtAudioFileGetProperty(file, kExtAudioFileProperty_FileDataFormat, &size, &source), "format")
    var client = format.streamDescription.pointee
    try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, size, &client), "client format")

    var frames: Int64 = 0
    size = UInt32(MemoryLayout.size(ofValue: frames))
    try check(ExtAudioFileGetProperty(file, kExtAudioFileProperty_FileLengthFrames, &size, &frames), "length")
    let capacity = ceil(Double(frames) * format.sampleRate / source.mSampleRate) + 4096
    guard frames > 0, capacity.isFinite, capacity <= Double(UInt32.max),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(capacity)) else {
        throw AudioError(operation: "allocate samples", status: -1)
    }
    buffer.frameLength = buffer.frameCapacity
    var read = buffer.frameCapacity
    try check(ExtAudioFileRead(file, &read, buffer.mutableAudioBufferList), "decode")
    guard read > 0, read < buffer.frameCapacity else { throw AudioError(operation: "decode extent", status: -1) }
    buffer.frameLength = read
    return buffer
}

private let reports = DispatchQueue(label: "voiceplayer.reports")
private func report(_ line: String, whileRunning engine: AVAudioEngine? = nil) {
    reports.async {
        // Core Audio also calls the buffer completions when a configuration
        // change flushes the stopped engine. Those buffers did not play.
        guard engine?.isRunning != false else { return }
        print(line)
        fflush(stdout)
    }
}

private func uptimeMilliseconds() -> Double {
    Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000
}

/// Bounds the first highlight estimate by audible activity in the actual
/// playback buffer, including the decoder's priming and the selected tempo.
private func speechExtent(_ pcm: AVAudioPCMBuffer) -> (start: Double, end: Double)? {
    guard let channels = pcm.floatChannelData else { return nil }
    let rate = pcm.format.sampleRate
    let window = Int(rate / 100) // 10 ms RMS windows reject isolated clicks and codec ringing.
    let frames = Int(pcm.frameLength)
    let floorPower: Float = 0.000025 // About -46 dBFS.
    var first: Int?
    var last = 0
    for start in stride(from: 0, to: frames, by: window) {
        let end = min(start + window, frames)
        let threshold = floorPower * Float(end - start)
        for channel in 0..<Int(pcm.format.channelCount) {
            var power: Float = 0
            for frame in start..<end {
                let sample = channels[channel][frame]
                power += sample * sample
            }
            if power >= threshold {
                if first == nil { first = start }
                last = end
                break
            }
        }
    }
    return first.map { (Double($0) * 1000 / rate, Double(last) * 1000 / rate) }
}

// Only the silent fixture uses nonzero samples. Serialize hits across tap buffers.
private final class HandoffMarkers {
    private var end: Int64?
    private var start: Int64?

    func observe(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime) {
        guard time.isSampleTimeValid, let samples = buffer.floatChannelData?[0] else {
            report("frames invalid")
            return
        }
        for index in 0..<Int(buffer.frameLength) where samples[index] != 0 {
            let sample = samples[index]
            let frame = time.sampleTime + Int64(index)
            reports.async {
                if sample == 0.125 && self.end == nil { self.end = frame }
                else if sample == -0.125 && self.start == nil { self.start = frame }
                else { print("frames duplicate-or-unexpected"); fflush(stdout); return }
                if let end = self.end, let start = self.start {
                    print("frames \(end) \(start)")
                    fflush(stdout)
                }
            }
        }
    }
}

private func run() throws {
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    engine.attach(player)
    let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    engine.connect(player, to: engine.mainMixerNode, format: format)
    let muted = CommandLine.arguments.contains("--muted")
    player.volume = muted ? 0 : 1
    let handoffFixture = muted && CommandLine.arguments.contains("--handoff-fixture")
    if handoffFixture {
        // AVAudioMixing.volume controls the downstream mixer input. Observe the
        // player's output in its existing 48 kHz format, before that mute.
        let markers = HandoffMarkers()
        player.installTap(onBus: 0, bufferSize: 4800, format: nil) { markers.observe($0, at: $1) }
    }
    // A route change invalidates the old sample timeline. The daemon reaps this
    // helper and resumes the affected clip through its ordinary seek and player path.
    let observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in
        exit(75)
    }
    defer { NotificationCenter.default.removeObserver(observer) }
    try engine.start()
    while let line = readLine() {
        let clip = try JSONDecoder().decode(Clip.self, from: Data(line.utf8))
        let audio: AVAudioPCMBuffer
        do {
            audio = try decode(clip.path, as: format)
        } catch {
            // This clip has no frames in the device queue. Earlier fences still own their audio.
            fputs("VoiceLayerReadPlayer: clip \(clip.id): \(error)\n", stderr)
            report("failed \(clip.id)")
            continue
        }
        let durationMs = Double(audio.frameLength) * 1000 / format.sampleRate
        let speech = speechExtent(audio)
        let fence = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
        fence.frameLength = 1
        for channel in 0..<Int(format.channelCount) { fence.floatChannelData![channel][0] = 0 }
        var startFence = fence, endFence = fence
        if handoffFixture && (clip.id == 1 || clip.id == 2) {
            // Never mutate a scheduled buffer. The other fence stays silent.
            let marker = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
            marker.frameLength = 1
            for channel in 0..<Int(format.channelCount) {
                marker.floatChannelData![channel][0] = clip.id == 1 ? 0.125 : -0.125
            }
            if clip.id == 1 { endFence = marker } else { startFence = marker }
        }
        // The one-frame start marker reaches playback immediately before the
        // first decoded frame. Scheduling alone can be a hardware buffer ahead.
        report("scheduled \(clip.id) \(uptimeMilliseconds())")
        player.scheduleBuffer(startFence, completionCallbackType: .dataPlayedBack) { _ in
            let uptimeMs = uptimeMilliseconds()
            let epochMs = Date().timeIntervalSince1970 * 1000
            report("audible \(clip.id) \(epochMs) \(uptimeMs) \(durationMs) \(speech?.start ?? -1) \(speech?.end ?? -1)", whileRunning: engine)
        }
        // Render admits a ready successor. The separate end marker still
        // fences microphone and other players until the device drains.
        player.scheduleBuffer(audio, completionCallbackType: .dataRendered) { _ in
            report("rendered \(clip.id) \(uptimeMilliseconds())", whileRunning: engine)
        }
        // Give the muted handoff check 100 ms of queued silence between render
        // and drain. A successor that waits for drain must miss its 50 ms budget.
        if handoffFixture && clip.id == 1 {
            let frames = AVAudioFrameCount(format.sampleRate / 10)
            let tail = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
            tail.frameLength = frames
            for channel in 0..<Int(format.channelCount) {
                tail.floatChannelData![channel].initialize(repeating: 0, count: Int(frames))
            }
            player.scheduleBuffer(tail)
        }
        player.scheduleBuffer(endFence, completionCallbackType: .dataPlayedBack) { _ in
            report("drained \(clip.id) \(uptimeMilliseconds())", whileRunning: engine)
        }
        if !player.isPlaying { player.play() }
    }
}

if CommandLine.arguments == [CommandLine.arguments[0], "--check-output"] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout.size(ofValue: device))
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
    if status != noErr {
        fputs("VoiceLayerReadPlayer: default output query failed (\(status))\n", stderr)
        exit(EXIT_FAILURE)
    }
    exit(device == kAudioObjectUnknown ? 77 : EXIT_SUCCESS)
}

do { try run() }
catch {
    fputs("VoiceLayerReadPlayer: \(error)\n", stderr)
    exit(EXIT_FAILURE)
}
